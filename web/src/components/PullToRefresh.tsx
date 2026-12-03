import { useEffect, useRef } from "react";
import {
  PULL_REFRESH_THRESHOLD,
  pullAxis,
  pullDistance,
  shouldTriggerRefresh,
  type PullAxis,
} from "../pull-to-refresh";
import "./PullToRefresh.css";

/** 不作为下拉起点的区域：表单控件、折叠标题、终端，以及浮层里的菜单/对话框。 */
const IGNORE_SELECTOR = [
  "input",
  "textarea",
  "select",
  "button",
  "a[href]",
  "summary",
  "[contenteditable]",
  ".xterm",
  ".terminal-page",
  "[role='dialog']",
  "[role='menu']",
  ".dialog-backdrop",
  ".lightbox",
].join(",");

/** 只有主内容区（页面/会话记录）里的下拉才接管，避免在输入区或顶栏误触。 */
const CONTENT_SELECTOR = ".page, .thread";

function canStartFrom(target: Element): boolean {
  if (!target.closest(CONTENT_SELECTOR)) return false;
  if (target.closest(IGNORE_SELECTOR)) return false;
  /* 从触摸点往上，任何已经滚动的祖先都说明这一下应该先滚动内容，不能刷新。 */
  for (let node: Element | null = target; node; node = node.parentElement) {
    if (node.scrollTop > 0) return false;
  }
  return true;
}

/**
 * 手机/平板的下拉刷新：在页面/会话滚动区顶部继续往下拉，松手重新加载整页。
 * 只在主指针是触摸时启用（见 supportsPullToRefresh）；桌面继续用顶栏按钮。
 * 指示器叠在内容区顶部，跟手下移，越过阈值后变色并提示松手。
 */
export function PullToRefresh({ enabled }: { enabled: boolean }) {
  const indicatorRef = useRef<HTMLDivElement>(null);
  const labelRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!enabled) return;
    const indicator = indicatorRef.current;
    const label = labelRef.current;
    if (!indicator || !label) return;

    let gesture: { x: number; y: number; axis: PullAxis; distance: number } | null = null;
    let refreshing = false;
    /* 松手后紧跟的 click 会落到被拖动的元素上；在这个时间点前吞掉一次。 */
    let suppressClickUntil = 0;
    let refreshTimer = 0;

    const paint = (distance: number) => {
      indicator.style.setProperty("--ptr-offset", `${distance}px`);
      const ready = shouldTriggerRefresh(distance);
      indicator.dataset.state = distance <= 0 ? "idle" : ready ? "ready" : "pulling";
      label.textContent = ready ? "松开刷新" : "下拉刷新";
    };

    const onStart = (event: TouchEvent) => {
      if (refreshing) return;
      /* 新一次触摸一开始就解除上一次的 click 抑制，避免吞掉之后的正常点按。 */
      suppressClickUntil = 0;
      const touch = event.touches.length === 1 ? event.touches[0] : null;
      const target = event.target instanceof Element ? event.target : null;
      if (!touch || !target || !canStartFrom(target)) {
        gesture = null;
        return;
      }
      gesture = { x: touch.clientX, y: touch.clientY, axis: "pending", distance: 0 };
      paint(0);
    };

    const onMove = (event: TouchEvent) => {
      const current = gesture;
      if (!current || refreshing) return;
      const touch = event.touches.length === 1 ? event.touches[0] : null;
      if (!touch) {
        gesture = null;
        paint(0);
        return;
      }
      const dx = touch.clientX - current.x;
      const dy = touch.clientY - current.y;
      if (current.axis === "pending") current.axis = pullAxis(dx, dy);
      if (current.axis === "pending") return;
      if (current.axis === "none") {
        gesture = null;
        return;
      }
      /* 反向上推说明用户想正常滚动，交回浏览器。 */
      if (dy <= 0) {
        gesture = null;
        paint(0);
        return;
      }
      /* 阻止 iOS/安卓的整页回弹和浏览器自带下拉刷新，指示器自己跟手。 */
      if (event.cancelable) event.preventDefault();
      current.distance = pullDistance(dy);
      paint(current.distance);
    };

    const finish = (cancelled: boolean) => {
      const current = gesture;
      gesture = null;
      if (!current || current.axis !== "pull") {
        if (!refreshing) paint(0);
        return;
      }
      if (!cancelled && shouldTriggerRefresh(current.distance)) {
        refreshing = true;
        suppressClickUntil = performance.now() + 600;
        indicator.dataset.state = "refreshing";
        label.textContent = "刷新中…";
        indicator.style.setProperty("--ptr-offset", `${PULL_REFRESH_THRESHOLD}px`);
        /* 先让「刷新中」画出来，再整页重载拿最新构建。 */
        refreshTimer = window.setTimeout(() => window.location.reload(), 120);
        return;
      }
      /* 已经拉起来但没到阈值：同样吞掉松手后的 click，避免误点被拖过的列表行。 */
      if (!cancelled && current.distance > 0) suppressClickUntil = performance.now() + 600;
      paint(0);
    };

    const onEnd = () => finish(false);
    const onCancel = () => finish(true);
    const onClickCapture = (event: MouseEvent) => {
      if (performance.now() > suppressClickUntil) return;
      suppressClickUntil = 0;
      event.preventDefault();
      event.stopPropagation();
    };

    document.addEventListener("touchstart", onStart, { passive: true });
    document.addEventListener("touchmove", onMove, { passive: false });
    document.addEventListener("touchend", onEnd);
    document.addEventListener("touchcancel", onCancel);
    document.addEventListener("click", onClickCapture, true);
    return () => {
      document.removeEventListener("touchstart", onStart);
      document.removeEventListener("touchmove", onMove);
      document.removeEventListener("touchend", onEnd);
      document.removeEventListener("touchcancel", onCancel);
      document.removeEventListener("click", onClickCapture, true);
      window.clearTimeout(refreshTimer);
      indicator.dataset.state = "idle";
      indicator.style.setProperty("--ptr-offset", "0px");
    };
  }, [enabled]);

  return (
    <div ref={indicatorRef} className="ptr-indicator" data-state="idle" aria-hidden="true">
      <svg className="ptr-icon" viewBox="0 0 16 16" fill="currentColor" focusable="false">
        <path
          fillRule="evenodd"
          d="M8 3a5 5 0 1 0 4.546 2.914.5.5 0 0 1 .908-.417A6 6 0 1 1 8 2z"
        />
        <path d="M8 4.466V.534a.25.25 0 0 1 .41-.192l2.36 1.966c.12.1.12.284 0 .384L8.41 4.658A.25.25 0 0 1 8 4.466" />
      </svg>
      <span ref={labelRef} className="ptr-label">下拉刷新</span>
    </div>
  );
}
