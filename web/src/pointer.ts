/**
 * 隐藏手势（左滑/右滑）只服务触摸输入。
 *
 * 鼠标和笔是精确指针：用可见按钮等显式入口，避免拖动被当成手势，也避免
 * 抢走选择文字。判断用事件里的 pointerType，而不是屏幕宽度——触屏笔记本、
 * 接了触控板的平板都可能同时存在两种输入方式。
 */
export function isTouchPointer(event: { pointerType: string }): boolean {
  return event.pointerType === "touch";
}

/**
 * 打开会话时是否自动聚焦输入框：只有主指针是精确指针且支持悬停的
 * 桌面键鼠环境才聚焦；手机、平板聚焦会唤起软键盘，改用聚焦标题。
 * 按输入能力而不是屏宽判断，触屏笔记本的主指针仍是鼠标，照常聚焦。
 */
export function shouldAutoFocusComposer(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(hover: hover) and (pointer: fine)").matches;
}
