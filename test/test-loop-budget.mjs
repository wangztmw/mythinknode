// agentLoop 软预算 / 护栏回归测试
//   1. 软预算续期：撞 maxRounds 后模型「继续调工具」= 自己决定续期，不判 max_rounds
//   2. 软预算收尾：撞 maxRounds 后模型「只出文字」= 自己决定结束，判 success
//   3. 续期满：达到 maxExtensions 后仍继续 → max_rounds
//   4. 无进展提醒：连续相同 工具+参数+输出 达 noProgressWarn → 注入 [NO PROGRESS]
//   5. 无进展强停：达 noProgressStop → blocked
//   6. 输出在变（轮询等后台任务）→ 不算卡死
//   7. 墙钟 / token 护栏（token 判据是**可计费**口径，不是名义全额）
//   8. killed / blocked / crashed 既有行为不被破坏
//
// 用法: npm run build && node test/test-loop-budget.mjs
//   ⚠️ 必须先 build —— 本文件 import 的是 ../dist/，改 src 不 build 等于在测旧代码。

import { agentLoop } from '../dist/query_loop.js';
import { num } from '../dist/config.js';

let PASS = 0, FAIL = 0;
function assert(name, cond) { if (cond) { PASS++; console.log(`  ✅ ${name}`); } else { FAIL++; console.log(`  ❌ ${name}`); } }

/** 造 engine：plan(roundIndex) 决定每轮返回什么；outputs 是 工具名 → 输出函数 */
function makeEngine(plan, outputs = {}) {
  let n = 0;
  const seen = [];
  const engine = {
    systemPrompt: 'sys',
    toolContext: {},
    emit: () => {},
    mergeToolCalls: (c) => c,
    toolMap: new Map(),
    llm: {
      formatToolResult: (id, out) => ({ role: 'tool', tool_call_id: id, content: out }),
      async chat(messages) {
        seen.push(JSON.parse(JSON.stringify(messages)));
        const step = plan(n);
        n++;
        return step;
      },
    },
    get seen() { return seen; },
  };
  for (const [name, fn] of Object.entries(outputs)) {
    engine.toolMap.set(name, {
      call: async (input) => ({ data: await fn(input) }),
      getToolUseSummary: () => name,
    });
  }
  return engine;
}

const toolTurn = (name, input) => ({
  content: [{ type: 'tool_use', id: 'c' + Math.random().toString(36).slice(2, 6), name, input }],
  stop_reason: 'tool_use',
});
const textTurn = (t) => ({ content: [{ type: 'text', text: t }], stop_reason: 'end_turn' });

/** 每次运行都用全新的 messages 数组，避免跨用例污染 */
function run(engine, opts) {
  return agentLoop(engine, { messages: [{ role: 'user', content: 'go' }], silent: true, ...opts });
}

/**
 * 给 engine 的 chat 套一层记录器。
 * 用于「替换过 chat 的 engine」（如 makeSlowChatEngine）—— 它们会绕过 makeEngine 的 seen，
 * 直接用 engine.seen 会取到空数组，断言于是恒真/恒假而不自知。
 */
function spyChat(engine) {
  const requests = [];
  const orig = engine.llm.chat.bind(engine.llm);
  engine.llm.chat = async (messages, ...rest) => {
    requests.push(JSON.parse(JSON.stringify(messages)));
    return orig(messages, ...rest);
  };
  engine.requests = requests;
  return engine;
}

/** 最后一次请求体里注入了多少条以 prefix 开头的消息（= 真正注入过的次数） */
function injected(engine, prefix) {
  const last = engine.seen[engine.seen.length - 1] || [];
  return last.filter(m => typeof m.content === 'string' && m.content.startsWith(prefix));
}

console.log('\n=== 软预算续期 ===\n');

// 模型永远调工具 → 撞 maxRounds 后应被允许续期，直到续满才 max_rounds
{
  const engine = makeEngine((n) => toolTurn('Bash', { seq: n }), { Bash: (i) => `out-${i.seq}` });
  const res = await run(engine, { maxRounds: 3, maxExtensions: 2, llmMsBudget: 0, totalMsBudget: 0, noProgressStop: 99 });
  assert('续满后状态为 max_rounds', res.status === 'max_rounds');
  assert(`总轮数 = 3 * (1 + 2) = 9，实际 ${res.roundCount}`, res.roundCount === 9);
  assert(`extensions = 2，实际 ${res.extensions}`, res.extensions === 2);
  const budgetMsgs = injected(engine, '[BUDGET CHECK]');
  assert(`注入了 2 条 [BUDGET CHECK] 检查点，实际 ${budgetMsgs.length}`, budgetMsgs.length === 2);
  assert('[BUDGET CHECK] 要求模型自行判断收尾或继续',
    budgetMsgs[0].content.includes('reply with final text and NO tool calls'));
  assert('[BUDGET CHECK] 给出已用/额度/硬顶三个数',
    budgetMsgs[0].content.includes('hard ceiling 9'));
  assert('[BUDGET CHECK] 明确「真需要就花」而非一味劝停',
    budgetMsgs[0].content.includes('should spend it'));
  assert('[BUDGET CHECK] 明确防沉没成本偏误',
    budgetMsgs[0].content.includes('do not continue merely because you already started'));
  assert('[BUDGET CHECK] 第二次检查点要求说明剩余工作',
    budgetMsgs[1].content.includes('state in one line what the remaining work is'));
}

// 撞 maxRounds 后模型自己收尾 → success
{
  const engine = makeEngine((n) => n < 3 ? toolTurn('Bash', { seq: n }) : textTurn('done'), { Bash: (i) => `out-${i.seq}` });
  const res = await run(engine, { maxRounds: 3, maxExtensions: 3, llmMsBudget: 0, totalMsBudget: 0 });
  assert('模型自己收尾 → success', res.status === 'success');
  assert('收尾文本正确', res.text === 'done');
  assert(`extensions = 1（用过一次检查点），实际 ${res.extensions}`, res.extensions === 1);
}

// 不撞预算的普通任务：不应出现 [BUDGET]
{
  const engine = makeEngine((n) => n === 0 ? toolTurn('Bash', {}) : textTurn('ok'), { Bash: () => 'x' });
  const res = await run(engine, { maxRounds: 25, llmMsBudget: 0, totalMsBudget: 0 });
  assert('普通任务 success', res.status === 'success');
  assert('extensions = 0', res.extensions === 0);
  assert('普通任务无 [BUDGET] 注入', injected(engine, '[BUDGET]').length === 0);
}

console.log('\n=== 无进展护栏 ===\n');

// 完全相同的工具调用 + 相同输出 → 强停
{
  const engine = makeEngine(() => toolTurn('Bash', { cmd: 'ls' }), { Bash: () => 'same output' });
  const res = await run(engine, { maxRounds: 50, llmMsBudget: 0, totalMsBudget: 0, noProgressWarn: 3, noProgressStop: 6 });
  assert('相同调用+相同输出 → blocked', res.status === 'blocked');
  assert(`blockedReason 提到 no progress，实际: ${res.blockedReason}`, /no progress/.test(res.blockedReason || ''));
  assert(`在第 6 轮停（roundCount=${res.roundCount}）`, res.roundCount === 6);
  const warnMsgs = injected(engine, '[NO PROGRESS]');
  assert(`强停前注入过 1 条 [NO PROGRESS] 提醒，实际 ${warnMsgs.length}`, warnMsgs.length === 1);
  assert('[NO PROGRESS] 要求换策略', warnMsgs[0].content.includes('Change your approach'));
}

// 参数不同（有进展）→ 不应被判卡死
{
  const engine = makeEngine((n) => n < 10 ? toolTurn('Bash', { seq: n }) : textTurn('done'), { Bash: (i) => `out-${i.seq}` });
  const res = await run(engine, { maxRounds: 50, llmMsBudget: 0, totalMsBudget: 0, noProgressStop: 6 });
  assert('参数每轮都变 → 不误判卡死', res.status === 'success');
}

// 轮询场景：参数相同但输出在变 → 不应被判卡死
{
  let k = 0;
  const engine = makeEngine((n) => n < 10 ? toolTurn('Agent', { action: 'wait_any' }) : textTurn('done'), { Agent: () => `running... ${k++}` });
  const res = await run(engine, { maxRounds: 50, llmMsBudget: 0, totalMsBudget: 0, noProgressWarn: 3, noProgressStop: 6 });
  assert('轮询（参数同/输出变）不误判卡死', res.status === 'success');
}

console.log('\n=== 成本护栏：区分「等待」与「思考」 ===\n');

/** 造一个「chat 很慢」的 engine —— 模拟模型自己在烧时间 */
function makeSlowChatEngine(delayMs, rounds = 100) {
  const engine = makeEngine(() => toolTurn('Bash', { seq: Math.random() }), { Bash: () => 'x' });
  engine.llm.chat = async () => {
    await new Promise(r => setTimeout(r, delayMs));
    return toolTurn('Bash', { seq: Math.random() });
  };
  return engine;
}

// ★ 本次改动的核心价值：工具慢、模型快 → 不许拦
// 真实场景是「装 VM / 下载镜像 / 编译」：墙钟烧了 40 分钟，模型只说了几句话。
{
  const engine = makeEngine(() => toolTurn('Slow', {}), { Slow: () => 'x' });
  engine.toolMap.set('Slow', {
    call: async () => { await new Promise(r => setTimeout(r, 60)); return { data: 'x' }; },
    getToolUseSummary: () => 'Slow',
  });
  const res = await run(engine, { maxRounds: 8, llmMsBudget: 50, totalMsBudget: 10_000, noProgressStop: 99 });
  assert(`慢工具 + 快模型 → 不 blocked（实际 ${res.status}）`, res.status !== 'blocked');
  assert(`慢工具不消耗模型时间，llmMs=${res.llmMs}`, (res.llmMs ?? -1) < 50);
  assert(`工具耗时照常记账，toolMs=${res.toolMs}`, (res.toolMs ?? 0) >= 400);
}

// 模型自己在烧时间 → 拦
{
  const engine = makeSlowChatEngine(60);
  // ★ maxLlmMsExtensions: 0 显式钉住「不续期」——默认 1 会让它续到 2×base 才停，
  //   那样这条断言就测不到「撞线即拦」这个旧行为。续期行为由专门的用例覆盖。
  const res = await run(engine, { maxRounds: 100, llmMsBudget: 100, totalMsBudget: 0, noProgressStop: 99, maxLlmMsExtensions: 0 });
  assert('模型时间超预算 → blocked', res.status === 'blocked');
  assert(`blockedReason 提到 llm-time，实际: ${res.blockedReason}`, /llm-time .*> ceiling/.test(res.blockedReason || ''));
}

// 绝对墙钟天花板 → 拦（含工具等待）
{
  const engine = makeEngine(() => toolTurn('Slow', {}), { Slow: () => 'x' });
  engine.toolMap.set('Slow', {
    call: async () => { await new Promise(r => setTimeout(r, 60)); return { data: 'x' }; },
    getToolUseSummary: () => 'Slow',
  });
  const res = await run(engine, { maxRounds: 100, llmMsBudget: 0, totalMsBudget: 150, noProgressStop: 99, maxTotalMsExtensions: 0 });
  assert('绝对墙钟到期 → blocked', res.status === 'blocked');
  assert(`blockedReason 提到 total-time，实际: ${res.blockedReason}`, /total-time .*> ceiling/.test(res.blockedReason || ''));
}

// blockedReason 必须能回答「时间去哪了」
{
  const engine = makeSlowChatEngine(60);
  const res = await run(engine, { maxRounds: 100, llmMsBudget: 100, totalMsBudget: 0, noProgressStop: 99, maxLlmMsExtensions: 0 });
  const r = res.blockedReason || '';
  assert(`reason 含时间构成「模型 vs 工具」，实际: ${r}`, /in model calls/.test(r) && /waiting in tools/.test(r));
  assert(`reason 含维度名与轮数，实际: ${r}`, /llm-time/.test(r) && /\d+ rounds/.test(r));
  assert(`reason 含最慢工具（撞线归因）`, /slowest:/.test(r));
}

// 天花板到点必须真的掐断正在跑的工具（而不是等它跑完再记账）
{
  const engine = makeEngine(() => toolTurn('Hang', {}), { Hang: () => 'x' });
  engine.toolMap.set('Hang', {
    call: async () => { await new Promise(r => setTimeout(r, 3000)); return { data: 'x' }; },
    getToolUseSummary: () => 'Hang',
  });
  const t0 = Date.now();
  const res = await run(engine, { maxRounds: 100, llmMsBudget: 0, totalMsBudget: 100, noProgressStop: 99 });
  const dt = Date.now() - t0;
  assert(`预算中断生效，${dt}ms 返回而非等满 3000ms`, dt < 1000);
  assert(`预算中断判 blocked 而非 killed，实际 ${res.status}`, res.status === 'blocked');
}

// token 预算
{
  // ★ maxTokenExtensions: 0 是刻意钉住「旧行为」：默认值 1 会让本用例变成第 6 轮才 blocked，
  //   而断言只查 status + /token/ —— 那样即使行为被续期改掉了也照样绿（假绿）。
  //   续期行为由下面单独一条断言钉住，两条各自只证明一件事。
  const engine = makeEngine(() => ({
    content: [{ type: 'tool_use', id: 'c1', name: 'Bash', input: { seq: Math.random() } }],
    stop_reason: 'tool_use',
    usage: { input_tokens: 100, output_tokens: 100 },
  }), { Bash: () => 'x' });
  const res = await run(engine, { maxRounds: 100, llmMsBudget: 0, totalMsBudget: 0, tokenBudget: 500, noProgressStop: 99, maxTokenExtensions: 0 });
  assert('token 超预算 → blocked', res.status === 'blocked');
  assert(`blockedReason 提到 token，实际: ${res.blockedReason}`, /token/.test(res.blockedReason || ''));
  assert(`无续期时第 3 轮撞线，实际 roundCount=${res.roundCount}`, res.roundCount === 3);
  assert(`blockedKind 应为 token，实际 ${res.blockedKind}`, res.blockedKind === 'token');
}

// 可计费口径：缓存命中部分按折扣计 —— 这组断言是**唯一能区分新旧实现**的地方
//   单轮 usage：input 1000 / cached 900 / output 100
//   新口径 billable = 100 + (1000-900) + 900×0.1 = 290
//   旧口径（全额计 input）= 1100
//   注意：用 end_turn 让循环只跑一轮，才能拿到「单轮」的精确值（多轮会累加）。
{
  const engine = makeEngine(() => ({
    content: [{ type: 'text', text: 'done' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 1000, output_tokens: 100, cached_input_tokens: 900 },
  }), {});
  const res = await run(engine, {
    maxRounds: 5, llmMsBudget: 0, totalMsBudget: 0,
    tokenBudget: 1e9, noProgressStop: 99, maxTokenExtensions: 0,
  });
  assert(`单轮 billable 应为 290（旧口径是 1100），实际 ${res.billableTokens}`, res.billableTokens === 290);
  assert(`inputTokens 仍是名义全额 1000（展示口径不变），实际 ${res.inputTokens}`, res.inputTokens === 1000);
  assert(`cached 记录命中量 900，实际 ${res.cachedInputTokens}`, res.cachedInputTokens === 900);
}

// 同组数据 + 收紧预算：新口径第 3 轮才撞，旧口径第 2 轮就撞 → 用轮数区分新旧
{
  const engine = makeEngine(() => ({
    content: [{ type: 'tool_use', id: 'c1', name: 'Bash', input: { seq: Math.random() } }],
    stop_reason: 'tool_use',
    usage: { input_tokens: 1000, output_tokens: 100, cached_input_tokens: 900 },
  }), { Bash: () => 'x' });
  const res = await run(engine, {
    maxRounds: 100, llmMsBudget: 0, totalMsBudget: 0,
    tokenBudget: 350, noProgressStop: 99, maxTokenExtensions: 0,
  });
  assert('可计费口径下仍会撞线 → blocked', res.status === 'blocked');
  // roundCount 是「已完成的轮数」（守卫传 round，不是 round+1）：
  //   新口径累计 290/轮 → 完成 2 轮后才超 350；旧口径 1100/轮 → 完成 1 轮就超。
  //   所以轮数本身就是新旧实现的分界，比只断言 status 更有判别力。
  assert(`新口径完成 2 轮才撞线（旧口径是 1 轮），实际 roundCount=${res.roundCount}`, res.roundCount === 2);
  assert('blockedReason 含 billable', /billable/.test(res.blockedReason || ''));
  assert('blockedReason 含 nominal（可归因）', /nominal/.test(res.blockedReason || ''));
  assert('blockedReason 含 cache hit', /cache hit/.test(res.blockedReason || ''));
  assert('blockedReason 含 ratio（折算系数可见）', /ratio/.test(res.blockedReason || ''));
}

// 缓存占比越高，能跑的轮数越多（证明折算真的在起作用，而不是偶然）
{
  const mk = (cached) => makeEngine(() => ({
    content: [{ type: 'tool_use', id: 'c1', name: 'Bash', input: { seq: Math.random() } }],
    stop_reason: 'tool_use',
    usage: { input_tokens: 1000, output_tokens: 100, cached_input_tokens: cached },
  }), { Bash: () => 'x' });
  const opts = { maxRounds: 100, llmMsBudget: 0, totalMsBudget: 0, tokenBudget: 350, noProgressStop: 99, maxTokenExtensions: 0 };
  const noCache = await run(mk(0), opts);
  const allCache = await run(mk(1000), opts);
  assert(`无缓存 ${noCache.roundCount} 轮 vs 全缓存 ${allCache.roundCount} 轮 —— 后者必须能跑更久`,
    allCache.roundCount > noCache.roundCount);
}

// token 续期：默认给 1 次。撞线后额度翻倍，跑满才 blocked。
{
  const engine = makeEngine(() => ({
    content: [{ type: 'tool_use', id: 'c1', name: 'Bash', input: { seq: Math.random() } }],
    stop_reason: 'tool_use',
    usage: { input_tokens: 100, output_tokens: 100 },
  }), { Bash: () => 'x' });
  const res = await run(engine, { maxRounds: 100, llmMsBudget: 0, totalMsBudget: 0, tokenBudget: 500, noProgressStop: 99 });
  // cap 语义是「达到即停」（>=），100/轮 → 3 轮 300、4 轮 400、5 轮 500 撞 500 的 cap → 第 5 轮
  assert(`默认续期 1 次 → 第 5 轮才 blocked，实际 roundCount=${res.roundCount}`, res.roundCount === 5);
  assert(`tokenExtensions 应为 1，实际 ${res.tokenExtensions}`, res.tokenExtensions === 1);
}

// 脏数据：cached > input 不能算出负的 billable
{
  const engine = makeEngine(() => ({
    content: [{ type: 'tool_use', id: 'c1', name: 'Bash', input: { seq: Math.random() } }],
    stop_reason: 'tool_use',
    usage: { input_tokens: 100, output_tokens: 50, cached_input_tokens: 999 },
  }), { Bash: () => 'x' });
  const res = await run(engine, { maxRounds: 2, llmMsBudget: 0, totalMsBudget: 0, tokenBudget: 1e9, noProgressStop: 99 });
  assert(`cached>input 时 billable 不为负，实际 ${res.billableTokens}`, (res.billableTokens ?? 0) >= 0);
}

// 回滚开关：tokenCacheRatio=1 → 退化为全额计（改前行为）
{
  const engine = makeEngine(() => ({
    content: [{ type: 'tool_use', id: 'c1', name: 'Bash', input: { seq: Math.random() } }],
    stop_reason: 'tool_use',
    usage: { input_tokens: 1000, output_tokens: 100, cached_input_tokens: 900 },
  }), { Bash: () => 'x' });
  const res = await run(engine, {
    maxRounds: 100, llmMsBudget: 0, totalMsBudget: 0,
    tokenBudget: 400, noProgressStop: 99, maxTokenExtensions: 0, tokenCacheRatio: 1,
  });
  assert('tokenCacheRatio=1 时退化为改前行为（会 blocked）', res.status === 'blocked');
}

// 配置解析：非法值必须回退，而不是变成 NaN
//   NaN 流进 `billable > cap` 会让护栏**恒为 false 且不报错** —— 比崩溃更坏：
//   用户以为预算在管着，其实早就静默失效了。
{
  assert('num("0.1x") 非法 → undefined（走 ?? 兜底）', num('0.1x') === undefined);
  assert('num("3m") 非法 → undefined', num('3m') === undefined);
  assert('num("0") → 0（不能被当假值吞掉）', num('0') === 0);
  assert('num(0) → 0', num(0) === 0);
  assert('num("0.02") → 0.02', num('0.02') === 0.02);
  assert('num(undefined) → 默认值', num(undefined, 7) === 7);
  assert('num("") → 默认值（空串不是 0）', num('', 7) === 7);
}

console.log('\n=== 四道预算统一为「检查点 + 硬顶」 ===\n');

// 核心行为：模型时间撞 base 之后**不再立刻 blocked**，而是收到 CHECK 并继续干。
// 这条正是本次改动的目的 —— 改前 llmMsBudget 是纯硬墙，模型连一句「为什么停」都收不到。
{
  // 注意：makeSlowChatEngine 会替换掉 llm.chat，从而绕过 makeEngine 的 seen 记录，
  // 所以这里自己包一层把请求体记下来（否则断言取到空数组，测试会假绿）。
  const engine = spyChat(makeSlowChatEngine(60));
  const res = await run(engine, {
    maxRounds: 100, llmMsBudget: 100, totalMsBudget: 0, noProgressStop: 99,
    maxLlmMsExtensions: 1,
  });
  assert('模型时间撞 base 后先询问，而不是立刻 blocked', res.status === 'blocked');
  assert(`续期到硬顶才停（2×base），实际 llmMs=${res.llmMs}`, (res.llmMs ?? 0) >= 200);
  const checks = engine.requests.filter(req => req.some(m =>
    typeof m.content === 'string' && m.content.startsWith('[BUDGET CHECK]')));
  assert(`模型收到过 [BUDGET CHECK] 才继续，实际 ${checks.length}`, checks.length >= 1);
  assert('CHECK 里点明是模型时间维度',
    checks[0].some(m => typeof m.content === 'string' && m.content.includes('model time')));
}

// 墙钟：base 时刻只提醒不断工具（改前 setTimeout 直接按 base abort，检查点形同虚设）
{
  // 每轮工具 20ms、轮数上限抬到碰不到的位置 —— 这样唯一能停下来的只有墙钟维度，
  // 否则轮数硬顶会先撞（第一版就是这么写成假绿的：它其实在测轮数）。
  let n = 0;
  const engine = makeEngine(() => toolTurn('Bash', {}), {
    Bash: async () => { n++; await new Promise(r => setTimeout(r, 20)); return `v${n}`; },
  });
  const res = await run(engine, {
    maxRounds: 100_000, maxExtensions: 0, llmMsBudget: 0, totalMsBudget: 400,
    noProgressStop: 99, maxTotalMsExtensions: 1,
  });
  const checks = engine.seen.flat().filter(m =>
    typeof m.content === 'string' && m.content.startsWith('[BUDGET CHECK]'));
  assert(`墙钟 base(400ms) 时刻发了 CHECK 而不是直接掐断，实际 ${checks.length} 条`, checks.length >= 1);
  assert(`CHECK 点明 wall clock 维度`, checks.some(m => m.content.includes('wall clock')));
  assert(`墙钟硬顶(800ms)才停，实际跑了 ${res.roundCount} 轮 / ${res.status}`, res.status === 'blocked');
  assert(`blockedKind 为 total-time，实际 ${res.blockedKind}`, res.blockedKind === 'total-time');
  assert(`确实续了期，budgetExtensions=${res.budgetExtensions}`, (res.budgetExtensions ?? 0) >= 1);
}

// 硬顶不问模型：maxLlmMsExtensions=0 时撞线即停，且不给模型开口的机会
{
  const engine = spyChat(makeSlowChatEngine(60));
  const res = await run(engine, {
    maxRounds: 100, llmMsBudget: 100, totalMsBudget: 0, noProgressStop: 99, maxLlmMsExtensions: 0,
  });
  assert('maxLlmMsExtensions=0 → 撞 base 即 blocked', res.status === 'blocked');
  const checks = engine.requests.filter(req => req.some(m =>
    typeof m.content === 'string' && m.content.startsWith('[BUDGET CHECK]')));
  assert(`硬顶路径不注入 CHECK（防止模型自我续命），实际 ${checks.length} 条`, checks.length === 0);
  assert(`blockedKind 为 llm-time，实际 ${res.blockedKind}`, res.blockedKind === 'llm-time');
}

// 多维度同时撞线 → 合并成一条提示，而不是刷屏
{
  const engine = spyChat(makeSlowChatEngine(60));
  const res = await run(engine, {
    maxRounds: 3, maxExtensions: 0, llmMsBudget: 100, totalMsBudget: 0, noProgressStop: 99,
    maxLlmMsExtensions: 1,
  });
  assert('轮数硬顶优先（maxExtensions=0 时 3 轮即停）', res.status === 'max_rounds' || res.status === 'blocked');
  // 同一轮请求里若同时撞两个维度，只应出现一条 CHECK（合并），不刷屏
  const counts = engine.requests.map(req => req.filter(m =>
    typeof m.content === 'string' && m.content.startsWith('[BUDGET CHECK]')).length);
  assert(`多条 CHECK 只在跨轮时累加（每次最多新增 1 条），实际 ${JSON.stringify(counts)}`,
    counts.every((n, i) => i === 0 || n - counts[i - 1] <= 1));
}

// 70% 预警只发一次，且不改额度、不要求表态
{
  const engine = makeEngine((n) => toolTurn('Bash', { seq: n }), { Bash: (i) => `o${i.seq}` });
  const res = await run(engine, {
    maxRounds: 10, maxExtensions: 0, llmMsBudget: 0, totalMsBudget: 0, noProgressStop: 99,
  });
  const msgs = engine.seen[engine.seen.length - 1] || [];
  const heads = msgs.filter(m => typeof m.content === 'string' && m.content.startsWith('[BUDGET HEADS-UP]'));
  assert(`70% 预警只发一次（约第 7 轮），实际 ${heads.length} 条`, heads.length === 1);
  assert('预警明确「无需行动」', heads[0].content.includes('No action required yet'));
  assert(`预警不消耗续期次数，extensions=${res.extensions}`, res.extensions === 0);
}

// 反向验证：把 base 调大必须真能多跑（证明 base 真的在起作用）
{
  const mk = () => makeEngine((n) => toolTurn('Bash', { seq: n }), { Bash: (i) => `o${i.seq}` });
  const e1 = mk(), e2 = mk();
  const small = await run(e1, { maxRounds: 5, maxExtensions: 0, llmMsBudget: 0, totalMsBudget: 0, noProgressStop: 99 });
  const big = await run(e2, { maxRounds: 20, maxExtensions: 0, llmMsBudget: 0, totalMsBudget: 0, noProgressStop: 99 });
  assert(`base 5 轮跑 ${small.roundCount}，base 20 轮跑 ${big.roundCount} —— 后者必须更长`,
    big.roundCount > small.roundCount);
}

console.log('\n=== 既有信号不被破坏 ===\n');
{
  const engine = makeEngine(() => toolTurn('Bash', {}), { Bash: () => 'x' });
  const res = await run(engine, { maxRounds: 10, llmMsBudget: 0, totalMsBudget: 0, preRoundCheck: () => 'BLOCKED: user denied' });
  assert('BLOCKED 信号仍生效', res.status === 'blocked');
  assert('blockedReason 正确', res.blockedReason === 'user denied');
}
{
  const engine = makeEngine(() => toolTurn('Bash', {}), { Bash: () => 'x' });
  const res = await run(engine, { maxRounds: 10, llmMsBudget: 0, totalMsBudget: 0, preRoundCheck: () => '(killed)' });
  assert('killed 信号仍生效', res.status === 'killed');
}
{
  const engine = makeEngine(() => { throw new Error('boom'); });
  const res = await run(engine, { maxRounds: 10, llmMsBudget: 0, totalMsBudget: 0 });
  assert('LLM 报错 → crashed', res.status === 'crashed');
  assert('crashed 文本保留 LLM call failed 前缀', res.text.startsWith('LLM call failed:'));
}

console.log('\n=== blockedKind 结构化分流 ===\n');

// 每一种撞线原因都必须有自己的 blockedKind —— 改前只有二值判断（max_rounds ? 轮数 : 时间/成本），
// 于是 token / 模型时间 / 绝对墙钟 / 无进展 / 外部阻塞五种原因被塞进同一句话。
// 断言方式：造出每种场景，检查 blockedKind 精确等于预期值（等于错的值也算失败）。
{
  const cases = [];

  // token
  {
    const engine = makeEngine(() => ({
      content: [{ type: 'tool_use', id: 'c1', name: 'Bash', input: { seq: Math.random() } }],
      stop_reason: 'tool_use', usage: { input_tokens: 1000, output_tokens: 100 },
    }), { Bash: () => 'x' });
    const res = await run(engine, {
      maxRounds: 100, llmMsBudget: 0, totalMsBudget: 0, tokenBudget: 500,
      noProgressStop: 99, maxTokenExtensions: 0,
    });
    cases.push(['token', res.blockedKind]);
  }

  // llm-time：模型耗时超预算（makeEngine 是瞬时的，所以预算设成 -1 强制触发；
  // 但 llmMsBudget > 0 才判，故用极小正数）
  {
    const engine = makeEngine(() => toolTurn('Bash', {}), { Bash: () => 'x' });
    const res = await run(engine, {
      maxRounds: 20, llmMsBudget: 0.0001, totalMsBudget: 0, noProgressStop: 99,
    });
    cases.push(['llm-time', res.blockedKind]);
  }

  // total-time：预置一个已 abort 的 signal → 走总时长分支
  {
    const engine = makeEngine(() => toolTurn('Bash', {}), { Bash: () => 'x' });
    const res = await run(engine, {
      maxRounds: 20, llmMsBudget: 0, totalMsBudget: 1, noProgressStop: 99,
    });
    cases.push(['total-time', res.blockedKind]);
  }

  // no-progress：连续相同工具+参数+相同输出
  {
    const engine = makeEngine(() => toolTurn('Bash', { same: 1 }), { Bash: () => 'same-out' });
    const res = await run(engine, {
      maxRounds: 30, llmMsBudget: 0, totalMsBudget: 0, noProgressStop: 3, noProgressWarn: 2,
      maxExtensions: 5, maxTokenExtensions: 0, tokenBudget: 0,
    });
    cases.push(['no-progress', res.blockedKind]);
  }

  // max-rounds：轮数续期满
  {
    const engine = makeEngine(() => toolTurn('Bash', { seq: Math.random() }), { Bash: () => 'x' });
    const res = await run(engine, {
      maxRounds: 2, maxExtensions: 0, llmMsBudget: 0, totalMsBudget: 0, noProgressStop: 99,
    });
    cases.push(['max-rounds', res.blockedKind]);
  }

  // external：preRoundCheck 返回 BLOCKED:
  {
    const engine = makeEngine(() => toolTurn('Bash', {}), { Bash: () => 'x' });
    const res = await run(engine, {
      maxRounds: 10, llmMsBudget: 0, totalMsBudget: 0, preRoundCheck: () => 'BLOCKED: user denied',
    });
    cases.push(['external', res.blockedKind]);
  }

  for (const [expect, actual] of cases) {
    assert(`blockedKind=${expect}，实际 ${actual}`, actual === expect);
  }

  // 六种原因必须互不相同 —— 如果某两个撞线场景拿到同一个 kind，
  // 说明有一个分支没接线（改前正是全部落到 '时间/成本'）
  const kinds = new Set(cases.map(([, a]) => a));
  assert(`6 种撞线原因产生了 ${kinds.size} 种 blockedKind（应互不相同）`, kinds.size >= 5 && !kinds.has(undefined));
}

console.log('\n=== 配置校验（H2：非法值不得让护栏静默消失）===\n');

// num() 是 budgetConfig() 的底座。它存在的全部理由：
//   Number('0.1x') === NaN → billable = NaN → `NaN > cap` 恒 false → 护栏永久失效且无提示。
// 所以这里断言的重点不是「能解析数字」，而是「非法输入必须回退，绝不返回 NaN」。
{
  const { num } = await import('../dist/config.js');

  assert('num("0.1x") 非法 → undefined（不返回 NaN）', num('0.1x') === undefined);
  assert('num("3m") 非法 → undefined', num('3m') === undefined);
  assert('num(NaN) → undefined', num(NaN) === undefined);
  assert('num(Infinity) → undefined', num(Infinity) === undefined);
  assert('num(-1) 负数 → undefined', num(-1) === undefined);
  assert('num(null) → undefined', num(null) === undefined);
  assert('num(undefined) → undefined', num(undefined) === undefined);
  assert('num("") 空串 → undefined', num('') === undefined);

  // 合法值必须原样通过 —— 特别是 0（合法的「关闭护栏」）
  assert('num(0) === 0（0 是合法的关闭开关，不能被吞）', num(0) === 0);
  assert('num("0") === 0', num('0') === 0);
  assert('num(0.1) === 0.1', num(0.1) === 0.1);
  assert('num("2.5") === 2.5', num('2.5') === 2.5);

  // 带默认值时：非法 → 默认值
  assert('num("0.1x", 0.1) 回退默认 0.1', num('0.1x', 0.1) === 0.1);
  assert('num(undefined, 0.1) 回退默认 0.1', num(undefined, 0.1) === 0.1);
  assert('num(0, 0.1) 仍是 0（不被默认值覆盖）', num(0, 0.1) === 0);

  // 关键反例：如果 num 返回 NaN，`NaN > cap` 恒 false，护栏会永久失效
  assert('任何非法输入都不得产出 NaN（护栏静默失效的根因）',
    ['0.1x', '3m', NaN, Infinity, -1, null, undefined, ''].every(v => !Number.isNaN(num(v))));

  // 空字符串：`Number('')` 是 **0**（不是 NaN）—— 这是最阴的一个。
  // 如果裸用 Number()，`MYTHINKNODE_TOKEN_CACHE_RATIO=`（.env 写错一行）会让折算系数变 0，
  // 于是命中缓存全部免费、护栏被悄悄削弱到几乎不拦，且没有任何提示。
  assert('num("") 不得被当成 0（空串 = 没设）', num('') === undefined);
  assert('num("", 0.1) 回退默认 0.1（不是 0）', num('', 0.1) === 0.1);
  assert('num("  ") 同样 = 没设（空白先 trim，不是 0）', num('  ') === undefined);
  assert('num(" 0.2 ") 能正常解析（trim 后有效）', num(' 0.2 ') === 0.2);
}

console.log('\n=== 配置优先级（H1：env > config.json）===\n');

// 改前的坑：直接用 `ConfigStore._loadFile()` 读 tokenBudget —— 它只读文件、
// 完全不看 process.env，于是「设个环境变量临时放宽 / 一键回滚」是空头支票。
// budgetConfig() 必须让 env 真的覆盖文件。
{
  const { ConfigStore } = await import('../dist/config.js');
  const saved = {
    b: process.env.MYTHINKNODE_TOKEN_BUDGET,
    r: process.env.MYTHINKNODE_TOKEN_CACHE_RATIO,
  };
  try {
    process.env.MYTHINKNODE_TOKEN_BUDGET = '12345';
    process.env.MYTHINKNODE_TOKEN_CACHE_RATIO = '0.5';
    const cfg = ConfigStore.budgetConfig();
    assert(`env 生效：tokenBudget=12345，实际 ${cfg.tokenBudget}`, cfg.tokenBudget === 12345);
    assert(`env 生效：tokenCacheRatio=0.5，实际 ${cfg.tokenCacheRatio}`, cfg.tokenCacheRatio === 0.5);

    // 非法 env 值 → 回退（undefined），而不是把 NaN 传下去
    process.env.MYTHINKNODE_TOKEN_BUDGET = '3m';
    process.env.MYTHINKNODE_TOKEN_CACHE_RATIO = '0.1x';
    const bad = ConfigStore.budgetConfig();
    assert(`非法 env tokenBudget 不得是 NaN，实际 ${bad.tokenBudget}`, !Number.isNaN(bad.tokenBudget));
    assert(`非法 env tokenCacheRatio 不得是 NaN，实际 ${bad.tokenCacheRatio}`, !Number.isNaN(bad.tokenCacheRatio));

    // 0 必须被尊重（关护栏），不能被 `||` 吞成默认值
    process.env.MYTHINKNODE_TOKEN_BUDGET = '0';
    const zero = ConfigStore.budgetConfig();
    assert(`env=0 必须原样保留（关护栏），实际 ${zero.tokenBudget}`, zero.tokenBudget === 0);

    // unset → undefined（交给调用方 `?? 3_000_000` 兜底）
    delete process.env.MYTHINKNODE_TOKEN_BUDGET;
    delete process.env.MYTHINKNODE_TOKEN_CACHE_RATIO;
    const none = ConfigStore.budgetConfig();
    assert('unset 时 tokenBudget 为 undefined（由调用方兜底）', none.tokenBudget === undefined);
    assert('budgetConfig() 不抛错也不退出进程（不 new ConfigStore）', true);
  } finally {
    if (saved.b === undefined) delete process.env.MYTHINKNODE_TOKEN_BUDGET;
    else process.env.MYTHINKNODE_TOKEN_BUDGET = saved.b;
    if (saved.r === undefined) delete process.env.MYTHINKNODE_TOKEN_CACHE_RATIO;
    else process.env.MYTHINKNODE_TOKEN_CACHE_RATIO = saved.r;
  }
}

console.log(`\n=== 结果: ${PASS} 通过, ${FAIL} 失败 ===\n`);
process.exit(FAIL > 0 ? 1 : 0);
