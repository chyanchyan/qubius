/**
 * 前端 cron 预览的轻量实现。
 *
 * 与 server/src/cron.ts 保持同一套 5 段语法（分 时 日 月 周）和「先按天筛选、
 * 再枚举命中日的分钟」策略，用于在表单里实时显示下一次运行时间或错误。
 * 这里只做预览，不参与实际调度；不引入任何依赖。
 */

interface CronSpec {
  minutes: number[];
  hours: number[];
  daysOfMonth: number[];
  months: number[];
  daysOfWeek: number[];
  domWildcard: boolean;
  dowWildcard: boolean;
}

const MAX_SEARCH_DAYS = 366;
const DAY_MS = 86_400_000;

interface FieldOptions {
  min: number;
  max: number;
  label: string;
  normalize?: (value: number) => number;
}

function fieldNumber(text: string, options: FieldOptions, part: string): number {
  if (!/^\d+$/.test(text)) throw new Error(`${options.label}字段「${part}」不是数字`);
  const value = Number(text);
  if (value < options.min || value > options.max) {
    throw new Error(`${options.label}字段「${part}」超出范围 ${options.min}-${options.max}`);
  }
  return value;
}

function parsePart(part: string, options: FieldOptions, out: Set<number>): void {
  const slash = part.indexOf("/");
  let base = part;
  let step = 1;
  if (slash !== -1) {
    if (part.indexOf("/", slash + 1) !== -1 || slash === 0 || slash === part.length - 1) {
      throw new Error(`${options.label}字段「${part}」格式不对`);
    }
    base = part.slice(0, slash);
    const stepText = part.slice(slash + 1);
    if (!/^\d+$/.test(stepText)) throw new Error(`${options.label}字段「${part}」的步长不是数字`);
    step = Number(stepText);
    if (step < 1) throw new Error(`${options.label}字段的步长必须大于 0`);
  }

  let start: number;
  let end: number;
  if (base === "*") {
    start = options.min;
    end = options.max;
  } else if (base.includes("-")) {
    const dash = base.indexOf("-");
    if (base.indexOf("-", dash + 1) !== -1) throw new Error(`${options.label}字段「${part}」格式不对`);
    const fromText = base.slice(0, dash);
    const toText = base.slice(dash + 1);
    if (!fromText || !toText) throw new Error(`${options.label}字段「${part}」格式不对`);
    start = fieldNumber(fromText, options, part);
    end = fieldNumber(toText, options, part);
    if (start > end) throw new Error(`${options.label}字段「${part}」的起点大于终点`);
  } else {
    if (slash !== -1) throw new Error(`${options.label}字段「${part}」的步长必须配合 * 或 a-b 使用`);
    start = end = fieldNumber(base, options, part);
  }

  const normalize = options.normalize ?? ((value: number) => value);
  for (let value = start; value <= end; value += step) out.add(normalize(value));
}

function parseField(raw: string, options: FieldOptions): { values: number[]; wildcard: boolean } {
  if (!raw) throw new Error(`${options.label}字段不能为空`);
  const out = new Set<number>();
  for (const part of raw.split(",")) {
    if (!part) throw new Error(`${options.label}字段包含空项`);
    parsePart(part, options, out);
  }
  return { values: [...out].sort((a, b) => a - b), wildcard: raw === "*" };
}

export function parseCronPreview(expression: string): CronSpec {
  if (typeof expression !== "string" || !expression.trim()) throw new Error("cron 表达式不能为空");
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error("cron 表达式必须是 5 段：分 时 日 月 周");
  const minutes = parseField(fields[0]!, { min: 0, max: 59, label: "分" });
  const hours = parseField(fields[1]!, { min: 0, max: 23, label: "时" });
  const daysOfMonth = parseField(fields[2]!, { min: 1, max: 31, label: "日" });
  const months = parseField(fields[3]!, { min: 1, max: 12, label: "月" });
  const daysOfWeek = parseField(fields[4]!, {
    min: 0,
    max: 7,
    label: "周",
    normalize: (value) => (value === 7 ? 0 : value),
  });
  return {
    minutes: minutes.values,
    hours: hours.values,
    daysOfMonth: daysOfMonth.values,
    months: months.values,
    daysOfWeek: daysOfWeek.values,
    domWildcard: daysOfMonth.wildcard,
    dowWildcard: daysOfWeek.wildcard,
  };
}

/** `local` / 空值表示浏览器本机时区，其它按 IANA 名称解析。 */
export function resolveCronTimeZone(timeZone?: string): string {
  if (!timeZone || timeZone === "local") {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  }
  return timeZone;
}

/**
 * 把表单里的时区输入解析成预览实际使用的时区。
 * local（含留空）优先用服务端返回的时区，保证预览与实际调度一致；
 * 旧服务端没有该字段时降级为浏览器时区，调用方必须明确标注「仅供参考」。
 */
export function resolvePreviewZone(
  input: string | undefined,
  serverTimeZone: string | null | undefined,
): { zone: string; usesServerTimeZone: boolean; degraded: boolean } {
  const trimmed = (input ?? "").trim();
  if (trimmed && trimmed !== "local") {
    return { zone: trimmed, usesServerTimeZone: false, degraded: false };
  }
  if (serverTimeZone) {
    return { zone: serverTimeZone, usesServerTimeZone: true, degraded: false };
  }
  return { zone: "local", usesServerTimeZone: false, degraded: true };
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  const resolved = resolveCronTimeZone(timeZone);
  const cached = formatters.get(resolved);
  if (cached) return cached;
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: resolved,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
  } catch {
    throw new Error(`无效的时区：${timeZone}`);
  }
  formatters.set(resolved, formatter);
  return formatter;
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number;
}

function zonedParts(date: Date, timeZone: string): ZonedParts {
  let year = Number.NaN;
  let month = Number.NaN;
  let day = Number.NaN;
  let hour = Number.NaN;
  let minute = 0;
  let second = 0;
  for (const part of formatterFor(timeZone).formatToParts(date)) {
    if (part.type === "year") year = Number(part.value);
    else if (part.type === "month") month = Number(part.value);
    else if (part.type === "day") day = Number(part.value);
    else if (part.type === "hour") hour = Number(part.value);
    else if (part.type === "minute") minute = Number(part.value);
    else if (part.type === "second") second = Number(part.value);
  }
  if (![year, month, day, hour, minute, second].every(Number.isFinite)) {
    throw new Error("无法解析本地时间分量");
  }
  // hourCycle=h23 在少数环境仍可能给出 24；Date.UTC 会正确进位到次日。
  const civil = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  return {
    year: civil.getUTCFullYear(),
    month: civil.getUTCMonth() + 1,
    day: civil.getUTCDate(),
    hour: civil.getUTCHours(),
    minute: civil.getUTCMinutes(),
    second: civil.getUTCSeconds(),
    weekday: civil.getUTCDay(),
  };
}

function offsetAt(date: Date, timeZone: string): number {
  const parts = zonedParts(date, timeZone);
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

function zonedTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): Date | null {
  const target = Date.UTC(year, month - 1, day, hour, minute, 0);
  let ts = target;
  for (let iteration = 0; iteration < 4; iteration++) {
    const offset = offsetAt(new Date(ts), timeZone);
    const next = target - offset;
    if (next === ts) break;
    ts = next;
  }
  const check = zonedParts(new Date(ts), timeZone);
  if (
    check.year !== year
    || check.month !== month
    || check.day !== day
    || check.hour !== hour
    || check.minute !== minute
  ) {
    // 夏令时跳过的本地时间不存在。
    return null;
  }
  return new Date(ts);
}

function dayMatches(spec: CronSpec, day: number, weekday: number): boolean {
  const domOk = spec.daysOfMonth.includes(day);
  const dowOk = spec.daysOfWeek.includes(weekday);
  if (spec.domWildcard && spec.dowWildcard) return true;
  if (spec.domWildcard) return dowOk;
  if (spec.dowWildcard) return domOk;
  return domOk || dowOk;
}

/** 返回严格晚于 `from` 的下一次运行时刻；参数非法或 366 天内没有命中时抛错。 */
export function nextCronPreview(expression: string, timeZone: string | undefined, from: Date): Date {
  const spec = parseCronPreview(expression);
  const zone = resolveCronTimeZone(timeZone);
  formatterFor(zone);
  const fromMs = from.getTime();
  if (!Number.isFinite(fromMs)) throw new Error("起始时间无效");

  const start = zonedParts(from, zone);
  const baseCivil = Date.UTC(start.year, start.month - 1, start.day);

  for (let dayOffset = 0; dayOffset <= MAX_SEARCH_DAYS; dayOffset++) {
    const civil = new Date(baseCivil + dayOffset * DAY_MS);
    const year = civil.getUTCFullYear();
    const month = civil.getUTCMonth() + 1;
    const day = civil.getUTCDate();
    const weekday = civil.getUTCDay();
    if (!spec.months.includes(month)) continue;
    if (!dayMatches(spec, day, weekday)) continue;

    for (const hour of spec.hours) {
      for (const minute of spec.minutes) {
        const instant = zonedTimeToUtc(year, month, day, hour, minute, zone);
        if (!instant) continue;
        if (instant.getTime() > fromMs) return instant;
      }
    }
  }
  throw new Error("cron 表达式在 366 天内没有可运行的时间");
}

/** 按目标时区格式化预览时间，避免浏览器与日程时区不一致时产生误解。 */
export function formatCronPreviewTime(date: Date, timeZone?: string): string {
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: resolveCronTimeZone(timeZone),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(date);
}
