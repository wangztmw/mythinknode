/**
 * Query 循环 — agentLoop() 一份代码驱动主Agent和子Agent
 *
 * 主Agent 和子Agent 的区别全在 AgentLoopParams 配置中。
 */
import { AgentEngine } from './agent/agent_def.js';
import type { ProgressEvent, MergedTool } from './agent/progress.js';
import type { ChatMessage, LLMResponse } from './llm/types.js';
import { num } from './config.js';
import { stripLoneSurrogates } from './util/text.js';

export interface LoopResult {
  status: 'success' | 'blocked' | 'killed' | 'crashed' | 'max_rounds';
  text: string;
  blockedReason?: string;
  /**
   * 撞护栏的**结构化原因**。`blockedReason` 是人读的字符串，`blockedKind` 是给代码分流用的。
   * 改前 `session_loop` 只能靠 `status === 'max_rounds' ? … : '时间/成本'` 二值判断，
   * 把 token / 模型时间 / 绝对墙钟三种完全不同的原因塞进同一句话里。
   */
  blockedKind?: 'token' | 'llm-time' | 'total-time' | 'no-progress' | 'max-rounds' | 'external';
  roundCount: number;
  /** 软预算续期次数（撞 maxRounds 后由模型自行决定继续了几次） */
  extensions?: number;
  /** token 软续期次数（与 extensions 完全独立，不共用计数器） */
  tokenExtensions?: number;
  /** 四道预算（轮次/token/模型时间/总时长）的续期次数之和 */
  budgetExtensions?: number;
  /**
   * 名义输入的**全额**（每轮重发全量历史，同一前缀会被反复计入）。
   *
   * ⚠️ 不要加 `nominalInputTokens` 这类别名：它指的就是本字段。一个值两个名字的失败模式
   * 是「两条线都"有值"，谁也不报错」—— 将来改累加口径时必然漏同步其中一条，
   * 而没有任何测试能发现。判预算读 `billableTokens`，展示读本字段。
   */
  inputTokens: number;
  outputTokens: number;
  /** 其中命中缓存前缀的部分（OpenAI 口径：是 inputTokens 的子集） */
  cachedInputTokens?: number;
  /** 用于判预算的「可计费 token」= output + (input − cached) + cached×ratio */
  billableTokens?: number;
  /** 累计 LLM 调用耗时 ms（本次运行内所有轮之和）。只用于归因，不落盘。 */
  llmMs?: number;
  /** 累计工具执行耗时 ms（各 call 耗时之和，并行时会重复计，仅作归因参考） */
  toolMs?: number;
  /** 单次耗时 ≥60s 的工具调用（最多保留最慢 3 个），撞警戒线时用它回答「时间去哪了」 */
  slowestTools?: Array<{ name: string; ms: number }>;
}

export interface AgentLoopParams {
  messages: ChatMessage[];
  /** 单次软预算（一轮 grant 的轮数）。撞到后交给模型自行判断是否续期 */
  maxRounds: number;
  /** 最多续期几次，默认 3 → 实际上限 maxRounds * (1 + maxRounds*maxExtensions) */
  maxExtensions?: number;
  /** 绝对上限（轮），默认 maxRounds * (1 + maxExtensions) */
  hardRounds?: number;
  /**
   * 模型时间预算 ms：**只累计 LLM 调用耗时，工具等待不计**。0 = 关闭。默认 45 分钟。
   *
   * 为什么不能用一个墙钟管到底：一次真实会话在 2742s / 27 轮后被拦，其中约 40 分钟是
   * QEMU 里装系统的物理等待（`Bash` 内部 `sleep 40~45` 轮询），模型真正生成的时间只有几分钟。
   * 墙钟无法区分「模型在烧时间」与「模型在等 IO」，于是把正常任务杀了。
   */
  llmMsBudget?: number;
  /**
   * 绝对墙钟上限 ms（含工具等待）。到点不再发起新轮，**并中断正在跑的工具**
   * （否则溢出量可以是一个 Bash 的上限 600s）。只用于防「挂了过夜空转」。0 = 关闭。默认 4 小时。
   */
  totalMsBudget?: number;
  /** token 预算（可计费 token），0 = 关闭。默认关闭。这是唯一能真正衡量成本的护栏。 */
  tokenBudget?: number;
  /**
   * 缓存命中 token 的计费折算系数，默认 0.1。
   *
   * 判据是 `billable = output + (input − cached) + cached × ratio`，**不是**裸的 input+output。
   * 原因：会话每轮都重发全量历史，同一段前缀被计费 N 次；而 DeepSeek 对命中部分
   * 按约 1/10 计价。只数全额 → 护栏提前数倍刹车（实测 2026-11-27 同一会话三次撞线，
   * 43/32/61 轮稳定卡在 3M 名义 token 上，与任务难度无关）。
   *
   * 0.1 是**保守**取值（DeepSeek 真值约 0.02），宁可多拦一点也不放过真烧钱的会话。
   * 设成 1 即退化为改前行为 —— 天然的回滚开关。
   */
  tokenCacheRatio?: number;
  /**
   * token 撞线后的软续期次数，默认 1。0 = 不续期（撞线即 blocked）。
   *
   * 轮数续期给 3 次是因为轮数便宜；token 是真钱，给 3 次等于把护栏变成 4 倍额度。
   * 续期机制复用轮数那套：注入 [BUDGET] 提示，模型下一轮「调工具 = 继续 / 只出文字 = 收尾」，
   * 零额外 API 调用。
   */
  maxTokenExtensions?: number;
  /**
   * 模型时间撞线后的软续期次数，默认 1（45min → 90min 硬顶）。
   *
   * 改前这道是**硬墙**：一到 45min 就 blocked，模型零发言权。但 45min 是纯生成时间
   * （不含工具等待），一次正常的大改造确实可能超过它 —— 该由模型判断而不是直接杀。
   */
  maxLlmMsExtensions?: number;
  /**
   * 绝对墙钟撞线后的软续期次数，默认 1（4h → 8h 硬顶）。
   *
   * 只给 1 次是因为这道护栏的本职是「防过夜空转」：8 小时已远超任何交互式任务，
   * 再放宽就失去了「人不在时别让机器跑一整夜」的意义。
   */
  maxTotalMsExtensions?: number;
  /** 连续相同工具调用+相同输出达到该轮数 → 提醒模型（默认 3） */
  noProgressWarn?: number;
  /** 连续相同工具调用+相同输出达到该轮数 → 强制停（默认 6） */
  noProgressStop?: number;
  onTurnComplete?: (messages: ChatMessage[], toolCount: number) => void;
  onComplete?: (text: string) => void;
  preRoundCheck?: (messages: ChatMessage[]) => string | null;
  updateStats?: (name: string, summary: string, output: string, feedback?: string) => void;
  phaseLabel?: (i: number, lastMsg: unknown) => string;
  serialTools?: boolean;
  systemPrompt?: string;
  silent?: boolean;
  onRound?: (i: number) => void;
  /** 用户中断信号（Esc / Ctrl+C）。abort 后本函数尽快返回 status='killed'。 */
  signal?: AbortSignal;
}

// ---- 辅助函数 ----

/** 中断时给用户看的一句话（经 renderResult 显示，不依赖渲染层时序） */
const INTERRUPTED_TEXT = '⏹ 已中断当前行动（会话已保留，可直接继续对话）';

function extractText(response: any): string {
  return (response.content as Array<{ type: string; text?: string }>)
    .filter(b => b.type === 'text').map(b => b.text || '').join('\n');
}

function countToolUses(response: any): number {
  return (response.content as Array<{ type: string }>)
    .filter(b => b.type === 'tool_use').length;
}

function extractThoughts(response: any): string {
  return (response.content as Array<{ type: string; text?: string }>)
    .filter(b => b.type === 'text').map(b => b.text || '').join(' ').trim();
}

// ---- 无进展检测 ----

/** 稳定序列化（key 排序），用于给工具参数算指纹 */
function stableStringify(v: unknown): string {
  if (v === undefined) return 'undefined';
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  const obj = v as Record<string, unknown>;
  return '{' + Object.keys(obj).sort().map(k => JSON.stringify(k) + ':' + stableStringify(obj[k])).join(',') + '}';
}

/** FNV-1a 32 位，够用且不占内存 */
function hashStr(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

/**
 * 一轮的指纹：工具名 + 参数 + 输出。三者全同才算「无进展」——
 * 只比参数会把「轮询等后台 Agent」误判成卡死（输出在变就是有进展）。
 */
function roundFingerprint(calls: Array<{ name: string; input: Record<string, unknown>; output: string }>): string {
  const callPart = calls.map(c => `${c.name}:${stableStringify(c.input)}`).join('|');
  const outPart = calls.map(c => c.output).join('|');
  return `${calls.length}|${hashStr(callPart)}|${hashStr(outPart)}`;
}

/** 缓存命中 token 的默认计费折算系数 —— 保守取值，DeepSeek 真值约 0.02 */
const DEFAULT_TOKEN_CACHE_RATIO = 0.1;

/** 跨过 70%（可配）时提前告知，让模型有机会压缩范围，而不是突然被逼二选一 */
const BUDGET_WARN_RATIO = 0.7;

type GuardView = { label: string; used: number; cap: number; ceiling: number; ext: number; maxExt: number; fmt: (v: number) => string };

/**
 * 检查点提示 —— 模型据此做**真实判断**，所以必须给判据而不只是数字。
 *
 * 两句话是刻意写的，它们对应两个方向的偏误：
 *   「a task that genuinely needs the budget should spend it」—— 防「不敢花」
 *     （真实长任务被自己吓停，用户又得来一句「继续」，正是本次要消灭的现象）
 *   「do not continue merely because you already started」—— 防沉没成本偏误
 *     （模型已经投入了会倾向继续，哪怕剩余工作已经没价值）
 */
function budgetCheckNotice(dims: GuardView[]): string {
  const line = (g: GuardView) => {
    const pct = g.cap > 0 ? Math.round((g.used / g.cap) * 100) : 0;
    return `- ${g.label}: ${g.fmt(g.used)} / ${g.fmt(g.cap)} (${pct}%, hard ceiling ${g.fmt(g.ceiling)})`;
  };
  const attempt = Math.max(...dims.map(d => d.ext));
  const escalate = attempt > 1
    ? `\nYou have already extended ${attempt - 1} time(s) on this dimension. If you extend again, state in one `
      + `line what the remaining work is and why it cannot be deferred to a later turn.\n`
    : '';
  return `[BUDGET CHECK] Soft checkpoint — the current work has consumed its default budget.\n`
    + `Current spend:\n${dims.map(line).join('\n')}\n`
    + `Continuation granted for: ${dims.map(d => d.label).join(', ')} `
    + `(${dims.map(d => `${d.ext}/${d.maxExt}`).join(', ')} used).\n`
    + `You decide whether further spending is justified. Judge honestly:\n`
    + `- Concrete remaining work you can finish? → make the next tool call, and state in one line what is left.\n`
    + `- Goal reached, or you are retrying things that already failed? → reply with final text and NO tool calls.\n`
    + `A task that genuinely needs this budget should spend it — do not stop merely because a number got large.\n`
    + `But do not continue merely because you already started.`
    + escalate;
}

/** 70% 预警：只提醒，不动额度，不要求表态 */
function budgetHeadUpNotice(dims: GuardView[]): string {
  const items = dims.map(g => `${g.label} ${g.fmt(g.used)}/${g.fmt(g.cap)}`).join(', ');
  return `[BUDGET HEADS-UP] Approaching the soft budget: ${items}.\n`
    + `No action required yet — you will be asked to judge at 100%. Use the remaining margin deliberately: `
    + `if the task is nearly done, finish it; if it is much larger than expected, narrow the scope now `
    + `rather than spending the rest on the same approach.`;
}

function noProgressNotice(streak: number, calls: Array<{ name: string }>): string {
  const names = [...new Set(calls.map(c => c.name))].join(', ');
  return `[NO PROGRESS] The last ${streak} rounds made the identical tool call(s) with identical results: ${names}.\n`
    + `Repeating this will not change the outcome. Change your approach (different tool, different arguments, `
    + `narrower scope), or stop and report what is blocking you.`;
}

interface ToolExecResult {
  calls: Array<{ name: string; id: string; input: Record<string, unknown>; output: string }>;
  /** 执行过程中发生过用户中断（工具被哨兵提前结束） */
  interrupted: boolean;
}

async function executeTools(
  engine: AgentEngine,
  response: any,
  updateStats?: (name: string, summary: string, output: string, feedback?: string) => void,
  serial?: boolean,
  silent?: boolean,
  signal?: AbortSignal,
): Promise<ToolExecResult> {
  const toolUses = (response.content as any[]).filter((b: any) => b.type === 'tool_use' && b.name && b.id);
  const toolMap = engine.toolMap;
  const toolContext = engine.toolContext;
  const TOOL_TIMEOUT_MS = 30_000;
  /** 工具因中断而未执行完成时的填充文本（两种来源：用户 Esc / 预算天花板，故文案不写死用户） */
  const INTERRUPTED_TOOL_OUTPUT = '[interrupted] 该工具调用被中断（用户中断或预算耗尽），结果不可用。';
  let interruptedDuringTools = false;

  /** 中断哨兵：让每个工具都能被 signal 提前结束，而不是干等到 30s 超时 */
  const interruptPromise = new Promise<{ data: string; _timeout: boolean; _interrupted: boolean }>((resolve) => {
    if (!signal) return;                     // 没有 signal 就永远不 resolve
    if (signal.aborted) {
      resolve({ data: INTERRUPTED_TOOL_OUTPUT, _timeout: false, _interrupted: true });
      return;
    }
    signal.addEventListener('abort', () => {
      resolve({ data: INTERRUPTED_TOOL_OUTPUT, _timeout: false, _interrupted: true });
    }, { once: true });
  });

  /** 真正执行一个工具（多个提前返回点，故计时放在包装器里统一做） */
  const runOne = async (b: any) => {
    const tool = toolMap.get(b.name!);
    let output = '';
    let timedOut = false;
    // 提到 runOne 作用域：下面的 updateStats 文案在 if (tool) 块之外，
    // 若只在块内用 const 声明，那里引用会 TS2304。
    let callTimeout = TOOL_TIMEOUT_MS;
    if (signal?.aborted) {
      // 已经被打断：不再发起新工具，直接给一条「未执行」的结果，
      // 保证 tool_use / tool_result 配对完整（否则会话永久 400）。
      output = INTERRUPTED_TOOL_OUTPUT;
      if (updateStats) {
        const summary = tool?.getToolUseSummary?.(b.input || {}) || b.name!;
        updateStats(b.name!, summary, output);
      }
      return { name: b.name!, id: b.id!, input: b.input || {}, output };
    }
    if (b._argError) {
      // 参数不是合法 JSON（openai.ts 容错解析也救不回来）→ 不执行工具，
      // 把错误当成工具结果回灌给模型，让它下一轮重发合法 JSON。
      // 这样一次烂参数只浪费一轮，而不是把整个 agentLoop 打成 crashed。
      output = `Error: tool arguments for "${b.name}" were not valid JSON (${b._argError}). `
        + `Re-emit this tool call with STRICT JSON: double quotes only, no single quotes, no trailing commas, no comments.\n`
        + (b._rawArgs ? `You sent: ${b._rawArgs}` : '');
      if (updateStats) {
        const summary = tool?.getToolUseSummary?.(b.input || {}) || b.name!;
        updateStats(b.name!, summary, output);
      }
      return { name: b.name!, id: b.id!, input: {}, output };
    }
    if (tool) {
      // 外层护栏只做「工具实现卡死」的保险，工具自己声明的 timeout 才是权威。
      // 改前 Bash 默认 120s 但外层 30s 先掐断，用户显式传 timeout: 120000 也没用
      // （而且 execSync 时代 setTimeout 根本不执行，这个护栏是假的）。
      // 现在 Bash 自己会 SIGTERM，外层取 max(30s, 声明值 + 5s) 兜底。
      //
      // 键名有两个：Bash 用 `timeout`，Agent 用 `timeout_ms`（AgentTool.ts 的 schema）。
      // 改前只认 `timeout` → Agent 的 timeout_ms 一律落到 0 → wait_any 传 120000/180000
      // 全部被 30s 掐断，而且文案还撒谎说 "still running"（工具其实早返回了）。
      const inp = (b.input ?? {}) as { timeout?: unknown; timeout_ms?: unknown };
      const MAX_DECLARED_MS = 1_800_000;   // 与 AgentTool 内部 wait_any 上限一致
      const pick = (v: unknown) =>
        typeof v === 'number' && v > 0 ? Math.min(v, MAX_DECLARED_MS) : 0;
      const declared = pick(inp.timeout) || pick(inp.timeout_ms);
      callTimeout = Math.max(TOOL_TIMEOUT_MS, declared > 0 ? declared + 5000 : 0);
      try {
        const r = await Promise.race([
          tool.call(b.input || {}, toolContext),
          // 用户中断：立刻结束等待（Bash/Glob/Grep 已接 signal，会真的 SIGTERM 子进程）
          interruptPromise,
          new Promise<{ data: string; _timeout: boolean }>((resolve) =>
            setTimeout(() => resolve({
              // 诚实文案：截断的是「等待」，不是工具还在跑。改前写 "still running"
              // 会被模型读成「调用还没结束，再等等」→ 转头去 Bash: sleep 轮询。
              data: `(tool "${b.name!}" hit the outer ${Math.round(callTimeout / 1000)}s guard — the call is still running in background, results are NOT ready. Do not assume it finished.)`,
              _timeout: true,
            }), callTimeout)
          ),
        ]);
        // 入口消毒：工具输出落进 messages 之前，先剥掉孤立代理项。
        // 工具常用 slice 截外部文本（网页/命令输出），可能切开 emoji 的代理对，
        // 留下半个字符。这类数据一旦进 messages 就会被落盘并每轮重发，
        // 让整个会话永久 400（2026-11-23 会话报废即此）。详见 src/util/text.ts。
        const raw = typeof r.data === 'string' ? r.data : JSON.stringify(r.data);
        output = stripLoneSurrogates(raw);
        timedOut = !!(r as any)._timeout;
        if ((r as any)._interrupted) {
          // 记下中断状态，让调用方决定是否提前结束整轮
          interruptedDuringTools = true;
        }
      } catch (e) { output = stripLoneSurrogates(`Error: ${(e as Error).message}`); }
    } else { output = `Unknown tool: ${b.name}`; }
    if (updateStats) {
      const summary = tool?.getToolUseSummary?.(b.input || {}) || b.name!;
      if (timedOut) {
        // 这里原先硬编码 TOOL_TIMEOUT_MS/1000（永远写 30s）。工具自己声明的
        // timeout_ms 生效后实际可能是 125s，写 30s 就是撒谎。
        updateStats(b.name!, summary, output, `BLOCKED: ${b.name!} running for ${Math.round(callTimeout / 1000)}s`);
      } else {
        updateStats(b.name!, summary, output);
      }
    }
    return { name: b.name!, id: b.id!, input: b.input || {}, output };
  };

  /**
   * 计时包装：给每条 call 记 `_ms`。
   * 有了它，撞时间护栏时才能回答「哪个工具吃掉了墙钟」，而不是只知道总数。
   */
  const executeOne = async (b: any) => {
    const t0 = Date.now();
    const r = await runOne(b);
    return { ...r, _ms: Date.now() - t0 };
  };

  // 工具名立刻出字 + 心跳时间
  if (toolUses.length === 0) return { calls: [], interrupted: !!signal?.aborted };
  const toolNames = toolUses.map((b: any) => b.name!).join(', ');
  const toolStart = Date.now();

  // ★ 只写快照，不起定时器。观察者自己算 elapsed（见 runtime_state.ts）。
  // 改前这里每秒 emit 一次 thinking_tick —— agent 在为 UI 刷新率服务，
  // 而且一旦主线程被阻塞，那个数字会冻结在屏幕上伪装成实时数据。
  // ★ 观测绝不能反过来打断被执行者：任何自定义 engine（测试 mock、子 agent 精简引擎）
  // 缺少观察者方法时，这里静默跳过，而不是抛异常把整轮打成 crashed。
  if (!silent) { try { engine.setExecuting?.(toolNames); } catch { /* 观测失败不影响执行 */ } }

  const calls = serial
    ? await toolUses.reduce(async (prev, b) => {
        const acc = await prev;
        acc.push(await executeOne(b));
        return acc;
      }, Promise.resolve([] as any[]))
    : await Promise.all(toolUses.map(executeOne));

  const elapsed = Date.now() - toolStart;
  if (!silent) engine.emit({ type: 'tool_display', calls: engine.mergeToolCalls(calls), elapsedMs: elapsed });
  return { calls, interrupted: interruptedDuringTools || !!signal?.aborted };
}

function pushResults(
  messages: ChatMessage[],
  engine: AgentEngine,
  toolCalls: Array<{ id: string; output: string }>,
): void {
  const toolResults: Array<unknown> = [];
  for (const c of toolCalls) toolResults.push(engine.llm.formatToolResult(c.id, c.output));
  for (const tr of toolResults) messages.push(tr as ChatMessage);
}

// ---- 统一循环 ----

export async function agentLoop(
  engine: AgentEngine,
  params: AgentLoopParams,
): Promise<LoopResult> {
  const { messages, maxRounds, onTurnComplete, onComplete,
          preRoundCheck, updateStats, phaseLabel, serialTools, silent, onRound } = params;
  // ⚠️ 局部别名：下面 preRoundCheck 的返回值也叫 signal（字符串），
  // 直接用 params.signal 会与它 shadow（踩过一次，导致中断检查永远读到 undefined）。
  const abortSignal = params.signal;
  // 名义输入 / 其中命中缓存 / 输出 —— 三路分开记。
  // 为什么不只留一个：`inputTokens` 是**名义**值（每轮重发全量历史，同一前缀反复计入），
  // 它必须保留给 UI / session.tokenMarkers / 老记录解读；判预算只能用 billable。
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let totalToolCount = 0;

  // ---- 预算与护栏 ----
  // 轮数续期次数（其余三道各有自己的 maxXxxExtensions）
  const maxExtensions = params.maxExtensions ?? 3;
  // hardRounds 只作为「显式覆盖硬顶」的入口保留：传入时覆盖 base×(1+maxExt)。
  // 现在硬顶由 guards 的 ceilingOf() 统一算，这里只在显式传入时生效。
  const hardRoundsOverride = params.hardRounds;
  // 三道互不重叠的度量，各自拦一类问题：
  //   llmMsBudget  → 模型真在生成（花钱）       —— 工具等待不计入
  //   tokenBudget  → 真·成本（可计费 token，命中缓存部分折算）
  //   totalMsBudget→ 绝对墙钟（防过夜空转），到点连正在跑的工具一起掐
  const llmMsBudget = params.llmMsBudget ?? 45 * 60_000;
  const totalMsBudget = params.totalMsBudget ?? 4 * 3600_000;
  const tokenBudget = params.tokenBudget ?? 0;
  // 折算系数：环境变量 > 参数 > 默认。设成 1 = 退化为「裸名义 token」的改前行为（回滚开关）。
  //
  // ⚠️ 校验必须走 num()，不能裸 Number()：`MYTHINKNODE_TOKEN_CACHE_RATIO=`（空字符串，
  //   .env 里常见的手滑）会被 Number('') 解析成 **0** —— 于是所有命中缓存变成免费，
  //   护栏被悄悄削弱到几乎不拦，而屏幕上没有任何提示。同理 `'0.1x'` → NaN。
  //   num() 把空串/NaN/负数一律判为「没设」，回退默认。
  const tokenCacheRatio = num(process.env.MYTHINKNODE_TOKEN_CACHE_RATIO)
    ?? params.tokenCacheRatio
    ?? DEFAULT_TOKEN_CACHE_RATIO;
  const maxTokenExtensions = params.maxTokenExtensions ?? 1;
  const noProgressWarn = params.noProgressWarn ?? 3;
  const noProgressStop = params.noProgressStop ?? 6;

  /**
   * 可计费 token —— **唯一**用于判 token 预算的数。
   * cached 是 input 的子集（OpenAI 口径），所以 miss = input − cached。
   * Math.max(0, …) 是脏数据防线（provider 返回 cached > input 时不能算出负数）。
   */
  const billableTokens = () => outputTokens
    + Math.max(0, inputTokens - cachedInputTokens)
    + cachedInputTokens * tokenCacheRatio;

  const startedAt = Date.now();
  let round = 0;             // 全局轮序号

  // ---- 四道预算检查点（统一账本）----  //
  // 设计前提：护栏要判断的是「这钱该不该花」，而**只有模型知道还剩多少活**。
  // `round` / `elapsedMs` / `billableTokens` 对「原地打转」与「真实长任务」的读数完全相同，
  // 所以它们不能独立做决定 —— 只能负责「到点了，去问模型」。
  //
  // 每个维度三段行为：
  //   70%  → [BUDGET HEADS-UP]  提前告知，让模型有机会压缩范围（不改额度）
  //   100% → [BUDGET CHECK]     续期 step×base，模型下一轮用「调工具/只出文字」表态
  //   硬顶 → blocked            无条件，与模型说什么无关（防自我说服）
  //
  // cap     = base × (1 + ext × step)        ← 当前这一档的额度
  // ceiling = base × (1 + maxExt × step)     ← 绝对硬顶，ext 用尽后的位置
  type BudgetDim = 'rounds' | 'llm-time' | 'total-time' | 'token';
  interface BudgetGuard {
    dim: BudgetDim;
    label: string;
    base: number;
    step: number;
    maxExt: number;
    ext: number;
    /** 70% 预警是否已发（续期后重置，让新一档也有预警） */
    warned: boolean;
    used: () => number;
    fmt: (v: number) => string;
  }
  /** 维度 → LoopResult.blockedKind（'rounds' 对外叫 'max-rounds'，沿用既有取值） */
  const kindOf = (d: BudgetDim): NonNullable<LoopResult['blockedKind']> =>
    d === 'rounds' ? 'max-rounds' : d;
  const countFmt = (v: number) => `${Math.round(v)}`;
  const msFmt = (v: number) => v < 60_000 ? `${(v / 1000).toFixed(1)}s` : `${Math.round(v / 60_000)}min`;
  const guards: BudgetGuard[] = [];
  // 轮次（「论述」= 它还能行动/论证多少次）
  if (maxRounds > 0) {
    // 显式传 hardRounds 时反推 maxExt，使 ceiling 恰好等于它 —— 保持既有 API 语义
    const maxExt = hardRoundsOverride !== undefined
      ? Math.max(0, Math.ceil(hardRoundsOverride / maxRounds) - 1)
      : maxExtensions;
    guards.push({
      dim: 'rounds', label: 'rounds', base: maxRounds, step: 1, maxExt,
      ext: 0, warned: false, used: () => round, fmt: countFmt,
    });
  }
  // token（可计费）
  if (tokenBudget > 0) guards.push({
    dim: 'token', label: 'token (billable)', base: tokenBudget, step: 1, maxExt: maxTokenExtensions,
    ext: 0, warned: false, used: billableTokens, fmt: v => v >= 1000 ? `${(v / 1000).toFixed(1)}k` : countFmt(v),
  });
  // 模型时间（纯生成，不含工具等待）
  if (llmMsBudget > 0) guards.push({
    dim: 'llm-time', label: 'model time', base: llmMsBudget, step: 1, maxExt: params.maxLlmMsExtensions ?? 1,
    ext: 0, warned: false, used: () => llmMs, fmt: msFmt,
  });
  // 绝对墙钟（含等待，只防过夜空转）
  if (totalMsBudget > 0) guards.push({
    dim: 'total-time', label: 'wall clock', base: totalMsBudget, step: 1, maxExt: params.maxTotalMsExtensions ?? 1,
    ext: 0, warned: false, used: () => Date.now() - startedAt, fmt: msFmt,
  });
  const capOf = (g: BudgetGuard) => g.base * (1 + g.ext * g.step);
  const ceilingOf = (g: BudgetGuard) => g.base * (1 + g.maxExt * g.step);
  /**
   * 撞硬顶的归因文案。**两条出口共用**：轮间检查点、以及墙钟定时器中途掐断工具。
   * 改前这两处各写一套（一处 `budget ceiling reached`、一处 `total wall-clock budget exceeded`），
   * 于是同一个事件在日志里长得完全不一样，查起来要认两套字符串。
   */
  const describeGuard = (g: BudgetGuard): string => {
    const head = `${g.dim} ${g.fmt(g.used())} > ceiling ${g.fmt(ceilingOf(g))} (${g.ext} extension(s))`;
    if (g.dim !== 'token') return head;
    const pct = inputTokens > 0 ? Math.round((cachedInputTokens / inputTokens) * 100) : 0;
    return `${head} [billable ${Math.round(g.used())}, nominal ${inputTokens}, `
      + `cache hit ${pct}%, ratio ${tokenCacheRatio}]`;
  };
  const ceilingReason = (gs: BudgetGuard[]): string =>
    `budget ceiling reached — ${gs.map(describeGuard).join('; ')}`
    + ` | ${round} rounds | ${msFmt(llmMs)} in model calls, ${msFmt(toolMs)} waiting in tools`
    // 时间维度额外带最慢工具：不写的话「45min 花在哪」永远得翻上百条消息反推
    + (gs.some(g => g.dim === 'llm-time' || g.dim === 'total-time')
      ? ` | slowest: ${slowest.length > 0 ? slowest.map(t => `${t.name} ${msFmt(t.ms)}`).join(', ') : 'n/a'}`
      : '');
  /** 四道总续期次数（`extensions` 保留为「轮次续期」的旧语义，不破坏既有消费方） */
  const totalBudgetExtensions = () => guards.reduce((a, g) => a + g.ext, 0);
  let prevFp = '';
  let streak = 0;            // 连续相同指纹的轮数
  /** 累计模型耗时（进预算） */
  let llmMs = 0;
  /** 累计工具耗时（只记账，不进预算 —— 等待不花钱） */
  let toolMs = 0;
  /** 单次 ≥60s 的工具调用，最多留最慢 3 个 */
  const slowest: Array<{ name: string; ms: number }> = [];

  // ---- 绝对天花板：到硬顶主动中断正在跑的工具 ----
  // 只在轮间检查是不够的：最后一轮里启动的命令可以再跑满 600s，
  // 那 42s 的溢出（2742-2700）就是这么来的。用 signal 把溢出压到一次 LLM 调用内。
  //
  // ★ 计时点在**硬顶**而不是 base。改前直接按 base（4h）武装定时器，等于墙钟根本
  //   没有「问模型」的机会 —— 时间一到就 abort，检查点形同虚设。现在 base 只触发
  //   [BUDGET CHECK]，定时器按 ceilingOf() 武装，并在每次续期后重新校准。
  const budgetCtrl = new AbortController();
  const wallGuard = guards.find(g => g.dim === 'total-time');
  let budgetTimer: ReturnType<typeof setTimeout> | undefined;
  const armWallTimer = () => {
    if (budgetTimer) clearTimeout(budgetTimer);
    if (!wallGuard) return;
    const remain = ceilingOf(wallGuard) - (Date.now() - startedAt);
    budgetTimer = setTimeout(() => budgetCtrl.abort(), Math.max(0, remain));
    // 不因这个定时器吊住进程（CLI 退出时不该等 8 小时）
    budgetTimer?.unref?.();
  };
  armWallTimer();
  // 只中断工具，不中断 LLM：LLM 有自己的 120s/600s 上限，且中断它会变成 killed（不落盘不压缩）
  const toolSignal = abortSignal
    ? (typeof AbortSignal.any === 'function' ? AbortSignal.any([abortSignal, budgetCtrl.signal]) : abortSignal)
    : budgetCtrl.signal;
  /** 这次中断是预算造成的（而不是用户按了 Esc） */
  const budgetAborted = () => budgetCtrl.signal.aborted && !abortSignal?.aborted;

  // 所有出口都走 done()，所以清理只需放在这里，不必给整个循环套 try/finally
  const done = (status: LoopResult['status'], text: string, extra?: Partial<LoopResult>): LoopResult => {
    if (budgetTimer) clearTimeout(budgetTimer);
    return {
      status, text, roundCount: round + 1,
      // extensions 保持「轮次续期次数」的旧语义（既有消费方在用）；
      // budgetExtensions 是四道之和，新增字段不覆盖旧含义。
      extensions: guards.find(g => g.dim === 'rounds')?.ext ?? 0,
      tokenExtensions: guards.find(g => g.dim === 'token')?.ext ?? 0,
      budgetExtensions: totalBudgetExtensions(),
      // inputTokens 保持「名义全额」语义（改前就是这样，UI / tokenMarkers / 老记录都依赖它）
      inputTokens, outputTokens,
      cachedInputTokens,
      billableTokens: billableTokens(),
      llmMs, toolMs, slowestTools: slowest.slice(), ...extra,
    };
  };

  for (;;) {
    // ---- 用户中断：优先于所有预算/护栏判定 ----
    if (abortSignal?.aborted) {
      onComplete?.('(interrupted)');
      return done('killed', INTERRUPTED_TEXT);
    }

    // ---- 预算检查点：四道统一评估，一次决定 ----
    //
    // 三种结局，优先级从高到低：
    //   ① 有维度用尽续期 → 硬顶 blocked（无条件；模型说什么都不改变这一条）
    //   ② 有维度到点且还能续 → 全部续期 + **一条**合并提示，交模型下一轮表态
    //   ③ 有维度刚跨 70% → 一条 heads-up（只提醒，不改额度）
    //
    // 为什么合并成一条：分开弹的话，续了轮次立刻撞 token，白跑一轮检查；
    // 而且模型要连收几条才能拼出全部处境。
    {
      const tripped: BudgetGuard[] = [];
      const exhausted: BudgetGuard[] = [];
      const heads: BudgetGuard[] = [];
      for (const g of guards) {
        const cap = capOf(g), used = g.used();
        if (used < cap) {
          if (!g.warned && used >= cap * BUDGET_WARN_RATIO) { g.warned = true; heads.push(g); }
          continue;
        }
        (g.ext < g.maxExt ? tripped : exhausted).push(g);
      }

      if (exhausted.length > 0) {
        // 硬顶：故意**不问模型**。模型有沉没成本偏误（已经投入了就倾向继续），
        // 到硬顶还在问它「要不要继续」，等于让它自己给自己续命。
        //
        // 归因信息必须留在 reason 里：撞线后翻日志的人需要知道「哪一维、花了多少、
        // 命中了多少」。token 维度额外带 nominal / cache hit / ratio —— 没有这三个数，
        // 「3M 又撞了」和「账单怎么算的」永远对不上（2026-11-27 就是这么查了半天）。
        const detail = exhausted.map(describeGuard).join('; ');
        const kind = kindOf(exhausted[0].dim);
        const reason = ceilingReason(exhausted);
        onComplete?.('(blocked)');
        // 轮数用尽保留既有的 max_rounds 状态（`session_loop` 与老记录都按它分流），
        // 其余三维才是 blocked。语义比「全部塞进 blocked 再靠 kind 区分」更省事，也更向后兼容。
        const status: LoopResult['status'] = exhausted.some(g => g.dim === 'rounds') ? 'max_rounds' : 'blocked';
        return done(status, `(${status === 'max_rounds' ? 'max_rounds' : 'blocked'}: ${reason})`, {
          blockedReason: reason,
          blockedKind: kind,
          roundCount: round,
        });
      }

      if (tripped.length > 0) {
        const views: GuardView[] = tripped.map(g => ({
          label: g.label, used: g.used(), cap: capOf(g), ceiling: ceilingOf(g),
          ext: g.ext + 1, maxExt: g.maxExt, fmt: g.fmt,
        }));
        // 先续期再出文案：文案里的 ext 是「续期后的第几档」，与 cap 一致
        for (const g of tripped) { g.ext++; g.warned = false; }
        // 墙钟续期后必须重新武装定时器，否则它还停在旧的硬顶时刻
        if (tripped.some(g => g.dim === 'total-time')) armWallTimer();
        const note = budgetCheckNotice(views);
        messages.push({ role: 'user', content: note });
        // silent（子 agent）下不向主屏 emit —— 沿用既有约定
        if (!silent) engine.emit({ type: 'notice', kind: 'budget', text: note });
        // 不 return：本轮继续跑，由模型下一轮的行动决定去留
      } else if (heads.length > 0) {
        const note = budgetHeadUpNotice(heads.map(g => ({
          label: g.label, used: g.used(), cap: capOf(g), ceiling: ceilingOf(g),
          ext: g.ext, maxExt: g.maxExt, fmt: g.fmt,
        })));
        messages.push({ role: 'user', content: note });
        if (!silent) engine.emit({ type: 'notice', kind: 'budget', text: note });
      }
    }

    // ---- 每轮前置检查（注入外部信号） ----
    if (preRoundCheck) {
      const signal = preRoundCheck(messages);
      if (signal) {
        if (signal.startsWith('BLOCKED:') || signal.startsWith('blocked:')) {
          const reason = signal.replace(/^BLOCKED:\s*/i, '');
          onComplete?.('(blocked)');
          return done('blocked', `(blocked: ${reason})`, { blockedReason: reason, blockedKind: 'external' });
        }
        if (signal === '(killed)' || signal.startsWith('killed')) {
          onComplete?.('(killed)');
          return done('killed', signal);
        }
        messages.push({ role: 'user', content: `[SIGNAL] ${signal}` });
      }
    }

    if (abortSignal?.aborted) {
      onComplete?.('(interrupted)');
      return done('killed', INTERRUPTED_TEXT);
    }

    onRound?.(round);

    // ⚠️ 这里必须用 LLMResponse，不能写内联字面量类型 —— 内联写法不会跟着
    // `TokenUsage` 加字段而更新，于是 `response.usage.cached_input_tokens` 静默 undefined，
    // 且 **TS 不报错**（审查 C1 点名的那个漏接点）。
    let response: LLMResponse;
    try {
      const thinkStart = Date.now();
      const phase = phaseLabel?.(round, messages[messages.length - 1]?.content) ?? 'processing';
      // ★ 写快照，不起定时器。观察者（TUI/classic/日志）按自己的节奏采样 + 自己算 elapsed。
      if (!silent) { try { engine.setPhase?.('thinking', phase, round); } catch { /* 观测失败不影响执行 */ } }

      try {
        response = await engine.llm.chat(messages, params.systemPrompt || engine.systemPrompt, 384000, abortSignal);
        if (response.usage) {
          const u = response.usage;
          inputTokens += u.input_tokens;
          // clamp：provider 万一返回 cached > input（脏数据/语义搞错），这里先夹紧，
          // 保证 `input − cached` 永不为负。billableTokens() 里还有第二道 Math.max。
          cachedInputTokens += Math.min(Math.max(0, u.cached_input_tokens ?? 0), u.input_tokens);
          outputTokens += u.output_tokens;
          // UI 快照只吃**名义值** —— 界面上「本次用了多少 token」应当与 provider 的
          // prompt_tokens 对得上，不能显示折算后的数（否则用户对不上账单）。
          try { engine.addTokens?.(u.input_tokens, u.output_tokens); } catch { /* 观测失败不影响执行 */ }
        }
      } finally { /* 定时器已删除，无需清理 */ }

      const elapsedMs = Date.now() - thinkStart;
      // ★ 唯一进预算的时间：模型自己在生成。工具等待另有 totalMsBudget 兜底，不进这里。
      llmMs += elapsedMs;
      const toolCount = (response.content as Array<{ type: string }>).filter(b => b.type === 'tool_use').length;
      // thinking_end 只携带「这一段花了多久 + 产出几个工具」这一条不可从快照推出的历史事实。
      if (!silent) engine.emit({ type: 'thinking_end', label: phase, elapsedMs, toolCount, time: Date.now() });
    } catch (e) {
      const err = e as Error;
      // 用户中断导致的 abort 不是崩溃：返回 killed，让 session_loop 走「提交 + 修复」路径。
      // 判据有三个（任一成立即中断）：
      //   1. signal 已 abort（我们自己发起的中断）
      //   2. 错误 name 是 UserAbortError（retry.ts 里抛的）
      //   3. 错误 name 是 AbortError 且 message 含 user —— undici 把 signal.abort() 包成 AbortError
      const isUserAbort = !!abortSignal?.aborted
        || err?.name === 'UserAbortError'
        || (err?.name === 'AbortError' && /user|interrupt|aborted by user/i.test(err.message || ''));
      if (isUserAbort) {
        onComplete?.('(interrupted)');
        return done('killed', INTERRUPTED_TEXT);
      }
      const errMsg = err.message || String(e);
      return done('crashed', `LLM call failed: ${errMsg}`);
    }

    if (response.stop_reason === 'end_turn') {
      // 推理模型（deepseek-v4-pro 等）有时返回空回合（无 text 也无 tool_calls）。
      // 不 push 空 assistant 消息：否则下一轮 openai.ts 会把它转成 content:null 发给 API，
      // 触发 "Invalid assistant message: content or tool_calls must be set" 400。
      const blocks = (response.content || []) as Array<{ type: string; text?: string }>;
      const hasText = blocks.some(b => b.type === 'text' && (b.text || '').trim().length > 0);
      if (hasText) messages.push({ role: 'assistant', content: response.content });
      const text = extractText(response);
      onTurnComplete?.(messages, totalToolCount);
      onComplete?.(text);
      return done('success', text || '(done)');
    }

    if (response.stop_reason === 'tool_use') {
      totalToolCount += countToolUses(response);
      const thoughts = extractThoughts(response);
      if (thoughts && !silent) engine.emit({ type: 'thought', text: thoughts });
      messages.push({ role: 'assistant', content: response.content });

      let feedback: string | undefined;
      if (thoughts) {
        const fm = thoughts.match(/\[FEEDBACK:\s*(.+?)\]/);
        const bm = thoughts.match(/\[BLOCKED:\s*(.+?)\]/);
        const nm = thoughts.match(/\[NEED:\s*(.+?)\]/);
        const fdm = thoughts.match(/\[FOUND:\s*(.+?)\]/);
        if (bm) feedback = `BLOCKED: ${bm[1]}`;
        else if (nm) feedback = `NEED: ${nm[1]}`;
        else if (fdm) feedback = `FOUND: ${fdm[1]}`;
        else if (fm) feedback = fm[1];
      }

      const exec = await executeTools(engine, response,
        (n, s, o, f) => updateStats?.(n, s, o, f || feedback || undefined), serialTools, silent, toolSignal);
      const toolResults = exec.calls;
      // ★ 先 pushResults 再判断中断：tool_use 已经在上面 push 过了，
      // 若直接 return 不补 tool_result，会话就会留下悬空 tool_use → 下次请求永久 400。
      pushResults(messages, engine, toolResults);

      // ---- 工具耗时归因：只记账，不进预算 ----
      for (const c of toolResults as Array<{ name: string; _ms?: number }>) {
        const ms = c._ms ?? 0;
        toolMs += ms;
        if (ms >= 60_000) {
          slowest.push({ name: c.name, ms });
          slowest.sort((a, b) => b.ms - a.ms);
          if (slowest.length > 3) slowest.length = 3;
        }
      }

      // ---- 中断收尾：**先分清是谁中断的** ----
      // 预算掐断 ≠ 用户按 Esc。前者是可续跑的正常收尾（blocked → 落盘/压缩/反思 + CHECKPOINT），
      // 后者才该走 killed（消息流不完整，不压缩）。混为一谈会让「装 VM 装到 4 小时」这类
      // 任务被当成「用户中止」，白白丢掉压缩与交代。
      if (budgetAborted()) {
        // 走到这里 = 墙钟定时器在硬顶掐断了正在跑的工具（base 时刻只发 CHECK，不 abort）。
        // 与轮间检查点共用同一套归因文案，避免同一个事件在日志里出现两种长相。
        const reason = wallGuard ? ceilingReason([wallGuard]) : 'wall-clock ceiling reached';
        onComplete?.('(blocked)');
        return done('blocked', `(blocked: ${reason})`, { blockedReason: reason, blockedKind: 'total-time' });
      }
      if (exec.interrupted || abortSignal?.aborted) {
        onComplete?.('(interrupted)');
        return done('killed', INTERRUPTED_TEXT);
      }

      // ---- 无进展检测：连续相同的 工具+参数+输出 ----
      const fp = roundFingerprint(toolResults);
      if (fp === prevFp) streak++; else { streak = 1; prevFp = fp; }

      if (streak >= noProgressStop) {
        const reason = `no progress: identical tool call(s) and results ${streak} rounds in a row`;
        onComplete?.('(blocked)');
        return done('blocked', `(blocked: ${reason})`, { blockedReason: reason, blockedKind: 'no-progress' });
      }
      if (streak === noProgressWarn) {
        const note = noProgressNotice(streak, toolResults);
        messages.push({ role: 'user', content: note });
        if (!silent) engine.emit({ type: 'notice', kind: 'no-progress', text: note });
      }
    } else {
      return done('crashed', `Unexpected stop_reason: ${response.stop_reason}`);
    }

    round++;
  }
}
