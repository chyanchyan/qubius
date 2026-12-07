/**
 * 分析事件的清洗与脱敏工具。
 *
 * PostgreSQL 的 text/jsonb 不接受 NUL（\u0000），而命令输出、文件内容里很常见；
 * 必须在入库前递归清掉，否则一条坏记录会让整批写入失败。
 */

/** 删除所有 NUL 字符。 */
export function stripNul(value: string): string {
  return value.includes("\u0000") ? value.replace(/\u0000/g, "") : value;
}

/** 截断字符串并返回是否发生截断；按字符数而不是字节数。 */
export function clipText(
  value: string,
  maxChars: number,
): { text: string; truncated: boolean } {
  const clean = stripNul(value);
  if (clean.length <= maxChars) return { text: clean, truncated: false };
  return { text: clean.slice(0, maxChars), truncated: true };
}

/** 把已配置的密钥替换成 ***；空串忽略，避免把空串替换成满屏星号。 */
export function redactSecrets(value: string, secrets: readonly string[]): string {
  let result = value;
  for (const secret of secrets) {
    if (!secret) continue;
    if (result.includes(secret)) result = result.split(secret).join("***");
  }
  return result;
}

/** 展示连接串时替换密码的占位符；保存时按它还原旧密码。 */
export const DSN_PASSWORD_MASK = "***";

/** query 里承载密码的参数名（pg-connection-string 也接受这些写法）。 */
function isSecretQueryKey(key: string): boolean {
  return /^(?:password|passwd|pwd|sslpassword)$/i.test(key);
}

/** query 的键可能被百分号编码；解码失败按原文判断。 */
function decodeQueryKey(raw: string): string {
  try {
    return decodeURIComponent(raw.replace(/\+/g, " "));
  } catch {
    return raw;
  }
}

/** 把 query 里密码类参数的值替换成掩码，其它参数原样保留。 */
function maskQuerySecrets(search: string): string {
  if (!search || search === "?") return search;
  const parts = search.slice(1).split("&").map((part) => {
    const eq = part.indexOf("=");
    if (eq <= 0) return part;
    const key = part.slice(0, eq);
    if (!isSecretQueryKey(decodeQueryKey(key))) return part;
    // 空值不算密码，不制造一个假密码。
    return part.slice(eq + 1) ? `${key}=${DSN_PASSWORD_MASK}` : part;
  });
  return `?${parts.join("&")}`;
}

/**
 * 脱敏 PostgreSQL DSN：除密码外原样保留协议、用户名、主机、端口、库名和
 * query，密码替换为 ***；query 里只打码 password/sslpassword 这类凭据参数，
 * sslmode 等其它参数照常显示。fragment 没有连接语义，直接丢弃。
 * 解析失败时返回固定文案，绝不回显原始串（可能含密码）。
 */
export function maskDsn(dsn: string): string {
  try {
    const url = new URL(dsn);
    if (url.password) url.password = DSN_PASSWORD_MASK;
    // 用原始 query 字符串替换，避免 searchParams 重新编码其它参数。
    url.search = maskQuerySecrets(url.search);
    // fragment 没有连接语义，且可能夹带凭据，展示时继续丢掉。
    url.hash = "";
    // URL.toString() 会把用户名里的特殊字符重新编码；这里只用于展示。
    return url.toString();
  } catch {
    return "(PostgreSQL 连接串)";
  }
}

/** query 里密码类参数的原始编码值；键统一小写，同名取第一个。 */
function readQuerySecrets(search: string): Map<string, string> {
  const secrets = new Map<string, string>();
  if (!search || search === "?") return secrets;
  for (const part of search.slice(1).split("&")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = decodeQueryKey(part.slice(0, eq)).toLowerCase();
    if (!isSecretQueryKey(key)) continue;
    const value = part.slice(eq + 1);
    if (value && !secrets.has(key)) secrets.set(key, value);
  }
  return secrets;
}

/** 把 query 里仍是 *** 的密码参数换回旧值；其余参数保持用户输入。 */
function restoreQuerySecrets(nextSearch: string, previousSearch: string): string {
  const previous = readQuerySecrets(previousSearch);
  if (previous.size === 0 || !nextSearch || nextSearch === "?") return nextSearch;
  const parts = nextSearch.slice(1).split("&").map((part) => {
    const eq = part.indexOf("=");
    if (eq <= 0) return part;
    const key = part.slice(0, eq);
    if (!isSecretQueryKey(decodeQueryKey(key))) return part;
    if (part.slice(eq + 1) !== DSN_PASSWORD_MASK) return part;
    const value = previous.get(decodeQueryKey(key).toLowerCase());
    return value ? `${key}=${value}` : part;
  });
  return `?${parts.join("&")}`;
}

/**
 * 保存用户编辑过的脱敏连接串时，把 *** 占位符还原成旧连接串里的密码。
 * 设置页把脱敏后的串回填进输入框，只改主机/库名等其它部分时密码段仍是
 * ***，不能原样落盘成字面量；没有旧值或不是占位符时保持用户输入。
 */
export function mergeMaskedDsn(nextDsn: string, previousDsn: string | undefined): string {
  if (!previousDsn || !nextDsn.includes(DSN_PASSWORD_MASK)) return nextDsn;
  let next: URL;
  let previous: URL;
  try {
    next = new URL(nextDsn);
    previous = new URL(previousDsn);
  } catch {
    return nextDsn;
  }
  let changed = false;
  if (next.password === DSN_PASSWORD_MASK && previous.password) {
    next.password = previous.password;
    changed = true;
  }
  const search = restoreQuerySecrets(next.search, previous.search);
  if (search !== next.search) {
    next.search = search;
    changed = true;
  }
  return changed ? next.toString() : nextDsn;
}

/** PostgreSQL 的默认端口；省略端口与显式 5432 指向同一个服务。 */
const DEFAULT_POSTGRES_PORT = "5432";

function effectivePort(url: URL): string {
  if (url.port) return url.port;
  return url.protocol === "postgres:" || url.protocol === "postgresql:"
    ? DEFAULT_POSTGRES_PORT
    : "";
}

/** 空 pathname 与 `/` 指向同一个默认数据库位置。 */
function effectivePathname(url: URL): string {
  return url.pathname === "" ? "/" : url.pathname;
}

/**
 * 判断两个 DSN 是否指向同一条连接。
 *
 * 不能用字符串全等：`new URL()` 会规范化 URL（空路径可能补成 `/`，端口写法
 * 也可能不同），`maskDsn` 展示时还会丢弃 fragment，导致同一条连接的展示串与
 * 已保存串文本不同。这里按真正影响连接的字段逐段比较：忽略 fragment，
 * host 手动小写（postgres 这类非特殊 scheme 不会自动归一），空路径与 `/`、
 * 省略端口与默认 5432 视为相同。任一串不可解析返回 false。
 */
export function dsnEquivalent(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  let left: URL;
  let right: URL;
  try {
    left = new URL(a);
    right = new URL(b);
  } catch {
    return false;
  }
  if (left.protocol !== right.protocol) return false;
  if (left.username !== right.username) return false;
  if (left.password !== right.password) return false;
  if (left.hostname.toLowerCase() !== right.hostname.toLowerCase()) return false;
  if (effectivePort(left) !== effectivePort(right)) return false;
  if (effectivePathname(left) !== effectivePathname(right)) return false;
  // query 顺序不同不视为等价；按原文比较，保持简单可预测。
  if (left.search !== right.search) return false;
  return true;
}

/** 从 DSN 中提取 host:port/database，用作状态提示；不含用户名密码。 */
export function dsnTarget(dsn: string): string | undefined {
  try {
    const url = new URL(dsn);
    const database = url.pathname.replace(/^\//, "");
    return `${url.host}${database ? `/${database}` : ""}`;
  } catch {
    return undefined;
  }
}

/** 校验并规范化 PostgreSQL 连接串；非法时抛出可直接展示给用户的中文错误。 */
export function readPostgresUrl(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new Error("PostgreSQL 连接串必须是字符串");
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > 4096) throw new Error("PostgreSQL 连接串过长");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error("PostgreSQL 连接串格式不正确");
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new Error("PostgreSQL 连接串必须以 postgres:// 或 postgresql:// 开头");
  }
  if (!url.hostname) throw new Error("PostgreSQL 连接串缺少主机");
  return trimmed;
}

/** 非负有限数取整；非法值返回 undefined（写入 NULL，而不是 0）。 */
export function toCount(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return Math.round(value);
}

/**
 * 递归清洗任意 JSON 值：去掉字符串里的 NUL，把超过 maxString 的字符串截断，
 * 并删除 undefined / 函数等不可序列化的值。detail 在入队前统一过这一层。
 */
export function sanitizeDetail(
  value: unknown,
  maxString = 32_768,
  depth = 0,
): unknown {
  if (depth > 8) return undefined;
  if (typeof value === "string") return clipText(value, maxString).text;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeDetail(item, maxString, depth + 1));
  }
  if (typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const cleanKey = clipText(key, 256).text;
      const clean = sanitizeDetail(item, maxString, depth + 1);
      if (clean !== undefined) result[cleanKey] = clean;
    }
    return result;
  }
  return undefined;
}
