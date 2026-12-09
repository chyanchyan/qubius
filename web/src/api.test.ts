import assert from "node:assert/strict";
import test from "node:test";
import {
  backgroundTask,
  clampMaxConcurrent,
  DEFAULT_MAX_CONCURRENT,
  getTaskOutput,
  LAN_LOGIN_PATH,
  lanLoginRedirectUrl,
  needsFullHistory,
  parseMaxConcurrentInput,
  projectRootSuggestion,
  parseSessionEvent,
  recheckArchiveTargets,
  request,
  resetLanLoginRedirectGuard,
  saveMaxConcurrent,
  stopBackgroundTask,
  UNAUTHORIZED_EVENT,
  type Session,
} from "./api";

/**
 * 无 DOM 的 api 测试：mock global fetch，只覆盖 request 的响应/错误/取消语义。
 * Node 22 自带 fetch/Response，不需要引入新依赖。
 */

const originalFetch = globalThis.fetch;

test.afterEach(() => {
  globalThis.fetch = originalFetch;
  resetLanLoginRedirectGuard();
});

function respond(body: BodyInit | null, init: ResponseInit): typeof fetch {
  return async () => new Response(body, init);
}

/**
 * 永不返回、只在 signal 被取消时 reject 的 fetch，用来验证超时/取消。
 * AbortSignal.timeout 的计时器本身是 unref 的，光靠它会先耗尽事件循环；
 * 这里保留一个 ref 的计时器，signal 一取消就清掉。
 */
function hangingFetch(): typeof fetch {
  return (_input: RequestInfo | URL, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      const keepAlive = setTimeout(() => {}, 5_000);
      const abort = () => {
        clearTimeout(keepAlive);
        reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
      };
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
    });
}

test("非 JSON 的 502 回退为状态码文案", async () => {
  globalThis.fetch = respond("Bad Gateway", {
    status: 502,
    headers: { "content-type": "text/html" },
  });

  await assert.rejects(request("/api/x"), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, "请求失败（502）");
    return true;
  });
});

test("2xx 但非 JSON 响应报可读错误", async () => {
  globalThis.fetch = respond("not json", {
    status: 200,
    headers: { "content-type": "text/plain" },
  });

  await assert.rejects(request("/api/x"), /服务器返回了无法解析的响应/);
});

test("空 body 的 2xx 响应返回空对象", async () => {
  globalThis.fetch = respond(null, { status: 200 });

  const data = await request<Record<string, unknown>>("/api/x");
  assert.deepEqual(data, {});
});

test("超过 timeoutMs 时抛出 TimeoutError", { timeout: 1_000 }, async () => {
  globalThis.fetch = hangingFetch();

  await assert.rejects(request("/api/x", undefined, undefined, 20), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.name, "TimeoutError");
    assert.match(error.message, /请求超时/);
    return true;
  });
});

test("projectRootSuggestion 只识别项目根目录拒绝错误", () => {
  const denied = Object.assign(new Error("目标路径不在允许的项目根目录内"), {
    code: "project-root-denied",
    path: "/srv/projects/repo",
    suggestedRoot: "/srv/projects",
  });
  assert.deepEqual(projectRootSuggestion(denied), {
    path: "/srv/projects/repo",
    root: "/srv/projects",
  });

  // 缺 path 时退回建议根目录，弹窗仍然可用。
  const noPath = Object.assign(new Error("no"), {
    code: "project-root-denied",
    suggestedRoot: " /srv/projects ",
  });
  assert.deepEqual(projectRootSuggestion(noPath), {
    path: "/srv/projects",
    root: "/srv/projects",
  });

  // 其它错误、缺建议目录或非 Error 都不触发弹窗。
  assert.equal(projectRootSuggestion(new Error("普通失败")), null);
  assert.equal(
    projectRootSuggestion(Object.assign(new Error("no"), { code: "other", suggestedRoot: "/srv" })),
    null,
  );
  assert.equal(
    projectRootSuggestion(Object.assign(new Error("no"), { code: "project-root-denied" })),
    null,
  );
  assert.equal(projectRootSuggestion({ code: "project-root-denied", suggestedRoot: "/srv" }), null);
});

test("clampMaxConcurrent 把任意值夹到 1..256，非法值退回默认", () => {
  assert.equal(clampMaxConcurrent(8), 8);
  assert.equal(clampMaxConcurrent(0), 1);
  assert.equal(clampMaxConcurrent(257), 256);
  assert.equal(clampMaxConcurrent(3.6), 4);
  assert.equal(clampMaxConcurrent(Number.NaN), DEFAULT_MAX_CONCURRENT);
  assert.equal(clampMaxConcurrent("9"), DEFAULT_MAX_CONCURRENT);
  assert.equal(clampMaxConcurrent(undefined), DEFAULT_MAX_CONCURRENT);
});

test("parseMaxConcurrentInput 只接受 1..256 的整数字符串", () => {
  assert.equal(parseMaxConcurrentInput("8"), 8);
  assert.equal(parseMaxConcurrentInput(" 16 "), 16);
  assert.equal(parseMaxConcurrentInput("1"), 1);
  assert.equal(parseMaxConcurrentInput("256"), 256);
  assert.equal(parseMaxConcurrentInput("0"), null);
  assert.equal(parseMaxConcurrentInput("257"), null);
  assert.equal(parseMaxConcurrentInput("3.6"), null);
  assert.equal(parseMaxConcurrentInput("-1"), null);
  assert.equal(parseMaxConcurrentInput("1e2"), null);
  assert.equal(parseMaxConcurrentInput(""), null);
  assert.equal(parseMaxConcurrentInput("  "), null);
});

test("saveMaxConcurrent 只提交并发上限补丁", async () => {
  let method = "";
  let body: unknown = null;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    method = init?.method ?? "";
    body = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({ providers: [], effort: "high", maxConcurrent: 7 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  const saved = await saveMaxConcurrent(7);
  assert.equal(method, "PUT");
  assert.deepEqual(body, { maxConcurrent: 7 });
  assert.equal(saved.maxConcurrent, 7);
});

test("调用方 signal 取消优先于超时", { timeout: 1_000 }, async () => {
  globalThis.fetch = hangingFetch();
  const controller = new AbortController();
  const reason = new Error("用户取消");
  controller.abort(reason);

  await assert.rejects(request("/api/x", undefined, controller.signal, 10_000), (error: unknown) => {
    assert.equal(error, reason);
    return true;
  });
});

test("getTaskOutput 编码路径参数并解析输出尾部", async () => {
  let called = "";
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    called = String(input);
    return new Response(JSON.stringify({ output: "100%\n", totalBytes: 4096, truncated: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  const data = await getTaskOutput("sess 1", "task/1?x=2");

  assert.equal(called, "/api/sessions/sess%201/tasks/task%2F1%3Fx%3D2/output");
  assert.deepEqual(data, { output: "100%\n", totalBytes: 4096, truncated: true });
});

test("getTaskOutput 编码中文 taskId，使用 GET 且没有 body", async () => {
  let called = "";
  let init: RequestInit | undefined;
  globalThis.fetch = (async (input: RequestInfo | URL, options?: RequestInit) => {
    called = String(input);
    init = options;
    return new Response(JSON.stringify({ output: "", totalBytes: 0, truncated: false }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  await getTaskOutput("会话 1", "任务-中文");

  assert.equal(
    called,
    "/api/sessions/%E4%BC%9A%E8%AF%9D%201/tasks/%E4%BB%BB%E5%8A%A1-%E4%B8%AD%E6%96%87/output",
  );
  assert.equal(init?.method ?? "GET", "GET");
  assert.equal(init?.body, undefined);
});

test("backgroundTask 以 POST 发送 toolUseId 并返回 backgrounded", async () => {
  let called = "";
  let init: RequestInit | undefined;
  globalThis.fetch = (async (input: RequestInfo | URL, options?: RequestInit) => {
    called = String(input);
    init = options;
    return new Response(JSON.stringify({ ok: true, backgrounded: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  const data = await backgroundTask("sess", "toolu/1");

  assert.equal(called, "/api/sessions/sess/tasks/background");
  assert.equal(init?.method, "POST");
  assert.equal(init?.body, JSON.stringify({ toolUseId: "toolu/1" }));
  assert.deepEqual(data, { ok: true, backgrounded: true });
});

test("stopBackgroundTask 以 POST 调用停止接口并编码 taskId", async () => {
  let called = "";
  let init: RequestInit | undefined;
  globalThis.fetch = (async (input: RequestInfo | URL, options?: RequestInit) => {
    called = String(input);
    init = options;
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  const data = await stopBackgroundTask("sess", "task/1");

  assert.equal(called, "/api/sessions/sess/tasks/task%2F1/stop");
  assert.equal(init?.method, "POST");
  assert.deepEqual(data, { ok: true });
});

test("request 不再注入 X-Qubius-Token 请求头", async () => {
  let headers: Headers | undefined;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    headers = new Headers(init?.headers);
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  await request("/api/x");

  assert.equal(headers?.get("X-Qubius-Token"), null);
  assert.equal(headers?.get("Content-Type"), "application/json");
});

test("401 在抛出前保留 status，错误文案来自响应体", async () => {
  globalThis.fetch = respond(JSON.stringify({ error: "需要访问令牌" }), {
    status: 401,
    headers: { "content-type": "application/json" },
  });

  await assert.rejects(request("/api/x"), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, "需要访问令牌");
    assert.equal((error as { status?: number }).status, 401);
    return true;
  });
});

test("401 在 reject 前派发 qubius:unauthorized", async () => {
  const events: string[] = [];
  const globalRecord = globalThis as unknown as { window?: unknown };
  const previousWindow = globalRecord.window;
  globalRecord.window = {
    dispatchEvent(event: Event) {
      events.push(event.type);
      return true;
    },
  };
  try {
    globalThis.fetch = respond(JSON.stringify({ error: "需要访问令牌" }), {
      status: 401,
      headers: { "content-type": "application/json" },
    });

    await assert.rejects(request("/api/x"), (error: unknown) => {
      // reject 回调执行时事件已经派发，status 也已经在错误上。
      assert.deepEqual(events, [UNAUTHORIZED_EVENT]);
      assert.equal((error as { status?: number }).status, 401);
      return true;
    });
  } finally {
    if (previousWindow === undefined) delete globalRecord.window;
    else globalRecord.window = previousWindow;
  }
});

test("401 跳转 /__lan_login?next=<当前路径>，且同一页面短时间内只跳一次", async () => {
  const globalRecord = globalThis as unknown as { window?: unknown };
  const previousWindow = globalRecord.window;
  const visits: string[] = [];
  globalRecord.window = {
    location: {
      pathname: "/deploy",
      search: "?tab=1",
      assign(url: string) {
        visits.push(url);
      },
    },
    dispatchEvent() {
      return true;
    },
  };
  globalThis.fetch = respond(JSON.stringify({ error: "需要登录" }), {
    status: 401,
    headers: { "content-type": "application/json" },
  });
  try {
    await assert.rejects(request("/api/x"));
    await assert.rejects(request("/api/y"));
    assert.deepEqual(visits, [lanLoginRedirectUrl({ pathname: "/deploy", search: "?tab=1" })]);
    assert.equal(visits[0], `${LAN_LOGIN_PATH}?next=%2Fdeploy%3Ftab%3D1`);
  } finally {
    if (previousWindow === undefined) delete globalRecord.window;
    else globalRecord.window = previousWindow;
  }
});

test("登录页自身收到 401 不再跳转，避免循环", async () => {
  const globalRecord = globalThis as unknown as { window?: unknown };
  const previousWindow = globalRecord.window;
  let assigned = "";
  globalRecord.window = {
    location: {
      pathname: LAN_LOGIN_PATH,
      search: "",
      assign(url: string) {
        assigned = url;
      },
    },
    dispatchEvent() {
      return true;
    },
  };
  globalThis.fetch = respond(JSON.stringify({ error: "需要登录" }), {
    status: 401,
    headers: { "content-type": "application/json" },
  });
  try {
    await assert.rejects(request("/api/x"));
    assert.equal(assigned, "");
  } finally {
    if (previousWindow === undefined) delete globalRecord.window;
    else globalRecord.window = previousWindow;
  }
});

test("任务接口非 2xx 沿用 request 的错误语义", async () => {
  globalThis.fetch = respond(JSON.stringify({ error: "任务不存在" }), {
    status: 404,
    headers: { "content-type": "application/json" },
  });

  await assert.rejects(getTaskOutput("sess", "task"), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, "任务不存在");
    assert.equal((error as { status?: number }).status, 404);
    return true;
  });
});

test("parseSessionEvent 解析正常帧，畸形帧返回 null", () => {
  const frame = { id: "sess-1", projectId: "chat", phase: "running" };
  assert.deepEqual(parseSessionEvent(JSON.stringify(frame)), frame);

  // 代理错误页/连接中断留下的半截 JSON：跳过这一帧，不能让 handler 抛错。
  assert.equal(parseSessionEvent("{"), null);
  assert.equal(parseSessionEvent(""), null);
  assert.equal(parseSessionEvent("null"), null);
  assert.equal(parseSessionEvent("[1,2]"), null);
  assert.equal(parseSessionEvent(JSON.stringify({ projectId: "chat" })), null);
  assert.equal(parseSessionEvent(JSON.stringify({ id: "" })), null);
});

function archiveSession(id: string, phase: Session["phase"], title = id): Session {
  return {
    id,
    projectId: "chat",
    title,
    providerId: "provider",
    providerName: "Provider",
    model: "model",
    effort: "high",
    phase,
    summary: "",
    git: false,
    cwd: "/tmp/work",
    isolated: false,
    subagentDone: 0,
    subagentTotal: 0,
    subagents: [],
    pending: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

test("recheckArchiveTargets 跳过运行中的目标并改用最新对象", () => {
  const targets = [
    archiveSession("running", "completed", "旧标题"),
    archiveSession("done", "completed", "已完成"),
    archiveSession("gone", "completed", "已被别的端归档"),
  ];
  const latest = [
    archiveSession("running", "running", "正在跑"),
    archiveSession("done", "completed", "已完成（新标题）"),
  ];

  const check = recheckArchiveTargets(targets, latest);

  assert.deepEqual(check.running.map((item) => item.id), ["running"]);
  assert.deepEqual(check.ready.map((item) => item.id), ["done"]);
  // 删除时用最新对象，标题/phase 不会停留在确认弹窗时的快照。
  assert.equal(check.ready[0]?.title, "已完成（新标题）");
  // 最新列表里已经不存在（别的端先归档）的目标不重复删除。
  assert.equal(check.ready.some((item) => item.id === "gone"), false);
});

test("Overview 单条归档：确认后会话已重新运行时跳过", () => {
  // OverviewPage 点归档时拿到的是 completed 快照；确认弹窗期间别的端
  // 让它重新跑起来，复查必须按最新列表的 running 跳过。
  const clicked = archiveSession("s1", "completed", "旧标题");
  const latest = [archiveSession("s1", "running", "重新跑起来了")];

  const check = recheckArchiveTargets([clicked], latest);

  assert.equal(check.ready.length, 0);
  assert.deepEqual(check.running.map((item) => item.id), ["s1"]);
  assert.equal(check.running[0]?.title, "重新跑起来了");
});

test("needsFullHistory：窗口化、分页和摘要帧都需要拉全量", () => {
  const base = archiveSession("s1", "completed");
  const message = { id: "m0", role: "assistant" as const, text: "历史" };

  // 列表摘要/元数据帧：没有 messages。
  assert.equal(needsFullHistory(base), true);
  // HTTP 快照窗口化：messages 非空但总数更大。
  assert.equal(needsFullHistory({ ...base, messageCount: 3000, historyStart: 2800, messages: [message] }), true);
  // 分页加载：总数大于本地条数。
  assert.equal(needsFullHistory({ ...base, messageCount: 10, messages: [message] }), true);
  // 旧服务端只给 historyStart。
  assert.equal(needsFullHistory({ ...base, historyStart: 8, messages: [message] }), true);
  // 本地完整：条数等于总数（含翻到最老一页 historyStart=0）。
  assert.equal(needsFullHistory({ ...base, messageCount: 1, historyStart: 0, messages: [message] }), false);
  // 没有 messageCount 的旧数据，messages 存在时按完整记录处理。
  assert.equal(needsFullHistory({ ...base, messages: [message] }), false);
});
