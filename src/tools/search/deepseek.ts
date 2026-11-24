/**
 * DeepSeek 自研搜索 API 客户端
 *
 * 端点：POST https://api.deepseek.com/v1/tools/search
 * 文档：https://api-docs.deepseek.com/zh-cn/guides/search
 * 计费：5 元 / 1000 次成功请求（无免费额度）
 *
 * 为什么用它（实测 2026-11-24，同一 query 对比 Tavily）：
 *   - 中文覆盖强：查「谷歌 发布 视频生成模型」返回新华社/中国科学报/新浪财经/上证报，
 *     Tavily 返回的是英文 Veo 页 + 一个无关的 WanGP 仓库
 *   - 每条带 `date`（RFC3339）与 `authority`，模型能判断时效性
 *   - `summary` 600~800 字符（专为喂模型设计），Tavily 的 content 只有 300 字符
 *   - 支持 site: / -site: / "..." / -词 / lang: / after: / before:
 *
 * 注意：这是**独立 Search API**，不是服务端联网工具（`tools:[{type:'deepseek_web_search'}]`）。
 * 后者虽然工具调用免费（2026-11-18 起），但官方定位是 Chatbot、搜索在服务端完成，
 * 会让我们看不到结果 —— 代理项消毒、并发控制、超时、mock 测试全部失效。详见计划
 * Plan/20261124-1438-deepseek-search-api/README.md「明确不做什么」。
 */

import { truncateSafe } from '../../util/text.js';
import type { SearchHit } from './types.js';

/**
 * 端点硬编码，**不跟随 openaiBase**。
 * openaiBase 可能被用户指到第三方 OpenAI 兼容代理（那些代理没有 /v1/tools/search），
 * 也可能在本地模式下是 127.0.0.1。搜索能力是 DeepSeek 专属的。
 */
const DEEPSEEK_SEARCH_URL = 'https://api.deepseek.com/v1/tools/search';

/** API 硬限制：query 1~128 个 Unicode 字符，超了直接 400 */
const QUERY_MAX = 128;
/** 默认条数。实测高分条目也可能是垃圾，给多了只是噪音（详见计划「不做什么」） */
const DEFAULT_COUNT = 5;
/** summary 截断长度。上游 600~800 字符，留够但不放任 */
const SUMMARY_MAX = 500;
const TITLE_MAX = 120;

interface RawResult {
  rerank_score?: number;
  title?: string;
  url?: string;
  snippet?: string;
  summary?: string;
  content?: string;
  site_name?: string | null;
  site_icon?: string | null;
  date?: string | null;
  authority?: number;
}

/**
 * 搜索。**任何失败都返回 null，绝不 throw** —— 与 tavilySearch 的契约一致，
 * 让调用方可以无脑 `if (results) ... else 下一级`。
 */
export async function deepseekSearch(
  query: string,
  apiKey: string,
  timeout = 8000,
): Promise<SearchHit[] | null> {
  try {
    const r = await fetch(DEEPSEEK_SEARCH_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        // truncateSafe 而非 slice：按码点切，不会切出半个 emoji
        query: truncateSafe(query, QUERY_MAX),
        count: DEFAULT_COUNT,
        // false：content 是整页正文，会让单次搜索从 ~700 字符涨到几万字符。
        // 真要全文走 WebFetch。
        need_content: false,
      }),
      signal: AbortSignal.timeout(timeout),
    });

    if (!r.ok) return null;

    const text = await r.text();
    if (!text.trim()) return null;

    // DeepSeek 有「请求保活机制」：非流式请求等待推理时持续返回空行。
    // 通常 JSON.parse 容忍前后空白，但**全空白响应体会抛**，所以必须包在 try 里。
    let body: { results?: RawResult[] };
    try {
      body = JSON.parse(text) as { results?: RawResult[] };
    } catch {
      return null;
    }

    const raw = body?.results;
    if (!Array.isArray(raw) || raw.length === 0) return null;

    const hits: SearchHit[] = [];
    for (const it of raw) {
      if (!it || typeof it !== 'object') continue;
      const url = typeof it.url === 'string' ? it.url.trim() : '';
      if (!url) continue; // 没 URL 的结果对模型无用

      // summary 是「给模型读的长摘要」，snippet 是「前端短摘要」。优先前者，空了回落。
      const desc = (typeof it.summary === 'string' && it.summary.trim())
        ? it.summary
        : (typeof it.snippet === 'string' ? it.snippet : '');

      const date = typeof it.date === 'string' && it.date.length >= 10
        ? it.date.slice(0, 10) // RFC3339 → YYYY-MM-DD
        : undefined;

      hits.push({
        title: truncateSafe(typeof it.title === 'string' ? it.title : '', TITLE_MAX),
        url,
        description: truncateSafe(desc, SUMMARY_MAX),
        ...(date ? { date } : {}),
        ...(it.site_name ? { site: it.site_name } : {}),
        ...(typeof it.rerank_score === 'number' ? { score: it.rerank_score } : {}),
        source: 'deepseek',
      });
    }

    return hits.length ? hits : null;
  } catch {
    return null;
  }
}
