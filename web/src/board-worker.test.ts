import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { retryDelayMs } from "./board-stream";

/**
 * board-worker.js 是 public 下的普通 JS（不经过 tsc），在 vm 里加载并用假的
 * EventSource / 定时器驱动它的重连状态机。
 */
const workerCode = readFileSync(new URL("../public/board-worker.js", import.meta.url), "utf8");

interface FakeTimer {
  id: number;
  ms: number;
  cleared: boolean;
  fired: boolean;
  fn: () => void;
}

interface FakePort {
  onmessage: ((event: { data: unknown }) => void) | null;
  messages: unknown[];
  postMessage: (message: unknown) => void;
  close: () => void;
}

type Listener = (event: unknown) => void;

interface Harness {
  /* 与 worker 代码里的 self 一致：onconnect 由脚本赋值。 */
  self: {
    onconnect: ((event: { ports: FakePort[] }) => void) | null;
    __retryDelay?: (attempt: number) => number;
  };
  sources: FakeEventSource[];
  timers: FakeTimer[];
  /** 取出 worker 内部的 retryDelayMs，用于和 board-stream 的一致性测试。 */
  retryDelay: (attempt: number) => number;
}

class FakeEventSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;

  readyState = FakeEventSource.CONNECTING;
  closed = false;
  private readonly listeners = new Map<string, Listener[]>();

  constructor(readonly url: string, private readonly sources: FakeEventSource[]) {
    sources.push(this);
  }

  addEventListener(name: string, listener: Listener): void {
    const list = this.listeners.get(name) ?? [];
    list.push(listener);
    this.listeners.set(name, list);
  }

  close(): void {
    this.closed = true;
    this.readyState = FakeEventSource.CLOSED;
  }

  emit(name: string, event: unknown = {}): void {
    for (const listener of [...(this.listeners.get(name) ?? [])]) listener(event);
  }
}

function loadWorker(options: { random?: () => number } = {}): Harness {
  const sources: FakeEventSource[] = [];
  const timers: FakeTimer[] = [];
  let nextTimerId = 1;
  const self: Harness["self"] = { onconnect: null };
  const globals: Record<string, unknown> = {
    self,
    EventSource: class extends FakeEventSource {
      constructor(url: string) {
        super(url, sources);
      }
    },
    setTimeout: (fn: () => void, ms: number) => {
      const timer: FakeTimer = {
        id: nextTimerId,
        ms,
        cleared: false,
        fired: false,
        fn: () => {
          timer.fired = true;
          fn();
        },
      };
      nextTimerId += 1;
      timers.push(timer);
      return timer.id;
    },
    clearTimeout: (id: number) => {
      const timer = timers.find((item) => item.id === id);
      if (timer) timer.cleared = true;
    },
  };
  if (options.random) {
    globals.Math = Object.create(Math, { random: { value: options.random } });
  }
  const context = vm.createContext(globals);
  /* 追加一行把内部函数挂到 self 上，供一致性测试读取；不改变 worker 行为。 */
  vm.runInContext(`${workerCode}\nself.__retryDelay = retryDelayMs;`, context);
  assert.ok(self.onconnect, "worker 应该注册 onconnect");
  assert.ok(self.__retryDelay, "worker 应该导出 retryDelayMs");
  return { self, sources, timers, retryDelay: (attempt) => self.__retryDelay!(attempt) };
}

function makePort(): FakePort {
  const port: FakePort = {
    onmessage: null,
    messages: [],
    postMessage: (message) => {
      port.messages.push(message);
    },
    close: () => {},
  };
  return port;
}

function pendingTimers(timers: FakeTimer[]): FakeTimer[] {
  return timers.filter((timer) => !timer.cleared && !timer.fired);
}

/** 模拟页面接入：端口连接后立刻发 hello（页面 add() 的行为）。 */
function subscribe(self: Harness["self"], port = makePort()): FakePort {
  self.onconnect!({ ports: [port] });
  port.onmessage!({ data: { type: "hello", helloId: 1 } });
  return port;
}

test("浏览器放弃重连（CLOSED）后按退避重建 SSE", () => {
  const { self, sources, timers } = loadWorker();
  subscribe(self);
  assert.equal(sources.length, 1);

  sources[0].emit("open");
  sources[0].readyState = FakeEventSource.CLOSED;
  sources[0].emit("error");

  assert.equal(sources[0].closed, true, "放弃的连接要主动关闭");
  const waiting = pendingTimers(timers);
  assert.equal(waiting.length, 1, "应该安排一次退避重连");
  assert.ok(waiting[0].ms >= 500 && waiting[0].ms <= 1_000, `首次退避应在 0.5~1s，实际 ${waiting[0].ms}`);

  waiting[0].fn();
  assert.equal(sources.length, 2, "计时器到点后应该重建连接");
});

test("连接成功 open 后重置退避，下一次失败仍从最短间隔开始", () => {
  const { self, sources, timers } = loadWorker();
  subscribe(self);

  sources[0].readyState = FakeEventSource.CLOSED;
  sources[0].emit("error");
  pendingTimers(timers)[0].fn();
  assert.equal(sources.length, 2);

  /* 连续失败几次，把退避推到最长。 */
  for (const source of sources.slice(1)) {
    source.readyState = FakeEventSource.CLOSED;
    source.emit("error");
    pendingTimers(timers)[0].fn();
  }
  const last = sources[sources.length - 1];
  last.readyState = FakeEventSource.CLOSED;
  last.emit("error");
  const longWait = pendingTimers(timers)[0];
  longWait.fn();

  /* 一旦恢复，退避清零。 */
  sources[sources.length - 1].emit("open");
  sources[sources.length - 1].readyState = FakeEventSource.CLOSED;
  sources[sources.length - 1].emit("error");
  const resetWait = pendingTimers(timers)[0];
  assert.ok(resetWait.ms >= 500 && resetWait.ms <= 1_000, `open 后应重置退避，实际 ${resetWait.ms}`);
});

test("退避等待期间新页面 hello 立即重建并取消计时器", () => {
  const { self, sources, timers } = loadWorker();
  subscribe(self);
  const second = subscribe(self);

  sources[0].emit("open");
  sources[0].readyState = FakeEventSource.CLOSED;
  sources[0].emit("error");
  const waiting = pendingTimers(timers)[0];
  assert.ok(waiting);

  second.onmessage!({ data: { type: "hello", helloId: 7 } });
  assert.equal(sources.length, 2, "新页面接入应跳过退避立即重连");
  assert.equal(waiting.cleared, true, "已经重建后旧的退避计时器要取消");
  const helloIds = second.messages
    .filter((message): message is { helloId?: number } => typeof message === "object" && message !== null && "helloId" in message)
    .map((message) => message.helloId);
  assert.ok(helloIds.includes(7), "hello 应收到带 helloId 的状态回复");
});

test("所有标签页关闭后停止重连", () => {
  const { self, sources, timers } = loadWorker();
  const port = subscribe(self);
  sources[0].emit("open");
  sources[0].readyState = FakeEventSource.CLOSED;
  sources[0].emit("error");
  const waiting = pendingTimers(timers)[0];
  assert.ok(waiting);

  port.onmessage!({ data: { type: "close" } });
  assert.equal(waiting.cleared, true, "没有订阅者时不应继续重连");
  assert.equal(pendingTimers(timers).length, 0);
});

test("CONNECTING 错误不重建，交给浏览器自动重试", () => {
  const { self, sources, timers } = loadWorker();
  subscribe(self);

  sources[0].readyState = FakeEventSource.CONNECTING;
  sources[0].emit("error");
  assert.equal(sources.length, 1);
  assert.equal(sources[0].closed, false);
  assert.equal(pendingTimers(timers).length, 0);
});

test("同一个已放弃的连接重复报错只安排一次重连", () => {
  const { self, sources, timers } = loadWorker();
  subscribe(self);

  sources[0].readyState = FakeEventSource.CLOSED;
  sources[0].emit("error");
  sources[0].emit("error");
  assert.equal(pendingTimers(timers).length, 1);
  assert.equal(sources.length, 1);
});

test("retry 消息不切断已经 OPEN 的健康连接", () => {
  const { self, sources } = loadWorker();
  const port = subscribe(self);

  sources[0].readyState = FakeEventSource.OPEN;
  sources[0].emit("open");
  port.onmessage!({ data: { type: "retry" } });
  assert.equal(sources.length, 1);
  assert.equal(sources[0].closed, false);
});

test("退避等待期间 retry 消息立即重建并取消计时器", () => {
  const { self, sources, timers } = loadWorker();
  const port = subscribe(self);

  sources[0].readyState = FakeEventSource.CLOSED;
  sources[0].emit("error");
  const waiting = pendingTimers(timers)[0];
  assert.ok(waiting);

  port.onmessage!({ data: { type: "retry" } });
  assert.equal(waiting.cleared, true);
  assert.equal(sources.length, 2);
});

test("端口连接但还没 hello 时不建立 SSE", () => {
  const { self, sources } = loadWorker();
  self.onconnect!({ ports: [makePort()] });
  assert.equal(sources.length, 0);
});

test("端口保持打开但全部 pause 后，退避到点也不重建；hello 恢复立即建连", () => {
  const { self, sources, timers } = loadWorker();
  const port = subscribe(self);
  assert.equal(sources.length, 1);

  sources[0].readyState = FakeEventSource.CLOSED;
  sources[0].emit("error");
  const waiting = pendingTimers(timers)[0];
  assert.ok(waiting);

  port.onmessage!({ data: { type: "pause" } });
  assert.equal(waiting.cleared, true, "暂停后应取消退避计时器");
  /* 即使计时器回调被误触发，也不能为没有订阅者的页面建连。 */
  waiting.fn();
  assert.equal(sources.length, 1);

  port.onmessage!({ data: { type: "hello", helloId: 2 } });
  assert.equal(sources.length, 2, "重新订阅应跳过退避立即建连");
});

test("还有其它活跃端口时 pause 不打断共享连接", () => {
  const { self, sources } = loadWorker();
  const first = subscribe(self);
  subscribe(self);
  sources[0].readyState = FakeEventSource.OPEN;
  sources[0].emit("open");

  first.onmessage!({ data: { type: "pause" } });
  assert.equal(sources[0].closed, false);
  assert.equal(sources.length, 1);
});

test("retry 消息在 CONNECTING 时也不重建，交给浏览器重试", () => {
  const { self, sources } = loadWorker();
  const port = subscribe(self);

  sources[0].readyState = FakeEventSource.CONNECTING;
  port.onmessage!({ data: { type: "retry" } });
  assert.equal(sources.length, 1);
  assert.equal(sources[0].closed, false);
});

test("worker 与 board-stream 的退避计算保持一致（含抖动系数）", () => {
  const attempts = [0, 1, 2, 3, 4, 5, 6, 10, 20];
  for (const random of [0, 0.5, 1]) {
    const { retryDelay } = loadWorker({ random: () => random });
    for (const attempt of attempts) {
      assert.equal(
        retryDelay(attempt),
        retryDelayMs(attempt, () => random),
        `random=${random} 第 ${attempt} 次的退避不一致，两份实现需要同步`,
      );
    }
  }
});
