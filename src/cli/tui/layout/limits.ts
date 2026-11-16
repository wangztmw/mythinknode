/**
 * TUI 专属限制 — 与旧 UI 完全分开。
 * 语义上限（逻辑行/字符）供生产端使用；可视行上限供 render 层使用。
 */
import type { Breakpoint } from './breakpoints.js';
import { displayWidth, truncateToWidth } from '../text/width.js';

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** 输入框可见行数：随终端高度变化，矮屏强制 4 行 */
export function inputLines(rows: number): number {
  if (rows < 18) return 4;
  return clamp(rows - 12, 4, 12);
}

export const THOUGHT_MAX_LINES = 40;
export const THOUGHT_MAX_CHARS = 4000;
export const THOUGHT_VISIBLE_LINES = 8;

export const TOOL_PREVIEW_MAX_LINES = 8;
export const TOOL_PREVIEW_MAX_CHARS = 800;

export function toolVisibleLines(bp: Breakpoint): number {
  return bp.compact ? 4 : 6;
}

/** 队列托盘最多显示几条（固定上限，不随终端高度变化，避免矮屏把输入框挤出可视区） */
export const QUEUE_VISIBLE_ITEMS = 3;

/**
 * 底部提示行。
 *
 * `running` 必须换文案：运行中按 Enter 不是「立刻发出去」而是「入队」，
 * 不写清楚用户会以为按键失灵。`queued > 0` 时额外给出清空出口。
 */
/**
 * 底部提示行。**必须在任何宽度下都不折行。**
 *
 * 为什么强调：这个组件被当成「恒 1 行」参与动态区高度计算
 * （`ABOVE_BLOCK_HEIGHTS` / `computeInputGeometry` 那一套）。一旦文字折成两行，
 * 实际高度比 ink 记账的多 1 行 → 光标定位偏移 → 重绘后底部边框错位。
 *
 * 历史教训：`narrow` 阈值是 `< 50`，而完整提示宽约 66 列，
 * 于是 50~79 列落进「不小于 50 但也放不下 66」的夹缝，溢出折行。
 * 现在改成按可用宽度逐段降级，并用 truncateToWidth 兜底。
 */
export function hintText(
  bp: Breakpoint,
  opts: { running: boolean; queued: number; columns?: number },
): string {
  // 拿不到列数时（老调用方只传 bp 的 narrow/compact 两个布尔）退回两侧极值：
  //   narrow → 按 40 列降级（narrow 的语义就是「< 50 列」）
  //   否则   → 不降级，保持完整文案
  // 宁可偶尔折行，也不要因为缺参数把所有提示都砍成最简版。
  const cols = opts.columns ?? bp.columns ?? (bp.narrow ? 40 : Number.POSITIVE_INFINITY);
  const queueSuffix = opts.queued > 0 ? ` · 队列 ${opts.queued} 条（Ctrl+X 清空）` : '';

  // 从最完整到最精简，取第一个放得下的
  const variants = opts.running
    ? [
        `Enter 排队发送 · Esc 中断 · Ctrl+U 清行 · Ctrl+W 删词${queueSuffix}`,
        `Enter 排队发送 · Esc 中断 · Ctrl+U 清行${queueSuffix}`,
        `Enter 排队${queueSuffix}`,
        'Enter 排队',
      ]
    : [
        `Enter 发送 · ↑↓ 历史 · Ctrl+U 清行 · Ctrl+W 删词${queueSuffix}`,
        `Enter 发送 · ↑↓ 历史 · Ctrl+U 清行${queueSuffix}`,
        `Enter 发送 · ↑↓ 历史${queueSuffix}`,
        `Enter 发送${queueSuffix}`,
        'Enter 发送',
      ];

  for (const v of variants) {
    if (displayWidth(v) <= cols) return v;
  }
  // 再窄就截断（含 Unicode 宽度处理），保证不超宽
  return truncateToWidth(variants[variants.length - 1], cols);
}
