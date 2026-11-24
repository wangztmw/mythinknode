// 孤立代理项安全回归测试
// 用法: node test/test-surrogate-safety.mjs（需先 npm run build）
//
// 背景（2026-11-23）：会话 `20261123-1724-谷歌发布13B视频生成模型什么` 永久报废。
// tavily.ts 用 `.slice(0, 300)` 截网页描述，把 🎬(U+1F3AC = \ud83c\udfac)
// 从代理对正中切开，只剩高代理项 \ud83c 进了 messages 并落盘。
// 之后每轮请求都重发它，DeepSeek 的 Rust/serde_json 报
//   API 400 ... messages[8].content: unexpected end of hex escape
// 且因历史不可变而永久 400（重试无用）。
//
// 关键坑：Node 的 JSON 对孤立代理项完全宽容 ——
//   JSON.stringify({c:'x\ud83c'}) → '"x\ud83c"'（原样）
//   JSON.parse('"x\ud83c"')      → 成功，往返无损
// 所以「本地 JSON 往返测试通过」不构成任何保证，必须显式断言字符本身。

import { createRequire } from 'node:module';

let PASS = 0, FAIL = 0;
function assert(name, cond, detail) {
  if (cond) { PASS++; console.log(`  ✅ ${name}`); }
  else { FAIL++; console.log(`  ❌ ${name}${detail ? ` — ${detail}` : ''}`); }
}

const D = new URL('../dist/', import.meta.url).pathname;
const {
  hasLoneSurrogate, stripLoneSurrogates, truncateSafe, sanitizeDeep,
} = await import(D + 'util/text.js');

// 独立实现的检测器（不复用被测函数，避免自证）
const hasLone = (s) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);
const code = (s, i) => '0x' + s.charCodeAt(i).toString(16);

// ============================================================
console.log('\n=== 1. 复现：slice 切断代理对 ===\n');
// ============================================================
{
  const emoji = '🎬'; // U+1F3AC → 2 个 UTF-16 码元
  assert('🎬 是 2 个码元', emoji.length === 2, String(emoji.length));
  assert('slice(0,1) 只剩高代理项', emoji.slice(0, 1) === '\ud83c', code(emoji.slice(0, 1), 0));
  assert('slice 结果被判定为孤立代理项', hasLone(emoji.slice(0, 1)));

  // 精确复刻 tavily.ts 事故：emoji 落在第 300 位
  const page = 'A'.repeat(299) + emoji + ' 后面的内容';
  const bad = page.slice(0, 300);
  assert('page.slice(0,300) 切在代理对中间', hasLone(bad), code(bad, 299));
  assert('坏结果末位是高代理项 D83C', bad.charCodeAt(bad.length - 1) === 0xd83c, code(bad, bad.length - 1));

  // 这就是线上事故的形态：Node 完全接受它
  const wire = JSON.stringify({ messages: [{ content: bad }] });
  assert('★ JSON.stringify 原样发出孤立代理项（Node 不报错）',
    wire.includes('\\ud83c') && hasLone(bad));
  let roundTripOk = true;
  try { JSON.parse(wire); } catch { roundTripOk = false; }
  assert('★ JSON.parse 往返成功（本地关卡全部失守）', roundTripOk);
}

// ============================================================
console.log('\n=== 2. truncateSafe：源头不产生半个字符 ===\n');
// ============================================================
{
  const emoji = '🎬';
  assert('truncateSafe("🎬", 1) 保留完整 emoji', truncateSafe(emoji, 1) === emoji, JSON.stringify(truncateSafe(emoji, 1)));
  assert('truncateSafe 结果无孤立代理项', !hasLone(truncateSafe(emoji, 1)));

  const page = 'A'.repeat(299) + emoji + ' 后面的内容';
  const fixed = truncateSafe(page, 300);
  assert('★ 事故复刻：truncateSafe(0,300) 无孤立代理项', !hasLone(fixed), code(fixed, fixed.length - 1));
  assert('★ 事故复刻：被截掉的 emoji 不会留半个', !hasLone(fixed), code(fixed, fixed.length - 1));
  assert('★ 事故复刻：按码点恰好 300 个', Array.from(fixed).length === 300, String(Array.from(fixed).length));
  assert('★ 事故复刻：完整 emoji 被保留（码元数 301 > 300）',
    fixed.endsWith('🎬') && fixed.length === 301, `${fixed.length} 码元 / 末字 ${JSON.stringify(fixed.slice(-2))}`);

  assert('truncateSafe 按码点计数', truncateSafe('🎬🎬🎬', 2) === '🎬🎬');
  assert('truncateSafe 不超上限', Array.from(truncateSafe('中'.repeat(400), 300)).length === 300);
  assert('truncateSafe(s, 0) 返回空串', truncateSafe('abc', 0) === '');
  assert('truncateSafe 负数返回空串', truncateSafe('abc', -1) === '');
  assert('truncateSafe 短串原样返回', truncateSafe('短', 100) === '短');
  assert('truncateSafe 遇脏输入也清洗干净',
    !hasLone(truncateSafe('x'.repeat(10) + '\ud83c' + 'y'.repeat(500), 20)),
    JSON.stringify(truncateSafe('x'.repeat(10) + '\ud83c' + 'y'.repeat(500), 20).slice(8, 14)));
  assert('truncateSafe 脏输入在末尾也清洗干净',
    !hasLone(truncateSafe('hello\ud83c', 100)),
    JSON.stringify(truncateSafe('hello\ud83c', 100)));
}

// ============================================================
console.log('\n=== 3. stripLoneSurrogates：救存量脏数据 ===\n');
// ============================================================
{
  const bad = 'GitHub ↗\n\n\ud83c\n\n后续';
  const fixed = stripLoneSurrogates(bad);
  assert('★ 孤立高代理项被替换为 U+FFFD', !hasLone(fixed), code(fixed, fixed.indexOf('\uFFFD')));
  assert('★ 周围文本完好', fixed.startsWith('GitHub ↗') && fixed.endsWith('后续'));

  // 真实的第二例：用户输入被截断
  const userBad = '继续吧，我似乎看到了，你不用\ud83d老是死循环';
  assert('★ 用户输入场景也被清洗', !hasLone(stripLoneSurrogates(userBad)));

  // 孤立低代理项（另一半）
  assert('孤立低代理项被清洗', !hasLone(stripLoneSurrogates('a\udfacb')), code(stripLoneSurrogates('a\udfacb'), 1));
  assert('两个连续孤立高代理项都被清洗', !hasLone(stripLoneSurrogates('\ud83c\ud83c')));
}

// ============================================================
console.log('\n=== 4. 正常文本逐字节不变（关键回归点）===\n');
// ============================================================
{
  const cases = [
    '', 'plain ascii', '中文正常文本', '混排 中文 + English 123',
    '🎬 完整 emoji', 'a👍b',
    '👨‍👩‍👧 家庭（ZWJ 序列）', '🇨🇳 旗帜（区域指示符）',
    'e\u0301 组合字符', '日本語のテキスト',
  ];
  for (const s of cases) {
    const r = stripLoneSurrogates(s);
    assert(`原样保留: ${JSON.stringify(s)}`, r === s, JSON.stringify(r));
  }
  // 完整代理对必须原样保留（不能把合法 emoji 也换掉）
  const withEmoji = 'A🎬B🎬C';
  assert('完整 emoji 序列不被破坏', stripLoneSurrogates(withEmoji) === withEmoji);
  assert('完整 emoji 长度不变', stripLoneSurrogates(withEmoji).length === withEmoji.length);
}

// ============================================================
console.log('\n=== 5. sanitizeDeep：请求体整树消毒 ===\n');
// ============================================================
{
  const req = {
    model: 'x',
    messages: [
      { role: 'system', content: 'ok' },
      { role: 'tool', tool_call_id: 't1', content: 'result \ud83c tail' },
      { role: 'assistant', tool_calls: [{ id: 't1', function: { name: 'f', arguments: '{"a":"\ud83d"}' } }] },
    ],
    tools: [{ function: { description: 'desc \ud83c' } }],
    max_tokens: 100,
  };
  const clean = sanitizeDeep(req);
  const json = JSON.stringify(clean);
  assert('★ 序列化后的请求体不含孤立 \\ud8xx', !/\\ud[89ab][0-9a-f]{2}(?!\\ud[c-f])/i.test(json), json.slice(0, 120));
  assert('★ messages[1].content 被清洗', !hasLone(clean.messages[1].content));
  assert('★ tool_calls.arguments 被清洗', !hasLone(clean.messages[2].tool_calls[0].function.arguments));
  assert('★ tools 描述被清洗', !hasLone(clean.tools[0].function.description));
  assert('非字符串字段不受影响', clean.model === 'x' && clean.max_tokens === 100);
  assert('原对象未被修改（无副作用）', hasLone(req.messages[1].content));

  // 干净请求应该原样通过
  const cleanReq = { messages: [{ content: '正常 🎬 内容' }] };
  assert('干净请求逐字节不变', JSON.stringify(sanitizeDeep(cleanReq)) === JSON.stringify(cleanReq));
}

// ============================================================
console.log('\n=== 6. 真实事故样本（从 session.json 摘出）===\n');
// ============================================================
{
  const realBad = 'The team claims performance approaching OpenAI\'s Sora on some benchmarks, underscoring how fast open-source video generation is improving.\n\nGitHub ↗\n\n\ud83c';
  assert('★ 会话 messages[7] 末尾确为孤立高代理项', hasLone(realBad), code(realBad, realBad.length - 1));
  const fixed = stripLoneSurrogates(realBad);
  assert('★ 清洗后通过 serde 语义检查', !hasLone(fixed));
  assert('★ 清洗后正文一字不少',
    fixed.startsWith('The team claims performance') && fixed.includes('GitHub ↗') && fixed.length === realBad.length);
}

// ============================================================
console.log(`\n=== 结果: ${PASS} passed, ${FAIL} failed ===\n`);
process.exit(FAIL > 0 ? 1 : 0);
