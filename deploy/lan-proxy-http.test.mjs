import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// 测试专用自签名证书（只用于本地回环），不是任何真实部署凭据。
const TLS_CERT = `-----BEGIN CERTIFICATE-----
MIIDJTCCAg2gAwIBAgIUXqt6NVWuQAps5k3EOZjbY+AZYJYwDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJbG9jYWxob3N0MB4XDTI2MTEzMDEwMDIxM1oXDTM2MTEy
NzEwMDIxM1owFDESMBAGA1UEAwwJbG9jYWxob3N0MIIBIjANBgkqhkiG9w0BAQEF
AAOCAQ8AMIIBCgKCAQEA4XSBSq+lF5BPj71Jmx3SnKkI1pzA4ObEF7aexi4tKBwK
5hP4mTiEn5Zaotr/mTXnqvkl78FE9YAN69RmZOcAT6R1x4S5IFCNHj4KMQ6Kj6t/
xVgJSaa+o5e40ihdzJC3IPlE0gFZOj+f8ThDhBVj3FkT9s4MSqILMhdosX8PCs6m
EBCnQTg5YWxR2XgNDBMGQfj+ViGxMXmLiaVZ2UQmdGuG2LGGRYk+BNgyJVcLl2B7
R58j0rZLRXDD67XkGhsWl1wV/feanXweLvt4MC/ijyNBuAZOoIyIKgvNgr5tUFYa
O0BIDmOm7R7OaowvyWJLTVNBxJRLlYxE0il1c9RDzwIDAQABo28wbTAdBgNVHQ4E
FgQU9VGA7vIDNZGl+YLl9fU3VWjXMnEwHwYDVR0jBBgwFoAU9VGA7vIDNZGl+YLl
9fU3VWjXMnEwDwYDVR0TAQH/BAUwAwEB/zAaBgNVHREEEzARgglsb2NhbGhvc3SH
BH8AAAEwDQYJKoZIhvcNAQELBQADggEBAEKB3hwuUNbM1In1XCwaZTAoS2GK8aD5
4H2nEYC6pHF4VoNfbFEztchZcZSGEM1icDG2oSGEIrCLX/zwqK4r8prOpY3mLXoH
1kS2pHVyDwNL7gTXI8Lvo6TCYTEBdU/hDG2uGdMa2nMDT/xjXt5G2ILDONbUwGSf
uwDtj2L6hTiQJyJIRVCzmBMZ7MbkWQ/rGLVO+OvM04c2qqUoBRtsFktkfjqWld98
hZ+Z4JYn2PVd1oBPh5459korihDCqrz0AYdhCwDsc0VXjdqizmtAEw1b4IGmB+/J
usLCbuUq0Sa9hSbMLa6XtOjYrAtzF6S7Vw+yK0Atrl3ZkGvOL2BR0Ew=
-----END CERTIFICATE-----
`;
const TLS_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQDhdIFKr6UXkE+P
vUmbHdKcqQjWnMDg5sQXtp7GLi0oHArmE/iZOISfllqi2v+ZNeeq+SXvwUT1gA3r
1GZk5wBPpHXHhLkgUI0ePgoxDoqPq3/FWAlJpr6jl7jSKF3MkLcg+UTSAVk6P5/x
OEOEFWPcWRP2zgxKogsyF2ixfw8KzqYQEKdBODlhbFHZeA0MEwZB+P5WIbExeYuJ
pVnZRCZ0a4bYsYZFiT4E2DIlVwuXYHtHnyPStktFcMPrteQaGxaXXBX995qdfB4u
+3gwL+KPI0G4Bk6gjIgqC82Cvm1QVho7QEgOY6btHs5qjC/JYktNU0HElEuVjETS
KXVz1EPPAgMBAAECggEAIFNeE7aqIH4hNOYvtD1LF189KdhWkhNEW8oOwIeaaJKC
FYnDg+SQpM51Yb2uFupIX0FTPn8i7g2q8VIGTxgNTrNb7SbgjFDrCu0GSmZgA51+
t8LvAfprLHWdRbS3+OlpoyFadr9EFeVNf36mX5KEO5x3ZP8Xer6lMEzJnA7bD0db
le0VLRaYJdcICN2JSTlOyJcxd7V160nuWlTYrEayxoxcKbKpLFCbf81UcPWNTt72
kwb/3/u1cqg8EBpSo0XVcsv13oRqtzH+kmtsJcaaUYWNz6/Fo+W3UyntssTu7HID
VLAs0V/SRIy9u8qoTPeit8TNLLcrhrY2IOb2DB7XwQKBgQDjo78h6WvGKJDOmu1M
d66DrhO2vNB432/HYjfChzI2w6bvIpwaT9Rpkv/zLd8G1JWA83uUmSlLGjT+6uY3
1j2fwCxCcGtfW6YQwb5N0Zsav4gcJxfTvdnZb8TlHZj7vHpJjrC25T5Xy7Ky9Cx5
F0Hdj+9E2oLgIggAOakAhlYX0QKBgQD9ixXq/l91stKZK1HTs8LdKB7DJtmqpqSc
bPCD39O8zTc7oD+ESgEeByLCi79V2EWNpQvQkJQZejZpAEYlCdK6jR5DZw3AMufJ
DUlo42tQIpNfixORZdk57+m1+alnAXretnRkKpl3xJ70WBYd57nRvYyJhe3QkJ6+
fXJDn5spnwKBgDTFrDSXYWXB17gd0G9Ou4VJYMaXRRkQa2Bkk5qkLu7lMpjzhA7R
fOOwsWdVtgNmWvZW+8o6K4l+nNSP7ij5oLWdHmWUnD+yBnCSCaUOt49e4ZXtNiff
NlajA5k94E5TpmHRE4SC5o4B6f50fq7fxmQvzv8+TOLa4NH0jApUGjdRAoGBAIoy
p63BHTNAV35ZmG52Sz7UwX/Jy1czIgKJdsfK1tTQXszHWhe3ZsiBRzcXiSE3kyHT
1o7GX5NLhCDTn2hM5Gn+xYIjx+D9Xk2+Skc7vqCdWAr5+Z6FD1R/Krqf7PBSZDDE
7sgyWBhqOeIhqVx/lE94rAPB1pCaY4ydQA0QEDktAoGATeR5SFOZdyf7C48DLzhP
vKHkjEiDyRwENAnZPG4NW/ZAYq0nsP3ti/heMa63jgSONaetcFiQAiJ1uJe7aNSN
8WuqClXqqazH+2cJf93MDbSF3ey6ZI/s6nyAJ3I/ktYIfrEYlSxSk6OZvDs6iFr2
78W5neais3csarUddCEO05Q=
-----END PRIVATE KEY-----
`;

/*
 * lan-proxy 的认证/限速端到端回归：
 * 浏览器首次访问任意页面会看到登录表单，登录成功后写入 HttpOnly Cookie；
 * - 无 Authorization 的 401 不能累计失败，否则正常用户刷新几次就被锁；
 * - 带错误 Basic（无论 Sec-Fetch-Mode 是什么）或错误表单才计数；
 * - 同一 IP + 同一份错误 Basic 原文在短时窗口内只计一次；
 * - 跨站请求 403 且不计数；
 * - iOS Safari 同源表单 POST 的 Origin: null 视为无来源，可以登录；
 * - 正确凭据清零；长期 Cookie 带签名，篡改或改密码后失效；
 * - TLS 配置不完整或证书不可读时启动失败，不静默退回 HTTP。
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

function request(port, { method = "GET", path: requestPath = "/", headers = {}, body, secure = false } = {}) {
  return new Promise((resolve, reject) => {
    const client = secure ? https : http;
    const req = client.request(
      {
        host: "127.0.0.1",
        port,
        path: requestPath,
        method,
        headers,
        ...(secure ? { rejectUnauthorized: false } : {}),
      },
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

/** 直接写原始 HTTP/1.0 请求，用于验证没有 Host 头时的代理标记。 */
function rawHttp10Request(port, headers) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    let data = "";
    socket.setEncoding("utf8");
    socket.setTimeout(5_000, () => {
      socket.destroy();
      reject(new Error(`HTTP/1.0 请求超时：${data}`));
    });
    socket.on("data", (chunk) => {
      data += chunk;
    });
    socket.on("end", () => resolve(data));
    socket.on("close", () => resolve(data));
    socket.on("error", reject);
    socket.on("connect", () => {
      const lines = [
        "GET / HTTP/1.0",
        "Connection: close",
        ...headers.map(([name, value]) => `${name}: ${value}`),
      ];
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
    });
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

/** 启动一个必然退出的代理，收集退出码和 stderr（用于 TLS 配置错误）。 */
async function spawnProxyExpectExit(env) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-lan-proxy-tls-"));
  const credentials = path.join(dir, "credentials");
  fs.writeFileSync(credentials, "user:pass\n", { mode: 0o600 });
  const child = spawn(process.execPath, [proxyScript], {
    env: {
      ...process.env,
      LAN_PROXY_HOST: "127.0.0.1",
      LAN_PROXY_PORT: "0",
      LAN_PROXY_UPSTREAM_PORT: "1",
      LAN_PROXY_CREDENTIALS: credentials,
      ...env,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  try {
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`启动失败测试超时：${stderr}`));
      }, 5_000);
      child.once("exit", (value) => {
        clearTimeout(timer);
        resolve(value);
      });
    });
    return { code, stderr };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function withProxy(
  fn,
  { credentialsText = "user:pass\n", env = {}, tls = false } = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-lan-proxy-http-"));
  const credentials = path.join(dir, "credentials");
  fs.writeFileSync(credentials, credentialsText, { mode: 0o600 });
  let tlsEnv = {};
  if (tls) {
    const cert = path.join(dir, "tls.crt");
    const key = path.join(dir, "tls.key");
    fs.writeFileSync(cert, TLS_CERT, { mode: 0o600 });
    fs.writeFileSync(key, TLS_KEY, { mode: 0o600 });
    tlsEnv = { LAN_PROXY_TLS_CERT: cert, LAN_PROXY_TLS_KEY: key };
  }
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
      ...tlsEnv,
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
      await waitFor(async () => (await request(proxyPort, { secure: tls })).status === 401);
    } catch (error) {
      throw new Error(`lan-proxy 没有启动：${error.message}\n${stderr}`);
    }
    return await fn({ port: proxyPort, upstreamPort, seen, secure: tls, credentials });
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

test("GET /__lan_login 携带错误 Basic 也累计失败并最终锁定", async () => {
  await withProxy(async ({ port }) => {
    // 登录页分支不能因为是 GET 就放过：错误 Basic 与其它路径共用同一套计数。
    for (let index = 0; index < 2; index += 1) {
      const res = await request(port, {
        path: "/__lan_login",
        headers: {
          authorization: basic(`user:wrong-${index}`),
          "sec-fetch-mode": "navigate",
        },
      });
      assert.equal(res.status, 200);
      assert.match(res.body, /<form method="post" action="\/__lan_login"/);
    }
    const overLimit = await request(port, {
      path: "/__lan_login",
      headers: { authorization: basic("user:wrong-final"), "sec-fetch-mode": "navigate" },
    });
    assert.equal(overLimit.status, 429);
    assert.match(overLimit.body, /尝试次数过多/);

    // 锁定后正确凭据也先被限速挡住。
    const locked = await request(port, {
      path: "/__lan_login",
      headers: { authorization: basic("user:pass") },
    });
    assert.equal(locked.status, 429);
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

test("带 Sec-Fetch-Mode: cors 的错误 Basic 同样累计失败，不能被客户端头绕过", async () => {
  await withProxy(async ({ port }) => {
    // 攻击者加 Sec-Fetch-Mode: cors 不能绕过限速；不同密码原文各自计数。
    for (let index = 0; index < 3; index += 1) {
      const res = await request(port, {
        headers: {
          authorization: basic(`user:wrong-${index}`),
          "sec-fetch-mode": "cors",
        },
      });
      assert.equal(res.status, 401);
    }
    const locked = await request(port, { headers: { authorization: basic("user:pass") } });
    assert.equal(locked.status, 429);
    assert.ok(Number(locked.headers["retry-after"]) >= 1);
  });
});

test("同一错误凭据在去重窗口内只计一次", async () => {
  await withProxy(async ({ port }) => {
    // 改密后浏览器一次页面加载里，CSS/JS/图片会各带同一份旧 Basic；只计一次。
    for (let index = 0; index < 6; index += 1) {
      const res = await request(port, {
        headers: {
          authorization: basic("user:stale"),
          "sec-fetch-mode": "cors",
        },
      });
      assert.equal(res.status, 401);
    }
    // 已有 1 次计数；再用两个不同密码应分别是第 2、3 次并触发锁定。
    assert.equal(
      (await request(port, { headers: { authorization: basic("user:other-1") } })).status,
      401,
    );
    assert.equal(
      (await request(port, { headers: { authorization: basic("user:other-2") } })).status,
      401,
    );
    const locked = await request(port, { headers: { authorization: basic("user:pass") } });
    assert.equal(locked.status, 429);
  });
});

test("已有有效会话时错误 Basic 不计数，不影响正常用户", async () => {
  await withProxy(async ({ port }) => {
    const loginRes = await login(port, "user", "pass");
    assert.equal(loginRes.status, 303);
    const cookie = cookiePair(loginRes);

    // 已登录的浏览器带着缓存里的旧 Basic 子资源，应直接放行，而不是累计失败。
    for (let index = 0; index < 6; index += 1) {
      const res = await request(port, {
        headers: {
          cookie,
          authorization: basic(`user:stale-${index}`),
          "sec-fetch-mode": "cors",
        },
      });
      assert.equal(res.status, 200);
      assert.equal(res.body, "upstream");
    }
    const ok = await request(port, { headers: { authorization: basic("user:pass") } });
    assert.equal(ok.status, 200);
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
    // 用不同密码原文，避免命中同一凭据的短时去重。
    for (let index = 0; index < 3; index += 1) {
      assert.equal(
        (await request(port, { headers: { authorization: basic(`user:wrong-${index}`) } })).status,
        401,
      );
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
    assert.equal((await request(port, { headers: { authorization: basic("user:wrong-a1") } })).status, 401);
    assert.equal((await request(port, { headers: { authorization: basic("user:wrong-a2") } })).status, 401);
    assert.equal((await request(port, { headers: { authorization: basic("user:pass") } })).status, 200);
    assert.equal((await request(port, { headers: { authorization: basic("user:wrong-b1") } })).status, 401);
    assert.equal((await request(port, { headers: { authorization: basic("user:wrong-b2") } })).status, 401);
    assert.equal((await request(port, { headers: { authorization: basic("user:pass") } })).status, 200);
  });
});

test("只设置一个 TLS 变量时启动失败并说明原因", async () => {
  const { code, stderr } = await spawnProxyExpectExit({
    LAN_PROXY_TLS_CERT: "/nonexistent/lan-proxy.crt",
    LAN_PROXY_TLS_KEY: "",
  });
  assert.notEqual(code, 0);
  assert.match(stderr, /LAN_PROXY_TLS_CERT 和 LAN_PROXY_TLS_KEY 必须同时设置/);
});

test("TLS 证书/私钥不可读时启动失败，不静默退回 HTTP", async () => {
  const { code, stderr } = await spawnProxyExpectExit({
    LAN_PROXY_TLS_CERT: "/nonexistent/lan-proxy.crt",
    LAN_PROXY_TLS_KEY: "/nonexistent/lan-proxy.key",
  });
  assert.notEqual(code, 0);
  assert.match(stderr, /无法读取局域网入口 TLS 证书\/私钥/);
});

test("TLS 证书/私钥内容损坏时以配置错误退出（78，不重试）", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-lan-proxy-pem-"));
  const cert = path.join(dir, "bad.crt");
  const key = path.join(dir, "bad.key");
  fs.writeFileSync(cert, "not a pem\n");
  fs.writeFileSync(key, "not a pem\n");
  try {
    const { code, stderr } = await spawnProxyExpectExit({
      LAN_PROXY_TLS_CERT: cert,
      LAN_PROXY_TLS_KEY: key,
    });
    assert.equal(code, 78);
    assert.match(stderr, /无法创建局域网入口服务/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("转发时注入不可伪造的代理标记并清理客户端转发头", async () => {
  await withProxy(async ({ port, seen }) => {
    const res = await request(port, {
      headers: {
        authorization: basic("user:pass"),
        "x-forwarded-for": "203.0.113.9",
        "x-real-ip": "203.0.113.10",
        "x-qubius-proxied": "0",
        forwarded: "for=203.0.113.9",
      },
    });
    assert.equal(res.status, 200);
    const fwd = seen.at(-1);
    assert.equal(fwd["x-qubius-proxied"], "1");
    assert.equal(fwd["x-forwarded-for"], "127.0.0.1");
    assert.equal(fwd["x-forwarded-proto"], "http");
    assert.equal(fwd["x-real-ip"], undefined);
    assert.equal(fwd.forwarded, undefined);
  });
});

test("无 Host 的 HTTP/1.0 请求仍注入代理标记", async () => {
  await withProxy(async ({ port, upstreamPort, seen }) => {
    const raw = await rawHttp10Request(port, [["Authorization", basic("user:pass")]]);
    assert.match(raw, /^HTTP\/1\.[01] 200/);
    const fwd = seen.at(-1);
    assert.equal(fwd["x-qubius-proxied"], "1");
    assert.equal(fwd["x-forwarded-for"], "127.0.0.1");
    assert.equal(fwd["x-forwarded-proto"], "http");
    assert.equal(fwd.host, `127.0.0.1:${upstreamPort}`);
    assert.equal(fwd["x-forwarded-host"], undefined);
  });
});

test("TLS 模式下转发 x-forwarded-proto=https 且 Cookie 带 Secure", async () => {
  await withProxy(async ({ port, seen }) => {
    const res = await request(port, {
      secure: true,
      headers: { authorization: basic("user:pass") },
    });
    assert.equal(res.status, 200);
    assert.equal(seen.at(-1)["x-forwarded-proto"], "https");
    assert.match(setCookieHeader(res), /; Secure/);
  }, { tls: true });
});

test("凭据文件更新后热加载：新密码立即生效，旧密码和旧 Cookie 失效", async () => {
  await withProxy(async ({ port, credentials }) => {
    const first = await login(port, "user", "pass");
    assert.equal(first.status, 303);
    const oldCookie = cookiePair(first);

    // 模拟另一个实例改密：共享的凭据文件被原子替换，本进程不重启。
    fs.writeFileSync(credentials, "next:secret\n", { mode: 0o600 });

    const oldPassword = await login(port, "user", "pass");
    assert.equal(oldPassword.status, 401);
    assert.match(oldPassword.body, /用户名或密码不正确/);

    // 会话密钥随凭据变化，旧 Cookie 不能再访问上游。
    const oldSession = await request(port, {
      headers: { cookie: oldCookie, accept: "text/html" },
    });
    assert.equal(oldSession.status, 200);
    assert.match(oldSession.body, /<form method="post" action="\/__lan_login"/);

    const fresh = await login(port, "next", "secret");
    assert.equal(fresh.status, 303);
    const authed = await request(port, { headers: { cookie: cookiePair(fresh) } });
    assert.equal(authed.status, 200);
    assert.equal(authed.body, "upstream");
  });
});

test("凭据文件暂时不可读或格式不对时继续使用旧凭据", async () => {
  await withProxy(async ({ port, credentials }) => {
    // 非原子写入可能被读到半截内容；解析失败时不能把所有人挡在门外。
    fs.writeFileSync(credentials, "broken-without-colon\n", { mode: 0o600 });
    const res = await login(port, "user", "pass");
    assert.equal(res.status, 303);
  });
});

test("凭据轮换会清空失败计数，不会刚改密就被旧失败锁住", async () => {
  await withProxy(async ({ port, credentials }) => {
    // maxFailures=3：先攒两次失败，再改密。
    for (let index = 0; index < 2; index += 1) {
      const res = await login(port, "user", "wrong");
      assert.equal(res.status, 401);
    }
    fs.writeFileSync(credentials, "next:secret\n", { mode: 0o600 });
    // 轮换请求本身会触发失败计数清零；新密码仍然可用。
    const fresh = await login(port, "next", "secret");
    assert.equal(fresh.status, 303);
    // 再错一次仍是 401 而不是立刻 429，说明旧失败没有叠加到新凭据上。
    const wrong = await login(port, "next", "wrong");
    assert.equal(wrong.status, 401);
  });
});
