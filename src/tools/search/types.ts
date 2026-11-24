/**
 * 搜索后端的统一结果类型。
 *
 * 三个后端（deepseek / tavily / ddg）字段能力不同：只有 deepseek 给日期、站点名、
 * 相关度分数。这里把它们统一成一个结构，让 `WebSearchTool.fmt` 只需要写一份。
 *
 * 单独成文件而不是塞进 tavily.ts / deepseek.ts：两个后端互不依赖，谁都不该
 * 从对方那里 import 类型。
 */

export type SearchBackendId = 'deepseek' | 'tavily' | 'ddg';

export interface SearchHit {
  title: string;
  url: string;
  /** 给模型读的摘要（deepseek 用 summary，tavily 用 content 前 300 字） */
  description: string;
  /** 发布日期 YYYY-MM-DD。仅 deepseek 提供。 */
  date?: string;
  /** 站点名。仅 deepseek 提供。 */
  site?: string;
  /** 相关度 0–3（deepseek rerank_score）。注意：高分不等于高相关，别用来过滤。 */
  score?: number;
  source: SearchBackendId;
}
