/* 顶栏的小图标：统一 16×16 视框，尺寸交给 CSS 跟随 --control-scale。
   描边图标用 currentColor，颜色由按钮/指示器决定。 */
import { useEffect, useState } from "react";
import type { AccessMode } from "./access-mode";
import {
  getAnalyticsStatus,
  SETTINGS_SAVED_EVENT,
  type AnalyticsState,
  type AnalyticsStatusView,
} from "./api";

const strokeIcon = {
  viewBox: "0 0 16 16",
  "aria-hidden": "true",
  focusable: "false",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.5,
  strokeLinecap: "round",
  strokeLinejoin: "round",
} as const;

/** 访问模式指示：本机是显示器，局域网是互联节点，公网是地球。 */
export function AccessModeIcon({ mode, className }: { mode: AccessMode; className?: string }) {
  if (mode === "local") {
    return (
      <svg {...strokeIcon} className={className}>
        <rect x="1.75" y="2.5" width="12.5" height="8.5" rx="1.3" />
        <path d="M5.5 13.5h5M8 11v2.5" />
      </svg>
    );
  }
  if (mode === "lan") {
    return (
      <svg {...strokeIcon} className={className}>
        <circle cx="8" cy="8" r="2.1" />
        <circle cx="3" cy="3.5" r="1.2" />
        <circle cx="13" cy="3.5" r="1.2" />
        <circle cx="3" cy="12.5" r="1.2" />
        <circle cx="13" cy="12.5" r="1.2" />
        <path d="M4.1 4.6 6.4 6.6M11.9 4.6 9.6 6.6M4.1 11.4 6.4 9.4M11.9 11.4 9.6 9.4" />
      </svg>
    );
  }
  return (
    <svg {...strokeIcon} className={className}>
      <circle cx="8" cy="8" r="6" />
      <path d="M2 8h12M8 2c1.8 1.9 2.7 4 2.7 6S9.8 12.1 8 14c-1.8-1.9-2.7-4-2.7-6S6.2 3.9 8 2Z" />
    </svg>
  );
}

/** 字号按钮：字母 A 加一个减号/加号，窄屏时代替「小」「大」。 */
export function FontSizeIcon({ direction, className }: { direction: "down" | "up"; className?: string }) {
  return (
    <svg {...strokeIcon} className={className}>
      <path d="M2.5 12.5 6 3.5l3.5 9M3.8 9.5h4.4" />
      <path d={direction === "down" ? "M11 12.5h4" : "M11 12.5h4M13 10.5v4"} />
    </svg>
  );
}

/** 顶栏「更多」菜单。 */
export function MoreIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false" fill="currentColor" className={className}>
      <circle cx="3.5" cy="8" r="1.3" />
      <circle cx="8" cy="8" r="1.3" />
      <circle cx="12.5" cy="8" r="1.3" />
    </svg>
  );
}

/** 顶栏「刷新」按钮。 */
export function RefreshIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false" fill="currentColor" className={className}>
      <path
        fillRule="evenodd"
        d="M8 3a5 5 0 1 0 4.546 2.914.5.5 0 0 1 .908-.417A6 6 0 1 1 8 2z"
      />
      <path d="M8 4.466V.534a.25.25 0 0 1 .41-.192l2.36 1.966c.12.1.12.284 0 .384L8.41 4.658A.25.25 0 0 1 8 4.466" />
    </svg>
  );
}

/** 顶栏 PostgreSQL 分析状态：数据库柱状图标，颜色由外层 data-state 决定。 */
export function AnalyticsIcon({ className }: { className?: string }) {
  return (
    <svg {...strokeIcon} className={className}>
      <ellipse cx="8" cy="3.6" rx="5" ry="1.9" />
      <path d="M3 3.6v8.8c0 1.05 2.24 1.9 5 1.9s5-.85 5-1.9V3.6" />
      <path d="M3 8c0 1.05 2.24 1.9 5 1.9s5-.85 5-1.9" />
    </svg>
  );
}

/* 分析图标的各状态说明（悬停提示和无障碍标签共用）。 */
const ANALYTICS_STATE_LABEL: Record<AnalyticsState, string> = {
  disabled: "未启用",
  connecting: "连接中",
  ok: "正常",
  degraded: "降级",
  error: "异常",
};

/** 拼出顶栏图标的提示文案：状态、目标、队列计数和最后错误。 */
export function analyticsBadgeLabel(status: AnalyticsStatusView, failed = false): string {
  const parts: string[] = [];
  parts.push(failed
    ? "PostgreSQL 分析：状态读取失败"
    : `PostgreSQL 分析：${ANALYTICS_STATE_LABEL[status.state]}`);
  if (!status.configured) parts.push("未配置连接串");
  if (status.target) parts.push(`目标 ${status.target}`);
  parts.push(`队列 ${status.queued} · 丢弃 ${status.dropped} · 已写入 ${status.written}`);
  if (status.lastError && !failed) parts.push(`最后错误：${status.lastError}`);
  return parts.join("；");
}

/* 首个响应前的占位状态：显示灰色 disabled，而不是容易误判的琥珀 connecting。 */
const DEFAULT_ANALYTICS_STATUS: AnalyticsStatusView = {
  state: "disabled",
  configured: false,
  queued: 0,
  dropped: 0,
  written: 0,
};

/*
 * 顶栏样式随组件注入：这个文件没有配套的全局 CSS，而图标要在所有页面常显。
 * 颜色全部走全局变量；四态由 data-state 驱动，connecting 用琥珀色呼吸动画。
 */
const ANALYTICS_BADGE_STYLE = `
.analytics-badge {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: calc(21px * var(--control-scale));
  height: calc(21px * var(--control-scale));
  padding: 0;
  border: none;
  border-radius: 999px;
  background: transparent;
  color: var(--muted);
  cursor: pointer;
}
.analytics-badge:hover { background: var(--hover); }
.analytics-badge:focus-visible { outline: 2px solid var(--blue); outline-offset: 1px; }
.analytics-badge-icon {
  width: calc(14px * var(--control-scale));
  height: calc(14px * var(--control-scale));
}
.analytics-badge[data-state="disabled"] { color: var(--muted); opacity: 0.65; }
.analytics-badge[data-state="connecting"] {
  color: var(--warn);
  animation: qubius-analytics-breathe 1.6s ease-in-out infinite;
}
.analytics-badge[data-state="ok"] { color: var(--green); }
.analytics-badge[data-state="degraded"] { color: var(--warn); }
.analytics-badge[data-state="error"] { color: var(--red); }
.analytics-badge::after {
  content: attr(data-tooltip);
  position: absolute;
  z-index: 30;
  top: calc(100% + calc(6px * var(--control-scale)));
  left: 0;
  width: max-content;
  max-width: min(280px, calc(100vw - 24px));
  padding: calc(5px * var(--control-scale)) calc(8px * var(--control-scale));
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--menu);
  color: var(--fg);
  font-size: var(--fs-11);
  line-height: 1.5;
  white-space: normal;
  box-shadow: 0 6px 18px #00000066;
  opacity: 0;
  visibility: hidden;
  transform: translateY(calc(-2px * var(--control-scale)));
  transition: opacity 120ms ease, transform 120ms ease;
  pointer-events: none;
}
.analytics-badge:hover::after,
.analytics-badge:focus-visible::after {
  opacity: 1;
  visibility: visible;
  transform: none;
}
@keyframes qubius-analytics-breathe {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.45; }
}
@media (prefers-reduced-motion: reduce) {
  .analytics-badge[data-state="connecting"] { animation: none; }
  .analytics-badge::after { transition: none; }
}
`;

/**
 * 分析状态图标的展示层：纯渲染，便于静态测试；状态颜色由 data-state 驱动。
 * 未配置时也常显（灰色弱化），点击进入设置页的 PostgreSQL 分析区块。
 */
export function AnalyticsBadgeView({ status, failed = false, onClick }: {
  status: AnalyticsStatusView;
  /** 最近一次状态读取失败；图标显示红色错误态。 */
  failed?: boolean;
  onClick: () => void;
}) {
  const label = analyticsBadgeLabel(status, failed);
  return (
    <>
      <style>{ANALYTICS_BADGE_STYLE}</style>
      <button
        type="button"
        className="analytics-badge"
        data-state={status.state}
        data-configured={status.configured ? "true" : "false"}
        data-tooltip={label}
        aria-label={label}
        onClick={onClick}
      >
        <AnalyticsIcon className="analytics-badge-icon" />
      </button>
    </>
  );
}

/**
 * 计算顶栏图标实际展示的状态：首个响应前用灰色 disabled 占位；
 * 读取失败时显示红色 error（即使之前是 ok）。
 */
export function resolveAnalyticsBadge(
  failed: boolean,
  status: AnalyticsStatusView | null,
): AnalyticsStatusView {
  if (failed) return { ...(status ?? DEFAULT_ANALYTICS_STATUS), state: "error" };
  return status ?? DEFAULT_ANALYTICS_STATUS;
}

/** 轮询所需的环境依赖；抽出来便于无 DOM 测试隐藏跳过、事件刷新和卸载取消。 */
export interface AnalyticsPollingHooks {
  /** 页面是否可见：隐藏时跳过这一轮。 */
  isVisible: () => boolean;
  /** 读取一次状态；signal 在卸载或下一轮开始时被取消。 */
  load: (signal: AbortSignal) => Promise<AnalyticsStatusView>;
  onStatus: (status: AnalyticsStatusView) => void;
  onError: () => void;
  /** 订阅立即刷新的触发（visibilitychange 回到可见、SETTINGS_SAVED_EVENT）。 */
  subscribe: (refresh: () => void) => () => void;
  /** 设置 30 秒定时刷新；返回取消函数。 */
  schedule: (refresh: () => void) => () => void;
}

/**
 * 启动分析状态轮询：立即刷一次，之后由 schedule 定时；页面隐藏时跳过。
 * 返回的清理函数会中止在途请求并退订所有触发。
 */
export function startAnalyticsPolling(hooks: AnalyticsPollingHooks): () => void {
  let inflight: AbortController | null = null;
  const refresh = () => {
    if (!hooks.isVisible()) return;
    inflight?.abort();
    const controller = new AbortController();
    inflight = controller;
    hooks.load(controller.signal)
      .then((next) => {
        if (!controller.signal.aborted) hooks.onStatus(next);
      })
      .catch(() => {
        if (!controller.signal.aborted) hooks.onError();
      });
  };
  refresh();
  const unsubscribe = hooks.subscribe(refresh);
  const cancelSchedule = hooks.schedule(refresh);
  return () => {
    inflight?.abort();
    unsubscribe();
    cancelSchedule();
  };
}

/**
 * 顶栏分析状态：挂载即拉一次，之后每 30 秒轮询；页面隐藏时跳过，
 * 回到可见或设置保存后立即刷新。未认证（enabled=false）时不轮询，
 * 避免后台请求反复触发 401 弹出令牌框。
 */
export function AnalyticsBadge({ onOpen, enabled = true }: {
  onOpen: () => void;
  /** 未认证时传 false，暂停轮询。 */
  enabled?: boolean;
}) {
  const [status, setStatus] = useState<AnalyticsStatusView | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!enabled) return;
    return startAnalyticsPolling({
      isVisible: () => document.visibilityState !== "hidden",
      load: getAnalyticsStatus,
      onStatus: (next) => {
        setStatus(next);
        setFailed(false);
      },
      onError: () => setFailed(true),
      subscribe: (refresh) => {
        const onVisibility = () => {
          if (document.visibilityState === "visible") refresh();
        };
        const onSaved = () => refresh();
        document.addEventListener("visibilitychange", onVisibility);
        window.addEventListener(SETTINGS_SAVED_EVENT, onSaved);
        return () => {
          document.removeEventListener("visibilitychange", onVisibility);
          window.removeEventListener(SETTINGS_SAVED_EVENT, onSaved);
        };
      },
      schedule: (refresh) => {
        const timer = window.setInterval(refresh, 30_000);
        return () => window.clearInterval(timer);
      },
    });
  }, [enabled]);

  return (
    <AnalyticsBadgeView
      status={resolveAnalyticsBadge(failed, status)}
      failed={failed}
      onClick={onOpen}
    />
  );
}
