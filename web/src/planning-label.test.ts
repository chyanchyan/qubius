import assert from "node:assert/strict";
import test from "node:test";
import type { PlannerState } from "./api";
import { planningLabel, planningTitle } from "./components/Thread";

function planning(overrides: Partial<PlannerState> = {}): PlannerState {
  return {
    startedAt: "2026-01-01T00:00:00.000Z",
    providerId: "provider",
    providerName: "主模型接口",
    model: "main-model",
    ...overrides,
  };
}

test("planningLabel：没有 stage 时回落「主模型规划中」", () => {
  assert.equal(planningLabel(planning()), "主模型规划中");
  assert.equal(planningLabel(planning(), "12s"), "主模型规划中 · 12s");
});

test("planningLabel：decompose 显示拆解并拼接等待时长", () => {
  assert.equal(planningLabel(planning({ stage: "decompose" })), "主模型拆解中");
  assert.equal(planningLabel(planning({ stage: "decompose" }), "5s"), "主模型拆解中 · 5s");
});

test("planningLabel：plan 显示制定计划并拼接等待时长", () => {
  assert.equal(planningLabel(planning({ stage: "plan" })), "主模型制定计划中");
  assert.equal(planningLabel(planning({ stage: "plan" }), "5s"), "主模型制定计划中 · 5s");
});

test("planningLabel：review_unit 显示单元号，round=1 不显示轮次", () => {
  assert.equal(
    planningLabel(planning({ stage: "review_unit", unitIndex: 2, round: 1 })),
    "主模型评审中 · 单元 2",
  );
  assert.equal(
    planningLabel(planning({ stage: "review_unit", unitIndex: 2, unitTitle: "登录接口" })),
    "主模型评审中 · 单元 2",
  );
});

test("planningLabel：review_unit 在 round>1 时显示轮次和时长", () => {
  assert.equal(
    planningLabel(planning({ stage: "review_unit", unitIndex: 3, round: 2 }), "9s"),
    "主模型评审中 · 单元 3 · 第 2 轮 · 9s",
  );
});

test("planningLabel：review_unit 缺少 unitIndex 时只显示评审中", () => {
  assert.equal(
    planningLabel(planning({ stage: "review_unit", round: 2 })),
    "主模型评审中 · 第 2 轮",
  );
});

test("planningLabel：review_integration 显示集成评审和轮次", () => {
  assert.equal(
    planningLabel(planning({ stage: "review_integration", round: 1 })),
    "主模型集成评审中",
  );
  assert.equal(
    planningLabel(planning({ stage: "review_integration", round: 3 }), "20s"),
    "主模型集成评审中 · 第 3 轮 · 20s",
  );
});

test("planningLabel：普通对话的动作评审显示主模型评审中", () => {
  assert.equal(planningLabel(planning({ stage: "review" })), "主模型评审中");
  assert.equal(planningLabel(planning({ stage: "review" }), "7s"), "主模型评审中 · 7s");
  assert.equal(
    planningTitle(planning({ stage: "review" })),
    "主模型 主模型接口 / main-model 正在评审，完成后交给执行模型",
  );
});

test("planningTitle：动作与可见文案一致，并带上主模型信息", () => {
  const base = "主模型 主模型接口 / main-model 正在";
  assert.equal(planningTitle(planning()), `${base}规划，完成后交给执行模型`);
  assert.equal(planningTitle(planning({ stage: "decompose" })), `${base}拆解，完成后交给执行模型`);
  assert.equal(planningTitle(planning({ stage: "plan" })), `${base}制定计划，完成后交给执行模型`);
  assert.equal(
    planningTitle(planning({ stage: "review_unit", unitIndex: 2, round: 2 })),
    `${base}评审，完成后交给执行模型`,
  );
  assert.equal(
    planningTitle(planning({ stage: "review_integration", round: 3 })),
    `${base}评审，完成后交给执行模型`,
  );
});
