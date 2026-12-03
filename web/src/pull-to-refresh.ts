/** 下拉刷新的纯计算部分；DOM 手势在 components/PullToRefresh.tsx。 */

/** 触发刷新的有效位移（已经过阻尼）。 */
export const PULL_REFRESH_THRESHOLD = 56;

/** 指示器最多跟手下移的距离，避免拉得过长盖住内容。 */
export const PULL_REFRESH_MAX = 120;

/** 手指位移到指示器位移的阻尼系数。 */
const PULL_REFRESH_RATIO = 0.7;

/** 判定主方向前的死区，和会话列表左滑保持一致。 */
export const PULL_REFRESH_SLOP = 8;

export type PullAxis = "pending" | "pull" | "none";

/** 手指位移换算成指示器位移：按阻尼系数线性缩小并封顶。 */
export function pullDistance(raw: number): number {
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return Math.min(PULL_REFRESH_MAX, raw * PULL_REFRESH_RATIO);
}

/** 松手时有效位移达到阈值才刷新。 */
export function shouldTriggerRefresh(distance: number): boolean {
  return distance >= PULL_REFRESH_THRESHOLD;
}

/**
 * 先分清手势主方向：向下为主才向下拉刷新；横向、向上都留给正常滚动。
 * 死区内返回 pending，等下一次 move 再判。
 */
export function pullAxis(dx: number, dy: number): PullAxis {
  if (Math.abs(dx) < PULL_REFRESH_SLOP && Math.abs(dy) < PULL_REFRESH_SLOP) return "pending";
  return dy > 0 && dy >= Math.abs(dx) ? "pull" : "none";
}

/**
 * 主指针是触摸时才启用下拉刷新，并隐藏顶栏刷新按钮。
 * 用 pointer: coarse 而不是屏宽：触屏笔记本的主指针仍是鼠标，继续保留按钮。
 */
export function supportsPullToRefresh(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(pointer: coarse)").matches;
}
