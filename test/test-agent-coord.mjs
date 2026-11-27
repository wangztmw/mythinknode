// 子 Agent 协调层回归测试（B1 / B2 / B3 / B4 + F1–F6）
//
// 覆盖 Plan/20261126-1424-agent-coord-bugs/ 的 19 条断言，核心是三条**反例**：
//   T3  consumed 过的历史成员不能被 wait_any 再报一次（B2 的原始 bug）
//   T15 运行中 check 不能把 consumed 置 true（否则结果被永久吞掉）
//   T19 direct 对 blocked 成员必须生效（SU-B_AGENT_PROMPT 承诺过的路径）
// 只测正例的话，一个"永远返回最新成员"的错误实现也能全绿。
//
// 用法: npm run build && node test/test-agent-coord.mjs

import { AgentTool } from '../dist/tools/agent/AgentTool/AgentTool.js';
import { AgentEngine, SUB_MAX_ROUNDS } from '../dist/agent/agent_def.js';
import { agentLoop } from '../dist/query_loop.js';

let PASS = 0, FAIL = 0;
function assert(name, cond, extra) {
  if (cond) { PASS++; console.log(`  ✅ ${name}`); }
  else { FAIL++; console.log(`  ❌ ${name}${extra !== undefined ? ` — ${extra}` : ''}`); }
}

/**
 * 造一个"半真"的 engine：
 *   - 成员表相关方法（createAgentMember / completeMember / team）走**真实原型**，
 *     因为被测逻辑之一就住在 completeMember 里（consumed 重置）。stub 复制一份会假绿。
 *   - LLM 与工具是假的，由 plan 驱动。
 */
function makeEngine(plan, tools = {}) {
  const engine = Object.create(AgentEngine.prototype);
  engine.team = new Map();
  engine.state = { phase: 'idle', label: '', tokens: { input: 0, output: 0 } };
  engine.systemPrompt = 'sys';
  engine.toolContext = {};
  engine.onNotify = undefined;
  engine.setPhase = () => {};
  engine.setExecuting = () => {};
  engine.emit = () => {};
  engine.mergeToolCalls = (c) => c;
  engine.setPhase = () => {};
  engine.toolMap = new Map();
  let n = 0;
  const seen = [];
  engine.seen = seen;
  engine.llm = {
    formatToolResult: (id, out) => ({ role: 'tool', tool_call_id: id, content: out }),
    async chat(messages) {
      // 记下每轮请求体：工具结果只在这里能看到（LoopResult.text 只有最终文本）
      seen.push(JSON.parse(JSON.stringify(messages)));
      // 模拟模型耗时，否则 llmMs 恒为 0，测不出 B4 的「在算 / 在等」区分
      await new Promise(r => setTimeout(r, 20));
      const step = plan(n);
      n++;
      return step;
    },
  };
  for (const [name, fn] of Object.entries(tools)) {
    engine.toolMap.set(name, {
      call: async (input) => ({ data: await fn(input) }),
      getToolUseSummary: () => name,
    });
  }
  return engine;
}

const usage = { input_tokens: 100, output_tokens: 20 };
const toolTurn = (name, input) => ({
  content: [{ type: 'tool_use', id: 'c' + Math.random().toString(36).slice(2, 6), name, input }],
  stop_reason: 'tool_use', usage,
});
const textTurn = (t) => ({ content: [{ type: 'text', text: t }], stop_reason: 'end_turn', usage });
/** 永不返回：用来把成员钉在 running 状态 */
const neverTurn = () => new Promise(() => {});

const ctx = (engine) => ({ engine });
const call = (engine, input) => AgentTool.call(input, ctx(engine));

/** 轮询等待条件成立 */
async function waitFor(fn, ms = 5000, step = 25) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (fn()) return true; await new Promise(r => setTimeout(r, step)); }
  return false;
}

/** 造一个已完成成员 */
function completedMember(engine, subject = 'done', output = 'report') {
  const m = engine.createAgentMember(subject);
  engine.completeMember(m.id, output);
  return m;
}

console.log('\n=== B3 · spawn 后状态为 running ===\n');
{
  // plan 永不返回 → 成员稳定停在 running，可安全断言
  const engine = makeEngine(neverTurn);
  const r = await call(engine, { action: 'spawn', description: 'stuck', prompt: 'go', background: true });
  const m = [...engine.team.values()][0];
  assert('spawn 后 member.status === running', m?.status === 'running', `实际 ${m?.status}`);
  assert('spawn 返回体带 agent id', r.data.includes(m.id), r.data);
  assert('member.maxRounds 已写入', m.maxRounds === SUB_MAX_ROUNDS, String(m.maxRounds));
  assert('新成员 consumed === false', m.consumed === false, String(m.consumed));
}

{
  const engine = makeEngine(neverTurn);
  await call(engine, { action: 'spawn', description: 'p', prompt: 'go', background: true });
  const m = [...engine.team.values()][0];
  const r = await call(engine, { action: 'check', taskId: m.id });
  // roundCount 由 onRound 在进入第 1 轮时置 1，所以是 1/10，不是 0/10
  assert('running 成员 check 显示 round x/10', new RegExp(`round \\d+/${SUB_MAX_ROUNDS}`).test(r.data), r.data);
  assert('running 成员 check 有 Live progress', r.data.includes('Live progress'), r.data);
  assert('running 成员 check 不拼 output 段', !r.data.includes('\nOutput:'), r.data);
}

console.log('\n=== B2 · wait_any 只报未读过的新结果 ===\n');
{
  // 核心反例 T3：历史成员已 consumed → 即使 200ms 窗口也不该被返回
  const engine = makeEngine(neverTurn);
  const old = completedMember(engine, 'old task');
  old.consumed = true;
  const t0 = Date.now();
  const r = await call(engine, { action: 'wait_any', timeout_ms: 200 });
  const ms = Date.now() - t0;
  assert('已读过的历史成员不被 wait_any 返回', !r.data.includes(old.id), r.data);
  assert('确实等了（不是秒返回）', ms >= 250, `${ms}ms`);
  assert('超时文案含 wait window', r.data.includes('wait window 0s') || /wait window \d+s/.test(r.data), r.data);
}

{
  // 反例 T4：pending 成员不是结果
  const engine = makeEngine(neverTurn);
  const m = engine.createAgentMember('still pending');
  const t0 = Date.now();
  const r = await call(engine, { action: 'wait_any', timeout_ms: 200 });
  assert('pending 成员不被当作结果返回', !r.data.includes('new result'), r.data);
  assert('pending 成员计入 still running', r.data.includes(m.id), r.data);
  assert('等待窗口生效', Date.now() - t0 >= 250);
}

{
  // 正例 T5
  const engine = makeEngine(neverTurn);
  const fresh = completedMember(engine, 'fresh task', 'the report body');
  const r = await call(engine, { action: 'wait_any', timeout_ms: 5000 });
  assert('新完成成员被返回', r.data.includes(fresh.id), r.data);
  assert('返回文本含 new result', r.data.includes('new result'), r.data);
  assert('返回后 consumed === true', fresh.consumed === true, String(fresh.consumed));
}

{
  // 正例 T6：连续两次不重复报同一个
  const engine = makeEngine(neverTurn);
  const a = completedMember(engine, 'first');
  const r1 = await call(engine, { action: 'wait_any', timeout_ms: 2000 });
  const r2 = await call(engine, { action: 'wait_any', timeout_ms: 200 });
  assert('第一次报出该成员', r1.data.includes(a.id), r1.data);
  assert('第二次不重复报同一个', !r2.data.includes('new result'), r2.data);
}

{
  // 正例 T7：check 终态成员后 consumed 置 true
  const engine = makeEngine(neverTurn);
  const m = completedMember(engine, 'checked');
  assert('check 前 consumed 为 false', m.consumed === false);
  await call(engine, { action: 'check', taskId: m.id });
  assert('check 终态成员后 consumed === true', m.consumed === true, String(m.consumed));
}

console.log('\n=== B1 · timeout_ms 生效 ===\n');
{
  // T8：wait_any 真的等满 declared 窗口，而不是 30s 被掐
  const engine = makeEngine(neverTurn);
  const t0 = Date.now();
  const r = await call(engine, { action: 'wait_any', timeout_ms: 3200 });
  const ms = Date.now() - t0;
  assert('wait_any(3200) 实际等待 ≥ 3s', ms >= 3000, `${ms}ms`);
  assert('不早于窗口过早返回', ms < 4000, `${ms}ms`);
  assert('文案含 wait window 3s', r.data.includes('wait window 3s'), r.data);
  assert('文案不说 "still running after"', !r.data.includes('still running after'), r.data);
}

{
  // T9：工具在 input 里声明 timeout_ms 后，外层哨兵按 declared+5s 而不是 30s
  //     ⚠️ 必须显式传 timeout_ms —— 不传就该按 30s 兜底（T10 覆盖那条）。
  const SLOW_MS = 31_500;
  const engine = makeEngine(
    (n) => (n === 0 ? toolTurn('Slow', { timeout_ms: 40_000 }) : textTurn('done')),
    { Slow: () => new Promise(r => setTimeout(() => r('slow-ok'), SLOW_MS)) },
  );
  const res = await agentLoop(engine, {
    messages: [{ role: 'user', content: 'go' }], silent: true, maxRounds: 3,
    llmMsBudget: 0, totalMsBudget: 0, tokenBudget: 0, noProgressStop: 99,
  });
  const out = JSON.stringify(res.text ?? '');
  // 工具结果只出现在下一轮请求体里，LoopResult.text 只有最终文本
  const seenAll = JSON.stringify(engine.seen);
  assert('31.5s 工具 + timeout_ms=40000 未被 30s 哨兵掐断', !out.includes('outer') && !seenAll.includes('outer'), seenAll.slice(0, 200));
  assert('慢工具结果确实回灌给了模型', seenAll.includes('slow-ok'), seenAll.slice(0, 300));
}

{
  // T10：不声明 timeout_ms 的工具仍走 30s 兜底（不回归）
  const engine = makeEngine(
    (n) => (n === 0 ? toolTurn('Quick', {}) : textTurn('done')),
    { Quick: () => new Promise(r => setTimeout(() => r('quick-ok'), 300)) },
  );
  const res = await agentLoop(engine, {
    messages: [{ role: 'user', content: 'go' }], silent: true, maxRounds: 3,
    llmMsBudget: 0, totalMsBudget: 0, tokenBudget: 0, noProgressStop: 99,
  });
  const seenAll = JSON.stringify(engine.seen);
  assert('无 timeout_ms 的普通工具正常完成', seenAll.includes('quick-ok'), seenAll.slice(0, 300));
  assert('无 timeout_ms 时不触发哨兵文案', !JSON.stringify(res.text ?? '').includes('outer') && !seenAll.includes('outer'));
}

console.log('\n=== B4 · metrics 记账 ===\n');
{
  const engine = makeEngine(
    (n) => (n === 0 ? toolTurn('Slow', {}) : textTurn('final report')),
    { Slow: () => new Promise(r => setTimeout(() => r('ok'), 300)) },
  );
  const r = await call(engine, { action: 'spawn', description: 'measured', prompt: 'go', background: true });
  const m = [...engine.team.values()][0];
  const ok = await waitFor(() => m.status === 'completed', 8000);
  assert('后台 Agent 完成', ok, `status=${m.status}`);
  assert('metrics.tokenIn > 0', (m.metrics?.tokenIn ?? 0) > 0, JSON.stringify(m.metrics));
  assert('metrics.tokenOut > 0', (m.metrics?.tokenOut ?? 0) > 0);
  assert('metrics.llmMs > 0', (m.metrics?.llmMs ?? 0) > 0);
  assert('metrics.toolMs 反映慢工具', (m.metrics?.toolMs ?? 0) >= 250, String(m.metrics?.toolMs));
  assert('exitReason === success', m.metrics?.exitReason === 'success', String(m.metrics?.exitReason));
  assert('metrics.rounds > 0', (m.metrics?.rounds ?? 0) > 0);
  assert('spawn 返回体与成员 id 一致', r.data.includes(m.id));

  const c = await call(engine, { action: 'check', taskId: m.id });
  assert('check 含 exit=success', c.data.includes('exit=success'), c.data);
  assert('check 含 llm / wait 两项', /llm \d+s \/ wait \d+s/.test(c.data), c.data);
  assert('check 含 round x/10', new RegExp(`round \\d+/${SUB_MAX_ROUNDS}`).test(c.data), c.data);
}

{
  // T14 反例：撞 max_rounds
  const engine = makeEngine((n) => toolTurn('Loop', { seq: n }), { Loop: () => 'x' });
  const res = await agentLoop(engine, {
    messages: [{ role: 'user', content: 'go' }], silent: true, maxRounds: 2,
    maxExtensions: 0, llmMsBudget: 0, totalMsBudget: 0, tokenBudget: 0, noProgressStop: 99,
  });
  assert('撞 max_rounds 时 LoopResult 为 max_rounds', res.status === 'max_rounds', res.status);
}

{
  // metrics 的 exit=max_rounds 端到端
  const engine = makeEngine((n) => toolTurn('Loop', { seq: n }), { Loop: () => 'x' });
  await call(engine, { action: 'spawn', description: 'spinner', prompt: 'go', background: true });
  const m = [...engine.team.values()][0];
  const ok = await waitFor(() => m.status !== 'running', 8000);
  assert('永久调工具的 Agent 最终退出 running', ok, `status=${m.status}`);
  assert('metrics.exitReason 不是 success', m.metrics?.exitReason !== 'success', String(m.metrics?.exitReason));
}

console.log('\n=== B2/B4 · consumed 语义边界 ===\n');
{
  // 核心反例 T15：check 运行中成员不能吞掉结果
  const engine = makeEngine(neverTurn);
  await call(engine, { action: 'spawn', description: 'busy', prompt: 'go', background: true });
  const m = [...engine.team.values()][0];
  await call(engine, { action: 'check', taskId: m.id });
  assert('check running 成员后 consumed 仍为 false', m.consumed === false, String(m.consumed));

  // 完成后必须能被 wait_any 看见
  engine.completeMember(m.id, 'late report');
  const r = await call(engine, { action: 'wait_any', timeout_ms: 3000 });
  assert('完成后该结果能被 wait_any 报出（没被吞）', r.data.includes(m.id), r.data);
}

{
  // T17：completeMember 重置 consumed
  const engine = makeEngine(neverTurn);
  const m = engine.createAgentMember('reset test');
  m.consumed = true;
  engine.completeMember(m.id, 'out');
  assert('completeMember 把 consumed 重置为 false', m.consumed === false, String(m.consumed));
}

{
  // T18：bash 成员没有 metrics，fmtMember 不能抛、不能造假 round
  const engine = makeEngine(neverTurn);
  const b = engine.createBashMember('bg task');
  b.status = 'running';
  const r = await call(engine, { action: 'check', taskId: b.id });
  assert('bash 成员 check 不抛异常', typeof r.data === 'string' && r.data.length > 0);
  assert('bash 成员不显示 round（无轮数概念）', !r.data.includes('round 0/'), r.data);
  assert('bash 成员仍显示耗时', /\ds\)/.test(r.data), r.data);

  engine.completeMember(b.id, 'bash done');
  const r2 = await call(engine, { action: 'check', taskId: b.id });
  assert('bash 终态渲染不出现 undefined', !r2.data.includes('undefined'), r2.data);
}

console.log('\n=== F5 · direct 对 blocked 成员必须生效 ===\n');
{
  const engine = makeEngine(
    () => textTurn('I am stuck [BLOCKED: need credentials]'),
  );
  await call(engine, { action: 'spawn', description: 'blocked one', prompt: 'go', background: true });
  const m = [...engine.team.values()][0];
  const ok = await waitFor(() => m.status === 'blocked', 8000);
  assert('子 Agent 输出 [BLOCKED:] 后状态为 blocked', ok, `status=${m.status}`);

  const d = await call(engine, { action: 'direct', taskId: m.id, instruction: 'use the test key' });
  assert('direct 接受 blocked 成员（改前恒拒绝）', d.data.includes('instruction sent'), d.data);
  assert('blocked 成员被重新激活为 running', m.status === 'running', m.status);
  assert('指令已挂在 pendingInstruction 上', !!m.pendingInstruction, String(m.pendingInstruction));
  assert('注入文本含指令内容', (m.pendingInstruction || '').includes('use the test key'));
}

console.log('\n=== 汇总 ===\n');
console.log(`结果: ${PASS} 通过, ${FAIL} 失败`);
process.exit(FAIL === 0 ? 0 : 1);
