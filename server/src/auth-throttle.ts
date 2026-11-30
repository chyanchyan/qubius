/**
 * /api/* 访问令牌校验失败的按来源 IP 限速。
 *
 * 纯内存、无 HTTP 依赖，便于单独测试；思路与 deploy/lan-proxy-limit.mjs 一致：
 * 5 分钟窗口内失败 20 次锁定 5 分钟。普通 API 和登录接口都在锁定期间由调用方
 * 前置 check 直接返回 429，不再执行令牌比较——锁定期内不接受任何令牌（包括
 * 正确的），否则「锁定」挡不住逐次猜测。回环来源始终豁免。
 *
 * 只对非回环 key 生效：本机直连时 remoteAddress 是 127.0.0.1，认证失败不值得
 * 锁定（否则一次尝试就会误伤本机）。经 lan-proxy / edge 转发时 remoteAddress
 * 同样是回环，调用方会改用 `x-qubius-proxied: 1` + X-Forwarded-For 里的真实
 * 客户端 IP 作为 key；只有 XFF 是合法 IP 才会采用，否则回退回环地址并被豁免。
 * 本模块只看到调用方传入的 key，不自行解析 HTTP 头。
 */

const DEFAULT_MAX_FAILURES = 20;
const DEFAULT_WINDOW_MS = 5 * 60_000;
const DEFAULT_LOCK_MS = 5 * 60_000;
const DEFAULT_MAX_ENTRIES = 10_000;

export type AuthThrottleCheck =
  | { allowed: true }
  | { allowed: false; retryAfter: number };

export interface AuthThrottle {
  /** 该 IP 当前是否被锁定；锁定期间返回剩余秒数。 */
  check(address: string | undefined): AuthThrottleCheck;
  /** 记录一次令牌不匹配。 */
  fail(address: string | undefined): void;
  /** 令牌校验成功，清空该 IP 的记录。 */
  succeed(address: string | undefined): void;
  /** 当前保留的记录数（测试用）。 */
  size(): number;
}

export interface AuthThrottleOptions {
  maxFailures?: number;
  windowMs?: number;
  lockMs?: number;
  now?: () => number;
  maxEntries?: number;
}

/** 内部运维接口、回环代理都只从这些地址进来。 */
export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const normalized = address.toLowerCase();
  return normalized === "127.0.0.1"
    || normalized === "::1"
    || normalized === "::ffff:127.0.0.1";
}

interface FailureRecord {
  failures: number[];
  lockedUntil: number;
}

export function createAuthThrottle({
  maxFailures = DEFAULT_MAX_FAILURES,
  windowMs = DEFAULT_WINDOW_MS,
  lockMs = DEFAULT_LOCK_MS,
  now = Date.now,
  maxEntries = DEFAULT_MAX_ENTRIES,
}: AuthThrottleOptions = {}): AuthThrottle {
  // Map 的插入顺序就是最近活动顺序：fail 时把 IP 移到末尾，淘汰时从开头删。
  const records = new Map<string, FailureRecord>();

  /** 丢掉窗口外的失败，并在锁定到期时清空该 IP 的全部状态。 */
  function prune(record: FailureRecord, t: number): boolean {
    while (record.failures.length > 0 && t - record.failures[0]! >= windowMs) {
      record.failures.shift();
    }
    if (record.lockedUntil > 0 && t >= record.lockedUntil) {
      record.lockedUntil = 0;
      record.failures.length = 0;
    }
    return record.lockedUntil > 0 || record.failures.length > 0;
  }

  /** check/fail 时顺带清掉已过期的记录，避免没人访问的 IP 长期占内存。 */
  function sweep(t: number): void {
    for (const [ip, record] of records) {
      if (!prune(record, t)) records.delete(ip);
    }
  }

  function check(address: string | undefined): AuthThrottleCheck {
    if (isLoopbackAddress(address)) return { allowed: true };
    const ip = address ?? "";
    const t = now();
    sweep(t);
    const record = records.get(ip);
    if (!record || record.lockedUntil <= t) return { allowed: true };
    return {
      allowed: false,
      retryAfter: Math.max(1, Math.ceil((record.lockedUntil - t) / 1000)),
    };
  }

  function fail(address: string | undefined): void {
    if (isLoopbackAddress(address)) return;
    const ip = address ?? "";
    const t = now();
    sweep(t);

    let record = records.get(ip);
    if (!record) {
      record = { failures: [], lockedUntil: 0 };
      records.set(ip, record);
    }
    // check 已经在锁定期间挡掉了请求，这里的判断只防并发竞态。
    if (record.lockedUntil > t) return;

    record.failures.push(t);
    if (record.failures.length >= maxFailures) {
      record.lockedUntil = t + lockMs;
    }

    // 刷新为最近活动，maxEntries 淘汰时优先丢弃最久没失败的 IP。
    records.delete(ip);
    records.set(ip, record);

    while (records.size > maxEntries) {
      const oldest = records.keys().next().value;
      if (oldest === undefined) break;
      records.delete(oldest);
    }
  }

  function succeed(address: string | undefined): void {
    if (isLoopbackAddress(address)) return;
    records.delete(address ?? "");
  }

  return { check, fail, succeed, size: () => records.size };
}
