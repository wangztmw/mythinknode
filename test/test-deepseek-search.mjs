// DeepSeek Search API 接入回归测试
// 用法: node test/test-deepseek-search.mjs（需先 npm run build）
//
// 全程 mock fetch，不发真实网络请求。
//
// 关键点：链式回退的正确性只能靠「上层拿不到结果就往下走」来保证，
// 所以 deepseekSearch 的契约是「任何失败都 return null，绝不 throw」——
// 这里逐条验证契约，并验证 WebSearchTool 真的会回落。

import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let PASS = 0, FAIL = 0;
function assert(name, cond, detail) {
  if (cond) { PASS++; console.log(`  ✅ ${name}`); }
  else { FAIL++; console.log(`  ❌ ${name}${detail ? ` — ${detail}` : ''}`); }
}

const D = new URL('../dist/', import.meta.url).pathname;
const { deepseekSearch } = await import(D + 'tools/search/deepseek.js');
const { hasLoneSurrogate } = await import(D + 'util/text.js');
const { resolveSearchChain } = await import(D + 'config.js');

// ---- fetch mock ----------------------------------------------------------

const realFetch = globalThis.fetch;
let calls = [];
/** routes: [{ match: (url) => bool, status?, body?, text? }] */
function mockFetch(routes) {
  calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null });
    const route = routes.find(r => r.match(String(url)));
    if (!route) throw new Error(`unexpected fetch: ${String(url)}`);
    const text = route.text !== undefined ? route.text
      : route.body !== undefined ? JSON.stringify(route.body)
      : '';
    return {
      ok: route.status === undefined || (route.status >= 200 && route.status < 300),
      status: route.status ?? 200,
      text: async () => text,
      json: async () => JSON.parse(text),
    };
  };
}
function restoreFetch() { globalThis.fetch = realFetch; }

const DS_URL = 'api.deepseek.com/v1/tools/search';
const TV_URL = 'api.tavily.com/search';

const sampleResult = (over = {}) => ({
  rerank_score: 2.4,
  title: 'DeepSeek V4 模型发布',
  url: 'https://example.com/a',
  snippet: '短摘要',
  summary: '长摘要，给模型读的那种。',
  content: '',
  site_name: 'Example News',
  site_icon: null,
  date: '2026-11-17T16:00:00+00:00',
  authority: 4,
  ...over,
});

// ============================================================
console.log('\n=== 1. 请求体 ===\n');
// ============================================================
{
  mockFetch([{ match: u => u.includes(DS_URL), body: { results: [sampleResult()] } }]);
  await deepseekSearch('测试查询', 'sk-test', 8000);
  const body = calls[0].body;
  assert('打到 /v1/tools/search', calls[0].url.includes(DS_URL), calls[0].url);
  assert('count === 5', body.count === 5, String(body.count));
  assert('need_content === false', body.need_content === false, String(body.need_content));
  assert('不带 tools 字段（不是联网工具）', body.tools === undefined);
  restoreFetch();
}

// ============================================================
console.log('\n=== 2. query 超 128 被截断（按码点） ===\n');
// ============================================================
{
  mockFetch([{ match: u => u.includes(DS_URL), body: { results: [sampleResult()] } }]);
  const long = '搜'.repeat(200);
  await deepseekSearch(long, 'sk-test', 8000);
  const q = calls[0].body.query;
  assert('query.length <= 128', q.length <= 128, String(q.length));
  assert('截断后无孤立代理项', !hasLoneSurrogate(q));
  restoreFetch();
}

// ============================================================
console.log('\n=== 3. 字段映射 ===\n');
// ============================================================
{
  mockFetch([{ match: u => u.includes(DS_URL), body: { results: [sampleResult()] } }]);
  const hits = await deepseekSearch('q', 'sk-test', 8000);
  const h = hits[0];
  assert('summary → description', h.description === '长摘要，给模型读的那种。', h.description);
  assert('date 截为 YYYY-MM-DD', h.date === '2026-11-17', h.date);
  assert('site_name → site', h.site === 'Example News', h.site);
  assert('rerank_score → score', h.score === 2.4, String(h.score));
  assert("source === 'deepseek'", h.source === 'deepseek', h.source);
  restoreFetch();
}
{
  // summary 为空 → 回落 snippet
  mockFetch([{ match: u => u.includes(DS_URL), body: { results: [sampleResult({ summary: '' })] } }]);
  const hits = await deepseekSearch('q', 'sk-test', 8000);
  assert('summary 空时回落 snippet', hits[0].description === '短摘要', hits[0].description);
  restoreFetch();
}
{
  // date 为 null → 字段不存在（不是 undefined 值）
  mockFetch([{ match: u => u.includes(DS_URL), body: { results: [sampleResult({ date: null, site_name: null })] } }]);
  const hits = await deepseekSearch('q', 'sk-test', 8000);
  assert('date 为 null 时不写入该字段', !('date' in hits[0]), JSON.stringify(hits[0]));
  assert('site_name 为 null 时不写入该字段', !('site' in hits[0]));
  restoreFetch();
}

// ============================================================
console.log('\n=== 4. 失败契约：一律 null，绝不 throw ===\n');
// ============================================================
{
  const cases = [
    ['HTTP 500', { match: u => u.includes(DS_URL), status: 500, text: 'boom' }],
    ['HTTP 429', { match: u => u.includes(DS_URL), status: 429, text: 'rate limited' }],
    ['HTTP 400', { match: u => u.includes(DS_URL), status: 400, text: 'bad query' }],
    ['空 results', { match: u => u.includes(DS_URL), body: { results: [] } }],
    ['results 缺失', { match: u => u.includes(DS_URL), body: {} }],
    ['非 JSON 正文', { match: u => u.includes(DS_URL), text: '<html>502</html>' }],
    ['全空白正文（保活空行）', { match: u => u.includes(DS_URL), text: '\n\n   \n' }],
  ];
  for (const [name, route] of cases) {
    mockFetch([route]);
    let threw = null, out = 'unset';
    try { out = await deepseekSearch('q', 'sk-test', 8000); } catch (e) { threw = e; }
    assert(`${name} → null 且不 throw`, threw === null && out === null,
      threw ? `threw ${threw.message}` : String(out));
    restoreFetch();
  }
}

// ============================================================
console.log('\n=== 5. 脏结果丢弃 ===\n');
// ============================================================
{
  mockFetch([{
    match: u => u.includes(DS_URL),
    body: { results: [sampleResult({ url: '' }), sampleResult({ url: 'https://ok.example' })] },
  }]);
  const hits = await deepseekSearch('q', 'sk-test', 8000);
  assert('空 url 条目被丢弃', hits.length === 1 && hits[0].url === 'https://ok.example', String(hits.length));
  restoreFetch();
}
{
  // 全部空 url → 等价于无结果
  mockFetch([{ match: u => u.includes(DS_URL), body: { results: [sampleResult({ url: '' })] } }]);
  const hits = await deepseekSearch('q', 'sk-test', 8000);
  assert('全空 url → null', hits === null, JSON.stringify(hits));
  restoreFetch();
}

// ============================================================
console.log('\n=== 6. 代理项安全（2026-11-23 那次的教训） ===\n');
// ============================================================
{
  // emoji 落在 500 边界：单独一个 🎬 恰好跨过截断点
  const emoji = '🎬';
  const boundary = 'A'.repeat(499) + emoji + 'tail';
  mockFetch([{ match: u => u.includes(DS_URL), body: { results: [sampleResult({ summary: boundary })] } }]);
  const hits = await deepseekSearch('q', 'sk-test', 8000);
  const desc = hits[0].description;
  assert('description 无孤立代理项', !hasLoneSurrogate(desc), `末尾=${JSON.stringify(desc.slice(-6))}`);

  // 反向验证：如果用的是 slice 而不是 truncateSafe，这里必然出半个字符。
  // 不验证这一点，上面的断言可能是「因为没截断所以没坏」而误报通过。
  const naive = boundary.slice(0, 500);
  assert('【反向】naive slice(0,500) 确实会切出孤立代理项', hasLoneSurrogate(naive),
    `末字符=0x${naive.charCodeAt(499).toString(16)}`);
  restoreFetch();
}
{
  // title 同理
  const boundary = 'B'.repeat(119) + '😀' + 'tail';
  mockFetch([{ match: u => u.includes(DS_URL), body: { results: [sampleResult({ title: boundary })] } }]);
  const hits = await deepseekSearch('q', 'sk-test', 8000);
  assert('title 无孤立代理项', !hasLoneSurrogate(hits[0].title), JSON.stringify(hits[0].title.slice(-4)));
  restoreFetch();
}

// ============================================================
console.log('\n=== 7. resolveSearchChain ===\n');
// ============================================================
{
  const { resolveSearchChain } = await import(D + 'config.js');
  const saved = process.env.MYTHINKNODE_SEARCH;
  process.env.MYTHINKNODE_SEARCH = 'deepseek';
  assert("env=deepseek → ['deepseek']", JSON.stringify(resolveSearchChain()) === '["deepseek"]',
    JSON.stringify(resolveSearchChain()));

  process.env.MYTHINKNODE_SEARCH = 'tavily';
  assert("env=tavily → ['tavily']", JSON.stringify(resolveSearchChain()) === '["tavily"]',
    JSON.stringify(resolveSearchChain()));

  // ddg 已删除（2026-11-24）。强制它必须被当作非法值忽略，而不是返回 ['ddg']
  // 让工具去调一个不存在的后端。
  process.env.MYTHINKNODE_SEARCH = 'ddg';
  const ghost = resolveSearchChain();
  assert("env=ddg（已删除）被识别为非法值，不返回 ['ddg']",
    JSON.stringify(ghost) !== '["ddg"]', JSON.stringify(ghost));

  process.env.MYTHINKNODE_SEARCH = 'nonsense';
  const auto = resolveSearchChain();
  assert('非法 env 被忽略，走 auto',
    Array.isArray(auto) && auto.every(b => b === 'deepseek' || b === 'tavily'),
    JSON.stringify(auto));

  if (saved === undefined) delete process.env.MYTHINKNODE_SEARCH;
  else process.env.MYTHINKNODE_SEARCH = saved;
}

// ============================================================
console.log('\n=== 8. 链式回退（隔离 HOME，不碰真实配置） ===\n');
// ============================================================
{
  const tmp = mkdtempSync(join(tmpdir(), 'mtn-search-test-'));
  const savedHome = process.env.HOME;
  const savedKeys = {
    api: process.env.MYTHINKNODE_API_KEY,
    search: process.env.MYTHINKNODE_SEARCH,
    ds: process.env.MYTHINKNODE_DEEPSEEK_SEARCH_KEY,
    base: process.env.OPENAI_BASE_URL,
  };
  try {
    mkdirSync(join(tmp, '.mythinknode'), { recursive: true });
    writeFileSync(join(tmp, '.mythinknode', 'config.json'), JSON.stringify({
      apiKey: 'sk-fake-for-test',
      openaiBase: 'https://api.deepseek.com',
      tavilyApiKey: 'tvly-fake',
    }));
    process.env.HOME = tmp;
    delete process.env.MYTHINKNODE_API_KEY;
    delete process.env.MYTHINKNODE_SEARCH;
    delete process.env.MYTHINKNODE_DEEPSEEK_SEARCH_KEY;
    delete process.env.OPENAI_BASE_URL;

    assert('隔离后 auto 链 = deepseek→tavily',
      JSON.stringify(resolveSearchChain()) === '["deepseek","tavily"]',
      JSON.stringify(resolveSearchChain()));

    // deepseek 500、tavily 正常 → 必须拿到 tavily 的结果
    const { WebSearchTool } = await import(D + 'tools/search/WebSearchTool/WebSearchTool.js');
    mockFetch([
      { match: u => u.includes(DS_URL), status: 500, text: 'down' },
      { match: u => u.includes(TV_URL), body: { results: [{ title: 'T', url: 'https://tv.example', content: 'C' }] } },
    ]);
    const out = await WebSearchTool.call({ query: 'q' }, {});
    assert('deepseek 500 → 回落到 tavily', typeof out.data === 'string' && out.data.includes('tv.example'),
      String(out.data).slice(0, 120));
    assert('确实先试了 deepseek', calls.some(c => c.url.includes(DS_URL)));
    assert('确实试了 tavily', calls.some(c => c.url.includes(TV_URL)));

    // 两个后端都 500 → 「无结果」，不抛
    restoreFetch();
    mockFetch([
      { match: u => u.includes(DS_URL), status: 500, text: 'down' },
      { match: u => u.includes(TV_URL), status: 500, text: 'down' },
    ]);
    const out2 = await WebSearchTool.call({ query: 'q-unique-xyz' }, {});
    assert('两后端皆失败 → 返回 (no results) 不抛',
      typeof out2.data === 'string' && out2.data.includes('q-unique-xyz'),
      String(out2.data).slice(0, 120));
    assert('两后端确实都试过', calls.length === 2,
      String(calls.map(c => c.url.split('/')[2]).join(',')));
    assert('不再请求 duckduckgo', !calls.some(c => c.url.includes('duckduckgo')),
      String(calls.map(c => c.url).join(',')));
  } finally {
    restoreFetch();
    process.env.HOME = savedHome;
    for (const [k, v] of Object.entries({ MYTHINKNODE_API_KEY: savedKeys.api, MYTHINKNODE_SEARCH: savedKeys.search, MYTHINKNODE_DEEPSEEK_SEARCH_KEY: savedKeys.ds, OPENAI_BASE_URL: savedKeys.base })) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    rmSync(tmp, { recursive: true, force: true });
  }
}


// ============================================================
console.log('\n=== 9. 空链：一个后端都没配（删掉 ddg 后的新行为） ===\n');
// ============================================================
{
  const tmp = mkdtempSync(join(tmpdir(), 'mtn-nosearch-'));
  const savedHome = process.env.HOME;
  const savedKeys = {
    api: process.env.MYTHINKNODE_API_KEY,
    search: process.env.MYTHINKNODE_SEARCH,
    ds: process.env.MYTHINKNODE_DEEPSEEK_SEARCH_KEY,
    base: process.env.OPENAI_BASE_URL,
    anth: process.env.ANTHROPIC_API_KEY,
  };
  try {
    // 空配置：没有 apiKey、没有 tavilyApiKey
    mkdirSync(join(tmp, '.mythinknode'), { recursive: true });
    writeFileSync(join(tmp, '.mythinknode', 'config.json'), JSON.stringify({}));
    process.env.HOME = tmp;
    delete process.env.MYTHINKNODE_API_KEY;
    delete process.env.MYTHINKNODE_SEARCH;
    delete process.env.MYTHINKNODE_DEEPSEEK_SEARCH_KEY;
    delete process.env.OPENAI_BASE_URL;
    delete process.env.ANTHROPIC_API_KEY;

    assert('无任何凭据 → 链为空数组',
      JSON.stringify(resolveSearchChain()) === '[]', JSON.stringify(resolveSearchChain()));

    const { WebSearchTool } = await import(D + 'tools/search/WebSearchTool/WebSearchTool.js');
    // 空链时**不应该发起任何网络请求**
    mockFetch([]);
    const out = await WebSearchTool.call({ query: '任意查询' }, {});
    assert('空链不发网络请求', calls.length === 0, String(calls.length));
    assert('空链 → 明确提示缺后端，而非「无结果」',
      typeof out.data === 'string'
        && out.data.includes('no search backend configured')
        && !out.data.includes('(no results for'),
      String(out.data).slice(0, 160));
    assert('提示里给出配置位置', out.data.includes('config.json'), String(out.data).slice(0, 160));
    assert('提示里劝模型别再重试', /use prior knowledge/i.test(out.data), String(out.data).slice(0, 160));
    restoreFetch();
  } finally {
    restoreFetch();
    process.env.HOME = savedHome;
    for (const [k, v] of Object.entries({
      MYTHINKNODE_API_KEY: savedKeys.api, MYTHINKNODE_SEARCH: savedKeys.search,
      MYTHINKNODE_DEEPSEEK_SEARCH_KEY: savedKeys.ds, OPENAI_BASE_URL: savedKeys.base,
      ANTHROPIC_API_KEY: savedKeys.anth,
    })) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    rmSync(tmp, { recursive: true, force: true });
  }
}

// ============================================================
console.log('\n=== 10. fmt 渲染 ===\n');
// ============================================================
{
  const mod = await import(D + 'tools/search/WebSearchTool/WebSearchTool.js');
  // fmt 未导出时退化为通过 tool 输出间接验证；已导出则直接测
  if (typeof mod.fmt === 'function') {
    const withMeta = mod.fmt({ title: 'T', url: 'https://u.example', description: 'D', date: '2026-11-17', site: 'GitHub', source: 'deepseek' });
    assert('fmt 含日期与站点', withMeta.includes('2026-11-17 · GitHub'), withMeta);
    const noMeta = mod.fmt({ title: 'T', url: 'https://u.example', description: 'D', source: 'tavily' });
    assert('无 date/site 时不渲染元信息行', !noMeta.includes('undefined') && noMeta.split('\n').length === 3,
      JSON.stringify(noMeta));
  } else {
    console.log('  ⚠️ fmt 未导出，跳过直接断言（间接覆盖见第 8 组）');
  }
}

// ============================================================
console.log(`\n=== 结果: ${PASS} passed, ${FAIL} failed ===\n`);
if (FAIL > 0) process.exit(1);
