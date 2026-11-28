/**
 * LLM 接口
 * 外部（AgentEngine）只依赖 LLMClient
 */
import type { Tools } from '../tools/core/Tool.js';

export interface ChatMessage {
  role: string;
  content: string | Array<unknown>;
}

/**
 * token 用量。
 *
 * ⚠️ `cached_input_tokens` 的语义**统一按 OpenAI 口径**：它是 `input_tokens` 的**子集**
 * （即「这次输入里有 N 个 token 命中了缓存前缀」）。
 * Anthropic 的原生语义相反 —— `cache_read_input_tokens` 是 `input_tokens` **之外**的额外加项，
 * 所以 `anthropic.ts` 必须先把 `input_tokens` 加总成「全部输入」再填这个字段。
 * 漏了归一化 → `billable` 会减去一笔从未在 input 里的 token，护栏数值静默失效。
 *
 * 缺省（undefined/0）= 全部未命中，与改前行为一致 —— 所有消费方必须按此处理。
 */
export interface TokenUsage {
  input_tokens: number;
  output_tokens: number;
  cached_input_tokens?: number;
}

export interface LLMResponse {
  content: Array<unknown>;
  stop_reason: string;
  usage?: TokenUsage;
}

/** Agent 使用的简洁接口 */
export interface LLMClient {
  chat(messages: ChatMessage[], systemPrompt?: string, maxTokens?: number, signal?: AbortSignal): Promise<LLMResponse>;
  formatToolResult(toolCallId: string, output: string): ChatMessage;
  /** 运行时刷新工具列表（动态注册/移除工具后调用，重新 formatTools） */
  updateTools?(tools: Tools): void;
  lastUsage?: TokenUsage;
}

/** LLM 模块内部接口（anthropic.ts/openai.ts 实现此接口） */
export interface LLMProvider {
  name: string;
  formatTools(tools: Tools): Promise<unknown[]>;
  formatToolResult(toolCallId: string, output: string): ChatMessage;
  call(systemPrompt: string, messages: ChatMessage[], apiKey: string, model: string, tools: unknown[], openaiBase?: string, maxTokens?: number, signal?: AbortSignal): Promise<LLMResponse>;
}
