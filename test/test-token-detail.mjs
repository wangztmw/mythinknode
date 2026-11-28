// session.tokenDetail 持久化回归测试
// 用法: npm run build && node test/test-token-detail.mjs
//
// 背景：token 预算的判据改成「可计费 token」后，`cachedInputTokens` / `billableTokens`
// 原本只出现在 checkpointNotice 里 —— 撞线那一刻闪一次，会话结束数据就没了。
// 于是「缓存命中率到底多少、0.1 这个折算系数该不该调」永远只能靠猜。
//
// 这个字段有两个容易漏的地方，本测试专盯这两点：
//   1. 序列化必须四处同步（声明 / save / 两条 fromJSON 路径），漏一处就静默丢数据
//      —— 注意「静默」：loadById 不会报错，只会得到一个空数组，看起来像「还没数据」。
//   2. 老会话没有这个字段、手改过的 session.json 可能是 null / 字符串 / 对象，
//      都不能让整个会话读不进来（会话读不进来 = 用户的全部上下文消失）。
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// 必须在 import Session 之前改 HOME：SESSIONS_DIR 在模块加载时就求值了
const HOME = mkdtempSync(join(tmpdir(), 'mtn-tokendetail-'));
process.env.HOME = HOME;

let PASS = 0, FAIL = 0;
function assert(name, cond, detail) {
  if (cond) { PASS++; console.log(`  ✅ ${name}`); }
  else { FAIL++; console.log(`  ❌ ${name}${detail ? ` — ${detail}` : ''}`); }
}

const D = new URL('../dist/', import.meta.url).pathname;
const { Session } = await import(D + 'session/session_manage.js');

const SESSIONS = join(HOME, '.mythinknode', 'sessions');

// ============================================================
console.log('\n=== 1. 默认值与序列化（四处同步里的两处）===\n');
// ============================================================
{
  const s = new Session('20260101-1000', Date.now());
  assert('新建会话 tokenDetail 是空数组（不是 undefined）',
    Array.isArray(s.tokenDetail) && s.tokenDetail.length === 0);

  s.tokenDetail.push({ nominal: 1000, cached: 900, billable: 290 });
  s.save();

  const raw = JSON.parse(readFileSync(join(SESSIONS, '20260101-1000', 'session.json'), 'utf-8'));
  assert('save() 落盘了 tokenDetail（漏这处 = 数据永不落盘）',
    Array.isArray(raw.tokenDetail) && raw.tokenDetail.length === 1);
  assert('落盘内容正确',
    raw.tokenDetail[0].nominal === 1000 && raw.tokenDetail[0].cached === 900 && raw.tokenDetail[0].billable === 290);
}

// ============================================================
console.log('\n=== 2. 往返：save → loadById 不丢 ===\n');
// ============================================================
{
  const s = new Session('20260101-1001', Date.now());
  s.tokenDetail.push({ nominal: 5000, cached: 4000, billable: 1400 });
  s.tokenDetail.push({ nominal: 8000, cached: 7000, billable: 1700 });
  s.save();

  const back = Session.loadById('20260101-1001');
  assert('loadById 能读到会话', back !== null);
  assert('loadById 恢复了 2 条明细', back.tokenDetail.length === 2, String(back.tokenDetail.length));
  assert('明细内容完整',
    back.tokenDetail[1].nominal === 8000 && back.tokenDetail[1].cached === 7000 && back.tokenDetail[1].billable === 1700);
}

// ============================================================
console.log('\n=== 3. 老会话（无该字段）→ 空数组，不崩 ===\n');
// ============================================================
// 这才是真实场景：改之前所有历史会话都没有 tokenDetail。
// 如果 fromJSON 里写成 `s.tokenDetail = data.tokenDetail`，老会话就成了 undefined，
// 后续 .push() 直接 TypeError —— 用户打开历史会话就崩。
{
  const id = '20260101-1002';
  mkdirSync(join(SESSIONS, id), { recursive: true });
  writeFileSync(join(SESSIONS, id, 'session.json'), JSON.stringify({
    id, startedAt: Date.now(),
    messages: [{ role: 'user', content: '老会话' }],
    toolCount: 3, cumulativeTokens: 1234, tokenMarkers: [500, 1234],
    // 故意没有 tokenDetail
  }));

  const back = Session.loadById(id);
  assert('老会话能正常读取', back !== null);
  assert('老会话 tokenDetail 兜底为空数组', Array.isArray(back.tokenDetail) && back.tokenDetail.length === 0);
  assert('老会话 tokenMarkers 不受影响', back.tokenMarkers.length === 2);
  assert('老会话 messages 不受影响', back.messages.length === 1);
  // 关键：读进来之后必须能继续 push（否则第一次撞线就崩）
  back.tokenDetail.push({ nominal: 1, cached: 0, billable: 1 });
  assert('老会话读入后仍可 push（不然第一次撞线就崩）', back.tokenDetail.length === 1);
}

// ============================================================
console.log('\n=== 4. 坏形状：null / 字符串 / 混入非对象 → 逐项丢弃而非整体失败 ===\n');
// ============================================================
// 用户手改 session.json、或旧版本实验性写入，都可能留下怪东西。
// 原则：坏数据只丢坏的那条，不能连累整个会话（上下文消失比丢一条统计严重得多）。
{
  const cases = [
    ['null', null],
    ['字符串', 'not-an-array'],
    ['对象', { nominal: 1 }],
    ['数字', 42],
  ];
  for (const [label, bad] of cases) {
    const id = `20260101-11${String(cases.findIndex(c => c[0] === label)).padStart(2, '0')}`;
    mkdirSync(join(SESSIONS, id), { recursive: true });
    writeFileSync(join(SESSIONS, id, 'session.json'), JSON.stringify({
      id, startedAt: Date.now(),
      messages: [{ role: 'user', content: 'x' }],
      toolCount: 0, cumulativeTokens: 0, tokenMarkers: [],
      tokenDetail: bad,
    }));
    const back = Session.loadById(id);
    assert(`${label} → 会话仍可读`, back !== null);
    assert(`${label} → tokenDetail 为空数组`, Array.isArray(back.tokenDetail) && back.tokenDetail.length === 0);
  }

  // 数组里混入坏元素：好的留下，坏的丢掉
  const id = '20260101-1099';
  mkdirSync(join(SESSIONS, id), { recursive: true });
  writeFileSync(join(SESSIONS, id, 'session.json'), JSON.stringify({
    id, startedAt: Date.now(),
    messages: [{ role: 'user', content: 'x' }],
    toolCount: 0, cumulativeTokens: 0, tokenMarkers: [],
    tokenDetail: [
      { nominal: 100, cached: 90, billable: 29 },
      null,
      'garbage',
      { nominal: 'abc', cached: undefined, billable: 5 },
      { nominal: 200, cached: 100, billable: 110 },
    ],
  }));
  const back = Session.loadById(id);
  assert('混入坏元素时保留 3 条有效记录', back.tokenDetail.length === 3, String(back.tokenDetail?.length));
  assert('非数字字段被归零（不产生 NaN）',
    back.tokenDetail[1].nominal === 0 && back.tokenDetail[1].cached === 0);
  assert('坏元素归零后仍是有限数（NaN 会污染后续命中率计算）',
    back.tokenDetail.every(d => Number.isFinite(d.nominal) && Number.isFinite(d.cached) && Number.isFinite(d.billable)));
}

// ============================================================
console.log('\n=== 5. 四条数据口径的关系（billable 不等于 nominal）===\n');
// ============================================================
// 这组断言的意义：如果有人把 tokenDetail 写成「三个字段存同一个数」，
// 或者把 nominal 存成了 billable，这条会红。
// 真实场景：会话每轮重发全量历史，命中率通常很高 → billable 应显著小于 nominal。
{
  const s = new Session('20260101-1003', Date.now());
  // 典型长会话：输入 100k，其中 95k 命中缓存
  s.tokenDetail.push({ nominal: 100_000, cached: 95_000, billable: 5_000 + 9_500 });
  s.save();
  const back = Session.loadById('20260101-1003');
  const d = back.tokenDetail[0];
  assert('billable 明显小于 nominal（命中折算生效）', d.billable < d.nominal * 0.5, `${d.billable} vs ${d.nominal}`);
  assert('cached 是 nominal 的子集（OpenAI 口径）', d.cached <= d.nominal);
  assert('三个字段不是同一个数（防「一个数两个名」）',
    new Set([d.nominal, d.cached, d.billable]).size === 3);
}

// ============================================================
console.log('\n=== 6. list() 不受影响（只读 id/消息数/工具数，不解析明细）===\n');
// ============================================================
// tokenDetail 是个只增数组，长期会话会变长。如果列表页把它也解析了，
// 打开会话选择器就会变慢。这里只确认列表功能没被这个新字段搞坏。
{
  const list = Session.listAll();
  assert('listAll() 能正常返回', Array.isArray(list));
  assert('listAll() 里包含刚造的会话', list.some(x => x.id === '20260101-1003'));
}

try { rmSync(HOME, { recursive: true, force: true }); } catch { /* 忽略 */ }

console.log(`\n=== 结果: ${PASS} 通过, ${FAIL} 失败 ===\n`);
process.exit(FAIL > 0 ? 1 : 0);
