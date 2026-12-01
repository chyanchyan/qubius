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

/**
 * 脱敏 PostgreSQL DSN：保留协议、用户名、主机、端口、库名，密码替换为 ***。
 * 解析失败时返回固定文案，绝不回显原始串（可能含密码）。
 */
export function maskDsn(dsn: string): string {
  try {
    const url = new URL(dsn);
    if (url.password) url.password = "***";
    // pg-connection-string 也接受 ?password= / ?sslpassword= 这类凭据；
    // 展示时直接丢掉 query 和 fragment，避免把密码原样回发给浏览器。
    url.search = "";
    url.hash = "";
    // URL.toString() 会把用户名里的特殊字符重新编码；这里只用于展示。
    return url.toString();
  } catch {
    return "(PostgreSQL 连接串)";
  }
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
