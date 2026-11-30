/**
 * 跨标签页共享的看板事件流（/api/events）。
 *
 * 浏览器对同一 origin 的 HTTP/1.1 连接上限是 6 条。原先每个标签页会为看板
 * 开一条 EventSource，几个标签就能把连接池占满，其它请求只能排队到超时
 * （页面表现为一直 loading）。这里优先用 SharedWorker 在整个 profile 里
 * 复用一条连接；不支持 SharedWorker 时退回本标签一条，并在标签隐藏时暂停，
 * 避免多开时互相挤占。
 */

export type BoardStatus = "connecting" | "live" | "error";

export interface BoardListener {
  /** SSE 的 session 事件负载，原样转交。 */
  onEvent: (data: string) => void;
  /** 连接建立（含重连成功）；调用方据此做一次整表同步。 */
  onOpen: () => void;
  /** 连接出错；调用方据此进入重连/离线提示。 */
  onError: () => void;
}

export interface BoardSubscription {
  unsubscribe: () => void;
  /** 手动重连。SharedWorker 模式下会重建全局的那条连接。 */
  retry: () => void;
}

interface Transport {
  add: (listener: BoardListener) => () => void;
  retry: () => void;
}

const WORKER_URL = "/board-worker.js";

/* 浏览器放弃自动重连后的重建节奏：1s、2s、4s…… 上限 30s。
   再乘 50%~100% 的抖动，避免多个标签页在服务刚恢复时同时重连把它再次打满。 */
const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 30_000;
/* EventSource.CLOSED 在各浏览器都是 2；抽成常量让状态机不依赖全局构造器。 */
const SOURCE_CLOSED = 2;

/** 第 attempt 次（从 1 开始）重建前要等的毫秒数；纯函数，便于测试。 */
export function retryDelayMs(attempt: number, random: () => number = Math.random): number {
  const exponent = Math.max(0, attempt - 1);
  const base = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** exponent);
  return Math.round(base * (0.5 + random() * 0.5));
}

/** 逐个通知订阅者；一个订阅者抛错不能让同一次事件的其他订阅者收不到。 */
export function forEachListener<T>(listeners: Iterable<T>, call: (listener: T) => void): void {
  for (const listener of [...listeners]) {
    try {
      call(listener);
    } catch (error) {
      // 订阅者自身的处理错误不应静默丢失，但也不能挡住其它订阅者。
      console.error("[board-stream] 订阅者处理事件失败:", error);
    }
  }
}

/**
 * bfcache 也会触发 pagehide（persisted=true），页面之后会原样恢复；
 * MessagePort 一旦 close 无法重建，所以只有真正卸载时才关闭端口。
 */
export function shouldCloseTransportOnPageHide(persisted: boolean): boolean {
  return !persisted;
}

/** EventSource 的最小结构；测试可以注入 fake，生产用浏览器实现。 */
export interface EventSourceLike {
  readyState: number;
  addEventListener: (name: string, listener: (event: Event) => void) => void;
  close: () => void;
}

/* 重连逻辑只依赖注入的定时器/随机数，便于用 fake timers 覆盖状态机。 */
type SetTimer = (callback: () => void, ms: number) => number;
type ClearTimer = (id: number) => void;

const defaultSetTimer: SetTimer = (callback, ms) => window.setTimeout(callback, ms);
const defaultClearTimer: ClearTimer = (id) => window.clearTimeout(id);

export interface ReconnectingStreamOptions {
  /** 新建一条 SSE 连接；抛错视为致命（浏览器不支持或地址无效）。 */
  createSource: () => EventSourceLike;
  /** 每次建连后要逐条转发的命名事件。 */
  eventNames: readonly string[];
  onEvent: (name: string, event: Event) => void;
  /** 每次开始一条新连接（含重连）时回调，早于构造 EventSource。 */
  onConnecting?: () => void;
  onOpen: () => void;
  /** 任何连接错误都会回调；readyState 供调用方区分是否已被浏览器放弃。 */
  onError: (readyState: number) => void;
  /** 无法创建连接（构造器抛错）时回调。 */
  onFatal?: () => void;
  setTimer?: SetTimer;
  clearTimer?: ClearTimer;
  random?: () => number;
}

export interface ReconnectingStream {
  /** 开始连接；重复调用不会建立第二条连接。 */
  start: () => void;
  /** 停止并清理计时器；之后再 start 会重新重建。 */
  stop: () => void;
  /** 手动重连：取消退避并立即重建。 */
  retryNow: () => void;
  /** 网络恢复等场景：仅在当前没有健康连接时立即重建。 */
  retryIfIdle: () => void;
}

/**
 * 一条可自动重连的 EventSource。浏览器在非 200 响应（如反代 502）后会进入
 * CLOSED 并彻底放弃重连，这里检测到后按指数退避自己重建；CONNECTING 时
 * 浏览器仍在自动重试，不插手。同一时刻最多一条连接。
 */
export function createReconnectingStream(options: ReconnectingStreamOptions): ReconnectingStream {
  const setTimer = options.setTimer ?? defaultSetTimer;
  const clearTimer = options.clearTimer ?? defaultClearTimer;
  let source: EventSourceLike | null = null;
  let retryTimer = 0;
  let attempt = 0;
  let running = false;

  function clearRetryTimer() {
    if (!retryTimer) return;
    clearTimer(retryTimer);
    retryTimer = 0;
  }

  function closeSource() {
    const current = source;
    source = null;
    current?.close();
  }

  function scheduleRetry() {
    if (!running || retryTimer) return;
    attempt += 1;
    retryTimer = setTimer(() => {
      retryTimer = 0;
      connect();
    }, retryDelayMs(attempt, options.random));
  }

  function connect() {
    if (!running || source) return;
    options.onConnecting?.();
    let next: EventSourceLike;
    try {
      next = options.createSource();
    } catch {
      options.onFatal?.();
      return;
    }
    source = next;

    next.addEventListener("open", () => {
      if (!running || source !== next) return;
      attempt = 0;
      clearRetryTimer();
      options.onOpen();
    });
    next.addEventListener("error", () => {
      if (!running || source !== next) return;
      options.onError(next.readyState);
      if (next.readyState !== SOURCE_CLOSED) return;
      /* 先清空 source 再排期：同一个 source 上迟到的重复 error 会被
         source !== next 挡掉，不会重复建连。 */
      closeSource();
      scheduleRetry();
    });
    for (const name of options.eventNames) {
      next.addEventListener(name, (event) => {
        if (!running || source !== next) return;
        options.onEvent(name, event);
      });
    }
  }

  function retryNow() {
    if (!running) return;
    clearRetryTimer();
    attempt = 0;
    closeSource();
    connect();
  }

  function retryIfIdle() {
    if (!running) return;
    // OPEN/CONNECTING 都交给浏览器自己处理；只有已放弃（或还没建）才重建。
    if (source && source.readyState !== SOURCE_CLOSED) return;
    retryNow();
  }

  return {
    start() {
      if (running) return;
      running = true;
      // 隐藏/退订后重新开始视为一次新的连接周期，退避从头计算。
      attempt = 0;
      connect();
    },
    stop() {
      running = false;
      clearRetryTimer();
      closeSource();
    },
    retryNow,
    retryIfIdle,
  };
}

export interface LocalTransportOptions {
  /** 新建看板连接；测试注入 fake。 */
  createSource: () => EventSourceLike;
  /** 当前标签页是否可见；默认读 document。 */
  isVisible?: () => boolean;
  /** 订阅可见性变化；测试注入后可直接触发。 */
  onVisibilityChange?: (listener: () => void) => void;
  /** 订阅网络恢复；测试注入后可直接触发。 */
  onOnline?: (listener: () => void) => void;
  setTimer?: SetTimer;
  clearTimer?: ClearTimer;
  random?: () => number;
}

function defaultVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState !== "hidden";
}

function defaultVisibilityChange(listener: () => void): void {
  if (typeof document === "undefined") return;
  document.addEventListener("visibilitychange", listener);
}

function defaultOnline(listener: () => void): void {
  if (typeof window === "undefined") return;
  window.addEventListener("online", listener);
}

/**
 * 没有 SharedWorker 时的单标签实现：一条连接，标签隐藏或没有订阅者时断开。
 * 导出以便注入 fake EventSource / fake timers 测试重连状态机；生产由
 * localTransport() 包装成模块单例。
 */
export function createLocalTransport(options: LocalTransportOptions): Transport {
  const listeners = new Set<BoardListener>();
  const isVisible = options.isVisible ?? defaultVisible;
  const setTimer = options.setTimer ?? defaultSetTimer;
  let status: BoardStatus = "connecting";
  let visible = isVisible();
  let running = false;

  const stream = createReconnectingStream({
    createSource: options.createSource,
    eventNames: ["session"],
    onEvent: (_name, event) => {
      const data = (event as MessageEvent).data;
      if (typeof data !== "string") return;
      forEachListener(listeners, (listener) => listener.onEvent(data));
    },
    onConnecting: () => {
      /* 重建期间保持 connecting：此时新订阅者不该收到「已连接」的补发信号。 */
      status = "connecting";
    },
    onOpen: () => {
      status = "live";
      forEachListener(listeners, (listener) => listener.onOpen());
    },
    onError: () => {
      status = "error";
      forEachListener(listeners, (listener) => listener.onError());
    },
    onFatal: () => {
      status = "error";
      forEachListener(listeners, (listener) => listener.onError());
    },
    setTimer,
    clearTimer: options.clearTimer,
    random: options.random,
  });

  /* 只有「可见且至少有一个订阅者」才保持连接；退订/隐藏都要停掉退避循环，
     否则模块单例会替没人接收的页面一直重连。 */
  function sync() {
    const next = visible && listeners.size > 0;
    if (next === running) return;
    running = next;
    if (next) {
      stream.start();
    } else {
      /* 连接已停，旧状态不再代表任何连接；不复位的话隐藏期间新增的订阅者
         会收到过期的 live/error 补发。 */
      status = "connecting";
      stream.stop();
    }
  }

  const onVisibility = () => {
    const next = isVisible();
    if (next === visible) return;
    visible = next;
    sync();
  };
  /* 网络恢复时不用等退避计时器走完；浏览器自己在 CONNECTING 状态重试的不用管。 */
  const onOnline = () => {
    if (!visible || listeners.size === 0) return;
    stream.retryIfIdle();
  };
  (options.onVisibilityChange ?? defaultVisibilityChange)(onVisibility);
  (options.onOnline ?? defaultOnline)(onOnline);

  return {
    add(listener) {
      /* sync() 可能同步建立连接并立刻回调（例如 EventSource 构造失败触发
         onFatal）；只对 sync 之前就已经有的状态补发，避免同一订阅者收到
         两次错误。 */
      const statusBefore = status;
      listeners.add(listener);
      sync();
      /* 与 SharedWorker 的 hello 回复保持一致：已有连接时补一次状态信号。
         回调里再校验一次，隐藏/退订导致状态变化后过期信号不再触发。 */
      if (statusBefore === "live" && status === "live" && running) {
        setTimer(() => {
          if (running && status === "live" && listeners.has(listener)) listener.onOpen();
        }, 0);
      } else if (statusBefore === "error" && status === "error" && running) {
        setTimer(() => {
          if (running && status === "error" && listeners.has(listener)) listener.onError();
        }, 0);
      }
      return () => {
        listeners.delete(listener);
        sync();
      };
    },
    retry() {
      if (listeners.size === 0) return;
      stream.retryNow();
    },
  };
}

/** 没有 SharedWorker 时的单标签实现；导出便于默认接线的 smoke test。 */
export function localTransport(): Transport {
  return createLocalTransport({ createSource: () => new EventSource("/api/events") });
}

interface WorkerMessage {
  type?: string;
  status?: BoardStatus;
  data?: unknown;
  /** hello 的定向回复：只通知发起订阅的那个 listener。 */
  helloId?: number;
}

/** MessagePort 的最小结构；测试注入 fake，生产用 SharedWorker 的端口。 */
export interface MessagePortLike {
  postMessage: (message: unknown) => void;
  close: () => void;
  start?: () => void;
  onmessage: ((event: MessageEvent) => void) | null;
}

type SharedPageEvent = "pagehide" | "online" | "visibilitychange";

export interface SharedTransportOptions {
  /** 订阅页面事件；测试注入后可直接触发。 */
  listen?: (name: SharedPageEvent, listener: (event: Event) => void) => void;
  isVisible?: () => boolean;
}

function defaultListen(name: SharedPageEvent, listener: (event: Event) => void): void {
  /* visibilitychange 在 document 上触发（与单标签实现一致），其余在 window。 */
  if (name === "visibilitychange") {
    if (typeof document !== "undefined") document.addEventListener(name, listener);
    return;
  }
  if (typeof window === "undefined") return;
  window.addEventListener(name, listener);
}

/**
 * 基于 SharedWorker 端口的传输层。worker 负责唯一一条 SSE 的重连；页面侧
 * 只在「可见且 worker 不处于 live」时催一次重试（后台标签的计时器可能被
 * 浏览器节流），端口关闭只在真正卸载（非 bfcache）时发生。
 * 导出以便测试端口/窗口事件的接线。
 */
export function createSharedTransport(port: MessagePortLike, options: SharedTransportOptions = {}): Transport {
  const listeners = new Set<BoardListener>();
  const pendingHellos = new Map<number, BoardListener>();
  const listen = options.listen ?? defaultListen;
  const isVisible = options.isVisible ?? defaultVisible;
  let helloSeq = 0;
  let status: BoardStatus = "connecting";

  const notify = (listener: BoardListener, next: BoardStatus) => {
    if (!listeners.has(listener)) return;
    if (next === "live") listener.onOpen();
    else if (next === "error") listener.onError();
  };

  port.onmessage = (event: MessageEvent) => {
    const message = event.data as WorkerMessage | null;
    if (!message) return;
    if (message.type === "event" && typeof message.data === "string") {
      const data = message.data;
      forEachListener(listeners, (listener) => listener.onEvent(data));
      return;
    }
    if (message.type !== "status" || !message.status) return;
    status = message.status;
    if (typeof message.helloId === "number") {
      /* 定向回复只给发起 hello 的订阅者；订阅者已经退订时也不能广播给其他人。 */
      const listener = pendingHellos.get(message.helloId);
      pendingHellos.delete(message.helloId);
      if (listener) notify(listener, message.status);
      return;
    }
    const nextStatus = message.status;
    forEachListener(listeners, (listener) => notify(listener, nextStatus));
  };

  const onPageHide = (event: Event) => {
    if (!shouldCloseTransportOnPageHide((event as PageTransitionEvent).persisted)) return;
    try {
      port.postMessage({ type: "close" });
    } catch {
      /* 端口已关闭。 */
    }
    try {
      port.close();
    } catch {
      /* 已关闭。 */
    }
  };

  const requestRetry = () => {
    try {
      port.postMessage({ type: "retry" });
    } catch {
      /* 端口已关闭。 */
    }
  };

  /* 退订到 0 时告诉 worker 暂停：SPA 从看板页切到详情页只会退订、不会
     pagehide，端口还在；不发 pause 的话 worker 会继续为没人接收的事件重连。 */
  const requestPause = () => {
    try {
      port.postMessage({ type: "pause" });
    } catch {
      /* 端口已关闭。 */
    }
  };

  /* 网络恢复或切回前台时，worker 可能还在退避等待（后台计时器会被节流），
     催它立即重建；live 时不打扰，避免切断健康连接。没有订阅者时也不要
     让 worker 为没人接收的事件重建全局连接。 */
  const onOnline = () => {
    if (listeners.size === 0) return;
    requestRetry();
  };
  const onVisibility = () => {
    if (!isVisible() || listeners.size === 0 || status === "live") return;
    requestRetry();
  };

  listen("pagehide", onPageHide);
  listen("online", onOnline);
  listen("visibilitychange", onVisibility);

  return {
    add(listener) {
      listeners.add(listener);
      const helloId = ++helloSeq;
      pendingHellos.set(helloId, listener);
      try {
        port.postMessage({ type: "hello", helloId });
      } catch {
        pendingHellos.delete(helloId);
      }
      return () => {
        listeners.delete(listener);
        pendingHellos.delete(helloId);
        if (listeners.size === 0) requestPause();
      };
    },
    retry() {
      if (listeners.size === 0) return;
      requestRetry();
    },
  };
}

/** SharedWorker 实现；导出便于默认接线的 smoke test。 */
export function sharedTransport(): Transport | null {
  if (typeof SharedWorker === "undefined" || typeof window === "undefined") return null;
  let port: MessagePort;
  try {
    const worker = new SharedWorker(WORKER_URL);
    port = worker.port;
    port.start?.();
  } catch {
    /* 非安全上下文或浏览器不支持时退回本标签连接。 */
    return null;
  }
  return createSharedTransport(port);
}

let transport: Transport | null = null;

function getTransport(): Transport {
  if (!transport) transport = sharedTransport() ?? localTransport();
  return transport;
}

export function subscribeBoard(listener: BoardListener): BoardSubscription {
  const current = getTransport();
  const remove = current.add(listener);
  return {
    unsubscribe: remove,
    retry: () => current.retry(),
  };
}
