/**
 * Config — 全部收在 ~/.mythinknode/ 目录下
 *   ~/.mythinknode/config.json     配置文件
 *   ~/.mythinknode/MYTHINKNODE.md  用户记忆
 *
 * 优先级：环境变量 > 配置文件
 * 设计原则：轻量（无锁、无监听、无备份），单用户单进程场景
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

export type SearchProvider = 'auto' | 'deepseek' | 'tavily';
export type SearchBackend = 'deepseek' | 'tavily';

export interface ResolvedConfig {
  apiKey: string; model: string; provider: 'anthropic' | 'openai';
  openaiBase: string; tavilyApiKey?: string; local: boolean;
  searchProvider?: SearchProvider; deepseekSearchKey?: string;
}

export class ConfigStore {
  apiKey: string;
  model: string;
  provider: 'anthropic' | 'openai';
  openaiBase: string;
  tavilyApiKey?: string;
  local: boolean;
  searchProvider?: SearchProvider;
  deepseekSearchKey?: string;

  constructor() {
    const resolved = ConfigStore.resolve();
    this.apiKey = resolved.apiKey;
    this.model = resolved.model;
    this.provider = resolved.provider;
    this.openaiBase = resolved.openaiBase;
    this.tavilyApiKey = resolved.tavilyApiKey;
    this.local = resolved.local;
    this.searchProvider = resolved.searchProvider;
    this.deepseekSearchKey = resolved.deepseekSearchKey;
  }

  /** 环境变量 > 配置文件 */
  static resolve(): ResolvedConfig {
    const isLocal = process.env.MYTHINKNODE_LOCAL === '1' || process.argv.includes('--local');
    return isLocal ? ConfigStore.localPreset() : ConfigStore.resolveCloud();
  }

  /** 本地模式预设（llama-server Qwen3.5），供 --local / /local 命令共用 */
  static localPreset(): ResolvedConfig {
    const fileConfig = ConfigStore._loadFile();
    // 本地 llama-server 无需鉴权(假 key 同时让 provider 判定为 openai)
    return {
      apiKey: 'sk-local',
      model: process.env.MYTHINKNODE_MODEL || 'qwen3.5-4b',
      provider: 'openai',
      openaiBase: 'http://127.0.0.1:8080',
      tavilyApiKey: fileConfig.tavilyApiKey,
      local: true,
      searchProvider: fileConfig.searchProvider,
      deepseekSearchKey: fileConfig.deepseekSearchKey,
    };
  }

  /** 云端配置解析（强制忽略 local 开关），供启动 + /cloud 命令共用 */
  static resolveCloud(): ResolvedConfig {
    const fileConfig = ConfigStore._loadFile();
    const envApiKey = process.env.MYTHINKNODE_API_KEY || process.env.ANTHROPIC_API_KEY || '';
    const apiKey = envApiKey || fileConfig.apiKey || '';

    if (!apiKey) {
      console.error('Error: Set MYTHINKNODE_API_KEY or run with --api-key, or add apiKey to ~/.mythinknode/config.json');
      process.exit(1);
    }

    let provider: 'anthropic' | 'openai' = 'anthropic';
    if (apiKey.startsWith('sk-')) provider = 'openai';
    else if (apiKey.startsWith('sk-ant-')) provider = 'anthropic';

    const model = process.env.MYTHINKNODE_MODEL
      || fileConfig.model
      || (provider === 'openai' ? 'deepseek-chat' : 'claude-sonnet-5-20251001');

    const openaiBase = process.env.OPENAI_BASE_URL || fileConfig.openaiBase || 'https://api.deepseek.com';

    return {
      apiKey, model, provider, openaiBase, tavilyApiKey: fileConfig.tavilyApiKey, local: false,
      searchProvider: fileConfig.searchProvider,
      deepseekSearchKey: fileConfig.deepseekSearchKey,
    };
  }

  /** 合并写入 ~/.mythinknode/config.json */
  save(partial: Partial<{ apiKey: string; model: string; provider: string; openaiBase: string; tavilyApiKey: string; visionProvider: string; visionModel: string; searchProvider: string; deepseekSearchKey: string }>): void {
    try {
      const dir = ConfigStore._dir();
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      const current = ConfigStore._loadFile();
      const merged = { ...current, ...partial };
      const cleaned: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(merged)) {
        if (v !== undefined) cleaned[k] = v;
      }
      // 同步回自身字段
      if (partial.apiKey) this.apiKey = partial.apiKey;
      if (partial.model) this.model = partial.model;
      if (partial.provider) this.provider = partial.provider as 'anthropic' | 'openai';
      if (partial.openaiBase) this.openaiBase = partial.openaiBase;

      writeFileSync(ConfigStore._path(), JSON.stringify(cleaned, null, 2), {
        encoding: 'utf-8', mode: 0o600,
      });
    } catch { /* 静默失败 */ }
  }

  /** 加载用户记忆（实例方法，等价于 readUserMemory()） */
  loadMemory(): string {
    return readUserMemory();
  }

  /** 写入用户记忆 */
  saveMemory(content: string): void {
    try {
      const dir = ConfigStore._dir();
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'MYTHINKNODE.md'), content, { encoding: 'utf-8', mode: 0o600 });
    } catch { /* 静默失败 */ }
  }

  // ---- 内部 ----

  private static _dir(): string { return join(homedir(), '.mythinknode'); }
  private static _path(): string { return join(ConfigStore._dir(), 'config.json'); }

  static _loadFile(): { apiKey?: string; model?: string; provider?: string; openaiBase?: string; tavilyApiKey?: string; visionProvider?: string; visionModel?: string; visionThinking?: boolean; localScriptsDir?: string; searchProvider?: SearchProvider; deepseekSearchKey?: string; tokenBudget?: number; tokenCacheRatio?: number } {
    try {
      if (!existsSync(ConfigStore._path())) return {};
      const raw = readFileSync(ConfigStore._path(), 'utf-8');
      const parsed = JSON.parse(raw);
      return typeof parsed === 'object' && parsed !== null ? parsed as ReturnType<typeof ConfigStore._loadFile> : {};
    } catch { return {}; }
  }

  /**
   * token 预算相关配置，**合并 env > config.json**。
   *
   * ⚠️ 为什么不直接调 `_loadFile()`：它只读文件、**完全不看 `process.env`**
   * （见上面 `:136` 的实现）。直接用它，`MYTHINKNODE_TOKEN_BUDGET` 这种
   * 「临时改一下、出问题能一键回滚」的开关就是空头支票。
   *
   * ⚠️ 也不用 `new ConfigStore()`：构造器走 `resolve()`，缺 api key 时
   * `process.exit(1)` —— 只为读一个预算数字不值得把进程打死。
   *
   * 两个字段都允许**非整数/字符串**输入（人们会写 `"3m"`、`"0.1x"`），
   * 非法值一律回退默认并**不抛错**。这是刻意的：配置写错时护栏必须
   * 继续按安全值工作，绝不能变成 `NaN > cap` 恒 false 的「静默消失」。
   */
  static budgetConfig(): { tokenBudget?: number; tokenCacheRatio?: number } {
    const f = ConfigStore._loadFile() as { tokenBudget?: unknown; tokenCacheRatio?: unknown };
    return {
      // 用 `??` 不能用 `||` —— `tokenBudget: 0` 是合法的「关闭护栏」，
      // 用 `||` 会把它当假值吞掉、回退到 3M，用户以为关了其实没关。
      tokenBudget: num(process.env.MYTHINKNODE_TOKEN_BUDGET) ?? num(f.tokenBudget),
      tokenCacheRatio: num(process.env.MYTHINKNODE_TOKEN_CACHE_RATIO) ?? num(f.tokenCacheRatio),
    };
  }
}

/**
 * 宽松数字解析：拿得到**有限的非负数**就返回，否则返回 `undefined` 让调用方走 `??` 兜底。
 *
 * 与裸 `Number()` 的区别就是这里不产生 `NaN` —— `NaN` 一旦流进比较式
 * （`billable > cap`）会让整个护栏**恒为 false 且不报错**，是比崩溃更坏的结果。
 *
 * 已知取舍：`Number('0x10')` 得 16，是 JS 既有语义，这里保持与 `Number()` 一致，
 * 不额外禁止（真实配置文件里不可能出现）。
 *
 * ⚠️ 字符串**先 trim**：`'  '` 与 `''` 必须同样被当成「没设」。裸 `Number('  ')` 得 0，
 * 而 0 在这里是个有意义的值（`tokenCacheRatio: 0` = 缓存全免费），
 * 两者混起来会让「.env 里写了等号没写值」静默把护栏拆掉。
 */
export function num(v: unknown, dflt?: number): number | undefined {
  const s = typeof v === 'string' ? v.trim() : v;
  if (s === undefined || s === null || s === '') return dflt;
  const n = typeof s === 'number' ? s : Number(s);
  if (!Number.isFinite(n) || n < 0) return dflt;
  return n;
}

// 向后兼容导出（tools/search/WebSearchTool 等还在用 loadConfig）
export function loadConfig(): { tavilyApiKey?: string } {
  return ConfigStore._loadFile();
}

/**
 * 解析 WebSearch 的后端尝试顺序。
 *
 * 默认 `['deepseek', 'tavily']`（按可用性裁剪，可能为空）。
 *
 * **返回值可能为空数组** —— 表示一个后端都没配。调用方必须区分
 * 「没配后端」和「搜到 0 条」，不能都用 `(no results for: …)` 搪塞。
 *
 * 历史：这里曾经有过第三个后端 `ddg`（抓 lite.duckduckgo.com 的 HTML 用正则抠）。
 * 因为 Tavily 有 key 时永远走 Tavily，它从上线的 4 个月里**从未被执行过**，
 * 也就没人发现它早就坏了 —— 强制走它实测 21 秒返回 0 条。已于 2026-11-24 删除，
 * 详见 Plan/lessons/L38-untested-fallback-is-fake.md。
 *
 * **不要在这里 `new ConfigStore()`** —— 构造器走 `resolve()`，缺 api key 时直接
 * `process.exit(1)`。搜索可用性与模型凭据是两件事：只要配了 tavily 或
 * deepseekSearchKey，即使没有模型 key 也该能搜（测试、CI、嵌入式场景）。
 * 同一个坑见下方 readUserMemory 的注释。
 *
 * 优先级：env `MYTHINKNODE_SEARCH` > config `searchProvider` > auto
 */
export function resolveSearchChain(): SearchBackend[] {
  const forced = (process.env.MYTHINKNODE_SEARCH || '').trim().toLowerCase();
  if (forced === 'deepseek' || forced === 'tavily') return [forced];

  const fileConfig = ConfigStore._loadFile();
  const configured = fileConfig.searchProvider;
  if (configured && configured !== 'auto'
      && (configured === 'deepseek' || configured === 'tavily')) {
    return [configured];
  }

  const chain: SearchBackend[] = [];
  if (searchKeyFor('deepseek')) chain.push('deepseek');
  if (fileConfig.tavilyApiKey) chain.push('tavily');
  return chain;
}

/**
 * 取某个搜索后端可用的凭据；没有则返回 undefined。
 *
 * `deepseek` 的三重判定缺一不可：
 *   - 以 `sk-` 开头且不是 `sk-ant-`  → Anthropic 的 key 调不了 DeepSeek
 *   - `openaiBase` 含 api.deepseek.com → 第三方 OpenAI 兼容代理没有 /v1/tools/search
 *   - 排除本地模式的假 key `sk-local`  → 本地 base 是 127.0.0.1，已被上一条挡住，这里是双保险
 */
export function searchKeyFor(backend: SearchBackend): string | undefined {
  if (backend === 'tavily') return ConfigStore._loadFile().tavilyApiKey;

  const envKey = process.env.MYTHINKNODE_DEEPSEEK_SEARCH_KEY;
  if (envKey) return envKey;

  const fileConfig = ConfigStore._loadFile();
  if (fileConfig.deepseekSearchKey) return fileConfig.deepseekSearchKey;

  const modelKey = process.env.MYTHINKNODE_API_KEY || process.env.ANTHROPIC_API_KEY || fileConfig.apiKey || '';
  const base = process.env.OPENAI_BASE_URL || fileConfig.openaiBase || 'https://api.deepseek.com';
  const isOpenAI = modelKey.startsWith('sk-') && !modelKey.startsWith('sk-ant-');
  if (isOpenAI && base.includes('api.deepseek.com')) return modelKey;
  return undefined;
}

/**
 * 读用户记忆文件（~/.mythinknode/MYTHINKNODE.md）。
 *
 * 独立于 `ConfigStore` 存在，因为**读这个文件不需要任何凭据**。
 * `ConfigStore` 构造会走 `resolve()` —— 缺 API key 时直接 `process.exit(1)`。
 * 之前 `AgentEngine` 为了读记忆而无条件 `new ConfigStore()`，导致：
 *   - 任何只想构造引擎的场景（单元测试、CI、嵌入式使用）都被迫准备假 API key
 *   - 缺 key 时不是抛错而是静默杀掉整个进程，测试里表现为"断言数凭空变少"
 *
 * 凭据解析和本地文件读取是两件事，不该绑在一起。
 */
export function readUserMemory(): string {
  try {
    const p = join(homedir(), '.mythinknode', 'MYTHINKNODE.md');
    if (!existsSync(p)) return '';
    return readFileSync(p, 'utf-8').trim();
  } catch { return ''; }
}
