import assert from "node:assert/strict";
import test from "node:test";
import {
  activeDiscussionModel,
  currentTurnModel,
  currentTurnUsage,
  formatPlanningElapsed,
  formatTurnUsageLabel,
} from "./turn-usage";
import type { DiscussionParticipant, TokenUsage, Transcript } from "./api";

function user(text: string): Transcript {
  return { id: `u-${text}`, role: "user", text };
}

function answer(text: string, usage?: TokenUsage): Transcript {
  return { id: `a-${text}`, role: "assistant", text, ...(usage ? { usage } : {}) };
}

function thinking(text: string, partial = false): Transcript {
  return { id: `t-${text}`, role: "assistant", kind: "thinking", text, partial };
}

function tool(text: string): Transcript {
  return { id: `tool-${text}`, role: "tool", toolName: "Bash", text };
}

const usage = (input: number, output: number, cacheRead = 0, cacheWrite = 0): TokenUsage => ({
  input,
  output,
  cacheRead,
  cacheWrite,
});

test("currentTurnUsage：没有消息或只有用户消息时为 undefined", () => {
  assert.equal(currentTurnUsage([]), undefined);
  assert.equal(currentTurnUsage([user("试试")]), undefined);
});

test("currentTurnUsage：只统计最后一条用户消息之后的用量", () => {
  const messages = [
    user("旧问题"),
    answer("旧回答", usage(100, 10)),
    user("新问题"),
    answer("新回答", usage(200, 20, 30, 40)),
  ];
  assert.deepEqual(currentTurnUsage(messages), usage(200, 20, 30, 40));
});

test("currentTurnUsage：多轮调用累加真实用量", () => {
  const messages = [
    user("查一下"),
    answer("先看结构", usage(1000, 50)),
    tool("{\"command\":\"ls\"}"),
    answer("结论", usage(3000, 80, 500)),
  ];
  assert.deepEqual(currentTurnUsage(messages), usage(4000, 130, 500));
});

test("currentTurnUsage：流式思考、工具输入和正文按估算计入输出", () => {
  const messages = [
    user("继续"),
    thinking("先想想", true),
    tool("{\"command\":\"pwd\"}"),
    answer("正在写", undefined),
  ];
  const result = currentTurnUsage(messages);
  assert.ok(result);
  assert.equal(result.input, 0);
  assert.equal(result.output, 3 + 4 + 3); // 「先想想」+ 工具输入 + 「正在写」
});

test("currentTurnUsage：真实 usage 接管同段的估算，不重复计数", () => {
  const messages = [
    user("继续"),
    thinking("先想想"),
    answer("回答", usage(1500, 120)),
  ];
  assert.deepEqual(currentTurnUsage(messages), usage(1500, 120));
});

test("currentTurnUsage：没有用户消息时从第一条开始算", () => {
  assert.deepEqual(currentTurnUsage([answer("自动回复", usage(10, 2))]), usage(10, 2));
});

test("formatTurnUsageLabel：没有真实输入时只显示输出", () => {
  assert.equal(formatTurnUsageLabel(usage(0, 320)), "↓320");
});

test("formatTurnUsageLabel：有真实输入时显示 ↑输入 ↓输出", () => {
  assert.equal(formatTurnUsageLabel(usage(13586, 191, 2000)), "↑15.6k ↓191");
});

test("currentTurnModel：取本轮最后一条带 model 的 assistant 条目", () => {
  const messages = [
    user("查一下"),
    { id: "a1", role: "assistant", text: "先看结构", model: "claude-sonnet-5-5" } as Transcript,
    tool("{\"command\":\"ls\"}"),
    { id: "a2", role: "assistant", text: "正在写", model: "claude-opus-5-5" } as Transcript,
  ];
  assert.equal(currentTurnModel(messages), "claude-opus-5-5");
});

test("currentTurnModel：不拿上一轮的模型", () => {
  const messages = [
    user("旧问题"),
    { id: "a1", role: "assistant", text: "旧回答", model: "claude-sonnet-5-5" } as Transcript,
    user("新问题"),
    { id: "t1", role: "assistant", kind: "thinking", text: "先想想", partial: true } as Transcript,
  ];
  assert.equal(currentTurnModel(messages), undefined);
});

test("currentTurnModel：没有带 model 的条目时返回 undefined", () => {
  assert.equal(currentTurnModel([]), undefined);
  assert.equal(currentTurnModel([user("继续"), thinking("先想想")]), undefined);
});

test("currentTurnModel：跳过主模型计划，返回实际执行模型的条目", () => {
  const messages = [
    user("改一下"),
    { id: "p1", role: "assistant", kind: "plan", text: "计划", model: "gemini-4-neon" } as Transcript,
    { id: "a1", role: "assistant", text: "开始执行", model: "deepseek-flash" } as Transcript,
  ];
  assert.equal(currentTurnModel(messages), "deepseek-flash");
  // 只有计划、执行模型还没输出时，不要误报主模型。
  const planningOnly = [
    user("改一下"),
    { id: "p1", role: "assistant", kind: "plan", text: "计划", model: "gemini-4-neon" } as Transcript,
  ];
  assert.equal(currentTurnModel(planningOnly), undefined);
});

test("formatPlanningElapsed：60 秒内显示秒，之后显示分秒，非法时间返回 undefined", () => {
  const start = "2026-01-02T12:00:00.000Z";
  const at = (ms: number) => Date.parse(start) + ms;
  assert.equal(formatPlanningElapsed(start, at(0)), "0s");
  assert.equal(formatPlanningElapsed(start, at(12_000)), "12s");
  assert.equal(formatPlanningElapsed(start, at(60_000)), "1m 00s");
  assert.equal(formatPlanningElapsed(start, at(126_000)), "2m 06s");
  assert.equal(formatPlanningElapsed("garbage", at(0)), undefined);
});

test("activeDiscussionModel：讨论运行中显示当前发言者的模型", () => {
  const participants: DiscussionParticipant[] = [
    { name: "gemini-4-neon", providerId: "p1", providerName: "gemini", model: "gemini-4-neon", effort: "high" },
    { name: "deepseek-flash", providerId: "p2", providerName: "DS", model: "deepseek-flash", effort: "high" },
  ];
  assert.equal(
    activeDiscussionModel({ phase: "running", participants, activeIndex: 0 }),
    "gemini-4-neon",
  );
  assert.equal(
    activeDiscussionModel({ phase: "running", participants, activeIndex: 1 }),
    "deepseek-flash",
  );
  // 还没轮到任何参与者、讨论已结束或没有讨论时都返回 undefined，由调用方回退。
  assert.equal(activeDiscussionModel({ phase: "running", participants }), undefined);
  assert.equal(activeDiscussionModel({ phase: "completed", participants, activeIndex: 0 }), undefined);
  assert.equal(activeDiscussionModel(undefined), undefined);
});
