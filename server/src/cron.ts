/**
 * 5 段 cron 解析与下一次运行时间计算。
 *
 * 支持 `*`、`n`、`a-b`、`* /n`、`a-b/n` 和逗号列表；分 0-59、时 0-23、
 * 日 1-31、月 1-12、周 0-7（0 和 7 都表示周日）。
 *
 * nextCronTime 的搜索策略：
 * 1. 先把起始时间换算成目标时区的日历日，按「天」逐天筛选（月、日、周都
 *    不匹配的日期直接跳过，不碰分钟）；
 * 2. 只有命中的日期才枚举当天的时/分候选（最多 24×60 次时区换算）；
 * 3. 找到第一个晚于 from 的时刻就返回，找不到或超过 366 天则抛错。
 *
 * 这样 `0 0 31 2 *` 这类永不命中的表达式只需要检查 366 个日期，而不是
 * 366×1440 个分钟。
 */

/** 一段字段展开后的取值集合与是否以裸 `*` 书写。 */
export interface CronSpec {
  minutes: number[];
  hours: number[];
  daysOfMonth: number[];
  months: number[];
  /** 0-6，周日为 0；显式写 7 时已归一到 0。 */
  daysOfWeek: number[];
  /** 日字段是否为裸 `*`（决定日/周同时受限时是否取「或」）。 */
  domWildcard: boolean;
  /** 周字段是否为裸 `*`。 */
  dowWildcard: boolean;
}

/** 最多向后搜索 366 天；再远就认为表达式不可用。 */
const MAX_SEARCH_DAYS = 366;

const DAY_MS = 86_400_000;

interface FieldOptions {
  min: number;
  max: number;
  label: string;
  /** 周字段把 7 归一到 0。 */
  normalize?: (value: number) => number;
}

function fieldNumber(text: string, options: FieldOptions, part: string): number {
  if (!/^\d+$/.test(text)) {
    throw new Error(`${options.label}字段「${part}」不是数字`);
  }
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
    if (!/^\d+$/.test(stepText)) {
      throw new Error(`${options.label}字段「${part}」的步长不是数字`);
    }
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
    if (base.indexOf("-", dash + 1) !== -1) {
      throw new Error(`${options.label}字段「${part}」格式不对`);
    }
    const fromText = base.slice(0, dash);
    const toText = base.slice(dash + 1);
    if (!fromText || !toText) throw new Error(`${options.label}字段「${part}」格式不对`);
    start = fieldNumber(fromText, options, part);
    end = fieldNumber(toText, options, part);
    if (start > end) throw new Error(`${options.label}字段「${part}」的起点大于终点`);
  } else {
    if (slash !== -1) {
      throw new Error(`${options.label}字段「${part}」的步长必须配合 * 或 a-b 使用`);
    }
    start = end = fieldNumber(base, options, part);
  }

  const normalize = options.normalize ?? ((value: number) => value);
  for (let value = start; value <= end; value += step) {
    out.add(normalize(value));
  }
}

function parseField(raw: string, options: FieldOptions): { values: number[]; wildcard: boolean } {
  if (!raw) throw new Error(`${options.label}字段不能为空`);
  const out = new Set<number>();
  for (const part of raw.split(",")) {
    if (!part) throw new Error(`${options.label}字段包含空项`);
    parsePart(part, options, out);
  }
  return {
    values: [...out].sort((a, b) => a - b),
    wildcard: raw === "*",
  };
}

/**
 * 解析 5 段 cron（分 时 日 月 周）。非法表达式抛出带字段名的中文错误。
 * 周字段的 0 和 7 都归一成 0。
 */
export function parseCron(expression: string): CronSpec {
  if (typeof expression !== "string" || !expression.trim()) {
    throw new Error("cron 表达式不能为空");
  }
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error("cron 表达式必须是 5 段：分 时 日 月 周");
  }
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

export interface ZonedDateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** 0-6，周日为 0。 */
  weekday: number;
}

/**
 * 把 Intl.formatToParts 的结果转成日历分量。
 *
 * 部分环境里 `hourCycle: "h23"` 仍会把午夜返回成 "24"。直接交给
 * Date.UTC 会正确进位到第二天，再用 UTC getter 重新取一遍分量，
 * 这样星期几也不会停留在前一天。单独拆成纯函数方便测试这个坑。
 */
export function partsToZonedDate(parts: readonly Intl.DateTimeFormatPart[]): ZonedDateParts {
  let year = Number.NaN;
  let month = Number.NaN;
  let day = Number.NaN;
  let hour = Number.NaN;
  let minute = 0;
  let second = 0;
  for (const part of parts) {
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

const formatters = new Map<string, Intl.DateTimeFormat>();

/** `local` / 空值表示服务器本地时区，其它按 IANA 名称解析。 */
export function resolveTimeZone(timeZone?: string): string {
  if (!timeZone || timeZone === "local") {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  }
  return timeZone;
}

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  const resolved = resolveTimeZone(timeZone);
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
      // h23 才会给 00-23；默认的 h24 可能给出 24。
      hourCycle: "h23",
    });
  } catch {
    throw new Error(`无效的时区：${timeZone}`);
  }
  formatters.set(resolved, formatter);
  return formatter;
}

/** 校验时区；无效时抛出带时区名的错误。 */
export function assertValidTimeZone(timeZone: string): void {
  formatterFor(timeZone);
}

function zonedParts(date: Date, timeZone: string): ZonedDateParts {
  return partsToZonedDate(formatterFor(timeZone).formatToParts(date));
}

/** 某一时刻在目标时区相对 UTC 的偏移（毫秒，东为正）。 */
function offsetAt(date: Date, timeZone: string): number {
  const parts = zonedParts(date, timeZone);
  const asUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/**
 * 把目标时区的本地日历时间换算成 UTC 时刻。夏令时跳过的本地时间不存在，
 * 返回 null（调用方跳过这个候选）。
 */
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
  // 夏令时可能把 02:30 直接跳到 03:30；换算后回读不一致就说明这个本地时间不存在。
  const check = zonedParts(new Date(ts), timeZone);
  if (
    check.year !== year
    || check.month !== month
    || check.day !== day
    || check.hour !== hour
    || check.minute !== minute
  ) {
    return null;
  }
  return new Date(ts);
}

/**
 * 标准 cron 语义：日和周同时受限时取「或」（任一个匹配即可）；
 * 只有一边受限时按那一边；两边都是 `*` 则每天都匹配。
 */
function dayMatches(spec: CronSpec, day: number, weekday: number): boolean {
  const domOk = spec.daysOfMonth.includes(day);
  const dowOk = spec.daysOfWeek.includes(weekday);
  if (spec.domWildcard && spec.dowWildcard) return true;
  if (spec.domWildcard) return dowOk;
  if (spec.dowWildcard) return domOk;
  return domOk || dowOk;
}

/**
 * 返回严格晚于 `from` 的下一次运行时刻。
 * `timeZone` 支持 IANA 名称或 `local`（服务器本地时区）。
 */
export function nextCronTime(expression: string, timeZone: string | undefined, from: Date): Date {
  const spec = parseCron(expression);
  const zone = resolveTimeZone(timeZone);
  // 先构造一次 formatter，尽早抛出无效时区。
  formatterFor(zone);
  const fromMs = from.getTime();
  if (!Number.isFinite(fromMs)) throw new Error("起始时间无效");

  const start = zonedParts(from, zone);
  const baseCivil = Date.UTC(start.year, start.month - 1, start.day);

  for (let dayOffset = 0; dayOffset <= MAX_SEARCH_DAYS; dayOffset++) {
    // 用 UTC 日历运算推进日期，避免再次受目标时区夏令时影响。
    const civil = new Date(baseCivil + dayOffset * DAY_MS);
    const year = civil.getUTCFullYear();
    const month = civil.getUTCMonth() + 1;
    const day = civil.getUTCDate();
    const weekday = civil.getUTCDay();

    if (!spec.months.includes(month)) continue;
    if (!dayMatches(spec, day, weekday)) continue;

    // 只有命中的日期才枚举时/分；时和分都按升序，墙钟时间到时刻的映射
    // 单调不减（夏令时只会跳过或重复某一小时），所以第一个晚于 from 的候选
    // 就是当天最早的一次，可以立即返回。
    for (const hour of spec.hours) {
      for (const minute of spec.minutes) {
        const instant = zonedTimeToUtc(year, month, day, hour, minute, zone);
        if (!instant) continue;
        const ts = instant.getTime();
        if (ts > fromMs) return new Date(ts);
      }
    }
  }
  throw new Error("cron 表达式在 366 天内没有可运行的时间");
}
