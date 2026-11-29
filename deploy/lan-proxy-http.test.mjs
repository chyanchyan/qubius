import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

/*
 * lan-proxy 的认证/限速端到端回归：
 * - 浏览器导航拿到登录表单，登录后 Cookie 在有效期内直接放行；
 * - 无 Authorization 的 401 不能累计失败，否则正常用户刷新几次就被锁；
 * - 带错误 Authorization 或错误表单的请求才计数；
 * - 跨站请求 403 且不计数；
 * - iOS Safari 同源表单 POST 的 Origin: null 视为无来源，可以登录；
 * - 正确凭据清零；长期 Cookie 带签名，篡改或改密码后失效。
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const proxyScript = path.join(here, "lan-proxy.mjs");

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(address.port));
    });
  });
}

function request(port, { method = "GET", path: requestPath = "/", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: requestPath, method, headers },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        }));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

async function waitFor(predicate, timeoutMs = 5_000) {
  const started = Date.now();
  for (;;) {
    try {
      if (await predicate()) return;
    } catch {
      // 代理还没监听时连接会被拒绝，继续重试。
    }
    if (Date.now() - started > timeoutMs) throw new Error("超时");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const basic = (value) => `Basic ${Buffer.from(value).toString("base64")}`;

/** 表单登录；返回完整响应，便于检查 303 和 Set-Cookie。 */
function login(port, username, password, { next = "/", origin, crossSite = false } = {}) {
  const body = new URLSearchParams({ username, password, next }).toString();
  return request(port, {
    method: "POST",
    path: "/__lan_login",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "sec-fetch-site": crossSite ? "cross-site" : "same-origin",
      ...(origin ? { origin } : {}),
    },
    body,
  });
}

/** Set-Cookie 里只取 name=value 部分，模拟浏览器的 Cookie 头。 */
function cookiePair(response) {
  assert.ok(setCookieHeader(response), "响应没有 Set-Cookie");
  return setCookieHeader(response).split(";")[0];
}

/** Node 把 Set-Cookie 解析成数组；取第一项检查属性。 */
function setCookieHeader(response) {
  const header = response.headers["set-cookie"];
  return Array.isArray(header) ? header[0] : header;
}

async function withProxy(fn, { credentialsText = "user:pass\n", env = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-lan-proxy-http-"));
  const credentials = path.join(dir, "credentials");
  fs.writeFileSync(credentials, credentialsText, { mode: 0o600 });
  const upstreamPort = await freePort();
  const proxyPort = await freePort();
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push(req.headers);
    res.writeHead(200, {
      "content-type": "text/plain",
      ...(req.url === "/with-upstream-cookie" ? { "set-cookie": "app=1; Path=/" } : {}),
    });
    res.end("upstream");
  });
  await new Promise((resolve) => upstream.listen(upstreamPort, "127.0.0.1", resolve));

  const child = spawn(process.execPath, [proxyScript], {
    env: {
      ...process.env,
      LAN_PROXY_HOST: "127.0.0.1",
      LAN_PROXY_PORT: String(proxyPort),
      LAN_PROXY_UPSTREAM_PORT: String(upstreamPort),
      LAN_PROXY_CREDENTIALS: credentials,
      LAN_PROXY_MAX_FAILURES: "3",
      LAN_PROXY_LOCK_MS: "60000",
      // 固定默认值，避免开发机/CI 的 LAN_PROXY_SESSION_DAYS 污染断言。
      LAN_PROXY_SESSION_DAYS: "30",
      ...env,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  try {
    try {
      await waitFor(async () => (await request(proxyPort)).status === 401);
    } catch (error) {
      throw new Error(`lan-proxy 没有启动：${error.message}\n${stderr}`);
    }
    return await fn({ port: proxyPort, upstreamPort, seen });
  } finally {
    child.kill("SIGTERM");
    if (child.exitCode === null) {
      await new Promise((resolve) => child.once("exit", resolve));
    }
    await new Promise((resolve) => upstream.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("浏览器导航拿到登录表单，不再弹原生 Basic 对话框", async () => {
  await withProxy(async ({ port }) => {
    const res = await request(port, {
      headers: { accept: "text/html,application/xhtml+xml", "sec-fetch-mode": "navigate" },
    });
    assert.equal(res.status, 200);
    assert.match(res.body, /<form method="post" action="\/__lan_login"/);
    assert.match(res.body, /登录状态保留 30 天/);
    assert.equal(res.headers["www-authenticate"], undefined);
  });
});

test("表单登录写入 30 天 Cookie，后续请求直接放行", async () => {
  await withProxy(async ({ port, seen }) => {
    const origin = `http://127.0.0.1:${port}`;
    const res = await login(port, "user", "pass", { next: "/some?path=1", origin });
    assert.equal(res.status, 303);
    assert.equal(res.headers.location, "/some?path=1");
    const cookie = cookiePair(res);
    assert.match(setCookieHeader(res), /HttpOnly/);
    assert.match(setCookieHeader(res), /SameSite=Strict/);
    assert.match(setCookieHeader(res), /Max-Age=2592000/);

    const authed = await request(port, { headers: { cookie } });
    assert.equal(authed.status, 200);
    assert.equal(authed.body, "upstream");
    // 刚签发的 Cookie 不需要立刻续期，避免每个请求都带 Set-Cookie。
    assert.equal(setCookieHeader(authed), undefined);
    // 局域网会话 Cookie 不应该被转发给上游应用。
    assert.equal(seen.at(-1).cookie, undefined);
  });
});

test("登录保留天数可以通过 LAN_PROXY_SESSION_DAYS 调整", async () => {
  await withProxy(async ({ port }) => {
    const res = await login(port, "user", "pass");
    assert.equal(res.status, 303);
    assert.match(setCookieHeader(res), /Max-Age=604800/);
  }, { env: { LAN_PROXY_SESSION_DAYS: "7" } });
});

test("表单密码错误累计失败并最终锁定", async () => {
  await withProxy(async ({ port }) => {
    // maxFailures=3：前两次错误给 401，第三次错误当场触发锁定。
    for (let index = 0; index < 2; index += 1) {
      const res = await login(port, "user", "wrong");
      assert.equal(res.status, 401);
      assert.match(res.body, /用户名或密码不正确/);
    }
    const overLimit = await login(port, "user", "wrong");
    assert.equal(overLimit.status, 429);
    assert.match(overLimit.body, /尝试次数过多/);
  });
});

test("登录 POST 的 Origin 与 Host 不一致时 403 且不累计失败", async () => {
  await withProxy(async ({ port }) => {
    // same-site 但不同端口：只靠 Sec-Fetch-Site 会放行，Origin 校验必须挡住。
    for (let index = 0; index < 3; index += 1) {
      const res = await login(port, "user", "wrong", {
        origin: `http://127.0.0.1:${port + 1}`,
      });
      assert.equal(res.status, 403);
    }
    assert.equal((await login(port, "user", "pass")).status, 303);
  });
});

test("iOS Safari 同源表单提交（Origin: null、无 Sec-Fetch-*）可以登录", async () => {
  await withProxy(async ({ port }) => {
    // iOS Safari 的同源表单 POST 发 Origin: null，且完全不发 Sec-Fetch-*。
    const body = new URLSearchParams({ username: "user", password: "pass", next: "/" }).toString();
    const res = await request(port, {
      method: "POST",
      path: "/__lan_login",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "null" },
      body,
    });
    assert.equal(res.status, 303);
    assert.ok(cookiePair(res));
  });
});

test("登录请求体超过上限返回 413，连接可继续使用", async () => {
  await withProxy(async ({ port }) => {
    const res = await request(port, {
      method: "POST",
      path: "/__lan_login",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: `username=user&password=${"x".repeat(5_000)}`,
    });
    assert.equal(res.status, 413);
    assert.match(res.body, /请求体过大/);
    assert.equal((await login(port, "user", "pass")).status, 303);
  });
});

test("跨站表单登录 403 且不累计失败", async () => {
  await withProxy(async ({ port }) => {
    for (let index = 0; index < 3; index += 1) {
      assert.equal((await login(port, "user", "pass", { crossSite: true })).status, 403);
    }
    assert.equal((await login(port, "user", "pass")).status, 303);
  });
});

test("被篡改或过期的会话 Cookie 视为未登录", async () => {
  await withProxy(async ({ port }) => {
    const ok = await login(port, "user", "pass");
    const pair = cookiePair(ok);
    const [name, value] = pair.split("=");
    const [expiresAt, signature] = value.split(".");

    const tampered = `${name}=${Number(expiresAt) + 86_400_000}.${signature}`;
    assert.equal((await request(port, { headers: { cookie: tampered } })).status, 401);

    const expired = `${name}=${Date.now() - 1_000}.${signature}`;
    assert.equal((await request(port, { headers: { cookie: expired } })).status, 401);

    assert.equal((await request(port, { headers: { cookie: `${name}=garbage` } })).status, 401);
    assert.equal((await request(port, { headers: { cookie: pair } })).status, 200);
  });
});

test("修改局域网密码后旧 Cookie 失效", async () => {
  const first = await withProxy(async ({ port }) => {
    const res = await login(port, "user", "pass");
    assert.equal(res.status, 303);
    return cookiePair(res);
  });
  await withProxy(async ({ port }) => {
    // 登录页仍可打开，但携带旧 Cookie 的请求会被当作未登录。
    const res = await request(port, { headers: { cookie: first } });
    assert.equal(res.status, 401);
    assert.equal((await login(port, "user", "newpass")).status, 303);
  }, { credentialsText: "user:newpass\n" });
});

test("表单登录只跳转到站内路径", async () => {
  await withProxy(async ({ port }) => {
    for (const next of ["https://evil.example/", "//evil.example/", "javascript:alert(1)"]) {
      const res = await login(port, "user", "pass", { next });
      assert.equal(res.status, 303);
      assert.equal(res.headers.location, "/");
    }
  });
});

test("导航带错误 Basic 凭据时给出 challenge，普通子请求不弹原生对话框", async () => {
  await withProxy(async ({ port }) => {
    const navigation = await request(port, {
      headers: {
        accept: "text/html",
        "sec-fetch-mode": "navigate",
        authorization: basic("user:wrong"),
      },
    });
    assert.equal(navigation.status, 401);
    assert.match(navigation.headers["www-authenticate"], /Basic realm="qubius"/);

    const subresource = await request(port, { headers: { "sec-fetch-mode": "cors" } });
    assert.equal(subresource.status, 401);
    assert.equal(subresource.headers["www-authenticate"], undefined);
  });
});

test("无 Authorization 的 401 不累计失败，不会锁住正常浏览器", async () => {
  await withProxy(async ({ port }) => {
    for (let index = 0; index < 6; index += 1) {
      assert.equal((await request(port)).status, 401);
    }
    const ok = await request(port, { headers: { authorization: basic("user:pass") } });
    assert.equal(ok.status, 200);
    assert.equal(ok.body, "upstream");
  });
});

test("Basic 认证仍然可用，并顺带种上长期 Cookie", async () => {
  await withProxy(async ({ port }) => {
    const res = await request(port, { headers: { authorization: basic("user:pass") } });
    assert.equal(res.status, 200);
    assert.match(setCookieHeader(res), /Max-Age=2592000/);
  });
});

test("浏览器子资源带错误 Basic 不累计失败", async () => {
  await withProxy(async ({ port }) => {
    // 改密后浏览器缓存旧 Basic，一次页面加载的 CSS/JS/图片会各带一次错误凭据。
    for (let index = 0; index < 6; index += 1) {
      const res = await request(port, {
        headers: {
          authorization: basic("user:wrong"),
          "sec-fetch-mode": "cors",
        },
      });
      assert.equal(res.status, 401);
    }
    assert.equal((await request(port, { headers: { authorization: basic("user:pass") } })).status, 200);
  });
});

test("非 Basic 的 Authorization 不累计失败", async () => {
  await withProxy(async ({ port }) => {
    for (let index = 0; index < 6; index += 1) {
      const res = await request(port, { headers: { authorization: "Bearer nope" } });
      assert.equal(res.status, 401);
    }
    assert.equal((await request(port, { headers: { authorization: basic("user:pass") } })).status, 200);
  });
});

test("代理会话 Cookie 与上游 Set-Cookie 合并", async () => {
  await withProxy(async ({ port }) => {
    const res = await request(port, {
      path: "/with-upstream-cookie",
      headers: { authorization: basic("user:pass") },
    });
    assert.equal(res.status, 200);
    const cookies = res.headers["set-cookie"];
    assert.ok(Array.isArray(cookies));
    assert.ok(cookies.some((item) => item.startsWith("qubius_lan_session=")));
    assert.ok(cookies.some((item) => item.startsWith("app=1")));
  });
});

test("带错误 Authorization 的请求累计失败并最终锁定", async () => {
  await withProxy(async ({ port }) => {
    for (let index = 0; index < 3; index += 1) {
      assert.equal((await request(port, { headers: { authorization: basic("user:wrong") } })).status, 401);
    }
    const locked = await request(port, { headers: { authorization: basic("user:pass") } });
    assert.equal(locked.status, 429);
    assert.ok(Number(locked.headers["retry-after"]) >= 1);
  });
});

test("跨站请求 403 且不累计失败", async () => {
  await withProxy(async ({ port }) => {
    for (let index = 0; index < 3; index += 1) {
      assert.equal((await request(port, { headers: { "sec-fetch-site": "cross-site" } })).status, 403);
    }
    assert.equal((await request(port, { headers: { authorization: basic("user:pass") } })).status, 200);
    for (let index = 0; index < 2; index += 1) {
      assert.equal((await request(port, { headers: { authorization: basic("user:wrong") } })).status, 401);
    }
    assert.equal((await request(port, { headers: { authorization: basic("user:pass") } })).status, 200);
  });
});

test("转发时把原始 Host 写入 x-forwarded-host，并把 Host 改写为上游地址", async () => {
  await withProxy(async ({ port, upstreamPort, seen }) => {
    const res = await request(port, {
      headers: {
        authorization: basic("user:pass"),
        host: "192.168.1.5:8787",
        // 客户端自带的 x-forwarded-host 必须被代理覆盖，不能伪造原始 Host。
        "x-forwarded-host": "evil.example",
      },
    });
    assert.equal(res.status, 200);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].host, `127.0.0.1:${upstreamPort}`);
    assert.equal(seen[0]["x-forwarded-host"], "192.168.1.5:8787");
  });
});

test("正确凭据会清零之前的失败计数", async () => {
  await withProxy(async ({ port }) => {
    assert.equal((await request(port, { headers: { authorization: basic("user:wrong") } })).status, 401);
    assert.equal((await request(port, { headers: { authorization: basic("user:wrong") } })).status, 401);
    assert.equal((await request(port, { headers: { authorization: basic("user:pass") } })).status, 200);
    assert.equal((await request(port, { headers: { authorization: basic("user:wrong") } })).status, 401);
    assert.equal((await request(port, { headers: { authorization: basic("user:wrong") } })).status, 401);
    assert.equal((await request(port, { headers: { authorization: basic("user:pass") } })).status, 200);
  });
});
