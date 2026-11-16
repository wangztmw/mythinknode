/**
 * 防抖触发器 —— 「输入停止满 N 毫秒后才执行一次」。
 *
 * ## 为什么要单独成文件
 *
 * 它有三个特点，混在组件里很难验证：
 *   1. 每次输入都**重置**计时（连续输入时永远不触发）
 *   2. 触发一次后就**消失**（不是周期性）
 *   3. 必须在卸载时**取消**（否则组件卸载后还会 fire 一次）
 *
 * 所以这里做成纯逻辑 + 时间函数可注入，测试不必真的等 3 秒。
 *
 * ## 与轮询的区别（重要）
 *
 *   轮询  setInterval：常驻，每 N ms 醒一次问「变了吗」→ 空转
 *   防抖  setTimeout：只在输入发生时存在，静默满 N ms 后执行一次 → 无空转
 *
 * 用户要求「输入 /r 持续 3 秒无变化才检测」属于后者。
 */

export interface HoldTrigger {
  /** 输入变化时调用。会取消上一次待触发的计时并重新开始。 */
  onInput(input: string): void;
  /** 立即取消待触发的计时（卸载时调用）。 */
  dispose(): void;
  /** 测试用：当前是否有待触发的计时 */
  isPending(): boolean;
}

export interface HoldTriggerOptions {
  /** 触发条件：只有满足它才装计时器 */
  shouldArm: (input: string) => boolean;
  /** 静默满 delayMs 后执行一次 */
  onFire: () => void;
  delayMs: number;
  /** 可注入，测试用假计时器避免真等 */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export function createHoldTrigger(opts: HoldTriggerOptions): HoldTrigger {
  const setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));

  let handle: unknown = null;

  const cancel = () => {
    if (handle !== null) {
      clearTimer(handle);
      handle = null;
    }
  };

  return {
    onInput(input: string): void {
      // 每次输入都取消上一次 —— 这是「防抖」的核心：
      // 连续打字时计时器被反复重置，永远不会走到触发那一步。
      cancel();
      if (!opts.shouldArm(input)) return;

      handle = setTimer(() => {
        handle = null;
        opts.onFire();
      }, opts.delayMs);
    },

    dispose(): void {
      cancel();
    },

    isPending(): boolean {
      return handle !== null;
    },
  };
}

/** `/r` 重绘快捷键的静默时长 */
export const REDRAW_HOLD_MS = 3_000;

/** 输入框内容是否恰好是重绘快捷键 */
export function isRedrawShortcut(input: string): boolean {
  return input === '/r';
}
