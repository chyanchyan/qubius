import assert from "node:assert/strict";
import test from "node:test";
import { nextCronPreview, parseCronPreview, resolvePreviewZone } from "./cron-preview";

test("cron 预览与后端使用同一套字段语法", () => {
  const parsed = parseCronPreview("*/15 9-10 * * 1-5");
  assert.deepEqual(parsed.minutes, [0, 15, 30, 45]);
  assert.deepEqual(parsed.hours, [9, 10]);
  assert.deepEqual(parsed.daysOfWeek, [1, 2, 3, 4, 5]);
  assert.throws(() => parseCronPreview("60 * * * *"), /分字段.*超出范围/);
  assert.throws(() => parseCronPreview("* * * *"), /5 段/);
});

test("cron 预览计算下一次运行时间", () => {
  const next = nextCronPreview("30 9 * * *", "Asia/Shanghai", new Date("2026-01-01T00:00:00.000Z"));
  assert.equal(next.toISOString(), "2026-01-01T01:30:00.000Z");
});

test("cron 预览对无效时区报错", () => {
  assert.throws(
    () => nextCronPreview("0 0 * * *", "Mars/Olympus", new Date("2026-01-01T00:00:00.000Z")),
    /无效的时区/,
  );
});

test("local 预览优先使用服务端时区，旧服务端才降级为浏览器时区", () => {
  assert.deepEqual(resolvePreviewZone("local", "Asia/Shanghai"), {
    zone: "Asia/Shanghai",
    usesServerTimeZone: true,
    degraded: false,
  });
  // 留空与 local 等价。
  assert.deepEqual(resolvePreviewZone("", "UTC"), {
    zone: "UTC",
    usesServerTimeZone: true,
    degraded: false,
  });
  // 旧服务端没有 timeZone：降级并让调用方标注「仅供参考」。
  assert.deepEqual(resolvePreviewZone("local", null), {
    zone: "local",
    usesServerTimeZone: false,
    degraded: true,
  });
  // 明确的 IANA 时区不依赖服务端字段。
  assert.deepEqual(resolvePreviewZone("Europe/London", "Asia/Shanghai"), {
    zone: "Europe/London",
    usesServerTimeZone: false,
    degraded: false,
  });
});
