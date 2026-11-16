// 全量重绘回归测试 —— 「换显示器后界面不重排」
//
// 用法: npm run build && node test/test-tui-redraw.mjs
//
// ## 为什么需要这个测试
//
// `<Static>` 的输出是**一次性写入 stdout** 的。ink 的 `resized()` 只清动态区
// 那一帧（`this.log.clear()`），历史留在终端里，宽度永远是当初写出去的那个。
// 于是用户从外接显示器切到笔记本窗口时，看到「什么都没变」。
//
// 唯一的解是：清屏 + 让 `<Static>` 重挂载，把历史按新宽度重放一遍。
// 本测试守住四件事：
//   1. `<Static>` 的 key 必须绑定 redrawEpoch（否则重挂载不会发生）
//   2. 尺寸变了才重绘，没变不重绘（避免白白清屏）
//   3. Ctrl+L 与输入 `/r` 都能触发
//   4. hintText 在任何宽度下都不超宽（否则折行 → 高度错配 → 边框错位）
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

let PASS = 0, FAIL = 0;
function assert(name, cond, detail) {
  if (cond) { PASS++; console.log(`  ✅ ${name}`); }
  else { FAIL++; console.log(`  ❌ ${name}${detail ? ` — ${detail}` : ''}`); }
}

const here = dirname(fileURLToPath(import.meta.url));
const SRC = join(here, '../src');
const D = new URL('../dist/', import.meta.url).pathname;

/** 剥注释：结构断言必须先做这一步，否则自己写的解释性注释会命中
 *  （L11 教训，本项目已踩过 3 次） */
function stripComments(s) {
  return s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

const read = (p) => readFileSync(join(SRC, p), 'utf8');

const React = (await import('react')).default;
const { render } = await import('ink');
const { TuiStore } = await import(D + 'cli/tui/store.js');
const { SessionApp } = await import(D + 'cli/tui/SessionApp.js');
const { WindowSizeProvider } = await import(D + 'cli/tui/layout/window-size.js');
const { hintText } = await import(D + 'cli/tui/layout/limits.js');
const { displayWidth } = await import(D + 'cli/tui/text/width.js');
const { getBreakpoint } = await import(D + 'cli/tui/layout/breakpoints.js');

// ============================================================
// 1. store 层：redrawEpoch / fullRedraw / redrawIfResized
// ============================================================
console.log('\n=== 1. store 的重绘入口 ===');
{
  // ⚠️ 拦截 stdout.write 期间不能 console.log —— 测试自己的输出也会被吞掉，
  // 失败的断言就看不到原因了（第一版正是这么写的，3 条失败全部静默）。
  // 所以：先收集断言，恢复 write 之后再打印。
  const orig = process.stdout.write.bind(process.stdout);
  const origCols = process.stdout.columns;
  const found = [];
  const collect = (name, cond, detail) => found.push({ name, cond, detail });

  let wrote = '';
  process.stdout.write = (s) => { wrote += String(s); return true; };

  const store = new TuiStore();
  collect('初始 redrawEpoch = 0', store.getSnapshot().redrawEpoch === 0, `实际 ${store.getSnapshot().redrawEpoch}`);

  store.requestRedraw();
  collect('requestRedraw 让 epoch +1', store.getSnapshot().redrawEpoch === 1);

  wrote = '';
  collect('尺寸未变时 redrawIfResized 返回 false', store.redrawIfResized() === false);
  collect('尺寸未变时不写清屏序列', !wrote.includes('\x1b[2J'), JSON.stringify(wrote.slice(0, 40)));

  // 模拟尺寸变化（继续拦截 write 以捕获清屏序列）
  Object.defineProperty(process.stdout, 'columns', { value: 120, configurable: true, writable: true });
  wrote = '';
  const changed2 = store.redrawIfResized();
  collect('尺寸变化时 redrawIfResized 返回 true', changed2 === true);
  collect('清屏序列含 ESC[2J（清可见屏）', wrote.includes('\x1b[2J'));
  collect('清屏序列含 ESC[3J（清 scrollback）', wrote.includes('\x1b[3J'));
  collect('清屏序列含 ESC[H（光标归位）', wrote.includes('\x1b[H'));

  wrote = '';
  collect('同尺寸连续调用第二次不重绘', store.redrawIfResized() === false);

  Object.defineProperty(process.stdout, 'columns', { value: origCols, configurable: true, writable: true });
  process.stdout.write = orig;

  for (const { name, cond, detail } of found) assert(name, cond, detail);
}

// ============================================================
// 2. 源码结构：Static 的 key 必须绑定 redrawEpoch
// ============================================================
console.log('\n=== 2. 结构不变量 ===');
{
  const app = stripComments(read('cli/tui/SessionApp.tsx'));
  assert('★ <Static> 的 key 绑定 redrawEpoch', /<Static\s+key=\{state\.redrawEpoch\}/.test(app),
    '没有它重挂载不会发生，历史永远不重排');

  assert('Ctrl+L 分支存在', /key\.ctrl\s*&&\s*input\s*===\s*'l'/.test(app));
  assert('Ctrl+L 调用 fullRedraw', /key\.ctrl\s*&&\s*input\s*===\s*'l'[\s\S]{0,120}fullRedraw\(\)/.test(app));

  const idxCtrlL = app.indexOf("input === 'l'");
  const idxEscape = app.indexOf('key.escape');
  assert('Ctrl+L 在 Esc 处理之前（先重绘再谈中断）', idxCtrlL >= 0 && idxEscape > idxCtrlL,
    `ctrl+l@${idxCtrlL} escape@${idxEscape}`);

  // `/r` 改成「静默 3 秒后才触发」的防抖，逻辑搬到了 hold-trigger.ts。
  assert('/r 通过防抖触发器判定（不在输入回调里直接触发）',
    /holdTriggerRef\.current\?\.onInput/.test(app),
    '直接 redrawIfResized 的话打一个 /r 就立刻刷新，不符合「静默 3 秒」');
  assert('/r 不再在输入回调里直接调 redrawIfResized',
    !/getSnapshot\(\)\.input\s*===\s*'\/r'[\s\S]{0,200}redrawIfResized/.test(app));
  assert('防抖触发器在卸载时 dispose',
    /useEffect\(\(\)\s*=>\s*\(\)\s*=>\s*holdTriggerRef\.current\?\.dispose\(\)/.test(app),
    '不 dispose 的话组件卸载后计时器还会 fire 一次');
  assert('防抖用 REDRAW_HOLD_MS = 3000',
    /REDRAW_HOLD_MS\s*=\s*3_000/.test(read('cli/tui/input/hold-trigger.ts')));

  const storeSrc = stripComments(read('cli/tui/store.ts'));
  assert('redrawEpoch 是 state 字段', /redrawEpoch:\s*number/.test(storeSrc));
  assert('EMPTY 初始化 redrawEpoch: 0', /redrawEpoch:\s*0/.test(storeSrc));
  assert('store 有 onClearScreen 注入点', /onClearScreen/.test(storeSrc));
  assert('fullRedraw 先清屏再 onClearScreen 再 requestRedraw',
    /fullRedraw\(\)[\s\S]{0,600}process\.stdout\.write\('\\x1b\[2J\\x1b\[3J\\x1b\[H'\)[\s\S]{0,300}onClearScreen[\s\S]{0,200}requestRedraw/.test(storeSrc),
    '顺序反了 ink 会按旧帧高度往上移，写到屏幕外');
}

// ============================================================
// 3. 接线：主循环在回合结束调用
// ============================================================
console.log('\n=== 3. 主循环接线 ===');
{
  const main = stripComments(read('Mythinknode.ts'));
  assert('★ 主循环 finally 里调 redrawIfResized', /finally[\s\S]{0,900}redrawIfResized\?\.\(\)/.test(main));
  assert('redrawIfResized 调用被 try/catch 包住（重绘失败不影响主循环）',
    /try\s*\{\s*cli\.redrawIfResized\?\.\(\);?\s*\}\s*catch/.test(main));

  const classic = stripComments(read('cli/cli.ts'));
  assert('classic CLI 提供 redrawIfResized（返回 false）', /redrawIfResized:\s*\(\):\s*boolean\s*=>\s*false/.test(classic));

  const tui = stripComments(read('cli/tui/session.tsx'));
  assert('TUI CLI 暴露 redrawIfResized', /redrawIfResized\(\):\s*boolean/.test(tui));
  assert('TUI CLI 注入 onClearScreen → instance.clear()',
    /onClearScreen\s*=\s*\(\)\s*=>\s*instance\.clear\(\)/.test(tui));
}

// ============================================================
// 4. hintText：任何宽度都不超宽（这是重绘后边框错位的根因）
// ============================================================
console.log('\n=== 4. hintText 不超宽 ===');
{
  const widths = [10, 20, 30, 40, 49, 50, 60, 66, 70, 79, 80, 100, 120, 200];
  for (const w of widths) {
    const bp = getBreakpoint(w, 40);
    for (const running of [false, true]) {
      for (const queued of [0, 2]) {
        const t = hintText(bp, { running, queued, columns: w });
        const dw = displayWidth(t);
        assert(`${w} 列 running=${running} queued=${queued} 不超宽`,
          dw <= w, `显示宽 ${dw} > ${w}：「${t}」`);
      }
    }
  }
  // 具体回归：60 列曾经溢出（旧实现只分 narrow<50 和完整版两档，完整版宽约 66）
  const t60 = hintText(getBreakpoint(60, 40), { running: false, queued: 0, columns: 60 });
  assert('★ 60 列不再输出 66 宽的完整版', displayWidth(t60) <= 60, `「${t60}」宽 ${displayWidth(t60)}`);
  const t40 = hintText(getBreakpoint(40, 40), { running: false, queued: 0, columns: 40 });
  assert('40 列降级到精简版', displayWidth(t40) <= 40, `「${t40}」`);
  // 大屏仍应给出完整提示（不能为了不溢出把功能也砍了）
  const t120 = hintText(getBreakpoint(120, 40), { running: false, queued: 0, columns: 120 });
  assert('120 列仍给出完整提示（含 Ctrl+W）', t120.includes('Ctrl+W'), `「${t120}」`);
  const tRun = hintText(getBreakpoint(120, 40), { running: true, queued: 0, columns: 120 });
  assert('运行中的提示保留 Esc 中断说明', tRun.includes('Esc 中断'), `「${tRun}」`);

  // ---- 整行预算：hintText + 右侧「Ctrl+C 退出」必须 ≤ columns ----
  // 这是本次真正的溢出源：hintText 自己 48 宽没问题，但 SessionApp 用
  // justifyContent="space-between" 又拼了一个 12 宽的标签 → 60 列变 61 → 折行。
  // 所以断言「整行」，不是断言「hintText 自己」。
  const RIGHT_RESERVE = 13;   // 'Ctrl+C 退出' 显示宽 12 + 1 列间隙
  for (const w of [50, 60, 66, 70, 79, 80, 100]) {
    const bp = getBreakpoint(w, 40);
    for (const running of [false, true]) {
      for (const queued of [0, 2]) {
        const t = hintText(bp, { running, queued, columns: w - RIGHT_RESERVE });
        const total = displayWidth(t) + RIGHT_RESERVE;
        assert(`${w} 列 整行（提示+右侧标签）不超宽`, total <= w, `总计 ${total} > ${w}：「${t}」`);
      }
    }
  }

  // ---- 结构：SessionApp 必须预留右侧标签宽度 ----
  const appSrc = stripComments(read('cli/tui/SessionApp.tsx'));
  assert('★ SessionApp 给右侧「Ctrl+C 退出」预留了宽度',
    /HINT_RIGHT_RESERVE/.test(appSrc) && /columns\s*-\s*\(bp\.narrow\s*\?\s*0\s*:\s*HINT_RIGHT_RESERVE\)/.test(appSrc),
    '不预留的话 60 列会 48+13=61 折行');
}

// ============================================================
// 4b. 防抖触发器：/r 静默 3 秒才生效
// ============================================================
console.log('\n=== 4b. /r 防抖（假计时器，不真等 3 秒）===');
{
  const { createHoldTrigger, isRedrawShortcut, REDRAW_HOLD_MS } =
    await import(D + 'cli/tui/input/hold-trigger.js');

  // 可控假计时器：手动决定什么时候「时间到」
  function makeClock() {
    let seq = 0;
    const pending = new Map();   // handle -> fn
    return {
      setTimer(fn) { const h = ++seq; pending.set(h, fn); return h; },
      clearTimer(h) { pending.delete(h); },
      get count() { return pending.size; },
      fireAll() { const fns = [...pending.values()]; pending.clear(); for (const f of fns) f(); },
    };
  }

  assert('/r 被识别为快捷（isRedrawShortcut）', isRedrawShortcut('/r') === true);
  assert('/r1 不算快捷', isRedrawShortcut('/r1') === false);
  assert('/ 不算快捷', isRedrawShortcut('/') === false);
  assert('REDRAW_HOLD_MS = 3000', REDRAW_HOLD_MS === 3000);

  // --- 场景 1：打完 /r 静默满 3 秒 → 触发一次 ---
  {
    const clock = makeClock();
    let fired = 0;
    const h = createHoldTrigger({ shouldArm: isRedrawShortcut, onFire: () => fired++, delayMs: 3000, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
    h.onInput('/'); assert('输入 / 不装计时器', clock.count === 0);
    h.onInput('/r'); assert('输入 /r 装了 1 个计时器', clock.count === 1);
    assert('未到时间时不触发', fired === 0);
    clock.fireAll();
    assert('★ 静默满 3 秒后触发一次', fired === 1);
    assert('触发后计时器消失（不是周期性）', clock.count === 0);
  }

  // --- 场景 2：连续输入会重置计时（防抖核心）---
  {
    const clock = makeClock();
    let fired = 0;
    const h = createHoldTrigger({ shouldArm: isRedrawShortcut, onFire: () => fired++, delayMs: 3000, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
    h.onInput('/r');
    assert('装了一个计时器', clock.count === 1);
    h.onInput('/r1');                    // 又打字了 → 不该再算 /r
    assert('★ 输入变成 /r1 后取消计时器', clock.count === 0);
    clock.fireAll();
    assert('★ 取消后不会触发', fired === 0);
    h.onInput('/');                      // 退格回 '/'
    assert('回到 / 仍不装', clock.count === 0);
    h.onInput('/r');                     // 又变回 /r
    assert('再次变成 /r 重新装计时器', clock.count === 1);
    clock.fireAll();
    assert('这次触发了', fired === 1);
  }

  // --- 场景 3：反复输入 /r 时不累积多个触发 ---
  {
    const clock = makeClock();
    let fired = 0;
    const h = createHoldTrigger({ shouldArm: isRedrawShortcut, onFire: () => fired++, delayMs: 3000, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
    for (let i = 0; i < 5; i++) h.onInput('/r');
    assert('★ 重复输入 /r 只保留 1 个待触发', clock.count === 1);
    clock.fireAll();
    assert('★ 只触发 1 次（不累积）', fired === 1);
  }

  // --- 场景 4：dispose 取消待触发 ---
  {
    const clock = makeClock();
    let fired = 0;
    const h = createHoldTrigger({ shouldArm: isRedrawShortcut, onFire: () => fired++, delayMs: 3000, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
    h.onInput('/r');
    assert('dispose 前有 pending', h.isPending() === true);
    h.dispose();
    assert('★ dispose 后计时器被清掉', clock.count === 0);
    assert('dispose 后 isPending 为 false', h.isPending() === false);
    clock.fireAll();
    assert('★ dispose 后不会触发（组件卸载不会改 store）', fired === 0);
  }

  // --- 场景 5：非 /r 输入从不装计时器（零空转）---
  {
    const clock = makeClock();
    let fired = 0;
    const h = createHoldTrigger({ shouldArm: isRedrawShortcut, onFire: () => fired++, delayMs: 3000, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
    for (const t of ['你好', '帮我看看', '/help', '/resume']) h.onInput(t);
    assert('★ 普通输入全程不装计时器（没有任何后台计时）', clock.count === 0);
    assert('普通输入不会触发', fired === 0);
  }
}

// ============================================================
// 5. 端到端：真实渲染 → 改宽度 → 重绘 → 行宽跟随
// ============================================================
console.log('\n=== 5. 端到端：重绘后行宽跟随新宽度 ===');
{
  class FakeStdout extends EventEmitter {
    constructor(columns) { super(); this.columns = columns; this.rows = 40; this.isTTY = true; this.buf = ''; }
    write(s) { this.buf += s; return true; }
  }
  class FakeStdin extends EventEmitter {
    constructor() { super(); this.isTTY = true; this.rawMode = false; }
    setRawMode(v) { this.rawMode = v; return this; }
    setEncoding() { return this; } resume() { return this; } pause() { return this; }
    ref() { return this; } unref() { return this; } read() { return null; }
  }

  const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
  const OSC = /\x1b\][^\x07]*\x07/g;
  const strip = (s) => s.replace(OSC, '').replace(ANSI, '');

  async function renderOnce(store, columns) {
    const stdout = new FakeStdout(columns);
    const inst = render(
      React.createElement(WindowSizeProvider, null, React.createElement(SessionApp, { store })),
      { stdout, stderr: new FakeStdout(columns), stdin: new FakeStdin(), debug: false, patchConsole: false, exitOnCtrlC: false },
    );
    await new Promise(r => setTimeout(r, 300));
    const before = stdout.buf.length;
    store.requestRedraw();
    await new Promise(r => setTimeout(r, 300));
    const delta = stdout.buf.slice(before);
    inst.unmount();
    return strip(delta);
  }

  const store = new TuiStore();
  const p = store.readLine();
  store.insert('hi'); store.submit();
  await p;
  store.append('system', '一条比较长的历史行内容，用来验证宽度跟随表现是否正常。'.repeat(2));

  const narrow = await renderOnce(store, 60);
  const lines = narrow.split('\n').filter(l => l.trim());
  const maxW = Math.max(...lines.map(l => displayWidth(l)), 0);
  assert('★ 60 列重绘后没有超过 60 宽的行', maxW <= 60, `最长 ${maxW}`);
  assert('重绘确实输出了内容', lines.length > 0, `${lines.length} 行`);

  const wide = await renderOnce(store, 120);
  const wl = wide.split('\n').filter(l => l.trim());
  const maxW2 = Math.max(...wl.map(l => displayWidth(l)), 0);
  assert('120 列重绘后没有超过 120 宽的行', maxW2 <= 120, `最长 ${maxW2}`);
  assert('120 列能显示出比 60 列更长的行（真的重排了，不是照搬）',
    maxW2 > maxW || wl.length < lines.length,
    `60列最长${maxW}/${lines.length}行  120列最长${maxW2}/${wl.length}行`);
}

// ============================================================
console.log(`\n总计: ${PASS} 通过, ${FAIL} 失败`);
process.exit(FAIL > 0 ? 1 : 0);
