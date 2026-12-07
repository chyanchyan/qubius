import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import {
  assertOutboundUrlAllowed,
  isBlockedAddress,
  OUTBOUND_ALWAYS_BLOCKED_MESSAGE,
  OUTBOUND_BLOCKED_MESSAGE,
  OutboundUrlError,
} from "./outbound-url.js";
import { testProvider } from "./provider-test.js";

const apiKey = "sk-test-secret-key";

/** 测试里的域名统一解析到公网地址，避免真实 DNS。 */
const publicResolver = async () => [{ address: "93.184.216.34" }];

/** 本机假服务器需要显式放行内网。 */
const localDeps = { allowPrivate: true } as const;

interface TestServer {
  url: string;
  close: () => Promise<void>;
}

async function startServer(handler: http.RequestListener): Promise<TestServer> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

test("成功连接返回连接正常，并发送最小 Anthropic 请求", async () => {
  let captured: {
    method?: string;
    url?: string;
    apiKey?: string | string[];
    version?: string | string[];
    body: string;
  } = { body: "" };
  const server = await startServer(async (req, res) => {
    captured = {
      method: req.method,
      url: req.url,
      apiKey: req.headers["x-api-key"],
      version: req.headers["anthropic-version"],
      body: await readBody(req),
    };
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
  try {
    const result = await testProvider({ baseUrl: server.url, apiKey, model: "sonnet" }, localDeps);
    assert.deepEqual(result, { ok: true, status: 200, detail: "连接正常" });
    assert.equal(captured.method, "POST");
    assert.equal(captured.url, "/v1/messages");
    assert.equal(captured.apiKey, apiKey);
    assert.equal(captured.version, "2023-06-01");
    const body = JSON.parse(captured.body) as {
      model: string;
      max_tokens: number;
      messages: Array<{ role: string; content: string }>;
    };
    assert.equal(body.model, "sonnet");
    assert.equal(body.max_tokens, 1);
    assert.deepEqual(body.messages, [{ role: "user", content: "ping" }]);
  } finally {
    await server.close();
  }
});

const statusCases: Array<[number, RegExp]> = [
  [401, /无效|权限/],
  [403, /无效|权限/],
  [404, /地址或模型不存在/],
  [429, /限流/],
];

for (const [status, expected] of statusCases) {
  test(`HTTP ${status} 会给出可读分类且不泄露密钥`, async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: `server said ${apiKey}` }));
    });
    try {
      const result = await testProvider({ baseUrl: server.url, apiKey, model: "sonnet" }, localDeps);
      assert.equal(result.ok, false);
      assert.equal(result.status, status);
      assert.match(result.detail, expected);
      assert.equal(JSON.stringify(result).includes(apiKey), false);
    } finally {
      await server.close();
    }
  });
}

test("其他状态码带 HTTP 状态和响应体前 300 字", async () => {
  const longBody = "x".repeat(400);
  const server = await startServer((_req, res) => {
    res.writeHead(500, { "content-type": "text/plain" });
    res.end(longBody);
  });
  try {
    const result = await testProvider({ baseUrl: server.url, apiKey, model: "sonnet" }, localDeps);
    assert.equal(result.ok, false);
    assert.equal(result.status, 500);
    assert.match(result.detail, /^HTTP 500：/);
    // "HTTP 500：" 之后最多 300 字。
    assert.ok(result.detail.length <= "HTTP 500：".length + 300);
    assert.equal(result.detail.includes("x".repeat(301)), false);
    assert.equal(JSON.stringify(result).includes(apiKey), false);
  } finally {
    await server.close();
  }
});

test("错误体回显密钥时会在返回前脱敏", async () => {
  const server = await startServer((_req, res) => {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({
      error: `Incorrect API key provided: ${apiKey}`,
      authorization: `Bearer ${apiKey}`,
    }));
  });
  try {
    const result = await testProvider({ baseUrl: server.url, apiKey, model: "sonnet" }, localDeps);
    assert.equal(result.ok, false);
    assert.equal(result.status, 400);
    assert.match(result.detail, /^HTTP 400：/);
    assert.match(result.detail, /\*\*\*/);
    assert.equal(result.detail.includes(apiKey), false);
    assert.equal(JSON.stringify(result).includes(apiKey), false);
  } finally {
    await server.close();
  }
});

test("重定向按地址配置错误处理，不跟随成登录页的 200", async () => {
  const server = await startServer((req, res) => {
    if (req.url === "/login") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html>login</html>");
      return;
    }
    res.writeHead(302, { location: "/login" });
    res.end();
  });
  try {
    const result = await testProvider({ baseUrl: server.url, apiKey, model: "sonnet" }, localDeps);
    assert.equal(result.ok, false);
    assert.equal(result.status, 302);
    assert.match(result.detail, /重定向|地址配置/);
  } finally {
    await server.close();
  }
});

test("超大错误页只截取有限内容", async () => {
  const server = await startServer((_req, res) => {
    res.writeHead(500, { "content-type": "text/plain" });
    res.end("A".repeat(1_000_000));
  });
  try {
    const result = await testProvider({ baseUrl: server.url, apiKey, model: "sonnet" }, localDeps);
    assert.equal(result.ok, false);
    assert.equal(result.status, 500);
    assert.ok(result.detail.length <= "HTTP 500：".length + 300);
  } finally {
    await server.close();
  }
});

test("网络错误给出可读文案", async () => {
  const failingFetch = (async () => {
    throw new TypeError("fetch failed");
  }) as unknown as typeof fetch;
  const result = await testProvider(
    { baseUrl: "https://api.example.com", apiKey, model: "sonnet" },
    { fetch: failingFetch, resolver: publicResolver },
  );
  assert.equal(result.ok, false);
  assert.equal(result.detail, "网络连接失败，请检查接口地址和网络");
});

test("超时给出可读文案", async () => {
  const timeoutFetch = (async () => {
    throw new DOMException("Timeout", "TimeoutError");
  }) as unknown as typeof fetch;
  const result = await testProvider(
    { baseUrl: "https://api.example.com", apiKey, model: "sonnet" },
    { fetch: timeoutFetch, resolver: publicResolver },
  );
  assert.equal(result.ok, false);
  assert.match(result.detail, /超时/);
});

test("DeepSeek 地址和模型会先规范化再请求", async () => {
  let seen: { url: string; body: string } | undefined;
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seen = { url: String(input), body: String(init?.body) };
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  const result = await testProvider(
    { baseUrl: "https://api.deepseek.com", apiKey, model: "deepseek-flash" },
    { fetch: fakeFetch, resolver: publicResolver },
  );
  assert.deepEqual(result, { ok: true, status: 200, detail: "连接正常" });
  assert.equal(seen?.url, "https://api.deepseek.com/anthropic/v1/messages");
  assert.equal((JSON.parse(seen?.body ?? "{}") as { model: string }).model, "deepseek-flash[1m]");
});

test("Gemini 连接测试走 generateContent 并带 x-goog-api-key", async () => {
  let captured: { url?: string; key?: string | string[]; body: string } = { body: "" };
  const result = await testProvider(
    {
      kind: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com",
      apiKey: "AIza-test-secret",
      model: "models/gemini-2.5-pro",
    },
    {
      fetch: async (input, init) => {
        captured = {
          url: input,
          key: new Headers(init?.headers).get("x-goog-api-key") ?? undefined,
          body: String(init?.body ?? ""),
        };
        return new Response("{}", { status: 200 });
      },
      resolver: publicResolver,
    },
  );
  assert.deepEqual(result, { ok: true, status: 200, detail: "连接正常" });
  assert.equal(
    captured.url,
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent",
  );
  assert.equal(captured.key, "AIza-test-secret");
  const body = JSON.parse(captured.body) as {
    contents: Array<{ role: string; parts: Array<{ text: string }> }>;
    generationConfig?: unknown;
  };
  assert.deepEqual(body.contents, [{ role: "user", parts: [{ text: "ping" }] }]);
  assert.equal(body.generationConfig, undefined);
});

test("默认拒绝本机地址，不发起请求", async () => {
  let called = false;
  const spyFetch = (async () => {
    called = true;
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  const result = await testProvider(
    { baseUrl: "http://127.0.0.1:9876", apiKey, model: "sonnet" },
    { fetch: spyFetch, allowPrivate: false },
  );
  assert.equal(result.ok, false);
  assert.equal(called, false);
  assert.match(result.detail, /本机或内网/);
});

test("显式放行内网时可以测试本机接口", async () => {
  const server = await startServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
  try {
    const result = await testProvider(
      { baseUrl: server.url, apiKey, model: "sonnet" },
      { allowPrivate: true },
    );
    assert.deepEqual(result, { ok: true, status: 200, detail: "连接正常" });
  } finally {
    await server.close();
  }
});

test("本地模型类型默认放行本机地址，API key 可以为空", async () => {
  let headerKey: string | string[] | undefined;
  const server = await startServer((req, res) => {
    headerKey = req.headers["x-api-key"];
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
  try {
    const result = await testProvider({
      kind: "local",
      baseUrl: server.url,
      apiKey: "",
      model: "qwen4-35b-a3b",
    });
    assert.deepEqual(result, { ok: true, status: 200, detail: "连接正常" });
    assert.equal(headerKey, "");
  } finally {
    await server.close();
  }
});

test("本地模型类型仍然拒绝云元数据地址", async () => {
  let called = false;
  const spyFetch = (async () => {
    called = true;
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  const result = await testProvider(
    { kind: "local", baseUrl: "http://169.254.169.254", apiKey: "", model: "qwen4-35b-a3b" },
    { fetch: spyFetch },
  );
  assert.equal(result.ok, false);
  assert.equal(called, false);
  assert.match(result.detail, /链路本地|本机或内网/);
});

test("链路本地与云元数据地址即使放行内网也拒绝", async () => {
  let called = false;
  const spyFetch = (async () => {
    called = true;
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  const result = await testProvider(
    { baseUrl: "http://169.254.169.254", apiKey, model: "sonnet" },
    { fetch: spyFetch, allowPrivate: true },
  );
  assert.equal(result.ok, false);
  assert.equal(called, false);
  assert.match(result.detail, /链路本地|本机或内网/);
});

test("公网域名在解析到公网地址后放行", async () => {
  let called = false;
  const spyFetch = (async () => {
    called = true;
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  const result = await testProvider(
    { baseUrl: "https://api.example.com", apiKey, model: "sonnet" },
    { fetch: spyFetch, resolver: publicResolver },
  );
  assert.deepEqual(result, { ok: true, status: 200, detail: "连接正常" });
  assert.equal(called, true);
});

test("域名解析到内网地址时拒绝且不发起请求", async () => {
  let called = false;
  const spyFetch = (async () => {
    called = true;
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  const result = await testProvider(
    { baseUrl: "https://internal.example.com", apiKey, model: "sonnet" },
    { fetch: spyFetch, resolver: async () => [{ address: "10.0.0.5" }] },
  );
  assert.equal(result.ok, false);
  assert.equal(called, false);
  assert.match(result.detail, /本机或内网/);
});

test("Gemini 的 400 API key 错误会归类为密钥无效且不回显密钥", async () => {
  const key = "AIza-bad-secret";
  const result = await testProvider(
    {
      kind: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com",
      apiKey: key,
      model: "gemini-2.5-pro",
    },
    {
      fetch: async () => new Response(JSON.stringify({
        error: { message: `API key not valid: ${key}`, status: "INVALID_ARGUMENT" },
      }), { status: 400 }),
      resolver: publicResolver,
    },
  );
  assert.equal(result.ok, false);
  assert.match(result.detail, /API key 无效/);
  assert.equal(result.detail.includes(key), false);
});

test("出站地址：localhost 与 *.localhost 默认拒绝，放行内网时允许", async () => {
  for (const url of ["http://localhost:8080", "http://app.localhost:8080"]) {
    await assert.rejects(
      assertOutboundUrlAllowed(url),
      (error: unknown) => error instanceof OutboundUrlError
        && error.message === OUTBOUND_BLOCKED_MESSAGE,
      url,
    );
    await assert.doesNotReject(assertOutboundUrlAllowed(url, { allowPrivate: true }), url);
  }
});

test("出站地址：永久拒绝的地址不提示放行开关", async () => {
  const metadataUrl = "http://169.254.169.254/latest/meta-data";
  for (const allowPrivate of [false, true]) {
    await assert.rejects(
      assertOutboundUrlAllowed(metadataUrl, { allowPrivate }),
      (error: unknown) => error instanceof OutboundUrlError
        && error.message === OUTBOUND_ALWAYS_BLOCKED_MESSAGE,
      String(allowPrivate),
    );
  }
  // 私网默认拒绝时给出可放行的提示。
  await assert.rejects(
    assertOutboundUrlAllowed("http://10.0.0.5/"),
    (error: unknown) => error instanceof OutboundUrlError
      && error.message === OUTBOUND_BLOCKED_MESSAGE,
  );
  await assert.doesNotReject(assertOutboundUrlAllowed("http://10.0.0.5/", { allowPrivate: true }));
});

test("出站地址：非点分十进制的本机 IPv4 写法规范化后拒绝", async () => {
  for (const host of ["2130706433", "0x7f000001", "0177.0.0.1"]) {
    await assert.rejects(
      assertOutboundUrlAllowed(`http://${host}/`),
      OutboundUrlError,
      host,
    );
  }
});

test("出站地址：映射、translated、NAT64 和保留段按内嵌 IPv4 判定", async () => {
  const blocked: Array<[string, boolean]> = [
    ["::ffff:10.0.0.1", false],
    ["::ffff:0:a00:1", false],
    ["64:ff9b::a00:1", false],
    ["64:ff9b::a9fe:a9fe", true], // 169.254.169.254 即使放行内网也拒绝
    ["100.64.0.1", false],
    ["192.0.0.1", false],
    ["192.0.2.1", false],
    ["198.51.100.1", false],
    ["203.0.113.1", false],
    ["192.88.99.1", false],
    ["169.254.169.254", true],
    // 云元数据地址即使放行内网也必须拒绝。
    ["100.100.100.200", true], // 阿里云
    ["fd00:ec2::254", true], // AWS IMDS IPv6
    ["2002:a9fe:a9fe::", true], // 6to4 内嵌 169.254.169.254
  ];
  for (const [ip, allowPrivate] of blocked) {
    assert.equal(isBlockedAddress(ip, { allowPrivate }), true, `${ip} allowPrivate=${allowPrivate}`);
  }
  // 对应的公网地址放行。
  assert.equal(isBlockedAddress("93.184.216.34"), false);
  assert.equal(isBlockedAddress("64:ff9b::5db8:d822"), false);
  assert.equal(isBlockedAddress("2002:5db8:d822::"), false);
  // 私网在放行后可用。
  assert.equal(isBlockedAddress("100.64.0.1", { allowPrivate: true }), false);
  assert.equal(isBlockedAddress("::ffff:10.0.0.1", { allowPrivate: true }), false);
  assert.equal(isBlockedAddress("::ffff:0:a00:1", { allowPrivate: true }), false);
});
