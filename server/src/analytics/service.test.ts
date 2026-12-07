import assert from "node:assert/strict";
import test from "node:test";

import { maskDsn } from "./sanitize.js";
import { AnalyticsService } from "./service.js";
import type { AnalyticsServiceOptions, AnalyticsSinkLike } from "./service.js";
import type { AnalyticsEvent } from "./types.js";

const URL_1 = "postgres://user:secret@db1.example.com:5432/qubius";
const URL_2 = "postgres://user:secret@db2.example.com:5432/qubius";

class FakeSink implements AnalyticsSinkLike {
  readonly url: string;
  readonly batches: AnalyticsEvent[][] = [];
  written: AnalyticsEvent[] = [];
  writeCalls = 0;
  probeCalls = 0;
  closed = false;
  writeImpl: (events: AnalyticsEvent[]) => Promise<void>;
  probeImpl: () => Promise<void> = async () => {};

  constructor(url: string) {
    this.url = url;
    this.writeImpl = async (events) => {
      this.written.push(...events);
    };
  }

  async write(events: AnalyticsEvent[]): Promise<void> {
    this.writeCalls++;
    this.batches.push(events);
    await this.writeImpl(events);
  }

  async probe(): Promise<void> {
    this.probeCalls++;
    await this.probeImpl();
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

/** 带可控 init 的 sink，用于验证热切换的 generation 保护。 */
class SlowInitSink extends FakeSink {
  private readonly initPromise: Promise<void>;
  private resolveInit!: () => void;

  constructor(url: string) {
    super(url);
    this.initPromise = new Promise<void>((resolve) => {
      this.resolveInit = resolve;
    });
  }

  async init(): Promise<void> {
    await this.initPromise;
  }

  release(): void {
    this.resolveInit();
  }
}

/** 立即成功的 init sink，用于验证探活发现表缺失后重新建表。 */
class InitSink extends FakeSink {
  initCalls = 0;

  async init(): Promise<void> {
    this.initCalls++;
  }
}

function event(id: string, extra: Partial<AnalyticsEvent> = {}): AnalyticsEvent {
  return {
    eventId: id,
    eventType: "prompt",
    sessionId: "session-1",
    createdAt: "2026-12-01T00:00:00.000Z",
    ...extra,
  };
}

function sqlError(code: string, message: string): Error & { code: string } {
  const error = new Error(message) as Error & { code: string };
  error.code = code;
  return error;
}

interface Harness {
  service: AnalyticsService;
  sinks: FakeSink[];
}

function makeService(
  overrides: Partial<AnalyticsServiceOptions> = {},
  factory?: (url: string) => FakeSink,
): Harness {
  const sinks: FakeSink[] = [];
  const service = new AnalyticsService({
    instance: "primary",
    machineId: "test-host",
    url: URL_1,
    log: () => {},
    secrets: () => [],
    sinkFactory: (url) => {
      const sink = factory ? factory(url) : new FakeSink(url);
      sinks.push(sink);
      return sink;
    },
    ...overrides,
  });
  return { service, sinks };
}

test("record 入队、flush 批量写入并规范化顶层字段", async () => {
  const { service, sinks } = makeService({ secrets: () => ["sk-secret"] });
  service.record(
    event("e1", {
      sessionId: "ses\u0000sion",
      inputTokens: 1.6,
      detail: { text: "sk-secret\u0000tail", nested: { secret: "sk-secret" } },
    }),
  );

  assert.equal(service.status.queued, 1);
  assert.equal(service.status.configured, true);
  assert.equal(service.status.target, "db1.example.com:5432/qubius");

  await service.flush();

  assert.equal(service.status.queued, 0);
  assert.equal(service.status.written, 1);
  assert.equal(service.status.state, "ok");

  const stored = sinks[0].written[0];
  assert.equal(stored.instance, "primary");
  assert.equal(stored.machine, "test-host");
  assert.equal(stored.eventId, "e1");
  assert.equal(stored.sessionId, "session");
  assert.equal(stored.inputTokens, 2);
  assert.deepEqual(stored.detail, {
    text: "***tail",
    nested: { secret: "***" },
  });

  await service.close();
});

test("缺必填字段直接丢弃并 dropped++，record 不抛异常", async () => {
  const { service } = makeService();

  assert.doesNotThrow(() => {
    service.record({ eventId: "", eventType: "prompt", sessionId: "s" } as AnalyticsEvent);
    service.record({ eventId: "e", eventType: "prompt" } as AnalyticsEvent);
    service.record(undefined as unknown as AnalyticsEvent);
  });

  assert.equal(service.status.dropped, 3);
  assert.equal(service.status.queued, 0);
  await service.close();
});

test("未配置 url 时处于 disabled 且 record 是 no-op", async () => {
  const { service, sinks } = makeService({ url: undefined });
  service.record(event("e1"));

  assert.equal(service.status.state, "disabled");
  assert.equal(service.status.configured, false);
  assert.equal(service.status.queued, 0);
  assert.equal(service.status.dropped, 0);
  assert.equal(sinks.length, 0);

  await service.close();
});

test("超过批量上限时按 500 一批写入", async () => {
  const { service, sinks } = makeService();
  for (let i = 0; i < 1200; i++) service.record(event(`e${i}`));

  await service.flush();

  assert.equal(service.status.written, 1200);
  assert.equal(service.status.queued, 0);
  assert.deepEqual(
    sinks[0].batches.map((batch) => batch.length),
    [500, 500, 200],
  );
  await service.close();
});

test("队列达到上限时丢弃最旧事件并 dropped++", async () => {
  const { service, sinks } = makeService();
  for (let i = 0; i <= 10_000; i++) service.record(event(`e${i}`));

  assert.equal(service.status.queued, 10_000);
  assert.equal(service.status.dropped, 1);
  assert.equal(service.status.state, "degraded");

  await service.flush();

  assert.equal(sinks[0].written.length, 10_000);
  assert.equal(sinks[0].written[0].eventId, "e1");
  assert.equal(service.status.state, "ok");
  await service.close();
});

test("队列 > 500 时降级，排空后恢复 ok", async () => {
  const { service } = makeService();
  for (let i = 0; i < 501; i++) service.record(event(`e${i}`));

  assert.equal(service.status.state, "degraded");
  await service.flush();
  assert.equal(service.status.state, "ok");
  await service.close();
});

test("22xxx 拆成单条写入，隔离并丢弃坏记录", async () => {
  const { service, sinks } = makeService();
  const sink = sinks[0];
  sink.writeImpl = async (events) => {
    if (events.some((item) => item.eventId === "bad")) {
      throw sqlError("22P02", "invalid input syntax for type json");
    }
    sink.written.push(...events);
  };

  service.record(event("good-1"));
  service.record(event("bad"));
  service.record(event("good-2"));

  await service.flush();

  assert.deepEqual(
    sink.written.map((item) => item.eventId),
    ["good-1", "good-2"],
  );
  assert.equal(service.status.written, 2);
  assert.equal(service.status.dropped, 1);
  assert.equal(service.status.state, "degraded");
  assert.match(service.status.lastError ?? "", /22P02/);

  // 下一轮干净写入后 lastError 清掉、状态恢复。
  sink.writeImpl = async (events) => {
    sink.written.push(...events);
  };
  service.record(event("good-3"));
  await service.flush();
  assert.equal(service.status.state, "ok");
  assert.equal(service.status.lastError, undefined);

  await service.close();
});

test("写入失败后探活成功仍保持 error，不出现假绿", async () => {
  const { service, sinks } = makeService();
  const sink = sinks[0];
  sink.writeImpl = async () => {
    throw sqlError("ECONNREFUSED", "connection refused");
  };

  service.record(event("e1"));
  await service.flush();

  assert.equal(service.status.state, "error");
  assert.match(service.status.lastError ?? "", /ECONNREFUSED/);
  const writeCalls = sink.writeCalls;
  assert.equal(writeCalls, 1);

  // 退避窗口内再次 flush 不会重试。
  await service.flush();
  assert.equal(sink.writeCalls, writeCalls);

  // 探活成功只更新 lastProbeAt，不能清除写入错误。
  sink.probeImpl = async () => {};
  await (
    service as unknown as { runProbe(force?: boolean): Promise<void> }
  ).runProbe(true);

  assert.ok(service.status.lastProbeAt);
  assert.equal(service.status.state, "error");
  assert.match(service.status.lastError ?? "", /ECONNREFUSED/);

  await service.close();
});

test("42xxx 权限/表结构错误进入 error 并长时间退避", async () => {
  const { service, sinks } = makeService();
  const sink = sinks[0];
  sink.writeImpl = async () => {
    throw sqlError("42P01", 'relation "qubius_events" does not exist');
  };

  service.record(event("e1"));
  await service.flush();
  const calls = sink.writeCalls;
  assert.equal(service.status.state, "error");
  assert.match(service.status.lastError ?? "", /42P01/);

  await service.flush();
  assert.equal(sink.writeCalls, calls);

  await service.close();
});

test("热切换后旧 sink 的 init 回调不能覆盖新状态（generation）", async () => {
  let slow: SlowInitSink | undefined;
  const { service } = makeService(
    { url: URL_1 },
    (url) => {
      if (url === URL_2) {
        slow = new SlowInitSink(url);
        return slow;
      }
      return new FakeSink(url);
    },
  );

  await service.reconfigure(URL_2);
  assert.equal(service.status.state, "connecting");
  assert.equal(slow?.closed, false);

  // 立即关闭配置：旧 init 仍在后台。
  await service.reconfigure(undefined);
  assert.equal(service.status.state, "disabled");
  assert.equal(service.status.configured, false);

  slow?.release();
  await new Promise((resolve) => setTimeout(resolve, 10));

  // 旧 init 完成后不能把状态改回 ok/connecting。
  assert.equal(service.status.state, "disabled");
  assert.equal(service.status.configured, false);

  await service.close();
});

test("热切换后旧 sink 的探活回调不会写入新状态", async () => {
  const { service, sinks } = makeService();
  let releaseProbe!: () => void;
  sinks[0].probeImpl = () =>
    new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });

  const probe = (
    service as unknown as { runProbe(force?: boolean): Promise<void> }
  ).runProbe(true);

  await service.reconfigure(URL_2);
  releaseProbe();
  await probe;

  assert.equal(service.status.lastProbeAt, undefined);
  assert.equal(service.status.lastError, undefined);
  assert.equal(service.status.state, "ok");

  await service.close();
});

test("close 会排空队列、关闭 sink，且可重复调用", async () => {
  const { service, sinks } = makeService();
  service.record(event("e1"));
  service.record(event("e2"));
  service.record(event("e3"));

  await service.close();
  assert.equal(service.status.queued, 0);
  assert.equal(service.status.written, 3);
  assert.equal(sinks[0].written.length, 3);
  assert.equal(sinks[0].closed, true);
  assert.equal(service.status.state, "disabled");

  await service.close();
  await service.close();
});

test("flush 超时返回后事件仍在后台完成，不会丢失", async () => {
  const { service, sinks } = makeService();
  let releaseWrite!: () => void;
  sinks[0].writeImpl = () =>
    new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });

  service.record(event("e1"));
  await service.flush(10);
  assert.equal(service.status.written, 0);

  releaseWrite();
  await service.close();
  assert.equal(service.status.written, 1);
});

test("空 drain 不刷新 lastFlushAt，空闲时周期探活会执行", async () => {
  const { service, sinks } = makeService();

  // 队列为空时 flush 不尝试写入，不能把 lastFlushAt 推到现在。
  await service.flush();
  await (
    service as unknown as { runProbe(force?: boolean): Promise<void> }
  ).runProbe();

  assert.equal(sinks[0].probeCalls, 1);
  assert.ok(service.status.lastProbeAt);
  await service.close();
});

test("刚有写入时周期探活跳过", async () => {
  const { service, sinks } = makeService();
  service.record(event("e1"));
  await service.flush();

  await (
    service as unknown as { runProbe(force?: boolean): Promise<void> }
  ).runProbe();

  assert.equal(sinks[0].probeCalls, 0);
  assert.equal(service.status.lastProbeAt, undefined);
  await service.close();
});

test("周期定时器在空闲时真的触发探活", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { service, sinks } = makeService();

  // 空队列 flush 不能刷新 lastFlushAt，否则周期探活永远被跳过。
  await service.flush();
  t.mock.timers.tick(30_000);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(sinks[0].probeCalls, 1);
  assert.ok(service.status.lastProbeAt);
  await service.close();
});

test("写入成功会清除探活错误", async () => {
  const { service, sinks } = makeService();
  sinks[0].probeImpl = async () => {
    throw sqlError("ECONNREFUSED", "probe down");
  };

  await (
    service as unknown as { runProbe(force?: boolean): Promise<void> }
  ).runProbe(true);
  assert.equal(service.status.state, "error");
  assert.match(service.status.lastError ?? "", /probe down/);

  service.record(event("e1"));
  await service.flush();

  assert.equal(service.status.state, "ok");
  assert.equal(service.status.lastError, undefined);
  await service.close();
});

test("测试非活动候选成功不会清除当前连接的 error，测当前 DSN 才恢复", async () => {
  const { service, sinks } = makeService();
  sinks[0].writeImpl = async () => {
    throw sqlError("ECONNREFUSED", "active down");
  };

  service.record(event("e1"));
  await service.flush();
  assert.equal(service.status.state, "error");
  assert.match(service.status.lastError ?? "", /active down/);

  // 测试另一条候选：连接成功，但当前活动连接的错误不能被清掉。
  const other = await service.testConnection(URL_2);
  assert.equal(other.ok, true);
  assert.equal(service.status.state, "error");
  assert.match(service.status.lastError ?? "", /active down/);

  // 测试当前活动 DSN 成功才恢复。
  const same = await service.testConnection(URL_1);
  assert.equal(same.ok, true);
  assert.equal(service.status.state, "ok");
  assert.equal(service.status.lastError, undefined);

  await service.close();
});

test("测试连接时把脱敏串的 *** 还原成已保存密码，并按活动连接恢复状态", async () => {
  const seen: string[] = [];
  const { service, sinks } = makeService({}, (url) => {
    seen.push(url);
    return new FakeSink(url);
  });
  sinks[0].writeImpl = async () => {
    throw sqlError("ECONNREFUSED", "active down");
  };
  service.record(event("e1"));
  await service.flush();
  assert.equal(service.status.state, "error");

  // 设置页回填的是把密码换成 *** 的明文串。
  const masked = "postgres://user:***@db1.example.com:5432/qubius";
  const result = await service.testConnection(masked);

  assert.equal(result.ok, true);
  assert.equal(seen.at(-1), URL_1);
  // 还原后就是当前活动 DSN，测试成功应清除之前的错误。
  assert.equal(service.status.state, "ok");
  await service.close();
});

test("testConnection 用 restoreFrom 而非活动连接还原 *** 密码", async () => {
  const active = "postgres://user:secretA@db1.example.com:5432/qubius";
  const saved = "postgres://user:secretB@db2.example.com:5432/qubius";
  const seen: string[] = [];
  const { service } = makeService({ url: active }, (url) => {
    seen.push(url);
    return new FakeSink(url);
  });

  // 页面回填的是已保存设置 B 的脱敏串；还原必须用 B 的密码而不是活动连接 A。
  const masked = "postgres://user:***@db2.example.com:5432/qubius";
  const result = await service.testConnection(masked, saved);

  assert.equal(result.ok, true);
  assert.equal(seen.at(-1), saved);
  assert.ok(!seen.at(-1)?.includes("***"));
  await service.close();
});

test("测试当前活动 DSN 的脱敏串时忽略 fragment，成功清除 error", async () => {
  const active = `${URL_1}#frag`;
  const { service, sinks } = makeService({ url: active });
  sinks[0].writeImpl = async () => {
    throw sqlError("ECONNREFUSED", "active down");
  };

  service.record(event("e1"));
  await service.flush();
  assert.equal(service.status.state, "error");
  assert.match(service.status.lastError ?? "", /active down/);

  // maskDsn 丢弃 fragment 并规范化 URL，文本不再等于活动连接；连接语义仍相同，
  // 测试成功应清除错误。
  const masked = maskDsn(active);
  assert.notEqual(masked, active);
  const result = await service.testConnection(masked);

  assert.equal(result.ok, true);
  assert.equal(service.status.state, "ok");
  assert.equal(service.status.lastError, undefined);
  await service.close();
});

test("close 强制忽略退避窗口，写出队列尾部事件", async () => {
  const { service, sinks } = makeService();
  let failing = true;
  sinks[0].writeImpl = async (events) => {
    if (failing) throw sqlError("ECONNREFUSED", "temporary down");
    sinks[0].written.push(...events);
  };

  service.record(event("e1"));
  await service.flush();
  assert.equal(service.status.written, 0);
  assert.equal(service.status.queued, 1);

  // 仍处于 1s 退避窗口内，close 应强制再试一次。
  failing = false;
  await service.close();

  assert.equal(service.status.written, 1);
  assert.equal(sinks[0].written.length, 1);
});

test("顶层文本列截断到 512 字符，eventId 也参与脱敏", async () => {
  const { service, sinks } = makeService({ secrets: () => ["sk-secret"] });
  const long = "a".repeat(600);

  service.record(
    event("id-sk-secret", {
      projectId: long,
      model: long,
      sessionId: "s1",
    }),
  );
  await service.flush();

  const stored = sinks[0].written[0];
  assert.equal(stored.eventId, "id-***");
  assert.equal(stored.projectId?.length, 512);
  assert.equal(stored.model?.length, 512);

  await service.close();
});

test("detail 文本上限为 32768，30000 字符不会被截断", async () => {
  const { service, sinks } = makeService();
  const text = "x".repeat(30_000);

  service.record(event("e1", { detail: { text } }));
  await service.flush();

  const stored = sinks[0].written[0];
  assert.equal((stored.detail as { text: string }).text.length, 30_000);

  await service.close();
});

test("探活发现表缺失时回到 init 路径重建，而不是在探活里建表", async () => {
  const sinks: InitSink[] = [];
  const service = new AnalyticsService({
    instance: "primary",
    machineId: "test-host",
    url: URL_1,
    log: () => {},
    secrets: () => [],
    sinkFactory: (url) => {
      const sink = new InitSink(url);
      sinks.push(sink);
      return sink;
    },
  });

  await new Promise((resolve) => setImmediate(resolve));
  const sink = sinks[0];
  sink.probeImpl = async () => {
    throw sqlError("QUBIUS_TABLE_MISSING", "qubius_events 表不存在");
  };

  await (
    service as unknown as { runProbe(force?: boolean): Promise<void> }
  ).runProbe(true);
  assert.equal(service.status.state, "error");

  const before = sink.initCalls;
  service.record(event("e1"));
  await service.flush();

  assert.ok(sink.initCalls > before);
  assert.equal(service.status.written, 1);
  assert.equal(service.status.state, "ok");

  await service.close();
});

test("探活报表缺失后，空闲时下一轮 init 成功也会清除 probeError", async () => {
  const sinks: InitSink[] = [];
  const service = new AnalyticsService({
    instance: "primary",
    machineId: "test-host",
    url: URL_1,
    log: () => {},
    secrets: () => [],
    sinkFactory: (url) => {
      const sink = new InitSink(url);
      sinks.push(sink);
      return sink;
    },
  });

  await new Promise((resolve) => setImmediate(resolve));
  const sink = sinks[0];
  sink.probeImpl = async () => {
    throw sqlError("QUBIUS_TABLE_MISSING", "qubius_events 表不存在");
  };

  await (
    service as unknown as { runProbe(force?: boolean): Promise<void> }
  ).runProbe(true);
  assert.equal(service.status.state, "error");
  assert.match(service.status.lastError ?? "", /表不存在/);

  // 没有新事件，仅靠下一轮 init 建表成功也应恢复 ok。
  await service.flush();

  assert.equal(service.status.written, 0);
  assert.equal(service.status.state, "ok");
  assert.equal(service.status.lastError, undefined);

  await service.close();
});

test("测试候选连接失败时错误信息不泄露候选 DSN 密码", async () => {
  const { service } = makeService();

  // 用带密码的候选 DSN 构造错误信息，确认会被脱敏。
  const failing = new AnalyticsService({
    instance: "primary",
    machineId: "test-host",
    url: URL_1,
    log: () => {},
    secrets: () => [],
    sinkFactory: (url) => {
      const sink = new FakeSink(url);
      sink.probeImpl = async () => {
        throw new Error(`could not connect to ${url}`);
      };
      return sink;
    },
  });

  const result = await failing.testConnection(URL_2);
  assert.equal(result.ok, false);
  assert.ok(!result.detail.includes("secret"));
  assert.match(result.detail, /\*\*\*/);

  await service.close();
  await failing.close();
});

test("detail 先脱敏后截断，密钥不会跨边界留下前缀", async () => {
  const { service, sinks } = makeService({ secrets: () => ["sk-secret"] });
  // 让密钥正好跨过 32768 的截断边界。
  const text = "a".repeat(32_765) + "sk-secret" + "tail";

  service.record(event("e1", { detail: { text } }));
  await service.flush();

  const stored = (sinks[0].written[0].detail as { text: string }).text;
  assert.equal(stored.length, 32_768);
  assert.ok(!stored.includes("sk-"));
  assert.ok(stored.includes("***"));

  await service.close();
});

test("close 之后 reconfigure 不再新建连接池", async () => {
  const { service, sinks } = makeService();
  await service.close();
  const before = sinks.length;

  await service.reconfigure(URL_2);

  assert.equal(sinks.length, before);
  assert.equal(service.status.state, "disabled");
  assert.equal(service.status.configured, false);
});
