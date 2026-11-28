/**
 * LLM usage 解析 —— 缓存命中量与**跨 provider 语义归一化**
 *
 * 为什么单独一个文件：这两处出错都不会报错，只会让 token 护栏数字静默变错。
 *   - openai 少读 cached   → 护栏按名义 token 提前数倍刹车（实测 30–40 轮必撞）
 *   - anthropic 少归一化   → billable ≈ output，护栏几乎永不触发（比不触发更难发现）
 *
 * 做法：直接 stub globalThis.fetch 返回构造好的响应体，不打真网络。
 */
import assert from 'node:assert';

let PASS = 0, FAIL = 0;
function ck(name, cond, extra = '') {
  if (cond) { PASS++; console.log(`  ✅ ${name}`); }
  else { FAIL++; console.log(`  ❌ ${name}${extra ? ' — ' + extra : ''}`); }
}

const { openaiProvider } = await import('../dist/llm/openai.js');
const { anthropicProvider } = await import('../dist/llm/anthropic.js');

/** 用给定 body 顶掉一次 fetch；返回本次的 provider 结果 */
async function withStub(body, fn) {
  const orig = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true, status: 200,
    text: async () => JSON.stringify(body),
  });
  try { return await fn(); } finally { globalThis.fetch = orig; }
}

const openaiBody = (usage) => ({
  choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
  usage,
});
const anthropicBody = (usage) => ({
  content: [{ type: 'text', text: 'ok' }],
  stop_reason: 'end_turn',
  usage,
});

console.log('\n=== OpenAI 兼容：缓存命中量解析 ===\n');

{
  const r = await withStub(openaiBody({ prompt_tokens: 1000, completion_tokens: 50, prompt_cache_hit_tokens: 900 }),
    () => openaiProvider.call('sys', [{ role: 'user', content: 'hi' }], 'k', 'm', []));
  ck('DeepSeek 风格 prompt_cache_hit_tokens 被读出', r.usage.cached_input_tokens === 900, `实际 ${r.usage.cached_input_tokens}`);
  ck('input/output 保持原值', r.usage.input_tokens === 1000 && r.usage.output_tokens === 50);
}
{
  const r = await withStub(openaiBody({ prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 800 } }),
    () => openaiProvider.call('sys', [{ role: 'user', content: 'hi' }], 'k', 'm', []));
  ck('OpenAI 风格 prompt_tokens_details.cached_tokens 被读出', r.usage.cached_input_tokens === 800, `实际 ${r.usage.cached_input_tokens}`);
}
{
  const r = await withStub(openaiBody({ prompt_tokens: 1000, completion_tokens: 50 }),
    () => openaiProvider.call('sys', [{ role: 'user', content: 'hi' }], 'k', 'm', []));
  ck('两种字段都没有 → cached 为 0（向后兼容）', r.usage.cached_input_tokens === 0, `实际 ${r.usage.cached_input_tokens}`);
}
{
  // 本地 llama-server 也走 openaiProvider：有标准 usage 就必须读得到，
  // 否则「本地不计费」这个假设会掩盖护栏其实在生效的事实。
  const r = await withStub(openaiBody({ prompt_tokens: 500, completion_tokens: 20 }),
    () => openaiProvider.call('sys', [{ role: 'user', content: 'hi' }], 'k', 'm', []));
  ck('llama-server 标准 usage 也被正确解析', r.usage.input_tokens === 500 && r.usage.output_tokens === 20);
}

console.log('\n=== Anthropic：语义归一化（cached 是 input 的子集）===\n');

{
  // Anthropic: input_tokens 不含缓存部分，cache_read 是额外加项
  const r = await withStub(anthropicBody({
    input_tokens: 100,
    output_tokens: 50,
    cache_read_input_tokens: 900,
    cache_creation_input_tokens: 0,
  }), () => anthropicProvider.call('sys', [{ role: 'user', content: 'hi' }], 'k', 'm', []));
  ck('input_tokens 加总为全部输入（100 + 900）', r.usage.input_tokens === 1000, `实际 ${r.usage.input_tokens}`);
  ck('cached 只取 cache_read（不是 input 的子集就白算了）', r.usage.cached_input_tokens === 900, `实际 ${r.usage.cached_input_tokens}`);
  ck('cached 不超过 input（归一化正确性的硬条件）',
    r.usage.cached_input_tokens <= r.usage.input_tokens);

  // 归一化后 billable 必须落在「全 miss」与「全命中」之间，不能塌成 ≈output
  const billable = r.usage.output_tokens
    + (r.usage.input_tokens - r.usage.cached_input_tokens)
    + r.usage.cached_input_tokens * 0.1;
  ck('归一化后 billable 不为 ≈output（240 而非 50）', Math.round(billable) === 240, `实际 ${billable}`);
}

{
  // cache_creation（写缓存，溢价）计入 miss 侧 —— 偏保守
  const r = await withStub(anthropicBody({
    input_tokens: 100,
    output_tokens: 50,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 400,
  }), () => anthropicProvider.call('sys', [{ role: 'user', content: 'hi' }], 'k', 'm', []));
  ck('cache_creation 计入 input 总额', r.usage.input_tokens === 500, `实际 ${r.usage.input_tokens}`);
  ck('cache_creation 不算命中（保守）', r.usage.cached_input_tokens === 0, `实际 ${r.usage.cached_input_tokens}`);
}

{
  const r = await withStub(anthropicBody({ input_tokens: 100, output_tokens: 50 }),
    () => anthropicProvider.call('sys', [{ role: 'user', content: 'hi' }], 'k', 'm', []));
  ck('无缓存字段时行为与改前一致', r.usage.input_tokens === 100 && r.usage.cached_input_tokens === 0);
}

{
  // usage 整个缺失（某些代理会吞掉）→ 不能崩，cached 视为 0
  const r = await withStub({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' },
    () => anthropicProvider.call('sys', [{ role: 'user', content: 'hi' }], 'k', 'm', []));
  ck('无 usage 时返回 undefined 而不抛错', r.usage === undefined);
}

console.log(`\n=== 结果: ${PASS} 通过, ${FAIL} 失败 ===\n`);
process.exit(FAIL > 0 ? 1 : 0);
