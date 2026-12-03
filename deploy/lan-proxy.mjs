#!/usr/bin/env node
// 局域网入口：表单登录（默认保留 30 天）+ Basic 认证 + 反向代理到只监听回环的 qubius / co-qubius。
// 只转发请求，不读写 dataDir，因此与生产进程共用同一份配置和记录。
//
// 端口和凭据都由 deploy/lan-proxy.sh 通过环境变量传入，通常不需要直接运行本文件：
//   LAN_PROXY_PORT=<角色端口> LAN_PROXY_UPSTREAM_PORT=<角色端口>  # 主实例 qubius / 副实例 co-qubius
//   LAN_PROXY_CREDENTIALS=<配置目录>/lan-proxy.credentials
//   LAN_PROXY_SESSION_DAYS=<登录保留天数，默认 30>
//   LAN_PROXY_TLS_CERT / LAN_PROXY_TLS_KEY=<证书/私钥路径；两个都设置时启用 HTTPS>
// 两个实例分别以 QUBIUS_SECONDARY=0/1 启动，默认值 8787 只作为直接运行时的兜底。
//
// 浏览器首次访问任意页面会看到登录表单；登录成功后写入 HttpOnly Cookie，默认 30 天内
// 不用再登录。Cookie 的签名密钥由凭据派生，修改局域网密码后旧 Cookie 全部失效。
// 命令行工具仍可直接用 Basic 认证（curl -u user:pass），成功后会顺手种上与表单登录相同的 Cookie。
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { lanAddress } from "./deploy-lib.mjs";
import { createFailureLimiter } from "./lan-proxy-limit.mjs";

// Windows 上 new URL(...).pathname 是 /D:/... 形式，必须用 fileURLToPath。
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const credentialsFile =
  process.env.LAN_PROXY_CREDENTIALS || path.join(scriptDir, "lan-proxy.credentials");
const upstreamHost = process.env.LAN_PROXY_UPSTREAM_HOST || "127.0.0.1";
const upstreamPort = Number(process.env.LAN_PROXY_UPSTREAM_PORT || 8787);

/** 登录表单的提交地址；命名带下划线前缀，避免与上游应用路由冲突。 */
const LOGIN_PATH = "/__lan_login";
const SESSION_COOKIE = "qubius_lan_session";
/** 剩余不足一天时顺手续期，避免持续使用时刚好在有效期边缘被登出。 */
const SESSION_RENEW_AFTER_MS = 24 * 60 * 60 * 1000;
const MAX_LOGIN_BODY = 4 * 1024;
const LOGIN_BODY_TIMEOUT_MS = 10_000;
/** 登录后跳转地址的长度上限；过长的 next 只会撑大表单和 Location。 */
const MAX_NEXT_LENGTH = 2_000;

function readCredential() {
  const raw = fs.readFileSync(credentialsFile, "utf8").trim();
  if (!/^[^:]+:.+$/.test(raw)) {
    throw new Error(`${credentialsFile} 应为 user:password`);
  }
  return raw;
}

/** 签名密钥从凭据派生：不需要持久化额外文件，修改密码后旧 Cookie 自然全部失效。 */
function deriveSessionKey(expected) {
  return crypto
    .createHash("sha256")
    .update("qubius-lan-session-v1\u0000")
    .update(expected)
    .digest();
}

function credentialState(raw) {
  const expected = Buffer.from(raw);
  return { raw, expected, sessionKey: deriveSessionKey(expected) };
}

// 启动时凭据缺失或格式不对仍然直接失败（由 lan-proxy.sh 的重试/退出码处理）。
let credential = credentialState(readCredential());
const host = lanAddress();
const port = Number(process.env.LAN_PROXY_PORT || 8787);

/**
 * 可选 TLS：两个环境变量都设置时走 HTTPS，否则维持明文 HTTP。
 * 只设一个、或证书/私钥读不出来时直接失败，避免静默退回明文而让人误以为已加密。
 */
function loadTlsOptions() {
  const certPath = (process.env.LAN_PROXY_TLS_CERT || "").trim();
  const keyPath = (process.env.LAN_PROXY_TLS_KEY || "").trim();
  if (!certPath && !keyPath) return null;
  if (!certPath || !keyPath) {
    throw new Error(
      "局域网入口 TLS 配置不完整：LAN_PROXY_TLS_CERT 和 LAN_PROXY_TLS_KEY 必须同时设置。",
    );
  }
  try {
    return { cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath) };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`无法读取局域网入口 TLS 证书/私钥：${reason}（LAN_PROXY_TLS_CERT/LAN_PROXY_TLS_KEY）`);
  }
}

let tlsOptions;
try {
  tlsOptions = loadTlsOptions();
} catch (error) {
  console.error(`${new Date().toISOString()} ${error instanceof Error ? error.message : error}`);
  // 78 = 配置错误（sysexits EX_CONFIG）：lan-proxy.sh 不会为它重试，避免刷屏两分钟。
  process.exit(78);
}
const scheme = tlsOptions ? "https" : "http";
const allowedOrigins = new Set([
  `${scheme}://${host}:${port}`,
  `${scheme}://127.0.0.1:${port}`,
  `${scheme}://localhost:${port}`,
]);

// 环境变量解析失败时回退默认值，避免一个手误把限速关掉或设成不可用。
function envPositiveInt(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

const limiter = createFailureLimiter({
  maxFailures: envPositiveInt("LAN_PROXY_MAX_FAILURES", 5),
  lockMs: envPositiveInt("LAN_PROXY_LOCK_MS", 5 * 60_000),
});

const sessionDays = envPositiveInt("LAN_PROXY_SESSION_DAYS", 30);
const sessionMaxAgeMs = sessionDays * 24 * 60 * 60 * 1000;

/**
 * 主副实例共用同一份 lan-proxy.credentials，但改密接口只会重启调用方实例的
 * 局域网入口。这里在每个请求前重读凭据（文件只有几十字节），让另一个实例在
 * 下一次请求时就用上新密码，同时会话密钥随之变化，旧 Cookie 自动失效，
 * 不需要重启任何进程。读失败或格式不对（例如文件正在被替换）时保留旧凭据，
 * 避免把所有人挡在门外。
 */
function refreshCredential() {
  let raw;
  try {
    raw = readCredential();
  } catch {
    return;
  }
  if (raw === credential.raw) return;
  credential = credentialState(raw);
  // 与重启进程时的行为一致：改密后清空失败计数，避免刚改完密码就被旧失败锁住。
  limiter.reset();
  console.log(`${new Date().toISOString()} 局域网凭据已更新，旧登录 Cookie 失效`);
}

function signSessionExpiry(expiresAt) {
  return crypto.createHmac("sha256", credential.sessionKey).update(String(expiresAt)).digest("base64url");
}

function sessionCookie(expiresAt) {
  const value = `${expiresAt}.${signSessionExpiry(expiresAt)}`;
  const maxAge = Math.floor(sessionMaxAgeMs / 1000);
  const secure = tlsOptions ? "; Secure" : "";
  return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`;
}

function headerValue(value) {
  if (Array.isArray(value)) return value[0] ?? "";
  return value ?? "";
}

/** 从 Cookie 头里取指定名字的第一个值；没有时返回空串。 */
function cookieValue(header, name) {
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    return part.slice(eq + 1).trim();
  }
  return "";
}

/** 有效会话的到期时间（毫秒）；没有、已过期或签名不对时返回 0。 */
function sessionExpiry(req) {
  const raw = cookieValue(headerValue(req.headers.cookie), SESSION_COOKIE);
  if (!raw) return 0;
  const dot = raw.indexOf(".");
  if (dot <= 0) return 0;
  const expiresAt = Number(raw.slice(0, dot));
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) return 0;
  const want = Buffer.from(signSessionExpiry(expiresAt));
  const got = Buffer.from(raw.slice(dot + 1));
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return 0;
  return expiresAt;
}

function basicAuthorized(req) {
  const header = req.headers.authorization;
  if (typeof header !== "string" || !header.startsWith("Basic ")) return false;
  const given = Buffer.from(header.slice(6).trim(), "base64");
  return given.length === credential.expected.length
    && crypto.timingSafeEqual(given, credential.expected);
}

/** 表单里的用户名/密码拼成与凭据文件相同的 `user:password` 做常量时间比较。 */
function credentialsMatch(username, password) {
  const given = Buffer.from(`${username}:${password}`);
  return given.length === credential.expected.length
    && crypto.timingSafeEqual(given, credential.expected);
}

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/** 浏览器看到的原始公网 Host：入口代理通过 X-Qubius-Public-Host 传入；直连时回退 Host。 */
function requestPublicHost(req) {
  const forwarded = headerValue(req.headers["x-qubius-public-host"]).trim();
  return forwarded || headerValue(req.headers.host).trim();
}

/** 只有本机网关（回环或本机 LAN 地址）转发来的请求才可信任外层 X-Forwarded-For。 */
function trustedIngress(req) {
  const peer = (req.socket.remoteAddress || "").replace(/^::ffff:/, "");
  const own = host.replace(/^::ffff:/, "");
  return peer === "127.0.0.1" || peer === "::1" || (own !== "" && own !== "0.0.0.0" && peer === own);
}

/** Origin 的主机是否与浏览器看到的原始 Host 完全一致（同源）。 */
function originMatchesHost(req) {
  const origin = headerValue(req.headers.origin);
  const host = requestPublicHost(req);
  if (!origin || origin === "null" || !host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

/**
 * 跨站请求一律拒绝；Origin 白名单只覆盖配置的局域网地址，所以登录 POST 只查
 * Sec-Fetch-Site，再由 loginOriginAllowed 单独校验 Origin（见下）。
 */
function sameSite(req, { strictOrigin = true } = {}) {
  if (req.headers["sec-fetch-site"] === "cross-site") return false;
  if (!strictOrigin) return true;
  const origin = req.headers.origin;
  if (typeof origin === "string" && origin && !allowedOrigins.has(origin)) {
    // TLS 下可能用证书的 DNS 名访问（不在自动选出的局域网地址里）；
    // Origin 主机与请求 Host 一致时按同源放行，避免正常页面被 403。
    return originMatchesHost(req);
  }
  return true;
}

/**
 * 登录 POST 的 Origin 校验：白名单里的地址，或与请求 Host 完全一致的来源。
 * 同站不同端口/子域的表单提交会带上不同于 Host 的 Origin，这里直接拒绝，
 * 避免恶意页面借浏览器反复提交错误密码、把受害者出口 IP 锁住。
 * 没有 Origin 的旧客户端（curl、老浏览器）退回 Sec-Fetch-Site 检查。
 * iOS Safari 对同源表单提交也发 `Origin: null`（其 fetch/模块请求仍带真实来源），
 * 这种不可用的来源同样退回 Sec-Fetch-Site；暴力破解仍由 IP 限速兜底。
 */
function loginOriginAllowed(req) {
  const origin = headerValue(req.headers.origin);
  if (!origin || origin === "null") return true;
  if (allowedOrigins.has(origin)) return true;
  try {
    const target = new URL(origin);
    const host = requestPublicHost(req);
    return Boolean(host) && target.host === host;
  } catch {
    return false;
  }
}

/** 是否携带 Basic 认证头（值本身不在这里比较）。Bearer 等其它方案交给上游，不计数。 */
function isBasicAttempt(req) {
  const header = req.headers.authorization;
  return typeof header === "string" && /^Basic\s/i.test(header);
}

/**
 * Basic 认证失败去重：同一来源 IP + 同一 Authorization 原文在短时间内只计一次。
 *
 * 不能按 Sec-Fetch-Mode 过滤——那是客户端可控的头，攻击者加 `Sec-Fetch-Mode: cors`
 * 就能绕过限速无限试密码。改密后浏览器一次页面加载里会带同一份旧 Basic 的子资源，
 * 这里按原文去重，避免这一批请求把用户自己锁住；不同密码原文各自计数。
 * 用 sha256 做 key，避免把 Authorization（含密码）长期留在内存里。
 */
const AUTH_FAIL_DEDUP_MS = 10_000;
const AUTH_FAIL_DEDUP_MAX = 10_000;
/** key -> 首次计入失败的时间；插入顺序即时间顺序，便于从头清理过期项。 */
const authFailSeen = new Map();

function pruneAuthFailSeen(now) {
  for (const [key, at] of authFailSeen) {
    if (now - at < AUTH_FAIL_DEDUP_MS) break;
    authFailSeen.delete(key);
  }
}

function recordBasicAuthFailure(ip, header) {
  const now = Date.now();
  pruneAuthFailSeen(now);
  const digest = crypto.createHash("sha256").update(header).digest("hex");
  const key = `${ip}\u0000${digest}`;
  if (authFailSeen.has(key)) return; // 仍在去重窗口内：不重复计数。
  authFailSeen.set(key, now);
  while (authFailSeen.size > AUTH_FAIL_DEDUP_MAX) {
    authFailSeen.delete(authFailSeen.keys().next().value);
  }
  limiter.fail(ip);
}

/** 认证成功或已有有效会话时清掉该 IP 的去重记录，让后续错误凭据重新计数。 */
function clearBasicAuthFailures(ip) {
  const prefix = `${ip}\u0000`;
  for (const key of authFailSeen.keys()) {
    if (key.startsWith(prefix)) authFailSeen.delete(key);
  }
}

/** 客户端可以自带但不能信任的转发头：一律丢弃，由代理重新写入。 */
const CLIENT_FORWARD_HEADERS = new Set([
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-proto",
  "x-real-ip",
  "x-qubius-proxied",
]);

function forwardHeaders(req) {
  const headers = {};
  for (const [name, value] of Object.entries(req.headers)) {
    const lower = name.toLowerCase();
    // x-forwarded-host 由代理按真实 Host 重新写入，忽略客户端自带的值，避免伪造。
    if (
      lower === "host"
      || lower === "authorization"
      || lower === "x-forwarded-host"
      || CLIENT_FORWARD_HEADERS.has(lower)
      || HOP_BY_HOP.has(lower)
    ) {
      continue;
    }
    if (lower === "cookie") {
      // 局域网会话 Cookie 只给代理用，不转发给上游应用。
      const kept = headerValue(value)
        .split(";")
        .filter((part) => part.split("=")[0].trim() !== SESSION_COOKIE)
        .join(";")
        .trim();
      if (kept) headers.cookie = kept;
      continue;
    }
    if (value !== undefined) headers[name] = value;
  }
  // 上游用它做 fail-closed 的本机直连判定：必须始终存在且不能被客户端覆盖。
  headers["x-qubius-proxied"] = "1";
  // 只有入口代理（VPS 写 X-Qubius-Public-Host）且对端是本机网关时才信任外层 XFF；
  // 局域网直连仍用 socket 地址，避免客户端伪造。
  const proxiedPublicHost = headerValue(req.headers["x-qubius-public-host"]).trim();
  const forwardedFor = proxiedPublicHost && trustedIngress(req)
    ? headerValue(req.headers["x-forwarded-for"]).split(",")[0].trim()
    : "";
  const remoteAddress = forwardedFor || req.socket.remoteAddress;
  if (remoteAddress) headers["x-forwarded-for"] = remoteAddress;
  // 上游据此决定是否给 Cookie 加 Secure；保留入口代理声明的 https。
  const forwardedProto = headerValue(req.headers["x-forwarded-proto"]).split(",")[0].trim().toLowerCase();
  headers["x-forwarded-proto"] = tlsOptions ? "https" : (forwardedProto === "https" ? "https" : "http");
  // 原始公网 Host 留给 server 做同源回退校验；Host 本身改写成上游回环地址。
  const originalHost = requestPublicHost(req);
  if (originalHost) headers["x-forwarded-host"] = originalHost;
  headers.host = `${upstreamHost}:${upstreamPort}`;
  return headers;
}

function deny(res, status, body, extra = {}) {
  res.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
    ...extra,
  });
  res.end(body);
}

function htmlEscape(value) {
  const map = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  return String(value).replace(/[&<>"']/g, (ch) => map[ch]);
}

/** 只允许站内绝对路径，避免登录后跳转到外站或奇怪的协议。 */
function safeNext(value) {
  if (typeof value !== "string") return "/";
  if (!value.startsWith("/") || value.startsWith("//")) return "/";
  if (value.length > MAX_NEXT_LENGTH) return "/";
  if (/[\u0000-\u001f\u007f\\]/.test(value)) return "/";
  // Location 头不能带非 ASCII 字符；顺便把空格等编码掉。
  return value.replace(/[^\x21-\x7e]/g, (ch) => encodeURIComponent(ch));
}

function loginPage({ next, error }) {
  const message = error
    ? `<p class="error" role="alert">${htmlEscape(error)}</p>`
    : "";
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>qubius 登录</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
    padding: 24px; background: #f4f5f7; color: #1d2129;
    font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif;
  }
  main {
    width: 100%; max-width: 340px; padding: 28px 26px 22px; border-radius: 14px;
    background: #fff; box-shadow: 0 12px 32px rgba(15, 23, 42, 0.12);
  }
  h1 { margin: 0; font-size: 22px; letter-spacing: 0.02em; }
  .hint { margin: 4px 0 20px; font-size: 13px; color: #6b7280; }
  .error {
    margin: 0 0 16px; padding: 9px 11px; border-radius: 8px; font-size: 13px;
    background: #fdecec; color: #b42318;
  }
  label { display: block; margin-bottom: 14px; font-size: 13px; color: #4b5563; }
  input {
    display: block; width: 100%; margin-top: 6px; padding: 10px 11px; font: inherit;
    border: 1px solid #d1d5db; border-radius: 8px; background: #fff; color: inherit;
  }
  input:focus { outline: 2px solid #2563eb; outline-offset: 1px; border-color: transparent; }
  button {
    width: 100%; margin-top: 4px; padding: 10px 12px; font: inherit; font-weight: 600;
    border: 0; border-radius: 8px; background: #2563eb; color: #fff; cursor: pointer;
  }
  button:hover { background: #1d4ed8; }
  .foot { margin: 16px 0 0; font-size: 12px; color: #9ca3af; }
  @media (prefers-color-scheme: dark) {
    body { background: #111318; color: #e5e7eb; }
    main { background: #1b1e24; box-shadow: 0 12px 32px rgba(0, 0, 0, 0.5); }
    .hint, label { color: #9ca3af; }
    input { background: #14161b; border-color: #3a3f47; }
    .error { background: #3a1d1d; color: #fca5a5; }
    .foot { color: #6b7280; }
  }
</style>
</head>
<body>
<main>
  <h1>qubius</h1>
  <p class="hint">登录以继续</p>
  ${message}
  <form method="post" action="${LOGIN_PATH}" autocomplete="on">
    <input type="hidden" name="next" value="${htmlEscape(next)}">
    <label>用户名<input id="username" name="username" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" maxlength="512" required autofocus></label>
    <label>密码<input id="password" type="password" name="password" autocomplete="current-password" autocapitalize="none" maxlength="512" required></label>
    <button type="submit">登录</button>
  </form>
  <p class="foot">登录状态保留 ${sessionDays} 天；修改登录密码后需要重新登录。</p>
</main>
</body>
</html>`;
}

function servePage(res, status, html, extra = {}) {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-security-policy":
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    ...extra,
  });
  res.end(html);
}

class LoginBodyError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = "LoginBodyError";
    this.status = status;
  }
}

/**
 * 读取登录表单请求体：有大小上限和独立超时，客户端中途断开也会收口。
 * 超限时立刻暂停读取并拒绝，不等一个可能无限长的请求体；调用方回复后
 * 关闭连接，避免未认证客户端长期占用 socket。
 */
function readBody(req, limit, timeoutMs) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      req.pause();
      reject(new LoginBodyError("读取登录请求超时，请重试。", 408));
    }, timeoutMs);
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    req.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        req.pause();
        settle(reject, new LoginBodyError("请求体过大，请重试。", 413));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => settle(resolve, Buffer.concat(chunks).toString("utf8")));
    req.on("error", (error) => settle(reject, error));
    req.on("aborted", () => settle(reject, new LoginBodyError("请求已中断，请重试。")));
    req.on("close", () => {
      // 正常结束时 complete 为 true；客户端提前断开时才需要收口。
      if (!req.complete) settle(reject, new LoginBodyError("请求已中断，请重试。"));
    });
  });
}

/** 登录请求体读取失败后回复并关闭连接；暂停中的请求体不再继续占用 socket。 */
function failLoginBody(req, res, next, error) {
  const status = error instanceof LoginBodyError ? error.status : 400;
  const message = error instanceof LoginBodyError ? error.message : "请求格式不正确，请重试。";
  res.once("finish", () => req.destroy());
  servePage(res, status, loginPage({ next, error: message }), { connection: "close" });
}

/** 浏览器导航（不是 XHR/资源请求）才给登录页，其它请求仍走 401 语义。 */
function wantsLoginPage(req) {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  // 带了 Authorization 说明浏览器可能缓存了旧凭据：交给 401 重新询问，
  // 用户输入正确凭据后同样会种上长期 Cookie。
  if (req.headers.authorization) return false;
  if (req.headers["sec-fetch-mode"] === "navigate") return true;
  return /text\/html/i.test(headerValue(req.headers.accept));
}

function redirectWithSession(res, next, expiresAt) {
  res.writeHead(303, {
    location: next,
    "cache-control": "no-store",
    ...(expiresAt ? { "set-cookie": sessionCookie(expiresAt) } : {}),
  });
  res.end();
}

function handleLoginPage(req, res, ip, url) {
  const next = safeNext(url.searchParams.get("next"));
  const loggedIn = sessionExpiry(req) > 0 || basicAuthorized(req);
  if (loggedIn) {
    limiter.succeed(ip);
    clearBasicAuthFailures(ip);
    redirectWithSession(res, next, Date.now() + sessionMaxAgeMs);
    return;
  }
  // 带错误 Basic 的 GET/HEAD 登录页同样是爆破尝试，与其它路径共用去重计数；
  // 不能因为这里直接返回登录页就把这条路径漏掉。
  if (isBasicAttempt(req)) {
    recordBasicAuthFailure(ip, req.headers.authorization);
    const gate = limiter.check(ip);
    if (!gate.allowed) {
      servePage(
        res,
        429,
        loginPage({ next, error: `尝试次数过多，请 ${gate.retryAfter ?? 1} 秒后再试。` }),
      );
      return;
    }
  }
  servePage(res, 200, loginPage({ next }));
}

async function handleLogin(req, res, ip, url) {
  const fallbackNext = safeNext(url.searchParams.get("next"));
  // 声明长度已经超限时不必等数据；直接拒绝并关闭连接。
  const declaredLength = Number(headerValue(req.headers["content-length"]));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_LOGIN_BODY) {
    failLoginBody(req, res, fallbackNext, new LoginBodyError("请求体过大，请重试。", 413));
    return;
  }
  let form;
  try {
    form = new URLSearchParams(await readBody(req, MAX_LOGIN_BODY, LOGIN_BODY_TIMEOUT_MS));
  } catch (error) {
    failLoginBody(req, res, fallbackNext, error);
    return;
  }

  const next = safeNext(form.get("next") || fallbackNext);
  const username = (form.get("username") ?? "").slice(0, 512);
  const password = (form.get("password") ?? "").slice(0, 512);

  if (!credentialsMatch(username, password)) {
    limiter.fail(ip);
    const gate = limiter.check(ip);
    if (!gate.allowed) {
      servePage(
        res,
        429,
        loginPage({ next, error: `尝试次数过多，请 ${gate.retryAfter ?? 1} 秒后再试。` }),
      );
      return;
    }
    servePage(res, 401, loginPage({ next, error: "用户名或密码不正确。" }));
    return;
  }

  limiter.succeed(ip);
  clearBasicAuthFailures(ip);
  redirectWithSession(res, next, Date.now() + sessionMaxAgeMs);
}

const handler = (req, res) => {
  // 改密接口可能只在另一个实例上执行；每次请求前检查凭据文件是否已更新。
  refreshCredential();
  const proxiedPublicHost = headerValue(req.headers["x-qubius-public-host"]).trim();
  const forwardedFor = proxiedPublicHost && trustedIngress(req)
    ? headerValue(req.headers["x-forwarded-for"]).split(",")[0].trim()
    : "";
  const ip = forwardedFor || req.socket.remoteAddress || "unknown";
  const gate = limiter.check(ip);
  if (!gate.allowed) {
    deny(res, 429, "尝试次数过多，请稍后再试\n", {
      "retry-after": String(gate.retryAfter ?? 1),
    });
    return;
  }

  let url;
  try {
    url = new URL(req.url || "/", "http://localhost");
  } catch {
    deny(res, 400, "请求地址不合法\n");
    return;
  }
  const isLogin = url.pathname === LOGIN_PATH;

  // 先挡跨站请求再验凭据：否则恶意页面可借受害者浏览器发无凭据请求，把受害者 IP 锁住。
  if (!sameSite(req, { strictOrigin: !isLogin })) {
    deny(res, 403, "拒绝跨站请求\n");
    return;
  }

  if (isLogin) {
    if (req.method === "POST") {
      // 登录表单带 Origin 时必须是本站；否则跨站/同站其它端口的页面可以
      // 借浏览器反复试错，把受害者出口 IP 锁住。
      if (!loginOriginAllowed(req)) {
        deny(res, 403, "拒绝跨站请求\n");
        return;
      }
      void handleLogin(req, res, ip, url);
      return;
    }
    if (req.method === "GET" || req.method === "HEAD") {
      handleLoginPage(req, res, ip, url);
      return;
    }
    deny(res, 405, "方法不支持\n", { allow: "GET, HEAD, POST" });
    return;
  }

  const expiry = sessionExpiry(req);
  const viaBasic = expiry === 0 && basicAuthorized(req);
  if (expiry === 0 && !viaBasic) {
    // 只要请求带了 Basic 且验证失败就计数，不再看客户端可控的 Sec-Fetch-Mode；
    // 同一 IP 上同一份错误凭据的短时间重复（改密后整页子资源）由去重表吸收。
    // Bearer 等其它方案交给上游，不计数；已有有效会话的请求也不计数。
    if (isBasicAttempt(req)) recordBasicAuthFailure(ip, req.headers.authorization);
    if (wantsLoginPage(req)) {
      servePage(res, 200, loginPage({ next: safeNext(req.url || "/") }));
      return;
    }
    const extra = {};
    // 浏览器导航保留 challenge（例如缓存了旧 Basic 凭据时让浏览器重新询问）；
    // 其它浏览器子请求不带 challenge，避免原生对话框盖住页面；命令行客户端
    // 没有 Sec-Fetch-Mode，仍然靠 401 + challenge 走 Basic 认证。
    const mode = req.headers["sec-fetch-mode"];
    if (!(typeof mode === "string" && mode !== "navigate")) {
      extra["www-authenticate"] = 'Basic realm="qubius", charset="UTF-8"';
    }
    deny(res, 401, "需要登录\n", extra);
    return;
  }
  limiter.succeed(ip);
  clearBasicAuthFailures(ip);

  // Cookie 快到期时顺手续期；刚用 Basic 登录成功的请求也种一个长期 Cookie，
  // 这样浏览器输入一次密码后就不用反复弹窗。
  const now = Date.now();
  const renew = expiry === 0 || expiry - now < SESSION_RENEW_AFTER_MS;
  const setCookie = renew ? sessionCookie(now + sessionMaxAgeMs) : undefined;

  const upstream = http.request(
    {
      host: upstreamHost,
      port: upstreamPort,
      method: req.method,
      path: req.url,
      headers: forwardHeaders(req),
    },
    (up) => {
      const headers = {};
      for (const [name, value] of Object.entries(up.headers)) {
        if (HOP_BY_HOP.has(name.toLowerCase())) continue;
        if (value !== undefined) headers[name] = value;
      }
      if (setCookie) {
        const existing = headers["set-cookie"];
        headers["set-cookie"] = existing === undefined
          ? [setCookie]
          : [...(Array.isArray(existing) ? existing : [existing]), setCookie];
      }
      res.writeHead(up.statusCode || 502, headers);
      // SSE 需要立刻把响应头交给浏览器，不能被缓冲。
      res.flushHeaders();
      res.socket?.setNoDelay(true);
      up.pipe(res);
      up.on("error", () => res.destroy());
    },
  );

  upstream.on("error", (error) => {
    if (res.headersSent) res.destroy();
    else deny(res, 502, `上游服务不可用：${error.message}\n`);
  });
  req.on("aborted", () => upstream.destroy());
  res.on("close", () => upstream.destroy());
  req.pipe(upstream);
};

let server;
try {
  server = tlsOptions ? https.createServer(tlsOptions, handler) : http.createServer(handler);
} catch (error) {
  const reason = error instanceof Error ? error.message : String(error);
  console.error(`${new Date().toISOString()} 无法创建局域网入口服务（TLS 证书/私钥可能损坏或与私钥不匹配）：${reason}`);
  // 同样按配置错误退出，交给服务管理器报错，不无限重试。
  process.exit(78);
}

server.requestTimeout = 0;
server.headersTimeout = 60_000;
server.timeout = 0;
server.keepAliveTimeout = 65_000;

server.listen(port, host, () => {
  const now = new Date().toISOString();
  console.log(`${now} lan-proxy listening on ${scheme}://${host}:${port} -> http://${upstreamHost}:${upstreamPort}`);
});

function shutdown(signal) {
  console.log(`${new Date().toISOString()} ${signal}, closing`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
