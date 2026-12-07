import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { LocalPoolBridge, type LocalPoolMember } from "./local-pool-bridge.js";

interface Upstream {
  url: string;
  requests: Array<{ path: string; apiKey: string | undefined; body: Record<string, unknown> }>;
  closed: Promise<void>;
  close: () => Promise<void>;
}

interface UpstreamOptions {
  apiKey?: string;
  status?: number;
  stream?: boolean;
  /** 流式响应的第二块延迟，用来模拟慢速生成。 */
  streamDelayMs?: number;
}

async function startUpstream(name: string, options: UpstreamOptions = {}): Promise<Upstream> {
  const requests: Upstream["requests"] = [];
  let resolveClosed: () => void = () => undefined;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
    requests.push({ path: req.url ?? "", apiKey: req.headers["x-api-key"] as string | undefined, body });
    res.once("close", resolveClosed);
    if (options.apiKey && req.headers["x-api-key"] !== options.apiKey) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "bad key" } }));
      return;
    }
    if (options.status && options.status !== 200) {
      const payload = JSON.stringify({ type: "error", error: { type: "api_error", message: "upstream failed" } });
      res.writeHead(options.status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
      res.end(payload);
      return;
    }
    if (options.stream) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(`event: message_start\ndata: {"name":"${name}"}\n\n`);
      await new Promise((resolve) => setTimeout(resolve, options.streamDelayMs ?? 20));
      res.write(`event: message_stop\ndata: {"name":"${name}"}\n\n`);
      res.end();
      return;
    }
    const payload = JSON.stringify({ name, path: req.url, received: body.messages });
    res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
    res.end(payload);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    closed,
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}

async function post(
  baseUrl: string,
  path: string,
  body: Record<string, unknown>,
  token: string,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": token },
    body: JSON.stringify(body),
  });
  return { status: response.status, json: (await response.json()) as Record<string, unknown> };
}

function conversation(system: string, first: string, extra: unknown[] = []): Record<string, unknown> {
  return {
    model: "m",
    system,
    max_tokens: 16,
    messages: [{ role: "user", content: first }, ...extra],
  };
}

test("本地模型池按对话前缀粘性分配，并把不同对话分到不同实例", async () => {
  const a = await startUpstream("a");
  const b = await startUpstream("b");
  const members: LocalPoolMember[] = [
    { id: "a", name: "A", baseUrl: a.url, apiKey: "" },
    { id: "b", name: "B", baseUrl: b.url, apiKey: "" },
  ];
  const bridge = new LocalPoolBridge({
    pool: (providerId, model) => providerId === "pool" && model === "m"
      ? { id: "pool", name: "Pool", members }
      : undefined,
  });
  await bridge.start();
  try {
    const base = bridge.baseUrl("pool");
    const token = bridge.authToken();
    const c1 = conversation("sys1", "任务一");
    const c2 = conversation("sys2", "任务二");

    assert.equal((await post(base, "/v1/messages", c1, token)).json.name, "a");
    // 同一个对话追加工具结果后仍然回到 a。
    assert.equal((await post(base, "/v1/messages", conversation("sys1", "任务一", [
      { role: "assistant", content: "好的" },
      { role: "user", content: "工具结果" },
    ]), token)).json.name, "a");
    // 新对话去空闲的 b。
    assert.equal((await post(base, "/v1/messages", c2, token)).json.name, "b");
    // 再回到对话一，仍然是 a。
    assert.equal((await post(base, "/v1/messages", c1, token)).json.name, "a");

    assert.equal(a.requests.length, 3);
    assert.equal(b.requests.length, 1);
    assert.equal(a.requests.every((item) => item.path === "/v1/messages"), true);
  } finally {
    await bridge.close();
    await a.close();
    await b.close();
  }
});

test("本地模型池把 count_tokens 转发但不创建粘性分配", async () => {
  const a = await startUpstream("a");
  const b = await startUpstream("b");
  const members: LocalPoolMember[] = [
    { id: "a", name: "A", baseUrl: a.url, apiKey: "" },
    { id: "b", name: "B", baseUrl: b.url, apiKey: "" },
  ];
  const bridge = new LocalPoolBridge({
    pool: () => ({ id: "pool", name: "Pool", members }),
  });
  await bridge.start();
  try {
    const base = bridge.baseUrl("pool");
    const token = bridge.authToken();
    // count_tokens 打到 a，但不占缓存。
    const counted = await post(base, "/v1/messages/count_tokens", conversation("sys", "任务"), token);
    assert.equal(counted.status, 200);
    assert.equal(a.requests.length, 1);
    // 新对话应该仍然去空闲的 a，而不是因为 count_tokens 被挤到 b。
    const replied = await post(base, "/v1/messages", conversation("另一个 sys", "另一个任务"), token);
    assert.equal(replied.json.name, "a");
    assert.equal(b.requests.length, 0);
  } finally {
    await bridge.close();
    await a.close();
    await b.close();
  }
});

test("本地模型池把成员 API key 转发给上游", async () => {
  const a = await startUpstream("a", { apiKey: "sk-member" });
  const bridge = new LocalPoolBridge({
    pool: () => ({
      id: "pool",
      name: "Pool",
      members: [{ id: "a", name: "A", baseUrl: a.url, apiKey: "sk-member" }],
    }),
  });
  await bridge.start();
  try {
    const result = await post(
      bridge.baseUrl("pool"),
      "/v1/messages",
      conversation("sys", "任务"),
      bridge.authToken(),
    );
    assert.equal(result.status, 200);
    assert.equal(a.requests[0]?.apiKey, "sk-member");
  } finally {
    await bridge.close();
    await a.close();
  }
});

test("本地模型池拒绝无 token、错误路径和未知 provider", async () => {
  const a = await startUpstream("a");
  const bridge = new LocalPoolBridge({
    pool: (providerId) => providerId === "pool"
      ? { id: "pool", name: "Pool", members: [{ id: "a", name: "A", baseUrl: a.url, apiKey: "" }] }
      : undefined,
  });
  await bridge.start();
  try {
    const base = bridge.baseUrl("pool");
    assert.equal((await post(base, "/v1/messages", conversation("sys", "任务"), "wrong")).status, 401);
    // 修正 token 后再测路径，避免把 401 当成路径结果。
    const token = bridge.authToken();
    assert.equal((await post(base, "/admin", conversation("sys", "任务"), token)).status, 404);
    assert.equal((await post(base, "/v1/messages/extra", conversation("sys", "任务"), token)).status, 404);
    assert.equal((await post(bridge.baseUrl("missing"), "/v1/messages", conversation("sys", "任务"), token)).status, 404);
    assert.equal(a.requests.length, 0);
  } finally {
    await bridge.close();
    await a.close();
  }
});

test("本地模型池拒绝链路本地/云元数据地址", async () => {
  const bridge = new LocalPoolBridge({
    pool: () => ({
      id: "pool",
      name: "Pool",
      members: [{ id: "meta", name: "Meta", baseUrl: "http://169.254.169.254", apiKey: "" }],
    }),
  });
  await bridge.start();
  try {
    const result = await post(
      bridge.baseUrl("pool"),
      "/v1/messages",
      conversation("sys", "任务"),
      bridge.authToken(),
    );
    assert.equal(result.status, 400);
  } finally {
    await bridge.close();
  }
});

test("本地模型池流式转发 SSE", async () => {
  const a = await startUpstream("a", { stream: true });
  const bridge = new LocalPoolBridge({
    pool: () => ({
      id: "pool",
      name: "Pool",
      members: [{ id: "a", name: "A", baseUrl: a.url, apiKey: "" }],
    }),
  });
  await bridge.start();
  try {
    const response = await fetch(`${bridge.baseUrl("pool")}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": bridge.authToken() },
      body: JSON.stringify(conversation("sys", "任务")),
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
    const text = await response.text();
    assert.match(text, /event: message_start/);
    assert.match(text, /event: message_stop/);
  } finally {
    await bridge.close();
    await a.close();
  }
});

test("客户端提前断开时桥接层会中止上游，不会永久挂起", async () => {
  const a = await startUpstream("a", { stream: true, streamDelayMs: 5_000 });
  const bridge = new LocalPoolBridge({
    pool: () => ({
      id: "pool",
      name: "Pool",
      members: [{ id: "a", name: "A", baseUrl: a.url, apiKey: "" }],
    }),
  });
  await bridge.start();
  try {
    const controller = new AbortController();
    const response = await fetch(`${bridge.baseUrl("pool")}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": bridge.authToken() },
      body: JSON.stringify(conversation("sys", "任务")),
      signal: controller.signal,
    });
    assert.equal(response.status, 200);
    const reader = response.body?.getReader();
    assert.ok(reader);
    await reader.read();
    controller.abort();
    await reader.cancel().catch(() => undefined);
    // 上游应收到 close（桥接层中止了 fetch），而不是等满 5 秒。
    await Promise.race([
      a.closed,
      new Promise((_, reject) => setTimeout(() => reject(new Error("upstream 没有被中止")), 2_000)),
    ]);
  } finally {
    await bridge.close();
    await a.close();
  }
});

test("上游 502 后清除粘性并换到健康实例", async () => {
  const a = await startUpstream("a", { status: 502 });
  const b = await startUpstream("b");
  const members: LocalPoolMember[] = [
    { id: "a", name: "A", baseUrl: a.url, apiKey: "" },
    { id: "b", name: "B", baseUrl: b.url, apiKey: "" },
  ];
  const bridge = new LocalPoolBridge({
    pool: () => ({ id: "pool", name: "Pool", members }),
  });
  await bridge.start();
  try {
    const base = bridge.baseUrl("pool");
    const token = bridge.authToken();
    const first = await post(base, "/v1/messages", conversation("sys", "任务"), token);
    assert.equal(first.status, 502);
    assert.equal(a.requests.length, 1);
    // 第二次同一个对话：a 在冷却，应该换到 b。
    const second = await post(base, "/v1/messages", conversation("sys", "任务"), token);
    assert.equal(second.status, 200);
    assert.equal(second.json.name, "b");
    assert.equal(b.requests.length, 1);
  } finally {
    await bridge.close();
    await a.close();
    await b.close();
  }
});

test("本地模型池转发前把 tool_reference 换成文本", async () => {
  const a = await startUpstream("a");
  const bridge = new LocalPoolBridge({
    pool: () => ({
      id: "pool",
      name: "Pool",
      members: [{ id: "a", name: "A", baseUrl: a.url, apiKey: "" }],
    }),
  });
  await bridge.start();
  try {
    const body = {
      model: "m",
      system: "sys",
      max_tokens: 16,
      messages: [
        { role: "user", content: "任务" },
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Monitor", input: {} }] },
        {
          role: "user",
          content: [{
            type: "tool_result",
            tool_use_id: "t1",
            content: [{ type: "tool_reference", tool_name: "Monitor" }],
          }],
        },
      ],
    };
    const result = await post(
      bridge.baseUrl("pool"),
      "/v1/messages",
      body,
      bridge.authToken(),
    );
    assert.equal(result.status, 200);
    assert.equal(JSON.stringify(a.requests[0]?.body).includes("tool_reference"), false);
    const messages = a.requests[0]?.body.messages as Array<Record<string, unknown>>;
    const toolResult = (messages[2]?.content as Array<Record<string, unknown>>)[0];
    assert.deepEqual(toolResult?.content, [{ type: "text", text: "[tool reference: Monitor]" }]);
  } finally {
    await bridge.close();
    await a.close();
  }
});

test("本地模型池按 activeCounts 避开已有会话的实例", async () => {
  const a = await startUpstream("a");
  const b = await startUpstream("b");
  const members: LocalPoolMember[] = [
    { id: "a", name: "A", baseUrl: a.url, apiKey: "" },
    { id: "b", name: "B", baseUrl: b.url, apiKey: "" },
  ];
  const bridge = new LocalPoolBridge({
    pool: () => ({ id: "pool", name: "Pool", members }),
    // a 已有一个直接会话，新对话应该去 b。
    activeCounts: () => new Map([["a", 1]]),
  });
  await bridge.start();
  try {
    const result = await post(
      bridge.baseUrl("pool"),
      "/v1/messages",
      conversation("sys", "新任务"),
      bridge.authToken(),
    );
    assert.equal(result.json.name, "b");
  } finally {
    await bridge.close();
    await a.close();
    await b.close();
  }
});
