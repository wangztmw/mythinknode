/**
 * Anthropic Provider 实现
 */

import { z } from 'zod/v4';
import { resolveDescription, type Tools } from '../tools/core/Tool.js';
import type { LLMProvider, ChatMessage, LLMResponse } from './types.js';
import { fetchWithRetry } from './retry.js';
import { sanitizeDeep, truncateSafe } from '../util/text.js';

export const anthropicProvider: LLMProvider = {
  name: 'anthropic',

  formatTools(tools: Tools) {
    return Promise.all(tools.map(async t => ({
      name: t.name,
      description: await resolveDescription(t.description),
      input_schema: (z as unknown as { toJSONSchema: (s: z.ZodType) => Record<string, unknown> }).toJSONSchema(t.inputSchema),
    })));
  },

  formatToolResult(toolCallId: string, output: string): ChatMessage {
    return {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: toolCallId, content: output }],
    };
  },

  async call(systemPrompt: string, messages: ChatMessage[], apiKey: string, model: string, tools: unknown[], openaiBase?: string, maxTokens?: number, signal?: AbortSignal): Promise<LLMResponse> {
    // 只保留 API 认识的字段：tool_use 块里可能带有内部标记（如 _argError/_rawArgs），
    // Anthropic 对未知字段是严格的，跨 provider 切换时会 400。
    const clean = (content: unknown): unknown => {
      if (typeof content === 'string' || !Array.isArray(content)) return content;
      return content.map(b => {
        const blk = b as Record<string, unknown>;
        if (blk && blk.type === 'tool_use') {
          return { type: 'tool_use', id: blk.id, name: blk.name, input: blk.input ?? {} };
        }
        if (blk && blk.type === 'tool_result') {
          return { type: 'tool_result', tool_use_id: blk.tool_use_id, content: blk.content };
        }
        return b;
      });
    };
    const body: Record<string, unknown> = {
      model,
      max_tokens: maxTokens ?? 384000,
      system: systemPrompt,
      messages: messages
        .filter(m => m.role === 'user' || m.role === 'assistant')
        .map(m => ({ role: m.role, content: clean(m.content) })),
      tools,
    };
    const { status, ok, text } = await fetchWithRetry('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      // 同 openai.ts：出口消毒，剥掉孤立代理项（半个 emoji 会让严格 JSON
      // 解析器报 "unexpected end of hex escape"，请求永久 400）。
      body: JSON.stringify(sanitizeDeep(body)),
    }, 10, 120_000, 600_000, signal);
    if (!ok) throw new Error(`API ${status}: ${truncateSafe(text, 200)}`);
    let d: Record<string, unknown>;
    try {
      d = JSON.parse(text) as Record<string, unknown>;
    } catch (e) {
      throw new Error(truncateSafe(`Invalid JSON from API: ${(e as Error).message}`, 200));
    }
    // ★ 改前这里整个丢掉了 d.usage —— 于是 query_loop 的 inputTokens 恒为 0，
    // token 预算护栏在 anthropic provider 下**永不触发**（静默失效）。
    //
    // ★★ 但也不能直译：Anthropic 的 usage.input_tokens **不含**缓存部分，
    // cache_read_input_tokens / cache_creation_input_tokens 是**额外加项**；
    // 而 LLMResponse.usage.cached_input_tokens 的约定是 OpenAI 口径（cached 是 input 的**子集**）。
    // 不归一化的话 `billable = output + (input - cached) + cached*ratio` 会减去一笔
    // 从未在 input 里的 token → 夹紧后 input-cached ≈ 0 → billable ≈ output，
    // 护栏数值静默失效，比「完全不触发」更难发现（文案说触发了，数字是错的）。
    //
    // 取舍：cache_creation（写入缓存，溢价约 1.25×）这里**计入 miss 侧**（不填进 cached），
    // 偏保守 —— 少算优惠，不会放过真烧钱的会话。
    const u = d.usage as {
      input_tokens?: number;
      output_tokens?: number;
      cache_read_input_tokens?: number;
      cache_creation_input_tokens?: number;
    } | undefined;
    return {
      content: (d.content as Array<unknown>) || [],
      stop_reason: (d.stop_reason as string) || '',
      usage: u ? {
        // 归一化为 OpenAI 口径：input = 全部输入（含缓存读 + 缓存写）
        input_tokens: (u.input_tokens ?? 0)
          + (u.cache_read_input_tokens ?? 0)
          + (u.cache_creation_input_tokens ?? 0),
        output_tokens: u.output_tokens ?? 0,
        cached_input_tokens: u.cache_read_input_tokens ?? 0,
      } : undefined,
    };
  },
};
