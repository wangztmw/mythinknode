import { z } from 'zod/v4';
import { buildTool, type ToolUseContext, type ToolResult } from '../../core/Tool.js';
import { DESCRIPTION } from './prompt.js';
import { resolveSearchChain, searchKeyFor } from '../../../config.js';
import { tavilySearch } from '../tavily.js';
import { deepseekSearch } from '../deepseek.js';
import type { SearchHit } from '../types.js';
import { truncateSafe } from '../../../util/text.js';

const inputSchema = z.object({
  query: z.string().describe('Search query'),
});

/**
 * 链上前两级（deepseek / tavily）的超时。
 *
 * 原来是单个 12000。改成三级链后最坏情况会变成 12+12+12=36s，比原来的 24s 更糟。
 * 缩到 8s：实测 DeepSeek 搜索 446~695ms，8s 有 10 倍富余。
 */
const BACKEND_TIMEOUT = 8000;
/** DuckDuckGo 是抓 HTML，本身更慢，保留原值 */
const DDG_TIMEOUT = 12000;

// ---- DuckDuckGo fallback (scraping) ----

const UA_POOL = [
  'mythinknode/0.6',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
];

async function duckDuckGoSearch(query: string): Promise<string> {
  for (let i = 0; i < UA_POOL.length; i++) {
    try {
      const r = await fetch(`https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}`, {
        headers: { 'User-Agent': UA_POOL[i] },
        signal: AbortSignal.timeout(DDG_TIMEOUT),
      });
      if (!r.ok) continue;
      const html = await r.text();
      if (html.includes('captcha') || html.includes('429') || html.length < 200) continue;

      const results: string[] = [];
      const seen = new Set<string>();
      const re = /<a\s+rel="nofollow"\s+href="([^"]+)"[^>]*>([^<]+)<\/a>\s*(?:<span[^>]*>([^<]*)<\/span>)?/gi;
      let m;
      while ((m = re.exec(html)) !== null && results.length < 10) {
        const u = m[1]!, title = m[2]!.replace(/<[^>]*>/g, '').trim();
        const desc = (m[3] || '').replace(/<[^>]*>/g, '').trim();
        if (!title || seen.has(u)) continue;
        seen.add(u);
        results.push(`${title}\n  ${u}${desc ? `\n  ${truncateSafe(desc, 150)}` : ''}`);
      }
      if (results.length > 0) return results.join('\n\n');
    } catch (e) {
      if ((e as Error).name === 'TimeoutError') throw e;
    }
  }
  return `(no results for: ${query})`;
}

// ---- Formatting ----

/** 三个后端共用的渲染。deepseek 有 date/site 时多渲染一行元信息。 */
export function fmt(r: SearchHit): string {
  const meta = [r.date, r.site].filter(Boolean).join(' · ');
  return `${r.title}\n  ${r.url}${meta ? `\n  ${meta}` : ''}${r.description ? `\n  ${r.description}` : ''}`;
}

// ---- Tool ----

export const WebSearchTool = buildTool({
  name: 'WebSearch',
  inputSchema,
  async description() { return DESCRIPTION; },
  isReadOnly: () => true,
  isConcurrencySafe: () => true,

  async call({ query }: z.infer<typeof inputSchema>, _ctx: ToolUseContext): Promise<ToolResult<string>> {
    const start = Date.now();
    const chain = resolveSearchChain();
    let timedOut = false;

    for (const backend of chain) {
      if (backend === 'ddg') {
        // 最后一环：直接返回它自己的文案，不再回落
        try {
          return { data: await duckDuckGoSearch(query) };
        } catch (e) {
          const err = e as Error;
          if (err.name === 'TimeoutError') { timedOut = true; break; }
          return { data: `Search error after ${Date.now() - start}ms: ${err.message}` };
        }
      }

      const key = searchKeyFor(backend);
      if (!key) continue; // 链里理论上不会有，防御性跳过

      try {
        const results = backend === 'deepseek'
          ? await deepseekSearch(query, key, BACKEND_TIMEOUT)
          : await tavilySearch(query, key, BACKEND_TIMEOUT);
        if (results?.length) return { data: results.map(fmt).join('\n\n') };
      } catch (e) {
        if ((e as Error).name === 'TimeoutError') timedOut = true;
        // 其余异常静默回落下一级
      }
    }

    const elapsed = Date.now() - start;
    if (timedOut) {
      return { data: `Search timed out after ${elapsed}ms. Network may be slow. Retry or use prior knowledge.` };
    }
    return { data: `(no results for: ${query})` };
  },

  async prompt() { return `## WebSearch\n${DESCRIPTION}\nInput: { query }`; },
  userFacingName: () => 'WebSearch',
  getToolUseSummary({ query }: Partial<z.infer<typeof inputSchema>>) { return query ? `"${truncateSafe(query, 50)}"` : null; },
});
