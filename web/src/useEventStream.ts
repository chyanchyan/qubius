import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { LiveStatus } from "./ui";
import { createReconnectingStream, subscribeBoard, type BoardSubscription } from "./board-stream";

/** EventSource 的在线状态；用于断线提示和手动重连。 */
export type StreamStatus = LiveStatus;
export type StreamEvent = "start" | "open" | "error" | "fatal" | "retry";

/** 看板流地址；其它地址（带 ?session=）是详情流。 */
export const BOARD_EVENTS_URL = "/api/events";

export function isBoardEventsUrl(url: string): boolean {
  return url === BOARD_EVENTS_URL;
}

/** 纯状态迁移，方便测试；超时转 offline 由 hook 的计时器负责。 */
export function nextStreamStatus(current: StreamStatus, event: StreamEvent): StreamStatus {
  switch (event) {
    case "start":
      return "connecting";
    case "open":
      return "live";
    case "error":
      return current === "offline" ? "offline" : "reconnecting";
    case "fatal":
      return "offline";
    case "retry":
      return "connecting";
    default:
      return current;
  }
}

export interface EventStreamOptions {
  url: string;
  /** 事件名 → 处理函数；只注册一次，处理函数本身可以随渲染更新。 */
  handlers: Record<string, (event: MessageEvent) => void>;
  onOpen?: () => void;
  enabled?: boolean;
  /** 断线多久后从「重连中」变成「已断开」并给出手动重连。 */
  offlineAfterMs?: number;
}

export interface EventStreamState {
  status: StreamStatus;
  reconnect: () => void;
}

function tabVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState !== "hidden";
}

export interface OfflineTimerOptions {
  /** 断线多久后从「重连中」变成「已断开」。 */
  afterMs: number;
  onExpire: () => void;
  setTimer?: (callback: () => void, ms: number) => number;
  clearTimer?: (id: number) => void;
}

export interface OfflineTimer {
  /** 开始计时；重复调用不会重置已经开始的计时。 */
  arm: () => void;
  clear: () => void;
}

/**
 * 离线计时器：断线后只启动一次，连接恢复时取消。抽成独立对象便于
 * 在 node 测试里用 fake timers 覆盖，不依赖 React 渲染。
 */
export function createOfflineTimer(options: OfflineTimerOptions): OfflineTimer {
  const setTimer = options.setTimer ?? ((callback, ms) => window.setTimeout(callback, ms));
  const clearTimer = options.clearTimer ?? ((id) => window.clearTimeout(id));
  let timer = 0;
  return {
    arm() {
      if (timer) return;
      timer = setTimer(() => {
        timer = 0;
        options.onExpire();
      }, options.afterMs);
    },
    clear() {
      if (!timer) return;
      clearTimer(timer);
      timer = 0;
    },
  };
}

/** 把看板事件包装成处理函数期望的 MessageEvent；测试环境没有构造器时退化为对象。 */
function boardEvent(data: string): MessageEvent {
  if (typeof MessageEvent === "function") return new MessageEvent("session", { data });
  return { data } as MessageEvent;
}

/**
 * 用 EventSource 订阅服务端事件，并暴露连接状态。
 *
 * 看板流（/api/events）走 board-stream：多个页面共用一条连接，整个浏览器
 * profile 最多一条 SSE，避免多开标签把 HTTP/1.1 的 6 条连接占满。
 * 详情流（/api/events?session=）仍由本页独占，但标签隐藏时断开；回到前台
 * 重连后服务端会先发一帧 reset 完成同步，因此后台标签不再占用连接。
 */
export function useEventStream({
  url,
  handlers,
  onOpen,
  enabled = true,
  offlineAfterMs = 10_000,
}: EventStreamOptions): EventStreamState {
  const handlersRef = useRef(handlers);
  const onOpenRef = useRef(onOpen);
  useLayoutEffect(() => {
    handlersRef.current = handlers;
    onOpenRef.current = onOpen;
  });

  const [status, setStatus] = useState<StreamStatus>(() => nextStreamStatus("connecting", "start"));
  const [epoch, setEpoch] = useState(0);
  const board = isBoardEventsUrl(url);

  /* 详情流跟随标签页可见性：隐藏时断开，避免多个后台标签各占一条连接。 */
  const [visible, setVisible] = useState(tabVisible);
  useEffect(() => {
    if (board) return;
    const onVisibility = () => setVisible(tabVisible());
    document.addEventListener("visibilitychange", onVisibility);
    onVisibility();
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [board]);

  const active = enabled && (board || visible);
  const boardSubscription = useRef<BoardSubscription | null>(null);

  useEffect(() => {
    if (!active) return;
    let disposed = false;
    const offline = createOfflineTimer({
      afterMs: offlineAfterMs,
      onExpire: () => {
        if (!disposed) setStatus((current) => nextStreamStatus(current, "fatal"));
      },
    });

    setStatus((current) => nextStreamStatus(current, "start"));

    if (board) {
      const subscription = subscribeBoard({
        onEvent: (data) => handlersRef.current.session?.(boardEvent(data)),
        onOpen: () => {
          offline.clear();
          setStatus((current) => nextStreamStatus(current, "open"));
          onOpenRef.current?.();
        },
        onError: () => {
          setStatus((current) => nextStreamStatus(current, "error"));
          offline.arm();
        },
      });
      boardSubscription.current = subscription;
      return () => {
        disposed = true;
        offline.clear();
        if (boardSubscription.current === subscription) boardSubscription.current = null;
        subscription.unsubscribe();
      };
    }

    if (typeof EventSource === "undefined") {
      setStatus((current) => nextStreamStatus(current, "fatal"));
      return;
    }

    /* 非 200 响应（例如部署重启期间反代返回 502）会让浏览器直接放弃重连
       （readyState=CLOSED）；重连状态机按指数退避自动重建，也会在任何错误
       （含 CLOSED）后启动离线计时器，长时间连不上仍给出手动重连入口。 */
    const stream = createReconnectingStream({
      createSource: () => new EventSource(url),
      eventNames: Object.keys(handlersRef.current),
      onEvent: (name, event) => {
        if (disposed) return;
        handlersRef.current[name]?.(event as MessageEvent);
      },
      onOpen: () => {
        if (disposed) return;
        offline.clear();
        setStatus((current) => nextStreamStatus(current, "open"));
        onOpenRef.current?.();
      },
      onError: () => {
        if (disposed) return;
        setStatus((current) => nextStreamStatus(current, "error"));
        offline.arm();
      },
      onFatal: () => {
        if (!disposed) setStatus((current) => nextStreamStatus(current, "fatal"));
      },
    });

    /* 网络恢复时立刻重建，不用等退避计时器；浏览器自己在 CONNECTING 状态
       重试的连接不干预。 */
    const onOnline = () => stream.retryIfIdle();
    window.addEventListener("online", onOnline);

    stream.start();

    return () => {
      disposed = true;
      window.removeEventListener("online", onOnline);
      offline.clear();
      stream.stop();
    };
  }, [url, active, epoch, offlineAfterMs]);

  const reconnect = useCallback(() => {
    setStatus((current) => nextStreamStatus(current, "retry"));
    if (isBoardEventsUrl(url)) boardSubscription.current?.retry();
    else setEpoch((value) => value + 1);
  }, [url]);

  return { status, reconnect };
}
