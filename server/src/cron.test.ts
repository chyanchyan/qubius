import assert from "node:assert/strict";
import test from "node:test";
import { nextCronTime, parseCron, partsToZonedDate } from "./cron.js";

test("parseCron 展开星号、区间、步长和列表", () => {
  const every15 = parseCron("*/15 * * * *");
  assert.deepEqual(every15.minutes, [0, 15, 30, 45]);
  assert.deepEqual(every15.hours, Array.from({ length: 24 }, (_, index) => index));
  assert.equal(every15.domWildcard, true);
  assert.equal(every15.dowWildcard, true);

  const stepped = parseCron("0-30/10 9-17/4 1,15 1-6 1-5");
  assert.deepEqual(stepped.minutes, [0, 10, 20, 30]);
  assert.deepEqual(stepped.hours, [9, 13, 17]);
  assert.deepEqual(stepped.daysOfMonth, [1, 15]);
  assert.deepEqual(stepped.months, [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(stepped.daysOfWeek, [1, 2, 3, 4, 5]);
});

test("parseCron 把周字段的 0 和 7 都当作周日", () => {
  assert.deepEqual(parseCron("0 0 * * 0,7").daysOfWeek, [0]);
  assert.deepEqual(parseCron("0 0 * * 5-7").daysOfWeek, [0, 5, 6]);
  assert.deepEqual(parseCron("0 0 * * 7").daysOfWeek, [0]);
});

test("parseCron 校验字段数量和取值范围", () => {
  assert.throws(() => parseCron(""), /不能为空/);
  assert.throws(() => parseCron("* * * *"), /5 段/);
  assert.throws(() => parseCron("60 * * * *"), /分字段.*超出范围/);
  assert.throws(() => parseCron("* 24 * * *"), /时字段.*超出范围/);
  assert.throws(() => parseCron("* * 0 * *"), /日字段.*超出范围/);
  assert.throws(() => parseCron("* * * 13 *"), /月字段.*超出范围/);
  assert.throws(() => parseCron("* * * * 8"), /周字段.*超出范围/);
  assert.throws(() => parseCron("*/0 * * * *"), /步长必须大于 0/);
  assert.throws(() => parseCron("1,,2 * * * *"), /空项/);
  assert.throws(() => parseCron("1/2 * * * *"), /步长必须配合/);
  assert.throws(() => parseCron("5-1 * * * *"), /起点大于终点/);
  assert.throws(() => parseCron("a * * * *"), /不是数字/);
});

test("nextCronTime 在 UTC 下按分钟推进", () => {
  const next = nextCronTime("*/15 * * * *", "UTC", new Date("2026-01-01T00:07:30.000Z"));
  assert.equal(next.toISOString(), "2026-01-01T00:15:00.000Z");

  // 严格晚于 from：正好落在匹配分钟时取下一次。
  const after = nextCronTime("* * * * *", "UTC", new Date("2026-01-01T00:15:00.000Z"));
  assert.equal(after.toISOString(), "2026-01-01T00:16:00.000Z");
});

test("nextCronTime 可以跨月", () => {
  const next = nextCronTime("0 0 1 * *", "UTC", new Date("2026-01-15T12:00:00.000Z"));
  assert.equal(next.toISOString(), "2026-02-01T00:00:00.000Z");
});

test("nextCronTime 使用 IANA 时区解释本地时间", () => {
  // 2026-01-01T00:00Z 是上海 08:00，当天 09:30 对应 01:30Z。
  const morning = nextCronTime("30 9 * * *", "Asia/Shanghai", new Date("2026-01-01T00:00:00.000Z"));
  assert.equal(morning.toISOString(), "2026-01-01T01:30:00.000Z");

  // 上海已经过了 00:00，下一次本地午夜是 1 月 2 日 00:00（=1 月 1 日 16:00Z）。
  const midnight = nextCronTime("0 0 * * *", "Asia/Shanghai", new Date("2026-01-01T00:00:00.000Z"));
  assert.equal(midnight.toISOString(), "2026-01-01T16:00:00.000Z");
});

test("nextCronTime 跳过夏令时不存在的时间", () => {
  // 2026-03-08 美国东部进入夏令时，当天 02:30 不存在，应跳到 3 月 9 日 02:30 EDT。
  const next = nextCronTime("30 2 * * *", "America/New_York", new Date("2026-03-08T05:00:00.000Z"));
  assert.equal(next.toISOString(), "2026-03-09T06:30:00.000Z");
});

test("日和周同时受限时按「或」匹配", () => {
  // 2026-05-01 是周五；下一次周五 5/8 早于 5/13。
  const friday = nextCronTime("0 0 13 * 5", "UTC", new Date("2026-05-02T00:00:00.000Z"));
  assert.equal(friday.toISOString(), "2026-05-08T00:00:00.000Z");
  // 从 5/9 起，5/13（周三，命中日）早于下一个周五 5/15。
  const thirteenth = nextCronTime("0 0 13 * 5", "UTC", new Date("2026-05-09T00:00:00.000Z"));
  assert.equal(thirteenth.toISOString(), "2026-05-13T00:00:00.000Z");
});

test("周字段 7 表示周日", () => {
  const next = nextCronTime("0 0 * * 7", "UTC", new Date("2026-05-01T00:00:00.000Z"));
  assert.equal(next.toISOString(), "2026-05-03T00:00:00.000Z");
});

test("永不命中的表达式在 366 天内抛错", () => {
  assert.throws(
    () => nextCronTime("0 0 31 2 *", "UTC", new Date("2026-01-01T00:00:00.000Z")),
    /366 天/,
  );
});

test("无效时区会报错", () => {
  assert.throws(
    () => nextCronTime("0 0 * * *", "Mars/Olympus", new Date("2026-01-01T00:00:00.000Z")),
    /无效的时区/,
  );
});

test("formatToParts 返回 24 点时归一到次日零点", () => {
  // 某些环境即使 hourCycle=h23 也会把午夜返回成 24；应进位成次日 00:00。
  const parts: Intl.DateTimeFormatPart[] = [
    { type: "month", value: "01" },
    { type: "day", value: "01" },
    { type: "year", value: "2026" },
    { type: "hour", value: "24" },
    { type: "minute", value: "00" },
    { type: "second", value: "00" },
  ];
  const parsed = partsToZonedDate(parts);
  assert.equal(parsed.year, 2026);
  assert.equal(parsed.month, 1);
  assert.equal(parsed.day, 2);
  assert.equal(parsed.hour, 0);
  assert.equal(parsed.minute, 0);
  // 2026-01-02 是周五。
  assert.equal(parsed.weekday, 5);
});
