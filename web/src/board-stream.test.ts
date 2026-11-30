import assert from "node:assert/strict";
import test from "node:test";
import {
  createLocalTransport,
  createReconnectingStream,
  createSharedTransport,
  forEachListener,
  localTransport,
  retryDelayMs,
  sharedTransport,
  shouldCloseTransportOnPageHide,
  type BoardListener,
  type EventSourceLike,
  type MessagePortLike,
} from "./board-stream";

/* ---------------- 测试替身：EventSource / 定时器 ---------------- */

interface FakeSource extends EventSourceLike {
  closed: boolean;
  emit: (name: string, event?: Event) => void;
}

function sourceFactory() {
  const sources: FakeSource[] = [];
  function createSource(): EventSourceLike {
    const handlers = new Map<string, Array<(event: Event) => void>>();
    const source: FakeSource = {
      readyState: 0,
      closed: false,
      addEventListener(name, listener) {
        const list = handlers.get(name) ?? [];
        list.push(listener);
        handlers.set(name, list);
      },
      close() {
        source.closed = true;
        source.readyState = 2;
      },
      emit(name, event = {} as Event) {
        for (const listener of [...(handlers.get(name) ?? [])]) listener(event);
      },
    };
    sources.push(source);
    return source;
  }
  return { sources, createSource };
}

interface FakeTimer {
  id: number;
  ms: number;
  cleared: boolean;
  fired: boolean;
  fn: () => void;
}

function fakeTimers() {
  const timers: FakeTimer[] = [];
  let nextId = 1;
  return {
    timers,
    setTimer(callback: () => void, ms: number): number {
      const timer: FakeTimer = {
        id: nextId,
        ms,
        cleared: false,
        fired: false,
        fn: () => {
          timer.fired = true;
          callback();
        },
      };
      nextId += 1;
      timers.push(timer);
      return timer.id;
    },
    clearTimer(id: number) {
      const timer = timers.find((item) => item.id === id);
      if (timer) timer.cleared = true;
    },
    /** 退避计时器（0ms 的状态补发不算）。 */
    pendingRetry(): FakeTimer[] {
      return timers.filter((timer) => !timer.cleared && !timer.fired && timer.ms > 0);
    },
  };
}

function makeListener(log: string[] = []): BoardListener {
  return {
    onEvent: (data) => log.push(`event:${data}`),
    onOpen: () => log.push("open"),
    onError: () => log.push("error"),
  };
}

/** 临时安装浏览器全局，用于默认接线的 smoke test；结束后原样恢复。 */
function withGlobals(values: Record<string, unknown>, run: () => void): void {
  const globals = globalThis as unknown as Record<string, unknown>;
  const saved = new Map<string, { existed: boolean; value: unknown }>();
  for (const [key, value] of Object.entries(values)) {
    saved.set(key, { existed: key in globals, value: globals[key] });
    globals[key] = value;
  }
  try {
    run();
  } finally {
    for (const [key, previous] of saved) {
      if (previous.existed) globals[key] = previous.value;
      else delete globals[key];
    }
  }
}

/* ---------------- 退避计算 ---------------- */

test("重连退避：1s → 2s → 4s …… 上限 30s（随机数取 1 时不抖动）", () => {
  const full = () => 1;
  assert.equal(retryDelayMs(1, full), 1_000);
  assert.equal(retryDelayMs(2, full), 2_000);
  assert.equal(retryDelayMs(3, full), 4_000);
  assert.equal(retryDelayMs(4, full), 8_000);
  assert.equal(retryDelayMs(5, full), 16_000);
  assert.equal(retryDelayMs(6, full), 30_000);
  assert.equal(retryDelayMs(20, full), 30_000);
});

test("重连退避：每次等待带 50%~100% 的抖动", () => {
  assert.equal(retryDelayMs(1, () => 0), 500);
  assert.equal(retryDelayMs(1, () => 0.5), 750);
  assert.equal(retryDelayMs(2, () => 0), 1_000);
  assert.equal(retryDelayMs(20, () => 0), 15_000);
});

test("旧版或异常的次数不会产生 0 或负数延迟", () => {
  assert.equal(retryDelayMs(0, () => 1), 1_000);
  assert.equal(retryDelayMs(-3, () => 1), 1_000);
});

/* ---------------- 监听器隔离 ---------------- */

test("一个订阅者抛错不影响其他订阅者，并记录一次错误", () => {
  const received: string[] = [];
  const logged: unknown[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args);
  };
  try {
    const listeners = [
      { onEvent: () => { throw new Error("boom"); } },
      { onEvent: () => received.push("second") },
      { onEvent: () => received.push("third") },
    ];
    forEachListener(listeners, (listener) => listener.onEvent());
  } finally {
    console.error = original;
  }
  assert.deepEqual(received, ["second", "third"]);
  assert.equal(logged.length, 1);
});

test("进入 bfcache 的 pagehide 不关闭不可重建的端口", () => {
  assert.equal(shouldCloseTransportOnPageHide(true), false);
  assert.equal(shouldCloseTransportOnPageHide(false), true);
});

/* ---------------- 单标签 local transport 状态机 ---------------- */

function localHarness(startVisible = true) {
  const { sources, createSource } = sourceFactory();
  const clocks = fakeTimers();
  let visible = startVisible;
  let visibilityListener: (() => void) | null = null;
  let onlineListener: (() => void) | null = null;
  const transport = createLocalTransport({
    createSource,
    isVisible: () => visible,
    onVisibilityChange: (listener) => {
      visibilityListener = listener;
    },
    onOnline: (listener) => {
      onlineListener = listener;
    },
    setTimer: clocks.setTimer,
    clearTimer: clocks.clearTimer,
    random: () => 1,
  });
  return {
    sources,
    clocks,
    transport,
    setVisible(next: boolean) {
      visible = next;
      visibilityListener?.();
    },
    goOnline() {
      onlineListener?.();
    },
  };
}

test("同一时刻只保留一条连接，手动 retry 先关闭旧连接", () => {
  const h = localHarness();
  const log: string[] = [];
  const off = h.transport.add(makeListener(log));
  assert.equal(h.sources.length, 1);

  h.transport.retry();
  assert.equal(h.sources.length, 2);
  assert.equal(h.sources[0].closed, true);

  /* 旧连接迟到的事件/错误不能再影响新连接或触发重连。 */
  h.sources[0].emit("error");
  h.sources[0].emit("session", { data: "old" } as MessageEvent);
  assert.equal(h.sources.length, 2);
  assert.equal(h.clocks.pendingRetry().length, 0);
  off();
});

test("只有 CLOSED 才退避重建，CONNECTING 错误不打断浏览器自动重试", () => {
  const h = localHarness();
  h.transport.add(makeListener());
  const source = h.sources[0];

  source.readyState = 0;
  source.emit("error");
  assert.equal(h.clocks.pendingRetry().length, 0);
  assert.equal(source.closed, false);
  assert.equal(h.sources.length, 1);

  /* 同一个已放弃的连接重复报错只安排一次重连。 */
  source.readyState = 2;
  source.emit("error");
  source.emit("error");
  const waiting = h.clocks.pendingRetry();
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0].ms, 1_000);

  waiting[0].fn();
  assert.equal(h.sources.length, 2);
});

test("连续失败按 1s→2s→4s 增长，open 成功后重置退避", () => {
  const h = localHarness();
  h.transport.add(makeListener());

  h.sources[0].readyState = 2;
  h.sources[0].emit("error");
  assert.equal(h.clocks.pendingRetry()[0].ms, 1_000);
  h.clocks.pendingRetry()[0].fn();

  h.sources[1].readyState = 2;
  h.sources[1].emit("error");
  assert.equal(h.clocks.pendingRetry()[0].ms, 2_000);
  h.clocks.pendingRetry()[0].fn();

  h.sources[2].readyState = 2;
  h.sources[2].emit("error");
  assert.equal(h.clocks.pendingRetry()[0].ms, 4_000);
  h.clocks.pendingRetry()[0].fn();

  h.sources[3].emit("open");
  h.sources[3].readyState = 2;
  h.sources[3].emit("error");
  assert.equal(h.clocks.pendingRetry()[0].ms, 1_000, "open 后应回到最短退避");
});

test("标签隐藏时关闭连接并取消退避，切回可见立即重建", () => {
  const h = localHarness();
  h.transport.add(makeListener());
  h.sources[0].emit("open");

  h.setVisible(false);
  assert.equal(h.sources[0].closed, true);

  h.setVisible(true);
  assert.equal(h.sources.length, 2);
});

test("退避等待期间隐藏会取消计时器，可见后立即建连且退避重置", () => {
  const h = localHarness();
  h.transport.add(makeListener());

  /* 先把退避推到 4s，确认隐藏会把它清掉而不是继续等待。 */
  h.sources[0].readyState = 2;
  h.sources[0].emit("error");
  h.clocks.pendingRetry()[0].fn();
  h.sources[1].readyState = 2;
  h.sources[1].emit("error");
  h.clocks.pendingRetry()[0].fn();
  h.sources[2].readyState = 2;
  h.sources[2].emit("error");
  const waiting = h.clocks.pendingRetry()[0];
  assert.equal(waiting.ms, 4_000);

  h.setVisible(false);
  assert.equal(waiting.cleared, true);

  h.setVisible(true);
  assert.equal(h.sources.length, 4, "可见后应立即建连");
  assert.equal(h.clocks.pendingRetry().length, 0);

  /* 重新开始后新的失败仍从 1s 退避。 */
  h.sources[3].readyState = 2;
  h.sources[3].emit("error");
  assert.equal(h.clocks.pendingRetry()[0].ms, 1_000);
});

test("最后一个订阅者退订后清除计时器，可见/online/retry 都不再建连", () => {
  const h = localHarness();
  const off = h.transport.add(makeListener());
  h.sources[0].readyState = 2;
  h.sources[0].emit("error");
  const waiting = h.clocks.pendingRetry()[0];
  assert.ok(waiting);

  off();
  assert.equal(waiting.cleared, true);

  h.setVisible(false);
  h.setVisible(true);
  h.goOnline();
  h.transport.retry();
  assert.equal(h.sources.length, 1);
  assert.equal(h.clocks.pendingRetry().length, 0);
});

test("网络恢复时立即重建，不等退避计时器；活着的连接不受影响", () => {
  const h = localHarness();
  h.transport.add(makeListener());

  h.sources[0].readyState = 2;
  h.sources[0].emit("error");
  const waiting = h.clocks.pendingRetry()[0];
  h.goOnline();
  assert.equal(waiting.cleared, true);
  assert.equal(h.sources.length, 2);
  assert.equal(h.clocks.pendingRetry().length, 0);

  h.sources[1].readyState = 1;
  h.sources[1].emit("open");
  h.goOnline();
  assert.equal(h.sources.length, 2, "OPEN 的健康连接不应被 online 打断");
  assert.equal(h.sources[1].closed, false);
});

test("隐藏状态下订阅不建连，可见后才开始", () => {
  const h = localHarness(false);
  h.transport.add(makeListener());
  assert.equal(h.sources.length, 0);
  h.setVisible(true);
  assert.equal(h.sources.length, 1);
});

test("重建期间新订阅者不会收到过期的「已连接」信号", () => {
  const h = localHarness();
  const first: string[] = [];
  h.transport.add(makeListener(first));
  h.sources[0].emit("open");

  /* retry 后新连接还没 open，此时加入的订阅者只能等真正的 open。 */
  h.transport.retry();
  h.transport.add(makeListener([]));
  const signals = h.clocks.timers.filter((timer) => !timer.cleared && !timer.fired && timer.ms === 0);
  assert.equal(signals.length, 0);

  h.sources[1].emit("open");
  assert.deepEqual(first, ["open", "open"]);
});

test("隐藏时复位状态：新增订阅者不收到过期 live，已排期的补发也丢弃", () => {
  const h = localHarness();
  const first: string[] = [];
  h.transport.add(makeListener(first));
  h.sources[0].emit("open");
  assert.deepEqual(first, ["open"]);

  /* 已有订阅者时排了一个 0ms 的 live 补发，随后隐藏；回调应自行失效。 */
  const late: string[] = [];
  h.transport.add(makeListener(late));
  const signals = h.clocks.timers.filter((timer) => !timer.cleared && !timer.fired && timer.ms === 0);
  assert.equal(signals.length, 1);
  h.setVisible(false);
  for (const timer of signals) timer.fn();
  assert.deepEqual(late, []);

  /* 隐藏期间新增订阅者同样不该收到过期 live。 */
  const hiddenAdd: string[] = [];
  h.transport.add(makeListener(hiddenAdd));
  assert.equal(
    h.clocks.timers.filter((timer) => !timer.cleared && !timer.fired && timer.ms === 0).length,
    0,
  );

  h.setVisible(true);
  h.sources[1].emit("open");
  assert.deepEqual(hiddenAdd, ["open"]);
});

test("构造连接失败时新订阅者只收到一次错误", () => {
  const clocks = fakeTimers();
  const transport = createLocalTransport({
    createSource: () => {
      throw new Error("unsupported");
    },
    isVisible: () => true,
    onVisibilityChange: () => {},
    onOnline: () => {},
    setTimer: clocks.setTimer,
    clearTimer: clocks.clearTimer,
  });
  const log: string[] = [];
  transport.add(makeListener(log));
  assert.deepEqual(log, ["error"]);
  for (const timer of clocks.timers.filter((item) => !item.cleared && !item.fired)) timer.fn();
  assert.deepEqual(log, ["error"], "0ms 状态补发不能重复通知同一次失败");
});

test("session 帧只转交给当前订阅者", () => {
  const h = localHarness();
  const first: string[] = [];
  const second: string[] = [];
  const offFirst = h.transport.add(makeListener(first));
  h.transport.add(makeListener(second));
  h.sources[0].emit("session", { data: "hello" } as MessageEvent);
  assert.deepEqual(first, ["event:hello"]);
  assert.deepEqual(second, ["event:hello"]);
  offFirst();
});

/* ---------------- 详情流（hook 使用的重连状态机） ---------------- */

function streamHarness(createSourceOverride?: () => EventSourceLike) {
  const { sources, createSource } = sourceFactory();
  const clocks = fakeTimers();
  const log: string[] = [];
  const stream = createReconnectingStream({
    createSource: createSourceOverride ?? createSource,
    eventNames: ["session", "reset"],
    onEvent: (name, event) => log.push(`${name}:${(event as MessageEvent).data}`),
    onOpen: () => log.push("open"),
    onError: (readyState) => log.push(`error:${readyState}`),
    onFatal: () => log.push("fatal"),
    setTimer: clocks.setTimer,
    clearTimer: clocks.clearTimer,
    random: () => 1,
  });
  return { sources, clocks, log, stream };
}

test("详情流重复 start 不会建立第二条连接，命名事件逐条转发", () => {
  const h = streamHarness();
  h.stream.start();
  h.stream.start();
  assert.equal(h.sources.length, 1);
  h.sources[0].emit("session", { data: "a" } as MessageEvent);
  h.sources[0].emit("reset", { data: "b" } as MessageEvent);
  assert.deepEqual(h.log, ["session:a", "reset:b"]);
});

test("详情流仅 CLOSED 才退避重建，open 重置退避", () => {
  const h = streamHarness();
  h.stream.start();

  h.sources[0].readyState = 0;
  h.sources[0].emit("error");
  assert.equal(h.clocks.pendingRetry().length, 0);
  assert.equal(h.sources[0].closed, false);

  h.sources[0].readyState = 2;
  h.sources[0].emit("error");
  h.sources[0].emit("error");
  assert.deepEqual(h.log, ["error:0", "error:2"]);
  const waiting = h.clocks.pendingRetry();
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0].ms, 1_000);

  waiting[0].fn();
  assert.equal(h.sources.length, 2);
  h.sources[1].emit("open");
  h.sources[1].readyState = 2;
  h.sources[1].emit("error");
  assert.equal(h.clocks.pendingRetry()[0].ms, 1_000, "open 后重新从 1s 开始");
});

test("详情流 retryIfIdle 不打断 OPEN/CONNECTING，只重建已放弃的连接", () => {
  const h = streamHarness();
  h.stream.start();

  h.sources[0].readyState = 1;
  h.sources[0].emit("open");
  h.stream.retryIfIdle();
  assert.equal(h.sources.length, 1);

  h.sources[0].readyState = 0;
  h.stream.retryIfIdle();
  assert.equal(h.sources.length, 1, "CONNECTING 交给浏览器自己重试");

  h.sources[0].readyState = 2;
  h.sources[0].emit("error");
  const waiting = h.clocks.pendingRetry()[0];
  h.stream.retryIfIdle();
  assert.equal(waiting.cleared, true);
  assert.equal(h.sources.length, 2);
});

test("详情流 stop 清理计时器并忽略迟到事件，重新 start 可再建连", () => {
  const h = streamHarness();
  h.stream.start();
  h.sources[0].readyState = 2;
  h.sources[0].emit("error");
  const waiting = h.clocks.pendingRetry()[0];

  h.stream.stop();
  assert.equal(waiting.cleared, true);
  h.sources[0].emit("open");
  h.sources[0].emit("session", { data: "late" } as MessageEvent);
  assert.deepEqual(h.log, ["error:2"], "停止后不应再回调");
  assert.equal(h.sources[0].closed, true);

  h.stream.start();
  assert.equal(h.sources.length, 2);
});

test("详情流构造 EventSource 失败时回调 fatal 且不自动重试", () => {
  const h = streamHarness(() => {
    throw new Error("unsupported");
  });
  h.stream.start();
  assert.deepEqual(h.log, ["fatal"]);
  assert.equal(h.clocks.pendingRetry().length, 0);
});

/* ---------------- SharedWorker 页面侧接线 ---------------- */

function sharedHarness(startVisible = true) {
  const messages: Array<Record<string, unknown>> = [];
  let closed = false;
  const port: MessagePortLike = {
    onmessage: null,
    postMessage: (message) => {
      messages.push(message as Record<string, unknown>);
    },
    close: () => {
      closed = true;
    },
  };
  const windowListeners = new Map<string, Array<(event: Event) => void>>();
  let visible = startVisible;
  const transport = createSharedTransport(port, {
    listen: (name, listener) => {
      const list = windowListeners.get(name) ?? [];
      list.push(listener);
      windowListeners.set(name, list);
    },
    isVisible: () => visible,
  });
  return {
    messages,
    transport,
    closed: () => closed,
    setVisible(next: boolean) {
      visible = next;
    },
    fire(name: string, event: Event = {} as Event) {
      for (const listener of [...(windowListeners.get(name) ?? [])]) listener(event);
    },
    workerMessage(data: unknown) {
      port.onmessage?.({ data } as MessageEvent);
    },
    count(type: string): number {
      return messages.filter((message) => message.type === type).length;
    },
  };
}

test("shared：没有订阅者时不催 worker 重连，有订阅者且非 live 时立即催", () => {
  const h = sharedHarness();
  h.fire("online");
  h.fire("visibilitychange");
  assert.equal(h.count("retry"), 0);

  h.transport.add(makeListener());
  h.workerMessage({ type: "status", status: "error" });
  h.fire("visibilitychange");
  assert.equal(h.count("retry"), 1);
  h.fire("online");
  assert.equal(h.count("retry"), 2);

  h.workerMessage({ type: "status", status: "live" });
  h.fire("visibilitychange");
  assert.equal(h.count("retry"), 2, "live 时切回前台不应重复催");

  h.workerMessage({ type: "status", status: "error" });
  h.setVisible(false);
  h.fire("visibilitychange");
  assert.equal(h.count("retry"), 2, "隐藏时切前台事件不催");
});

test("shared：pagehide 接线只在真正卸载时关闭端口", () => {
  const h = sharedHarness();
  h.transport.add(makeListener());

  h.fire("pagehide", { persisted: true } as PageTransitionEvent);
  assert.equal(h.count("close"), 0);
  assert.equal(h.closed(), false);

  h.fire("pagehide", { persisted: false } as PageTransitionEvent);
  assert.equal(h.count("close"), 1);
  assert.equal(h.closed(), true);
});

test("shared：一个订阅者抛错不影响其他订阅者收到事件", () => {
  const h = sharedHarness();
  const received: string[] = [];
  const original = console.error;
  console.error = () => {};
  try {
    h.transport.add({
      onEvent: () => {
        throw new Error("boom");
      },
      onOpen: () => {},
      onError: () => {},
    });
    h.transport.add(makeListener(received));
    h.workerMessage({ type: "event", data: "frame" });
  } finally {
    console.error = original;
  }
  assert.deepEqual(received, ["event:frame"]);
});

test("shared：hello 的状态回复只通知发起的订阅者", () => {
  const h = sharedHarness();
  const first: string[] = [];
  const second: string[] = [];
  h.transport.add(makeListener(first));
  h.transport.add(makeListener(second));
  /* 第二个订阅者的 helloId 是 2。 */
  h.workerMessage({ type: "status", status: "live", helloId: 2 });
  assert.deepEqual(first, []);
  assert.deepEqual(second, ["open"]);
});

test("shared：hello 回复到达前退订，不会把定向状态广播给其他订阅者", () => {
  const h = sharedHarness();
  const first: string[] = [];
  h.transport.add(makeListener(first));
  const offSecond = h.transport.add(makeListener());
  offSecond();
  h.workerMessage({ type: "status", status: "live", helloId: 2 });
  assert.deepEqual(first, []);
});

test("shared：手动 retry 在无订阅者时不打扰 worker", () => {
  const h = sharedHarness();
  h.transport.retry();
  assert.equal(h.count("retry"), 0);
  h.transport.add(makeListener());
  h.transport.retry();
  assert.equal(h.count("retry"), 1);
});

test("shared：退订到 0 时发 pause 暂停 worker，重新订阅用 hello 恢复", () => {
  const h = sharedHarness();
  const offFirst = h.transport.add(makeListener());
  const offSecond = h.transport.add(makeListener());
  assert.equal(h.count("hello"), 2);

  offFirst();
  assert.equal(h.count("pause"), 0, "还有订阅者时不能暂停");

  offSecond();
  assert.equal(h.count("pause"), 1, "最后一个订阅者退订要通知 worker 暂停");

  h.transport.add(makeListener());
  assert.equal(h.count("hello"), 3, "重新订阅要发 hello 恢复连接");
  assert.equal(h.count("pause"), 1);
});

test("localTransport 默认接线：使用全局 EventSource 并订阅可见性/网络事件", () => {
  class SmokeEventSource {
    static readonly CLOSED = 2;
    static instances: SmokeEventSource[] = [];
    readyState = 0;
    closed = false;
    constructor(readonly url: string) {
      SmokeEventSource.instances.push(this);
    }
    addEventListener(): void {}
    close(): void {
      this.closed = true;
      this.readyState = 2;
    }
  }
  SmokeEventSource.instances = [];
  withGlobals(
    {
      document: { visibilityState: "visible", addEventListener() {} },
      window: { addEventListener() {} },
      EventSource: SmokeEventSource,
    },
    () => {
      const transport = localTransport();
      transport.add(makeListener());
      assert.equal(SmokeEventSource.instances.length, 1);
      assert.equal(SmokeEventSource.instances[0].url, "/api/events");
    },
  );
});

test("sharedTransport 默认接线：使用 SharedWorker 端口并转发状态", () => {
  const messages: Array<Record<string, unknown>> = [];
  const port = {
    onmessage: null as ((event: MessageEvent) => void) | null,
    postMessage: (message: unknown) => {
      messages.push(message as Record<string, unknown>);
    },
    close: () => {},
  };
  class SmokeSharedWorker {
    readonly port = port;
    constructor(readonly url: string) {}
  }
  withGlobals(
    {
      document: { visibilityState: "visible", addEventListener() {} },
      window: { addEventListener() {} },
      SharedWorker: SmokeSharedWorker,
    },
    () => {
      const transport = sharedTransport();
      assert.ok(transport);
      const log: string[] = [];
      transport.add(makeListener(log));
      assert.equal(messages[0]?.type, "hello");
      port.onmessage?.({ data: { type: "status", status: "live", helloId: 1 } } as MessageEvent);
      assert.deepEqual(log, ["open"]);
    },
  );
});
