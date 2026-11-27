/**
 * Query 循环 — agentLoop() 一份代码驱动主Agent和子Agent
 *
 * 主Agent 和子Agent 的区别全在 AgentLoopParams 配置中。
 */
import { AgentEngine } from './agent/agent_def.js';
import type { ProgressEvent, MergedTool } from './agent/progress.js';
import type { ChatMessage } from './llm/types.js';
import { stripLoneSurrogates } from './util/text.js';

export interface LoopResult {
  status: 'success' | 'blocked' | 'killed' | 'crashed' | 'max_rounds';
  text: string;
  blockedReason?: string;
  roundCount: number;
  /** 软预算续期次数（撞 maxRounds 后由模型自行决定继续了几次） */
  extensions?: number;
  inputTokens: number;
  outputTokens: number;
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
  /** token 预算（in+out），0 = 关闭。默认关闭。这是唯一能真正衡量成本的护栏。 */
  tokenBudget?: number;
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

function budgetNotice(round: number, granted: number, hardRounds: number, left: number): string {
  return `[BUDGET] You have used ${round} rounds (current grant: ${granted}). `
    + `Status check — decide for yourself whether continuing is still productive:\n`
    + `- If the task is finished, blocked, or you are going in circles → STOP now: reply with a final text answer and NO tool calls.\n`
    + `- If more rounds are genuinely needed → just make the next tool call.\n`
    + `Each continuation grants ${granted} more rounds; ${left} continuation(s) left, hard stop at ${hardRounds} rounds.`;
}

function noProgressNotice(streak: number, calls: Array<{ name: string }>): string {
  const names = [...new Set(calls.map(c => c.name))].join(', ');
  return `[NO PROGRESS] The last ${streak} rounds made the identical tool call(s) with identical results: ${names}.\n`
    + `Repeating this will not change the outcome. Change your approach (different tool, different arguments, `
    + `narrower scope), or stop and report what is blocking you.`;
}

/**
 * 撞时间护栏时的归因文案。**必须回答「时间去哪了」**——
 * 否则事后只能翻上百条消息反推（20261124 那次 2742s/27 轮就是这么查的）。
 *
 * 关键区分：`llmMs` 是真花钱的模型时间，`toolMs` 是纯等待。
 * 两者写在同一个 reason 里，读者一眼就能判断这次是真烧了钱还是在等 IO。
 */
function formatBudgetReason(
  kind: 'llm-time' | 'total-time',
  d: {
    llmMs: number; toolMs: number; elapsedMs: number; budgetMs: number; rounds: number;
    slowest: Array<{ name: string; ms: number }>;
  },
): string {
  // 小于 10s 保留一位小数：真实预算都是分钟级，但测试与短预算下「0s > 0s」会让人看不懂
  const s = (ms: number) => (ms < 10_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms / 1000)}s`);
  const head = kind === 'llm-time'
    ? `llm-time budget exceeded (${s(d.llmMs)} of model time > ${s(d.budgetMs)} budget)`
    : `total wall-clock budget exceeded (${s(d.elapsedMs)} elapsed > ${s(d.budgetMs)} budget)`;
  const breakdown = `${d.rounds} rounds | ${s(d.llmMs)} in model calls, ${s(d.toolMs)} waiting in tools`;
  const slow = d.slowest.length > 0
    ? ` | slowest: ${d.slowest.map(t => `${t.name} ${s(t.ms)}`).join(', ')}`
    : '';
  const hint = kind === 'llm-time'
    ? ' Model time is real spend — stop retrying the same failure and shrink the context.'
    : ' Wall time included tool waiting — run long commands with run_in_background and poll briefly.';
  return `${head} — ${breakdown}${slow}.${hint}`;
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
  let inputTokens = 0;
  let outputTokens = 0;
  let totalToolCount = 0;

  // ---- 预算与护栏 ----
  const maxExtensions = params.maxExtensions ?? 3;
  const hardRounds = params.hardRounds ?? maxRounds * (1 + maxExtensions);
  // 三道互不重叠的度量，各自拦一类问题：
  //   llmMsBudget  → 模型真在生成（花钱）       —— 工具等待不计入
  //   tokenBudget  → 真·成本（可精确计费）
  //   totalMsBudget→ 绝对墙钟（防过夜空转），到点连正在跑的工具一起掐
  const llmMsBudget = params.llmMsBudget ?? 45 * 60_000;
  const totalMsBudget = params.totalMsBudget ?? 4 * 3600_000;
  const tokenBudget = params.tokenBudget ?? 0;
  const noProgressWarn = params.noProgressWarn ?? 3;
  const noProgressStop = params.noProgressStop ?? 6;

  const startedAt = Date.now();
  let softCap = maxRounds;   // 当前这一 grant 的轮数上限
  let extensions = 0;
  let round = 0;             // 全局轮序号
  let prevFp = '';
  let streak = 0;            // 连续相同指纹的轮数
  /** 累计模型耗时（进预算） */
  let llmMs = 0;
  /** 累计工具耗时（只记账，不进预算 —— 等待不花钱） */
  let toolMs = 0;
  /** 单次 ≥60s 的工具调用，最多留最慢 3 个 */
  const slowest: Array<{ name: string; ms: number }> = [];

  // ---- 绝对天花板：到点主动中断正在跑的工具 ----
  // 只在轮间检查是不够的：最后一轮里启动的命令可以再跑满 600s，
  // 那 42s 的溢出（2742-2700）就是这么来的。用 signal 把溢出压到一次 LLM 调用内。
  const budgetCtrl = new AbortController();
  const budgetTimer = totalMsBudget > 0
    ? setTimeout(() => budgetCtrl.abort(), totalMsBudget)
    : undefined;
  // 不因这个定时器吊住进程（CLI 退出时不该等 4 小时）
  budgetTimer?.unref?.();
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
      status, text, roundCount: round + 1, extensions, inputTokens, outputTokens,
      llmMs, toolMs, slowestTools: slowest.slice(), ...extra,
    };
  };

  for (;;) {
    // ---- 用户中断：优先于所有预算/护栏判定 ----
    if (abortSignal?.aborted) {
      onComplete?.('(interrupted)');
      return done('killed', INTERRUPTED_TEXT);
    }
    // ---- 绝对上限 ----
    if (round >= hardRounds) {
      return done('max_rounds', `(round budget exhausted: ${round} rounds, ${extensions} extension(s))`, { roundCount: round });
    }
    // ---- 成本护栏 1：模型时间（真花钱的部分）----
    if (llmMsBudget > 0 && llmMs > llmMsBudget) {
      const reason = formatBudgetReason('llm-time', {
        llmMs, toolMs, elapsedMs: Date.now() - startedAt, budgetMs: llmMsBudget, rounds: round, slowest,
      });
      onComplete?.('(blocked)');
      return done('blocked', `(blocked: ${reason})`, { blockedReason: reason, roundCount: round });
    }
    // ---- 成本护栏 2：token（唯一能精确计费的度量）----
    if (tokenBudget > 0 && inputTokens + outputTokens > tokenBudget) {
      const reason = `token budget exceeded (${inputTokens + outputTokens} > ${tokenBudget} after ${round} rounds)`;
      onComplete?.('(blocked)');
      return done('blocked', `(blocked: ${reason})`, { blockedReason: reason, roundCount: round });
    }
    // ---- 成本护栏 3：绝对墙钟（含工具等待，只防过夜空转）----
    // 用 signal 而非纯时间戳：定时器可能已经在中途掐断过一个工具，
    // 此后的所有轮次都应立刻收工，而不是继续开新轮。
    if (totalMsBudget > 0 && (budgetCtrl.signal.aborted || Date.now() - startedAt > totalMsBudget)) {
      const reason = formatBudgetReason('total-time', {
        llmMs, toolMs, elapsedMs: Date.now() - startedAt, budgetMs: totalMsBudget, rounds: round, slowest,
      });
      onComplete?.('(blocked)');
      return done('blocked', `(blocked: ${reason})`, { blockedReason: reason, roundCount: round });
    }

    // ---- 软预算续期：不问模型「要不要继续」，而是把决定权交给它下一轮的行动 ----
    // 调工具 = 选择继续；只出文字（end_turn）= 选择收尾。零额外 API 调用。
    if (round >= softCap) {
      if (extensions >= maxExtensions) {
        return done('max_rounds', `(max iterations: ${round} rounds, ${extensions} extension(s) used)`, { roundCount: round });
      }
      const left = maxExtensions - extensions;
      const note = budgetNotice(round, maxRounds, hardRounds, left);
      messages.push({ role: 'user', content: note });
      if (!silent) engine.emit({ type: 'notice', kind: 'budget', text: note });
      softCap = round + maxRounds;
      extensions++;
    }

    // ---- 每轮前置检查（注入外部信号） ----
    if (preRoundCheck) {
      const signal = preRoundCheck(messages);
      if (signal) {
        if (signal.startsWith('BLOCKED:') || signal.startsWith('blocked:')) {
          const reason = signal.replace(/^BLOCKED:\s*/i, '');
          onComplete?.('(blocked)');
          return done('blocked', `(blocked: ${reason})`, { blockedReason: reason });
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

    let response: { content: Array<unknown>; stop_reason: string; usage?: { input_tokens: number; output_tokens: number } };
    try {
      const thinkStart = Date.now();
      const phase = phaseLabel?.(round, messages[messages.length - 1]?.content) ?? 'processing';
      // ★ 写快照，不起定时器。观察者（TUI/classic/日志）按自己的节奏采样 + 自己算 elapsed。
      if (!silent) { try { engine.setPhase?.('thinking', phase, round); } catch { /* 观测失败不影响执行 */ } }

      try {
        response = await engine.llm.chat(messages, params.systemPrompt || engine.systemPrompt, 384000, abortSignal);
        if (response.usage) {
          inputTokens += response.usage.input_tokens;
          outputTokens += response.usage.output_tokens;
          try { engine.addTokens?.(response.usage.input_tokens, response.usage.output_tokens); } catch { /* 观测失败不影响执行 */ }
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
        const reason = formatBudgetReason('total-time', {
          llmMs, toolMs, elapsedMs: Date.now() - startedAt, budgetMs: totalMsBudget, rounds: round, slowest,
        });
        onComplete?.('(blocked)');
        return done('blocked', `(blocked: ${reason})`, { blockedReason: reason });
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
        return done('blocked', `(blocked: ${reason})`, { blockedReason: reason });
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
