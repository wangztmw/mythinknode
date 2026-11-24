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
 * 单后端超时。
 *
 * 历史：原来是单个 12000（Tavily → DDG 两级）。加 DeepSeek 后一度缩到 8000
 * 以压住三级链的最坏值。删掉 DDG 后只剩两级，最坏 8+8=16s，比最初的两级
 * 24s 还短。实测 DeepSeek 778ms / Tavily 2261ms，8s 富余 10 倍以上。
 */
const BACKEND_TIMEOUT = 8000;

// ---- Formatting ----

/** 两个后端共用的渲染。deepseek 有 date/site 时多渲染一行元信息。 */
export function fmt(r: SearchHit): string {
  const meta = [r.date, r.site].filter(Boolean).join(' · ');
  return `${r.title}\n  ${r.url}${meta ? `\n  ${meta}` : ''}${r.description ? `\n  ${r.description}` : ''}`;
}

/**
 * 一个后端都没配时的提示。
 *
 * 必须和「搜到 0 条」区分开：后者是搜索正常但无匹配，前者是**根本没搜**。
 * 两者都返回 `(no results for: …)` 会让模型以为是查询问题，反复改写 query 重试，
 * 每次都是一样的结果 —— 白烧 token。
 */
function noBackendHint(): string {
  return 'Search unavailable: no search backend configured. '
    + 'Needs a DeepSeek API key (reused automatically when the model provider is DeepSeek) '
    + 'or `tavilyApiKey` in ~/.mythinknode/config.json. '
    + 'Use prior knowledge instead of retrying.';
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

    // 空链 = 没配任何后端。不要落进下面的循环然后谎称「无结果」。
    if (chain.length === 0) return { data: noBackendHint() };

    let timedOut = false;
    let lastError: string | undefined;

    for (const backend of chain) {
      const key = searchKeyFor(backend);
      if (!key) continue; // 链按可用性构建，理论上不会缺；防御性跳过

      try {
        const results = backend === 'deepseek'
          ? await deepseekSearch(query, key, BACKEND_TIMEOUT)
          : await tavilySearch(query, key, BACKEND_TIMEOUT);
        if (results?.length) return { data: results.map(fmt).join('\n\n') };
      } catch (e) {
        const err = e as Error;
        if (err.name === 'TimeoutError') timedOut = true;
        lastError = err.message;
        // 其余异常静默回落下一级（两个后端都对非 2xx 返回 null 而不抛，
        // 走到这里说明是网络层异常）
      }
    }

    const elapsed = Date.now() - start;
    if (timedOut) {
      return { data: `Search timed out after ${elapsed}ms. Network may be slow. Retry or use prior knowledge.` };
    }
    if (lastError) {
      return { data: `Search error after ${elapsed}ms: ${truncateSafe(lastError, 200)}` };
    }
    return { data: `(no results for: ${query})` };
  },

  async prompt() { return `## WebSearch\n${DESCRIPTION}\nInput: { query }`; },
  userFacingName: () => 'WebSearch',
  getToolUseSummary({ query }: Partial<z.infer<typeof inputSchema>>) {
    return query ? `"${truncateSafe(query, 50)}"` : null;
  },
});
