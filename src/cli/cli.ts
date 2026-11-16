/**
 * CLI — 接线层：按终端类型选择渲染模式，组装输入缓冲 + 渲染器。
 *
 * 终端选择：
 *   - iTerm2（TERM_PROGRAM=iTerm.app）→ 主屏（原生滚动 + 滚动条，iTerm2 无 nano 崩溃）
 *   - Mac 原生 Terminal 等其他 → 备用屏（grid + cell-diff 光标重绘，避开 nano 崩溃）
 *
 * 两个模式（AltScreenState / MainScreenState）+ 输入驱动（driver）独立成模块，
 * 本文件只做选择 + 接线，不混入模式逻辑。
 */
import { C, B, b, c, mdToANSI } from './render/ansi.js';
import { AltScreenState, createAltDriver } from './render/screen-state-alt.js';
import { MainScreenState, createMainDriver } from './render/screen-state-main.js';
import type { ScreenStateLike, InputDriver } from './render/types.js';
import { createRenderer } from './render/renderer.js';
import { createInputBuffer } from './input/input-buffer.js';
import { historyToBlocks } from '../session/session_history.js';
import type { ChatMessage } from '../llm/types.js';

export function createCLI() {
  const PROMPT = `${C}${B}mythinknode${b}${c} ${B}>>>${b} `;
  const isITerm2 = process.env.TERM_PROGRAM === 'iTerm.app';
  // 渲染模式：MYTHINKNODE_MODE 显式覆盖（main|alt），否则按终端类型
  //   iTerm2 → main（原生滚动 + 滚动条，无 nano 崩溃）；其他 → alt（备用屏网格，避开崩溃）
  const mode = process.env.MYTHINKNODE_MODE ?? (isITerm2 ? 'main' : 'alt');

  let ss: ScreenStateLike;
  let driver: InputDriver;
  if (mode === 'main') {
    const main = new MainScreenState(PROMPT);
    ss = main;
    driver = createMainDriver(main);
  } else {
    const alt = new AltScreenState(PROMPT);
    alt.enterAltScreen();
    // 终端尺寸变化：网格跟随重绘（否则旧尺寸的网格会错位/留空白）
    process.stdout.on('resize', () => alt.onResize());
    ss = alt;
    driver = createAltDriver(alt);
  }

  const input = createInputBuffer(ss, driver);
  const renderer = createRenderer(ss);

  return {
    setBusy: input.setBusy,
    readLine: input.readLine,
    renderResult: renderer.renderResult,
    renderError: renderer.renderError,
    startRender: renderer.startRender,
    showHelp: renderer.showHelp,
    // 备用屏启动后，banner 也要进 grid（否则 console.log 写主屏会被隐藏）
    writeLines: (text: string) => ss.writeLines(text),

    /**
     * classic 不需要全量重绘：主屏模式的 `onResize()` 会让网格重新布局，
     * 备用屏本来就是整屏重绘。历史行随 terminal scrollback 走，不重排也不影响使用。
     * 保留这个空实现，是为了让主循环不必区分两套 CLI。
     */
    redrawIfResized: (): boolean => false,

    /**
     * 恢复会话时重放历史对话。与 TUI 版共用 historyToBlocks() 的重放规则，
     * 只是这里直接写行（不走 Ink）。
     */
    restoreHistory: (messages: ChatMessage[]) => {
      const blocks = historyToBlocks(messages);
      if (blocks.length === 0) return;
      const lines: string[] = ['', `${C}── 历史对话 ──${c}`];
      for (const block of blocks) {
        if (block.kind === 'user') lines.push(`${C}${B}> ${block.text}${b}${c}`);
        else if (block.kind === 'md') lines.push(mdToANSI(block.text));
        else lines.push(`  ${C}⏺ ${block.text}${c}`);
      }
      lines.push(`${C}── 以上为历史，以下继续 ──${c}`, '');
      ss.writeLines(lines.join('\n'));
    },

    /**
     * 注册/清除中断处理器（classic 路径）。
     *
     * raw 模式下 `\x03` 会作为数据到达，由 input-buffer 识别后调用 handler；
     * cooked 模式下 Ctrl+C 是 SIGINT —— 由主程序在运行期临时接管
     * （见 Mythinknode.ts 的 runInterruptTrap）。
     */
    setInterruptHandler(fn: (() => boolean) | null): void {
      input.interruptHandler = fn;
    },

    close: input.close,
  };
}
