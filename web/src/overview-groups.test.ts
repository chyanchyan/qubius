import assert from "node:assert/strict";
import test from "node:test";
import type { Session } from "./api";
import {
  buildOverviewGroups,
  OVERVIEW_GROUP_OPTIONS,
  parseOverviewGroupBy,
} from "./overview-groups";

function session(id: string, extra: Partial<Session> = {}): Session {
  return {
    id,
    projectId: "p1",
    title: id,
    summary: "",
    providerId: "x",
    providerName: "X",
    model: "m",
    effort: "high",
    phase: "completed",
    git: true,
    cwd: "/tmp",
    isolated: false,
    subagentDone: 0,
    subagentTotal: 0,
    subagents: [],
    pending: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...extra,
  };
}

test("parseOverviewGroupBy 只认 project / time，其余回到 status", () => {
  assert.equal(parseOverviewGroupBy("project"), "project");
  assert.equal(parseOverviewGroupBy("time"), "time");
  for (const raw of ["status", "", "Project", "TIME", " project", "{}", null]) {
    assert.equal(parseOverviewGroupBy(raw), "status");
  }
});

test("分组选项提供按状态、按项目、按时间三档", () => {
  assert.deepEqual(OVERVIEW_GROUP_OPTIONS.map((option) => option.value), ["status", "project", "time"]);
});

test("按状态分组沿用四组顺序，丢弃空组并保留组内顺序", () => {
  const list = [
    session("done", { phase: "completed" }),
    session("run", { phase: "running" }),
    session("wait", { phase: "needs_input" }),
    session("bad", { phase: "failed" }),
    session("queue", { phase: "queued" }),
  ];
  const groups = buildOverviewGroups(list, "status");
  assert.deepEqual(groups.map((group) => group.title), [
    "待配置 / 等待确认",
    "进行中 / 排队",
    "失败 / 已停止",
    "最近完成",
  ]);
  assert.deepEqual(groups[0]?.items.map((item) => item.id), ["wait"]);
  assert.deepEqual(groups[1]?.items.map((item) => item.id), ["run", "queue"]);
  assert.deepEqual(groups[2]?.items.map((item) => item.id), ["bad"]);
  assert.deepEqual(groups[3]?.items.map((item) => item.id), ["done"]);
  assert.deepEqual(buildOverviewGroups([], "status"), []);
});

test("按项目分组按项目列表排序，未知项目排在后面并按名称排序", () => {
  const list = [
    session("a", { projectId: "p2" }),
    session("b", { projectId: "unknown-b" }),
    session("c", { projectId: "p1" }),
    session("d", { projectId: "p2" }),
    session("e", { projectId: "unknown-a" }),
  ];
  const names = new Map([["p1", "甲"], ["p2", "乙"]]);
  const groups = buildOverviewGroups(list, "project", {
    projectNames: names,
    projectOrder: ["p1", "p2", "unused"],
  });
  assert.deepEqual(groups.map((group) => group.title), ["甲", "乙", "unknown-a", "unknown-b"]);
  assert.deepEqual(groups[0]?.items.map((item) => item.id), ["c"]);
  assert.deepEqual(groups[1]?.items.map((item) => item.id), ["a", "d"]);
  assert.equal(groups[0]?.key, "project:p1");
});

test("按时间分组：今天、近 7 天、近 30 天、更早，缺失时间归入更早", () => {
  const now = new Date(2026, 5, 15, 12, 0, 0).getTime();
  const at = (daysAgo: number) => new Date(2026, 5, 15 - daysAgo, 10, 0, 0).toISOString();
  const list = [
    session("today", { lastUserMessageAt: at(0) }),
    session("yesterday", { lastUserMessageAt: at(1) }),
    session("week", { lastUserMessageAt: at(10) }),
    session("month", { lastUserMessageAt: at(20) }),
    session("older", { lastUserMessageAt: at(40) }),
    session("invalid", { lastUserMessageAt: "not-a-date", createdAt: "also-bad" }),
  ];
  const groups = buildOverviewGroups(list, "time", { now });
  assert.deepEqual(groups.map((group) => group.title), ["今天", "近 7 天", "近 30 天", "更早"]);
  assert.deepEqual(groups[0]?.items.map((item) => item.id), ["today"]);
  assert.deepEqual(groups[1]?.items.map((item) => item.id), ["yesterday"]);
  assert.deepEqual(groups[2]?.items.map((item) => item.id), ["week", "month"]);
  assert.deepEqual(groups[3]?.items.map((item) => item.id), ["older", "invalid"]);
});
