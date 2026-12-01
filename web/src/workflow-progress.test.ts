import assert from "node:assert/strict";
import test from "node:test";
import type { Executor, PlannerState, Session, Subagent, Transcript } from "./api";
import {
  deriveWorkflow,
  formatElapsed,
  parseAgentTag,
  prlTrackCells,
  stripAgentTag,
  unitStages,
} from "./workflow-progress";

const STARTED = "2026-01-01T00:00:00.000Z";

function agent(partial: Partial<Subagent> & Pick<Subagent, "taskId" | "description" | "status">): Subagent {
  return { ...partial };
}

function session(overrides: Partial<Session>): Session {
  return {
    id: "s1",
    projectId: "p1",
    title: "测试对话",
    providerId: "provider",
    providerName: "接口",
    model: "model",
    effort: "high",
    phase: "running",
    summary: "",
    git: false,
    cwd: "/tmp",
    isolated: false,
    subagentDone: 0,
    subagentTotal: 0,
    subagents: [],
    pending: null,
    createdAt: STARTED,
    updatedAt: STARTED,
    ...overrides,
  };
}

function scoped(description: string, status: Subagent["status"], extra: Partial<Subagent> = {}): Subagent {
  return agent({ taskId: description + status, description, status, workflowAt: STARTED, ...extra });
}

const EXECUTOR: Executor = { providerId: "exec", providerName: "执行接口", model: "exec-model" };

/** 构造一条 prl 主模型协作的评审消息；没有 unit 时表示集成评审。 */
function reviewMessage(
  unit: { index: number; title: string } | undefined,
  verdict: "pass" | "changes" | "unknown",
  round = 1,
  at = "2026-01-01T00:00:10.000Z",
): Transcript {
  return {
    id: `review-${unit?.index ?? "integration"}-${round}-${verdict}`,
    role: "assistant",
    text: verdict === "pass" ? "结论：PASS" : "结论：CHANGES_REQUESTED",
    at,
    kind: "review",
    review: {
      phase: "after",
      ...(unit ? { unit } : { integration: true }),
      round,
      verdict,
    },
  };
}

/** 构造服务端在 consult_primary 期间下发的 planning 状态。 */
function planning(partial: Partial<PlannerState> & Pick<PlannerState, "stage">): PlannerState {
  return {
    startedAt: STARTED,
    providerId: "primary",
    providerName: "主模型",
    model: "primary-model",
    ...partial,
  };
}

test("parseAgentTag：解析开发/评审/集成标签，拒绝非法序号", () => {
  assert.deepEqual(parseAgentTag("[wf:prl:1/4:dev] 登录接口"), {
    skill: "prl", unit: 1, total: 4, role: "dev", title: "登录接口",
  });
  assert.deepEqual(parseAgentTag("[wf:ser:2/6:review] 会话存储"), {
    skill: "ser", unit: 2, total: 6, role: "review", title: "会话存储",
  });
  assert.deepEqual(parseAgentTag("[wf:plan:1/1:dev] 开发计划"), {
    skill: "plan", unit: 1, total: 1, role: "dev", title: "开发计划",
  });
  assert.deepEqual(parseAgentTag("[wf:prl:final:review] 集成 diff"), {
    skill: "prl", unit: "final", total: 0, role: "review", title: "集成 diff",
  });
  assert.equal(parseAgentTag("[wf:prl:5/4:dev] 越界"), null);
  assert.equal(parseAgentTag("[wf:prl:1/4:qa] 未知角色"), null);
  assert.equal(parseAgentTag("登录接口"), null);
});

test("stripAgentTag：去掉合法标签，非法/无标签原样保留", () => {
  assert.equal(stripAgentTag("[wf:prl:1/4:dev] 登录接口"), "登录接口");
  assert.equal(stripAgentTag("[wf:prl:1/4:dev]"), "子任务");
  assert.equal(stripAgentTag("[wf:prl:final:review]"), "集成评审");
  assert.equal(stripAgentTag("[wf:prl:5/4:dev] 越界"), "[wf:prl:5/4:dev] 越界");
  assert.equal(stripAgentTag("普通子任务"), "普通子任务");
});

test("formatElapsed：分秒与小时", () => {
  assert.equal(formatElapsed(0), "00:00");
  assert.equal(formatElapsed(65_000), "01:05");
  assert.equal(formatElapsed(3_665_000), "1:01:05");
});

test("deriveWorkflow：没有工作流时返回 null", () => {
  assert.equal(deriveWorkflow(session({}), 0), null);
});

test("deriveWorkflow：讨论和并行讨论走自己的面板，不返回轨道", () => {
  assert.equal(deriveWorkflow(session({
    workflow: { skill: "discuss", startedAt: STARTED },
  }), 0), null);
  assert.equal(deriveWorkflow(session({
    workflow: { skill: "dis-prl", startedAt: STARTED },
  }), 0), null);
  // prl-role 有自己的角色团队面板，也不显示 prl/ser 轨道。
  assert.equal(deriveWorkflow(session({
    workflow: { skill: "prl-role", startedAt: STARTED },
  }), 0), null);
});

test("deriveWorkflow：只统计当前 workflowAt 的子任务", () => {
  const view = deriveWorkflow(session({
    workflow: { skill: "prl", startedAt: STARTED },
    subagents: [
      scoped("[wf:prl:1/2:dev] 旧任务", "completed", { workflowAt: "2025-12-31T00:00:00.000Z" }),
      agent({ taskId: "old", description: "[wf:prl:1/2:dev] 无标记", status: "completed" }),
      scoped("[wf:prl:1/2:dev] 登录接口", "running"),
    ],
  }), Date.parse(STARTED) + 5000);
  assert.ok(view);
  // prl 只展示实际出现的单元，不再按标签总数补齐占位行。
  assert.equal(view.unitTotal, 1);
  assert.equal(view.units.length, 1);
  assert.equal(view.units[0]?.title, "登录接口");
  assert.equal(view.stage, "并行开发");
  assert.equal(view.current, "子任务1 开发中");
  assert.equal(view.percent, 0);
  assert.equal(view.stageIndex, 1);
});

test("deriveWorkflow：prl 标签总数偏大时不多出没有工作的单元", () => {
  const view = deriveWorkflow(session({
    workflow: { skill: "prl", startedAt: STARTED },
    subagents: [
      scoped("[wf:prl:1/4:dev] 登录接口", "running", { taskId: "d1" }),
      scoped("[wf:prl:2/4:dev] 会话存储", "running", { taskId: "d2" }),
    ],
  }), Date.parse(STARTED));
  assert.ok(view);
  assert.equal(view.unitTotal, 2);
  assert.equal(view.units.length, 2);
  assert.equal(view.units[1]?.title, "会话存储");
  assert.equal(view.stepsTotal, 4);
});

test("deriveWorkflow：ser 串行队列保留还没轮到的占位单元", () => {
  const view = deriveWorkflow(session({
    workflow: { skill: "ser", startedAt: STARTED },
    subagents: [
      scoped("[wf:ser:1/3:dev] 登录接口", "running", { taskId: "d1" }),
    ],
  }), Date.parse(STARTED));
  assert.ok(view);
  assert.equal(view.unitTotal, 3);
  assert.equal(view.units.length, 3);
  assert.equal(view.units[2]?.state, "pending");
  // 没有执行模型：ser 不走主模型 consult 协作。
  assert.equal(view.consult, false);
});

test("deriveWorkflow：评审完成后开发又跑起来是修复轮", () => {
  const view = deriveWorkflow(session({
    workflow: { skill: "prl", startedAt: STARTED },
    subagents: [
      scoped("[wf:prl:1/2:dev] 登录接口", "running", { taskId: "dev-1", runs: 2, lastToolName: "Edit" }),
      scoped("[wf:prl:1/2:review] 登录接口", "completed", { taskId: "review-1" }),
      scoped("[wf:prl:2/2:dev] 会话存储", "completed", { taskId: "dev-2" }),
    ],
  }), Date.parse(STARTED));
  assert.ok(view);
  const first = view.units[0];
  assert.equal(first?.state, "fixing");
  assert.equal(first?.runs, 2);
  assert.equal(view.stage, "修复复审 · 第 2 轮");
  assert.equal(view.current, "子任务1 修复中 · Edit · 第 2 轮");
  assert.equal(view.stepsDone, 2); // 子任务1 评审完成 + 子任务2 开发完成
  assert.equal(view.stepsTotal, 4);
  assert.equal(view.percent, 50);
  assert.equal(view.stageIndex, 3);
});

test("deriveWorkflow：等待确认显示工具名", () => {
  const view = deriveWorkflow(session({
    phase: "needs_input",
    pending: { requestId: "r1", kind: "permission", toolName: "Bash", inputPreview: "rm -rf /" },
    workflow: { skill: "ser", startedAt: STARTED },
  }), Date.parse(STARTED));
  assert.ok(view);
  assert.equal(view.state, "wait");
  assert.equal(view.active, true);
  assert.equal(view.stage, "等待确认");
  assert.equal(view.detail, "Bash");
});

test("deriveWorkflow：完成后 100%，用时按 endedAt 冻结", () => {
  const view = deriveWorkflow(session({
    phase: "completed",
    workflow: { skill: "ser", startedAt: STARTED, endedAt: "2026-01-01T00:01:05.000Z" },
    subagents: [
      scoped("[wf:ser:1/1:dev] 登录接口", "completed", { taskId: "d1" }),
      scoped("[wf:ser:1/1:review] 登录接口", "completed", { taskId: "r1" }),
    ],
  }), Date.parse("2026-02-01T00:00:00.000Z"));
  assert.ok(view);
  assert.equal(view.state, "done");
  assert.equal(view.percent, 100);
  assert.equal(view.doneUnits, 1);
  assert.equal(view.elapsedMs, 65_000);
  assert.equal(view.stage, "完成");
});

test("deriveWorkflow：子任务失败时保留 running 状态但标记失败", () => {
  const view = deriveWorkflow(session({
    workflow: { skill: "prl", startedAt: STARTED },
    subagents: [
      scoped("[wf:prl:1/2:dev] 登录接口", "failed", { taskId: "d1" }),
      scoped("[wf:prl:2/2:dev] 会话存储", "running", { taskId: "d2" }),
    ],
  }), Date.parse(STARTED));
  assert.ok(view);
  assert.equal(view.state, "running");
  assert.equal(view.hasFailures, true);
  assert.equal(view.failedUnits, 1);
  assert.equal(view.detail, "0/2 单元 · 1 个失败");
});

test("deriveWorkflow：没有标签时退化为每个子任务一个单元", () => {
  const view = deriveWorkflow(session({
    workflow: { skill: "prl", startedAt: STARTED },
    subagents: [
      scoped("查看项目结构", "completed", { taskId: "a1" }),
      scoped("实现接口", "running", { taskId: "a2" }),
    ],
  }), Date.parse(STARTED));
  assert.ok(view);
  assert.equal(view.units.length, 2);
  assert.equal(view.units[0]?.agent?.role, "agent");
  assert.equal(view.unitTotal, 2);
  assert.equal(view.stepsTotal, 2);
  assert.equal(view.stepsDone, 1);
  assert.equal(view.percent, 50);
  assert.equal(view.current, "实现接口 · 进行中");
});

test("deriveWorkflow：有标签时无标签子任务放进 extras，不参与进度", () => {
  const view = deriveWorkflow(session({
    workflow: { skill: "prl", startedAt: STARTED },
    subagents: [
      scoped("[wf:prl:1/1:dev] 登录接口", "completed", { taskId: "d1" }),
      scoped("顺带查一下日志", "running", { taskId: "x1" }),
    ],
  }), Date.parse(STARTED));
  assert.ok(view);
  assert.equal(view.unitTotal, 1);
  assert.equal(view.stepsTotal, 2);
  assert.equal(view.stepsDone, 1);
  assert.equal(view.extras.length, 1);
  assert.equal(view.extras[0]?.title, "顺带查一下日志");
});

test("deriveWorkflow：plan 模式的阶段文案", () => {
  const base = {
    workflow: { skill: "plan" as const, startedAt: STARTED },
  };
  const drafting = deriveWorkflow(session({
    ...base,
    subagents: [scoped("[wf:plan:1/1:dev] 开发计划", "running", { lastToolName: "Read" })],
  }), Date.parse(STARTED));
  assert.ok(drafting);
  assert.equal(drafting.stage, "制定计划");
  assert.equal(drafting.current, "计划 制定中 · Read");

  const reviewing = deriveWorkflow(session({
    ...base,
    subagents: [
      scoped("[wf:plan:1/1:dev] 开发计划", "completed", { taskId: "d1" }),
      scoped("[wf:plan:1/1:review] 开发计划", "running", { taskId: "r1" }),
    ],
  }), Date.parse(STARTED));
  assert.ok(reviewing);
  assert.equal(reviewing.stage, "评审计划");
  assert.equal(reviewing.current, "计划 评审中");

  const revising = deriveWorkflow(session({
    ...base,
    subagents: [
      scoped("[wf:plan:1/1:dev] 开发计划", "running", { taskId: "d1", runs: 2 }),
      scoped("[wf:plan:1/1:review] 开发计划", "completed", { taskId: "r1" }),
    ],
  }), Date.parse(STARTED));
  assert.ok(revising);
  assert.equal(revising.stage, "修改计划 · 第 2 轮");
  assert.equal(revising.current, "计划 修改中 · 第 2 轮");

  const done = deriveWorkflow(session({
    ...base,
    phase: "completed",
    workflow: { skill: "plan", startedAt: STARTED, endedAt: STARTED },
    subagents: [
      scoped("[wf:plan:1/1:dev] 开发计划", "completed", { taskId: "d1" }),
      scoped("[wf:plan:1/1:review] 开发计划", "completed", { taskId: "r1" }),
    ],
  }), Date.parse(STARTED));
  assert.ok(done);
  assert.equal(done.stage, "计划完成");
  assert.equal(done.percent, 100);
});

test("deriveWorkflow：plan 协作轮「计划」步由计划消息/评审子 agent 推导", () => {
  const planMessage = (
    text = "开发计划正文",
    at = "2026-01-01T00:00:05.000Z",
  ): Transcript => ({ id: `plan-${at}`, role: "assistant", text, at, kind: "plan" });
  const base = { workflow: { skill: "plan" as const, startedAt: STARTED } };

  // 首稿制定中：还没有计划消息和评审子 agent。
  const drafting = deriveWorkflow(session({
    ...base,
    messages: [],
    plannings: [planning({ stage: "plan" })],
  }), Date.parse(STARTED));
  assert.ok(drafting);
  assert.equal(drafting.stage, "主模型制定计划中");
  assert.equal(drafting.stageIndex, 1);
  assert.equal(drafting.planStep, "running");
  assert.equal(drafting.stepsDone, 0);

  // 主模型已出计划、评审子 agent 在跑：「计划」步完成，不是 pending。
  const reviewing = deriveWorkflow(session({
    ...base,
    messages: [planMessage()],
    subagents: [scoped("[wf:plan:1/1:review] 开发计划", "running", { taskId: "r1" })],
  }), Date.parse(STARTED));
  assert.ok(reviewing);
  assert.equal(reviewing.planStep, "done");
  assert.equal(reviewing.stepsDone, 1);
  assert.equal(reviewing.stepsTotal, 2);
  assert.equal(reviewing.stage, "评审计划");
  assert.equal(reviewing.stageIndex, 2);

  // 评审退回后主模型修订：「修改」阶段，不能倒退到「制定」。
  const revising = deriveWorkflow(session({
    ...base,
    messages: [planMessage()],
    plannings: [planning({ stage: "plan" })],
    subagents: [scoped("[wf:plan:1/1:review] 开发计划", "completed", { taskId: "r1" })],
  }), Date.parse(STARTED));
  assert.ok(revising);
  assert.equal(revising.stage, "主模型修订计划中");
  assert.equal(revising.stageIndex, 3);
  assert.equal(revising.planStep, "running");
  // 已完成的步骤不因进入修订而回退。
  assert.equal(revising.stepsDone, 2);
  assert.equal(revising.stepsTotal, 2);

  // 评审通过、计划完成后两步都算完成。
  const done = deriveWorkflow(session({
    ...base,
    phase: "completed",
    workflow: { skill: "plan", startedAt: STARTED, endedAt: STARTED },
    messages: [planMessage()],
    subagents: [scoped("[wf:plan:1/1:review] 开发计划", "completed", { taskId: "r1" })],
  }), Date.parse(STARTED));
  assert.ok(done);
  assert.equal(done.stepsDone, 2);
  assert.equal(done.stepsTotal, 2);
  assert.equal(done.planStep, "done");

  // 主模型计划失败提示不让「计划」步提前变成完成。
  const failed = deriveWorkflow(session({
    ...base,
    messages: [planMessage("（主模型计划失败：超时）\n\n执行模型将退回原 plan 流程。")],
  }), Date.parse(STARTED));
  assert.ok(failed);
  assert.equal(failed.planStep, "pending");
});

test("deriveWorkflow：cursor 执行模型没有 consult_primary，不按 consult 轮展示", () => {
  const input = session({
    executor: EXECUTOR,
    workflow: { skill: "ser", startedAt: STARTED },
    subagents: [scoped("[wf:ser:1/1:dev] 单元", "completed", { taskId: "d1" })],
  });
  // 支持 consult 的执行模型：dev 刚完成、还没起 review 子 agent 的间隙按
  // planning 缺失时的旧判据显示「评审单元」。
  const capable = deriveWorkflow(input, Date.parse(STARTED), { consultCapable: true });
  assert.ok(capable);
  assert.equal(capable.consult, true);
  assert.equal(capable.stage, "评审单元");
  // 缺省按支持处理，兼容旧调用方。
  assert.equal(deriveWorkflow(input, Date.parse(STARTED))?.consult, true);

  // cursor 执行模型会退回原 skill 流程：不能切 consult 布局，也不能伪装成评审中。
  const cursor = deriveWorkflow(input, Date.parse(STARTED), { consultCapable: false });
  assert.ok(cursor);
  assert.equal(cursor.consult, false);
  assert.notEqual(cursor.stage, "评审单元");
  assert.equal(cursor.stage, "串行推进");
});

test("parseAgentTag：拒绝异常大的单元总数，避免生成过多占位单元", () => {
  assert.equal(parseAgentTag("[wf:prl:1/999:dev] 登录接口"), null);
});

test("deriveWorkflow：全部单元完成、主会话仍在验证时进入集成阶段", () => {
  const agents: Subagent[] = [];
  for (const unit of [1, 2]) {
    agents.push(scoped(`[wf:prl:${unit}/2:dev] 单元${unit}`, "completed", { taskId: `d${unit}` }));
    agents.push(scoped(`[wf:prl:${unit}/2:review] 单元${unit}`, "completed", { taskId: `r${unit}` }));
  }
  const view = deriveWorkflow(session({
    workflow: { skill: "prl", startedAt: STARTED },
    subagents: agents,
  }), Date.parse(STARTED));
  assert.ok(view);
  assert.equal(view.stage, "集成验证中");
  assert.equal(view.stageIndex, 4);
  assert.equal(view.doneUnits, 2);
});

test("deriveWorkflow：prl 主模型协作两个单元全部 PASS 后推进完成", () => {
  const base: Partial<Session> = {
    executor: EXECUTOR,
    workflow: { skill: "prl", startedAt: STARTED },
    subagents: [
      scoped("[wf:prl:1/2:dev] 单元1", "completed", { taskId: "d1" }),
      scoped("[wf:prl:2/2:dev] 单元2", "completed", { taskId: "d2" }),
    ],
    messages: [
      reviewMessage({ index: 1, title: "单元1" }, "pass"),
      reviewMessage({ index: 2, title: "单元2" }, "pass"),
    ],
  };
  const view = deriveWorkflow(session(base), Date.parse(STARTED));
  assert.ok(view);
  assert.equal(view.doneUnits, 2);
  assert.equal(view.stepsDone, 4);
  assert.equal(view.stepsTotal, 4);
  assert.equal(view.stage, "集成验证中");
  assert.equal(view.percent, 99);
  assert.equal(view.stageIndex, 4);
  assert.equal(view.units[0]?.reviewRuns, 1);
  assert.deepEqual(unitStages(view.units[0]!, "prl"), [
    { label: "开发", state: "done" },
    { label: "第1轮评审", state: "done" },
    { label: "通过", state: "done" },
  ]);
  const runningCells = prlTrackCells(view);
  assert.equal(runningCells[1], "done");
  assert.equal(runningCells[2], "done");
  assert.equal(runningCells[runningCells.length - 1], "active");

  const completed = deriveWorkflow(session({
    ...base,
    phase: "completed",
    workflow: { skill: "prl", startedAt: STARTED, endedAt: STARTED },
  }), Date.parse(STARTED));
  assert.ok(completed);
  assert.equal(completed.percent, 100);
  assert.equal(completed.state, "done");
  assert.equal(completed.doneUnits, 2);
  const doneCells = prlTrackCells(completed);
  assert.deepEqual(doneCells, ["done", "done", "done", "done"]);
});

test("deriveWorkflow：prl 主模型协作一个 PASS 一个 CHANGES", () => {
  const view = deriveWorkflow(session({
    executor: EXECUTOR,
    workflow: { skill: "prl", startedAt: STARTED },
    subagents: [
      scoped("[wf:prl:1/2:dev] 单元1", "completed", { taskId: "d1" }),
      scoped("[wf:prl:2/2:dev] 单元2", "completed", { taskId: "d2" }),
    ],
    messages: [
      reviewMessage({ index: 1, title: "单元1" }, "pass"),
      reviewMessage({ index: 2, title: "单元2" }, "changes"),
    ],
  }), Date.parse(STARTED));
  assert.ok(view);
  assert.equal(view.doneUnits, 1);
  assert.equal(view.stepsDone, 3);
  assert.notEqual(view.stage, "集成验证中");
  const cells = prlTrackCells(view);
  assert.equal(cells[1], "done");
  assert.equal(cells[2], "active");
});

test("deriveWorkflow：prl 主模型协作 dev 完成但尚无评审", () => {
  const view = deriveWorkflow(session({
    executor: EXECUTOR,
    workflow: { skill: "prl", startedAt: STARTED },
    subagents: [scoped("[wf:prl:1/2:dev] 单元1", "completed", { taskId: "d1" })],
  }), Date.parse(STARTED));
  assert.ok(view);
  assert.equal(view.units[0]?.state, "waiting-review");
  assert.equal(view.stage, "并行评审");
  assert.equal(view.doneUnits, 0);
});

test("deriveWorkflow：prl 主模型协作评审退回后进入修复轮", () => {
  const view = deriveWorkflow(session({
    executor: EXECUTOR,
    workflow: { skill: "prl", startedAt: STARTED },
    subagents: [scoped("[wf:prl:1/2:dev] 单元1", "running", { taskId: "d1", runs: 2 })],
    messages: [reviewMessage({ index: 1, title: "单元1" }, "changes", 1)],
  }), Date.parse(STARTED));
  assert.ok(view);
  assert.equal(view.units[0]?.state, "fixing");
  assert.equal(view.units[0]?.runs, 2);
  assert.match(view.stage, /修复复审/);

  // 续跑没有新的 run_id（runs 仍为 1）时，CHANGES 结论本身也要能识别修复轮。
  const continued = deriveWorkflow(session({
    executor: EXECUTOR,
    workflow: { skill: "prl", startedAt: STARTED },
    subagents: [scoped("[wf:prl:1/2:dev] 单元1", "running", { taskId: "d1" })],
    messages: [reviewMessage({ index: 1, title: "单元1" }, "changes", 1)],
  }), Date.parse(STARTED));
  assert.ok(continued);
  assert.equal(continued.units[0]?.state, "fixing");
});

test("deriveWorkflow：同一单元的评审按时间取最新一条，不依赖数组顺序", () => {
  const view = deriveWorkflow(session({
    executor: EXECUTOR,
    workflow: { skill: "prl", startedAt: STARTED },
    subagents: [scoped("[wf:prl:1/2:dev] 单元1", "completed", { taskId: "d1" })],
    messages: [
      // 新评审故意放在数组前面，验证按 at 比较而不是按数组顺序。
      reviewMessage({ index: 1, title: "单元1" }, "changes", 2, "2026-01-01T00:00:20.000Z"),
      reviewMessage({ index: 1, title: "单元1" }, "pass", 1, "2026-01-01T00:00:10.000Z"),
    ],
  }), Date.parse(STARTED));
  assert.ok(view);
  // 最新一条是 CHANGES：dev 还没重新跑起来，进入待修复。
  assert.equal(view.units[0]?.state, "fix-pending");
  assert.equal(view.units[0]?.reviewRuns, 2);
  assert.match(view.stage, /修复复审/);
  assert.equal(view.doneUnits, 0);
  assert.equal(view.stepsDone, 1);
});

test("deriveWorkflow：陈旧的 PASS 评审不推进单元完成", () => {
  const stale = deriveWorkflow(session({
    executor: EXECUTOR,
    workflow: { skill: "prl", startedAt: STARTED },
    subagents: [scoped("[wf:prl:1/2:dev] 单元1", "completed", {
      taskId: "d1",
      endedAt: "2026-01-01T00:00:30.000Z",
    })],
    messages: [reviewMessage({ index: 1, title: "单元1" }, "pass", 1, "2026-01-01T00:00:10.000Z")],
  }), Date.parse(STARTED));
  assert.ok(stale);
  assert.equal(stale.units[0]?.state, "waiting-review");
  assert.equal(stale.doneUnits, 0);
  assert.equal(stale.stepsDone, 1);

  // endedAt 存在但无法解析时按不新鲜处理。
  const invalid = deriveWorkflow(session({
    executor: EXECUTOR,
    workflow: { skill: "prl", startedAt: STARTED },
    subagents: [scoped("[wf:prl:1/2:dev] 单元1", "completed", { taskId: "d1", endedAt: "not-a-date" })],
    messages: [reviewMessage({ index: 1, title: "单元1" }, "pass")],
  }), Date.parse(STARTED));
  assert.ok(invalid);
  assert.equal(invalid.units[0]?.state, "waiting-review");
  assert.equal(invalid.doneUnits, 0);
});

test("deriveWorkflow：本 workflow 开始前和仅集成的评审不影响数字单元", () => {
  const before = deriveWorkflow(session({
    executor: EXECUTOR,
    workflow: { skill: "prl", startedAt: STARTED },
    subagents: [scoped("[wf:prl:1/2:dev] 单元1", "completed", { taskId: "d1" })],
    messages: [
      reviewMessage({ index: 1, title: "单元1" }, "pass", 1, "2025-12-31T23:59:59.000Z"),
    ],
  }), Date.parse(STARTED));
  assert.ok(before);
  assert.equal(before.units[0]?.state, "waiting-review");
  assert.equal(before.doneUnits, 0);

  const integrationOnly = deriveWorkflow(session({
    executor: EXECUTOR,
    workflow: { skill: "prl", startedAt: STARTED },
    subagents: [scoped("[wf:prl:1/2:dev] 单元1", "completed", { taskId: "d1" })],
    messages: [reviewMessage(undefined, "pass")],
  }), Date.parse(STARTED));
  assert.ok(integrationOnly);
  assert.equal(integrationOnly.units[0]?.state, "waiting-review");
  assert.equal(integrationOnly.doneUnits, 0);
  // 集成评审现在单独补一条虚拟 final 行，计入 1 步；数字单元仍不受影响。
  const finalUnit = integrationOnly.units.find((unit) => unit.unit === "final");
  assert.equal(finalUnit?.integration, true);
  assert.equal(finalUnit?.state, "done");
  assert.equal(integrationOnly.stepsDone, 2);
  assert.equal(integrationOnly.stepsTotal, 3);
});

test("deriveWorkflow：本轮完成时评审消息缺失或被裁剪也全部收敛 done", () => {
  const base = {
    executor: EXECUTOR,
    phase: "completed" as const,
    workflow: { skill: "prl" as const, startedAt: STARTED, endedAt: STARTED },
    subagents: [
      scoped("[wf:prl:1/2:dev] 单元1", "completed", { taskId: "d1" }),
      scoped("[wf:prl:2/2:dev] 单元2", "completed", { taskId: "d2" }),
    ],
  };
  const partial = deriveWorkflow(session({
    ...base,
    messages: [reviewMessage({ index: 1, title: "单元1" }, "pass")],
  }), Date.parse(STARTED));
  assert.ok(partial);
  assert.equal(partial.doneUnits, 2);
  assert.equal(partial.stepsDone, 4);
  assert.equal(partial.percent, 100);
  assert.deepEqual(prlTrackCells(partial), ["done", "done", "done", "done"]);

  const none = deriveWorkflow(session(base), Date.parse(STARTED));
  assert.ok(none);
  assert.equal(none.doneUnits, 2);
  assert.equal(none.stepsDone, 4);
  assert.equal(none.percent, 100);
  assert.deepEqual(prlTrackCells(none), ["done", "done", "done", "done"]);
});

test("deriveWorkflow：workflow startedAt 非法时退化为不过滤评审", () => {
  const view = deriveWorkflow(session({
    executor: EXECUTOR,
    workflow: { skill: "prl", startedAt: "not-a-date" },
    subagents: [
      scoped("[wf:prl:1/2:dev] 单元1", "completed", { taskId: "d1", workflowAt: "not-a-date" }),
    ],
    messages: [reviewMessage({ index: 1, title: "单元1" }, "pass", 1, "2025-12-31T23:59:59.000Z")],
  }), Date.parse(STARTED));
  assert.ok(view);
  assert.equal(view.units[0]?.state, "done");
  assert.equal(view.doneUnits, 1);
  assert.equal(view.stepsDone, 2);
});

test("deriveWorkflow：跑完后关闭执行模型，已完成的协作轮次仍收敛 done", () => {
  const view = deriveWorkflow(session({
    phase: "completed",
    workflow: { skill: "prl", startedAt: STARTED, endedAt: STARTED },
    subagents: [
      scoped("[wf:prl:1/2:dev] 单元1", "completed", { taskId: "d1" }),
      scoped("[wf:prl:2/2:dev] 单元2", "completed", { taskId: "d2" }),
    ],
    messages: [
      reviewMessage({ index: 1, title: "单元1" }, "pass"),
      reviewMessage({ index: 2, title: "单元2" }, "pass"),
    ],
  }), Date.parse(STARTED));
  assert.ok(view);
  assert.equal(view.state, "done");
  assert.equal(view.doneUnits, 2);
  assert.equal(view.stepsDone, 4);
  assert.equal(view.stepsTotal, 4);
  assert.equal(view.percent, 100);
  assert.deepEqual(prlTrackCells(view), ["done", "done", "done", "done"]);
});

test("deriveWorkflow：上一轮 prl 的评审早于本轮 startedAt 时不误入协作模式", () => {
  const view = deriveWorkflow(session({
    workflow: { skill: "prl", startedAt: STARTED },
    subagents: [scoped("[wf:prl:1/2:dev] 单元1", "completed", { taskId: "d1" })],
    messages: [
      reviewMessage({ index: 1, title: "单元1" }, "pass", 1, "2025-12-31T23:59:59.000Z"),
    ],
  }), Date.parse(STARTED));
  assert.ok(view);
  assert.equal(view.units[0]?.state, "waiting-review");
  assert.equal(view.doneUnits, 0);
  assert.equal(view.stage, "并行推进");
});

test("deriveWorkflow：ser 搭配执行模型走 consult 协作，plan 仍走旧逻辑", () => {
  const ser = deriveWorkflow(session({
    executor: EXECUTOR,
    workflow: { skill: "ser", startedAt: STARTED },
    subagents: [scoped("[wf:ser:1/1:dev] 单元1", "completed", { taskId: "s1" })],
    messages: [reviewMessage({ index: 1, title: "单元1" }, "pass")],
  }), Date.parse(STARTED));
  assert.ok(ser);
  // ser 的单元评审也由 consult_primary 完成：带 verdict 的评审直接推进单元完成。
  assert.equal(ser.units[0]?.state, "done");
  assert.equal(ser.doneUnits, 1);
  assert.equal(ser.stepsDone, 2);

  const plan = deriveWorkflow(session({
    executor: EXECUTOR,
    workflow: { skill: "plan", startedAt: STARTED },
    subagents: [scoped("[wf:plan:1/1:dev] 计划", "completed", { taskId: "p1" })],
    messages: [reviewMessage({ index: 1, title: "计划" }, "pass")],
  }), Date.parse(STARTED));
  assert.ok(plan);
  // plan 的计划评审仍由执行模型启动 review 子 agent，没有 review 子任务就算待评审。
  assert.equal(plan.units[0]?.state, "waiting-review");
  assert.equal(plan.doneUnits, 0);
});

test("deriveWorkflow：ser consult 协作按 planning 进入单元评审，不卡在待评审", () => {
  const view = deriveWorkflow(session({
    executor: EXECUTOR,
    workflow: { skill: "ser", startedAt: STARTED },
    planning: planning({ stage: "review_unit", unitIndex: 1, round: 1 }),
    subagents: [scoped("[wf:ser:1/2:dev] 单元1", "completed", { taskId: "d1" })],
  }), Date.parse(STARTED));
  assert.ok(view);
  // 没有 review 子任务时，主模型正在评审也要以 planning 为准。
  assert.equal(view.consult, true);
  assert.equal(view.units[0]?.state, "review-running");
  assert.equal(view.units[1]?.state, "pending");
  assert.equal(view.stage, "评审单元");
  assert.equal(view.detail, "1/2 单元");
  assert.equal(view.current, "主模型评审中 · 单元 1");
});

test("deriveWorkflow：plan 主模型制定/修订计划时优先显示计划阶段", () => {
  const drafting = deriveWorkflow(session({
    executor: EXECUTOR,
    workflow: { skill: "plan", startedAt: STARTED },
    planning: planning({ stage: "plan" }),
  }), Date.parse(STARTED));
  assert.ok(drafting);
  assert.equal(drafting.units.length, 0);
  // stage 已经是「主模型制定计划中」，current 只补等待状态，避免重复。
  assert.equal(drafting.current, "等待主模型返回");
  assert.equal(drafting.stage, "主模型制定计划中");
  assert.notEqual(drafting.stage, "分析需求");
  assert.equal(drafting.detail, "");
  // 轨道停在 PLAN_STAGES 的「制定」格，而不是「分析」。
  assert.equal(drafting.stageIndex, 1);

  // 修订计划时计划/评审子任务都已完成，不能被推导成「整理结论」；
  // 已有评审子任务说明这是评审退回后的修订轮，推进到「修改」而不是退回「制定」。
  const revising = deriveWorkflow(session({
    executor: EXECUTOR,
    workflow: { skill: "plan", startedAt: STARTED },
    planning: planning({ stage: "plan" }),
    subagents: [
      scoped("[wf:plan:1/1:dev] 开发计划", "completed", { taskId: "d1" }),
      scoped("[wf:plan:1/1:review] 开发计划", "completed", { taskId: "r1" }),
    ],
  }), Date.parse(STARTED));
  assert.ok(revising);
  assert.equal(revising.stage, "主模型修订计划中");
  assert.equal(revising.current, "等待主模型返回");
  assert.equal(revising.detail, "1/1 单元");
  // 单元全部 done 也不能高亮「整理」，修订期间落在 PLAN_STAGES 的「修改」格。
  assert.equal(revising.stageIndex, 3);
});

test("deriveWorkflow：prl 没有执行模型且无本轮评审时不启用主模型协作推导", () => {
  const view = deriveWorkflow(session({
    workflow: { skill: "prl", startedAt: STARTED },
    subagents: [scoped("[wf:prl:1/2:dev] 单元1", "completed", { taskId: "d1" })],
  }), Date.parse(STARTED));
  assert.ok(view);
  assert.equal(view.units[0]?.state, "waiting-review");
  assert.equal(view.doneUnits, 0);
});

test("deriveWorkflow：最近主线程动作为 consult_primary 时显示主模型协作中", () => {
  const view = deriveWorkflow(session({
    executor: EXECUTOR,
    workflow: { skill: "prl", startedAt: STARTED },
    subagents: [scoped("[wf:prl:1/2:dev] 单元1", "completed", { taskId: "d1" })],
    messages: [{
      id: "tool-1",
      role: "tool",
      text: "",
      toolName: "mcp__qubius-primary__consult_primary",
      at: "2026-01-01T00:00:20.000Z",
    }],
  }), Date.parse(STARTED));
  assert.ok(view);
  assert.equal(view.current, "主模型协作中");
});

test("deriveWorkflow：等待确认时阶段条保留当前评审阶段", () => {
  const view = deriveWorkflow(session({
    phase: "needs_input",
    pending: { requestId: "r1", kind: "question", toolName: "AskUserQuestion", inputPreview: "" },
    workflow: { skill: "prl", startedAt: STARTED },
    subagents: [
      scoped("[wf:prl:1/1:dev] 登录接口", "completed", { taskId: "d1" }),
      scoped("[wf:prl:1/1:review] 登录接口", "running", { taskId: "r1" }),
    ],
  }), Date.parse(STARTED));
  assert.ok(view);
  assert.equal(view.state, "wait");
  assert.equal(view.stageIndex, 2);
});

test("prlTrackCells：分析未拆分时 3 格，拆出子任务后变成 子任务数+2 格", () => {
  const analysing = deriveWorkflow(session({
    workflow: { skill: "prl", startedAt: STARTED },
    subagents: [],
  }), Date.parse(STARTED));
  assert.ok(analysing);
  assert.deepEqual(prlTrackCells(analysing), ["active", "pending", "pending"]);

  const split = deriveWorkflow(session({
    workflow: { skill: "prl", startedAt: STARTED },
    subagents: [
      scoped("[wf:prl:1/2:dev] 登录接口", "completed", { taskId: "d1" }),
      scoped("[wf:prl:1/2:review] 登录接口", "completed", { taskId: "r1" }),
      scoped("[wf:prl:2/2:dev] 会话存储", "running", { taskId: "d2" }),
    ],
  }), Date.parse(STARTED));
  assert.ok(split);
  assert.deepEqual(prlTrackCells(split), ["done", "done", "active", "pending"]);
});

test("prlTrackCells：全部子任务完成且没有集成评审时集成格为运行中", () => {
  const view = deriveWorkflow(session({
    workflow: { skill: "prl", startedAt: STARTED },
    subagents: [
      scoped("[wf:prl:1/1:dev] 登录接口", "completed", { taskId: "d1" }),
      scoped("[wf:prl:1/1:review] 登录接口", "completed", { taskId: "r1" }),
    ],
  }), Date.parse(STARTED));
  assert.ok(view);
  assert.deepEqual(prlTrackCells(view), ["done", "done", "active"]);
});

test("prlTrackCells：分析阶段失败时第一格标红", () => {
  const view = deriveWorkflow(session({
    phase: "failed",
    workflow: { skill: "prl", startedAt: STARTED, endedAt: STARTED },
    subagents: [],
  }), Date.parse(STARTED));
  assert.ok(view);
  assert.deepEqual(prlTrackCells(view), ["failed", "pending", "pending"]);
});

test("unitStages：开发 → 第1轮评审 → 第1轮修复，最后一步按当前状态着色", () => {
  const view = deriveWorkflow(session({
    workflow: { skill: "prl", startedAt: STARTED },
    subagents: [
      scoped("[wf:prl:1/1:dev] 登录接口", "running", { taskId: "d1", runs: 2 }),
      scoped("[wf:prl:1/1:review] 登录接口", "completed", { taskId: "r1" }),
    ],
  }), Date.parse(STARTED));
  assert.ok(view);
  assert.deepEqual(unitStages(view.units[0]!, "prl"), [
    { label: "开发", state: "done" },
    { label: "第1轮评审", state: "done" },
    { label: "第1轮修复", state: "running" },
  ]);
});

test("unitStages：完成的单元追加通过，多轮评审保留轮次", () => {
  const view = deriveWorkflow(session({
    phase: "completed",
    workflow: { skill: "prl", startedAt: STARTED, endedAt: STARTED },
    subagents: [
      scoped("[wf:prl:1/1:dev] 登录接口", "completed", { taskId: "d1", runs: 2 }),
      scoped("[wf:prl:1/1:review] 登录接口", "completed", { taskId: "r1", runs: 2 }),
    ],
  }), Date.parse(STARTED));
  assert.ok(view);
  assert.deepEqual(unitStages(view.units[0]!, "prl"), [
    { label: "开发", state: "done" },
    { label: "第1轮评审", state: "done" },
    { label: "第1轮修复", state: "done" },
    { label: "第2轮评审", state: "done" },
    { label: "通过", state: "done" },
  ]);
});

test("unitStages：评审失败标在评审胶囊上", () => {
  const view = deriveWorkflow(session({
    phase: "failed",
    workflow: { skill: "prl", startedAt: STARTED, endedAt: STARTED },
    subagents: [
      scoped("[wf:prl:1/1:dev] 登录接口", "completed", { taskId: "d1" }),
      scoped("[wf:prl:1/1:review] 登录接口", "failed", { taskId: "r1" }),
    ],
  }), Date.parse(STARTED));
  assert.ok(view);
  assert.deepEqual(unitStages(view.units[0]!, "prl"), [
    { label: "开发", state: "done" },
    { label: "第1轮评审", state: "failed" },
  ]);
});

test("unitStages：consult 模式补出评审中 / 待评审 / 待修复胶囊", () => {
  // dev 已完成、主模型正在评审：没有 review 子任务时追加下一轮评审。
  const reviewing = deriveWorkflow(session({
    executor: EXECUTOR,
    workflow: { skill: "prl", startedAt: STARTED },
    planning: planning({ stage: "review_unit", unitIndex: 1 }),
    subagents: [scoped("[wf:prl:1/1:dev] 单元1", "completed", { taskId: "d1" })],
  }), Date.parse(STARTED) + 5000);
  assert.ok(reviewing);
  assert.deepEqual(unitStages(reviewing.units[0]!, "prl"), [
    { label: "开发", state: "done" },
    { label: "第1轮评审", state: "running" },
  ]);

  // dev 完成、还没有评审。
  const waiting = deriveWorkflow(session({
    executor: EXECUTOR,
    workflow: { skill: "prl", startedAt: STARTED },
    subagents: [scoped("[wf:prl:1/1:dev] 单元1", "completed", { taskId: "d1" })],
  }), Date.parse(STARTED));
  assert.ok(waiting);
  assert.equal(waiting.units[0]?.state, "waiting-review");
  assert.deepEqual(unitStages(waiting.units[0]!, "prl"), [
    { label: "开发", state: "done" },
    { label: "待评审", state: "pending" },
  ]);

  // CHANGES 后等执行模型把意见发回 dev。
  const pending = deriveWorkflow(session({
    executor: EXECUTOR,
    workflow: { skill: "prl", startedAt: STARTED },
    subagents: [scoped("[wf:prl:1/1:dev] 单元1", "completed", { taskId: "d1" })],
    messages: [reviewMessage({ index: 1, title: "单元1" }, "changes", 1, "2026-01-01T00:00:20.000Z")],
  }), Date.parse(STARTED) + 30_000);
  assert.ok(pending);
  assert.equal(pending.units[0]?.state, "fix-pending");
  assert.deepEqual(unitStages(pending.units[0]!, "prl"), [
    { label: "开发", state: "done" },
    { label: "第1轮评审", state: "done" },
    { label: "待修复", state: "pending" },
  ]);
});

test("deriveWorkflow：并行 review_unit 同时把两个单元标为评审中", () => {
  const view = deriveWorkflow(session({
    executor: EXECUTOR,
    workflow: { skill: "prl", startedAt: STARTED },
    plannings: [
      planning({
        stage: "review_unit",
        unitIndex: 1,
        unitTitle: "登录接口",
        round: 2,
        startedAt: "2026-01-01T00:00:01.000Z",
      }),
      planning({
        stage: "review_unit",
        unitIndex: 2,
        unitTitle: "支付接口",
        round: 1,
        startedAt: "2026-01-01T00:00:02.000Z",
      }),
    ],
    // planning 是列表最后一项（最近开始的等待）。
    planning: planning({
      stage: "review_unit",
      unitIndex: 2,
      unitTitle: "支付接口",
      round: 1,
      startedAt: "2026-01-01T00:00:02.000Z",
    }),
    subagents: [
      scoped("[wf:prl:1/2:dev] 登录接口", "completed", { taskId: "d1" }),
      scoped("[wf:prl:2/2:dev] 支付接口", "completed", { taskId: "d2" }),
    ],
  }), Date.parse("2026-01-01T00:00:30.000Z"));
  assert.ok(view);
  // 两个单元都按各自的 planning 显示评审中，轮次取命中项。
  assert.equal(view.units[0]?.state, "review-running");
  assert.equal(view.units[0]?.reviewRuns, 2);
  assert.equal(view.units[1]?.state, "review-running");
  assert.equal(view.units[1]?.reviewRuns, 1);
  assert.equal(view.stage, "并行评审");
  assert.equal(view.current, "主模型并行评审中 · 2 个单元");
});

test("deriveWorkflow：同一单元并发评审两次不显示并行单元", () => {
  const view = deriveWorkflow(session({
    executor: EXECUTOR,
    workflow: { skill: "prl", startedAt: STARTED },
    plannings: [
      planning({ stage: "review_unit", unitIndex: 1, round: 1 }),
      planning({ stage: "review_unit", unitIndex: 1, round: 3 }),
    ],
    planning: planning({ stage: "review_unit", unitIndex: 1, round: 3 }),
    subagents: [scoped("[wf:prl:1/1:dev] 单元1", "completed", { taskId: "d1" })],
  }), Date.parse(STARTED));
  assert.ok(view);
  assert.equal(view.units[0]?.state, "review-running");
  // 同一单元取最大轮次，并行计数不把它当成两个单元。
  assert.equal(view.units[0]?.reviewRuns, 3);
  assert.equal(view.stage, "并行评审");
  assert.equal(view.current, "主模型评审中 · 单元 1 · 第 3 轮");
});

test("deriveWorkflow：单个 review_unit planning 保持旧文案", () => {
  const view = deriveWorkflow(session({
    executor: EXECUTOR,
    workflow: { skill: "prl", startedAt: STARTED },
    plannings: [planning({ stage: "review_unit", unitIndex: 1, round: 2 })],
    planning: planning({ stage: "review_unit", unitIndex: 1, round: 2 }),
    subagents: [scoped("[wf:prl:1/1:dev] 单元1", "completed", { taskId: "d1" })],
  }), Date.parse(STARTED));
  assert.ok(view);
  assert.equal(view.units[0]?.state, "review-running");
  assert.equal(view.units[0]?.reviewRuns, 2);
  assert.equal(view.stage, "并行评审");
  assert.equal(view.current, "主模型评审中 · 单元 1 · 第 2 轮");
});

test("deriveWorkflow：plannings 清空后回退 planning 与旧判据", () => {
  // 列表清空（undefined）但仍残留 planning：回退成只含 planning 的单元素列表。
  const fallback = deriveWorkflow(session({
    executor: EXECUTOR,
    workflow: { skill: "prl", startedAt: STARTED },
    planning: planning({ stage: "review_unit", unitIndex: 1 }),
    subagents: [scoped("[wf:prl:1/1:dev] 单元1", "completed", { taskId: "d1" })],
  }), Date.parse(STARTED));
  assert.ok(fallback);
  assert.equal(fallback.units[0]?.state, "review-running");
  assert.equal(fallback.stage, "并行评审");
  assert.equal(fallback.current, "主模型评审中 · 单元 1");

  // planning 也没有：旧服务端 / 两次 consult 间隙，dev 已完成等评审仍算评审中。
  const legacy = deriveWorkflow(session({
    executor: EXECUTOR,
    workflow: { skill: "prl", startedAt: STARTED },
    subagents: [scoped("[wf:prl:1/1:dev] 单元1", "completed", { taskId: "d1" })],
  }), Date.parse(STARTED));
  assert.ok(legacy);
  assert.equal(legacy.units[0]?.state, "waiting-review");
  assert.equal(legacy.stage, "并行评审");
});

test("unitStages：集成评审进行中显示集成胶囊", () => {
  const view = deriveWorkflow(session({
    executor: EXECUTOR,
    workflow: { skill: "prl", startedAt: STARTED },
    planning: planning({ stage: "review_integration", round: 2 }),
    subagents: [scoped("[wf:prl:1/1:dev] 单元1", "completed", { taskId: "d1" })],
    messages: [reviewMessage(undefined, "pass", 1, "2026-01-01T00:00:30.000Z")],
  }), Date.parse("2026-01-01T00:01:00.000Z"));
  assert.ok(view);
  const final = view.units.find((unit) => unit.unit === "final");
  assert.ok(final);
  assert.deepEqual(unitStages(final, "prl"), [
    { label: "第1轮评审", state: "done" },
    { label: "第2轮评审", state: "running" },
    { label: "集成评审中", state: "running" },
  ]);
});

test("unitStages：有 review 子 agent 的评审中不重复追加下一轮", () => {
  const view = deriveWorkflow(session({
    workflow: { skill: "prl", startedAt: STARTED },
    subagents: [
      scoped("[wf:prl:1/1:dev] 单元1", "completed", { taskId: "d1" }),
      scoped("[wf:prl:1/1:review] 单元1", "running", { taskId: "r1" }),
    ],
  }), Date.parse(STARTED));
  assert.ok(view);
  assert.deepEqual(unitStages(view.units[0]!, "prl"), [
    { label: "开发", state: "done" },
    { label: "第1轮评审", state: "running" },
  ]);
});

test("deriveWorkflow：子任务用时取 agent 最早开始到最近结束/当前时间", () => {
  const running = deriveWorkflow(session({
    workflow: { skill: "prl", startedAt: STARTED },
    subagents: [
      scoped("[wf:prl:1/2:dev] 登录接口", "completed", {
        taskId: "d1",
        startedAt: "2026-01-01T00:00:00.000Z",
        endedAt: "2026-01-01T00:00:30.000Z",
      }),
      scoped("[wf:prl:1/2:review] 登录接口", "running", {
        taskId: "r1",
        startedAt: "2026-01-01T00:00:40.000Z",
      }),
    ],
  }), Date.parse("2026-01-01T00:01:00.000Z"));
  assert.ok(running);
  assert.equal(running.units[0]?.durationMs, 60_000);

  const finished = deriveWorkflow(session({
    phase: "completed",
    workflow: { skill: "prl", startedAt: STARTED, endedAt: "2026-01-01T00:02:00.000Z" },
    subagents: [
      scoped("[wf:prl:1/2:dev] 登录接口", "completed", {
        taskId: "d1",
        startedAt: "2026-01-01T00:00:00.000Z",
        endedAt: "2026-01-01T00:00:30.000Z",
      }),
      scoped("[wf:prl:1/2:review] 登录接口", "completed", {
        taskId: "r1",
        startedAt: "2026-01-01T00:00:40.000Z",
        endedAt: "2026-01-01T00:01:20.000Z",
      }),
    ],
  }), Date.parse("2026-02-01T00:00:00.000Z"));
  assert.ok(finished);
  assert.equal(finished.units[0]?.durationMs, 80_000);

  const unknown = deriveWorkflow(session({
    workflow: { skill: "prl", startedAt: STARTED },
    subagents: [scoped("[wf:prl:1/1:dev] 登录接口", "completed", { taskId: "d1" })],
  }), Date.parse(STARTED));
  assert.ok(unknown);
  assert.equal(unknown.units[0]?.durationMs, undefined);
});

test("deriveWorkflow：主模型评审单元时单元进入评审中并显示轮次", () => {
  const view = deriveWorkflow(session({
    executor: EXECUTOR,
    workflow: { skill: "prl", startedAt: STARTED },
    planning: planning({ stage: "review_unit", unitIndex: 1, unitTitle: "登录接口", round: 2 }),
    subagents: [scoped("[wf:prl:1/2:dev] 单元1", "completed", { taskId: "d1" })],
  }), Date.parse(STARTED) + 5000);
  assert.ok(view);
  assert.equal(view.units[0]?.state, "review-running");
  assert.equal(view.current, "主模型评审中 · 单元 1 · 登录接口 · 第 2 轮");
  assert.equal(view.stage, "并行评审");
  assert.equal(view.stageIndex, 2);
  assert.equal(prlTrackCells(view)[1], "active");
});

test("deriveWorkflow：评审退回后 planning 没指向该单元时进入待修复", () => {
  const view = deriveWorkflow(session({
    executor: EXECUTOR,
    workflow: { skill: "prl", startedAt: STARTED },
    // 主模型正在评审另一个单元；单元1 的 CHANGES 意见还没发回 dev。
    planning: planning({ stage: "review_unit", unitIndex: 2, round: 1 }),
    subagents: [scoped("[wf:prl:1/2:dev] 单元1", "completed", { taskId: "d1" })],
    messages: [reviewMessage({ index: 1, title: "单元1" }, "changes", 1, "2026-01-01T00:00:20.000Z")],
  }), Date.parse(STARTED) + 30_000);
  assert.ok(view);
  assert.equal(view.units[0]?.state, "fix-pending");
  assert.equal(view.current, "主模型评审中 · 单元 2");
  assert.equal(view.stage, "修复复审");
  assert.equal(view.stageIndex, 3);
  assert.equal(prlTrackCells(view)[1], "active");
  assert.equal(view.stepsDone, 1);
  assert.equal(view.stepsTotal, 2);
  assert.equal(view.percent, 50);
});

test("deriveWorkflow：主模型评审耗时计入单元用时", () => {
  const base: Partial<Session> = {
    executor: EXECUTOR,
    workflow: { skill: "prl", startedAt: STARTED },
    subagents: [scoped("[wf:prl:1/1:dev] 单元1", "completed", {
      taskId: "d1",
      startedAt: "2026-01-01T00:00:00.000Z",
      endedAt: "2026-01-01T00:00:30.000Z",
    })],
  };
  // 评审消息比 dev 结束晚：单元用时算到评审时间，而不是停在 dev 结束。
  const reviewed = deriveWorkflow(session({
    ...base,
    messages: [reviewMessage({ index: 1, title: "单元1" }, "pass", 1, "2026-01-01T00:00:45.000Z")],
  }), Date.parse("2026-01-01T00:01:00.000Z"));
  assert.ok(reviewed);
  assert.equal(reviewed.units[0]?.durationMs, 45_000);

  // 主模型还在评审：用时算到当前时间。
  const reviewing = deriveWorkflow(session({
    ...base,
    planning: planning({ stage: "review_unit", unitIndex: 1 }),
  }), Date.parse("2026-01-01T00:01:10.000Z"));
  assert.ok(reviewing);
  assert.equal(reviewing.units[0]?.state, "review-running");
  assert.equal(reviewing.units[0]?.durationMs, 70_000);
});

test("deriveWorkflow：集成评审生成虚拟 final 行并按 verdict / planning 推导", () => {
  const base: Partial<Session> = {
    executor: EXECUTOR,
    workflow: { skill: "prl", startedAt: STARTED },
    subagents: [scoped("[wf:prl:1/1:dev] 单元1", "completed", { taskId: "d1" })],
  };

  const passing = deriveWorkflow(session({
    ...base,
    messages: [
      reviewMessage({ index: 1, title: "单元1" }, "pass", 1, "2026-01-01T00:00:20.000Z"),
      reviewMessage(undefined, "pass", 1, "2026-01-01T00:00:30.000Z"),
    ],
  }), Date.parse("2026-01-01T00:01:00.000Z"));
  assert.ok(passing);
  const passedFinal = passing.units.find((unit) => unit.unit === "final");
  assert.ok(passedFinal);
  assert.equal(passedFinal.integration, true);
  assert.equal(passedFinal.title, "集成评审");
  assert.equal(passedFinal.state, "done");
  assert.equal(passing.stepsTotal, 3);
  assert.equal(passing.stepsDone, 3);
  assert.deepEqual(prlTrackCells(passing), ["done", "done", "done"]);
  assert.deepEqual(unitStages(passedFinal, "prl"), [
    { label: "第1轮评审", state: "done" },
    { label: "通过", state: "done" },
  ]);

  // 运行中的集成 CHANGES：等执行模型安排回修。
  const changes = deriveWorkflow(session({
    ...base,
    messages: [reviewMessage(undefined, "changes", 1, "2026-01-01T00:00:30.000Z")],
  }), Date.parse("2026-01-01T00:01:00.000Z"));
  assert.ok(changes);
  assert.equal(changes.units.find((unit) => unit.unit === "final")?.state, "fix-pending");
  assert.equal(changes.stage, "修复复审");
  assert.equal(changes.stageIndex, 3);

  // 本轮结束仍未通过集成：final 标失败，需人工确认。
  const finished = deriveWorkflow(session({
    ...base,
    phase: "completed",
    workflow: { skill: "prl", startedAt: STARTED, endedAt: STARTED },
    messages: [reviewMessage(undefined, "changes", 1, "2026-01-01T00:00:30.000Z")],
  }), Date.parse(STARTED));
  assert.ok(finished);
  assert.equal(finished.units.find((unit) => unit.unit === "final")?.state, "failed");
  assert.equal(finished.doneUnits, 1);
  assert.equal(prlTrackCells(finished).at(-1), "failed");

  // planning 指向集成评审时优先显示评审中。
  const integrating = deriveWorkflow(session({
    ...base,
    planning: planning({ stage: "review_integration", round: 2 }),
    messages: [reviewMessage(undefined, "pass", 1, "2026-01-01T00:00:30.000Z")],
  }), Date.parse("2026-01-01T00:01:00.000Z"));
  assert.ok(integrating);
  assert.equal(integrating.units.find((unit) => unit.unit === "final")?.state, "review-running");
  assert.equal(integrating.stage, "集成评审中");
  assert.equal(integrating.stageIndex, 4);
  assert.equal(integrating.current, "主模型集成评审中 · 第 2 轮");
});

test("deriveWorkflow：第 2 轮评审时陈旧的 CHANGES 不把单元卡在待评审", () => {
  const view = deriveWorkflow(session({
    executor: EXECUTOR,
    workflow: { skill: "prl", startedAt: STARTED },
    planning: planning({ stage: "review_unit", unitIndex: 1, round: 2 }),
    subagents: [scoped("[wf:prl:1/1:dev] 单元1", "completed", {
      taskId: "d1",
      runs: 2,
      startedAt: "2026-01-01T00:00:00.000Z",
      // dev 在第 1 轮 CHANGES 之后重跑结束，评审结论相对 dev 已陈旧。
      endedAt: "2026-01-01T00:00:40.000Z",
    })],
    messages: [reviewMessage({ index: 1, title: "单元1" }, "changes", 1, "2026-01-01T00:00:20.000Z")],
  }), Date.parse("2026-01-01T00:01:00.000Z"));
  assert.ok(view);
  const unit = view.units[0];
  assert.equal(unit?.state, "review-running");
  assert.equal(unit?.reviewRuns, 2);
  assert.equal(unit?.runs, 2);
  assert.equal(view.stage, "并行评审");
  assert.equal(view.stageIndex, 2);
  assert.deepEqual(unitStages(unit!, "prl"), [
    { label: "开发", state: "done" },
    { label: "第1轮评审", state: "done" },
    { label: "第1轮修复", state: "done" },
    { label: "第2轮评审", state: "running" },
  ]);
});

test("deriveWorkflow：陈旧的 CHANGES 不进入待修复", () => {
  const view = deriveWorkflow(session({
    executor: EXECUTOR,
    workflow: { skill: "prl", startedAt: STARTED },
    subagents: [scoped("[wf:prl:1/1:dev] 单元1", "completed", {
      taskId: "d1",
      endedAt: "2026-01-01T00:00:30.000Z",
    })],
    messages: [reviewMessage({ index: 1, title: "单元1" }, "changes", 1, "2026-01-01T00:00:10.000Z")],
  }), Date.parse("2026-01-01T00:01:00.000Z"));
  assert.ok(view);
  assert.equal(view.units[0]?.state, "waiting-review");
});

test("deriveWorkflow：只有 planning 时也生成集成评审行", () => {
  const view = deriveWorkflow(session({
    executor: EXECUTOR,
    workflow: { skill: "prl", startedAt: STARTED },
    planning: planning({ stage: "review_integration", round: 1 }),
    subagents: [scoped("[wf:prl:1/1:dev] 单元1", "completed", { taskId: "d1" })],
  }), Date.parse(STARTED) + 5000);
  assert.ok(view);
  const final = view.units.find((unit) => unit.unit === "final");
  assert.ok(final);
  assert.equal(final.integration, true);
  assert.equal(final.state, "review-running");
  assert.equal(final.reviewRuns, 1);
  assert.equal(view.stage, "集成评审中");
  assert.equal(view.current, "主模型集成评审中");
  assert.equal(view.stepsTotal, 3);
  assert.equal(view.stepsDone, 1);
  assert.equal(view.percent, 33);
  assert.deepEqual(unitStages(final, "prl"), [
    { label: "第1轮评审", state: "running" },
    { label: "集成评审中", state: "running" },
  ]);
});

test("deriveWorkflow：第 2 轮集成 planning 使用 planning 轮次", () => {
  const view = deriveWorkflow(session({
    executor: EXECUTOR,
    workflow: { skill: "prl", startedAt: STARTED },
    planning: planning({ stage: "review_integration", round: 2 }),
    subagents: [scoped("[wf:prl:1/1:dev] 单元1", "completed", { taskId: "d1" })],
    messages: [reviewMessage(undefined, "pass", 1, "2026-01-01T00:00:30.000Z")],
  }), Date.parse("2026-01-01T00:01:00.000Z"));
  assert.ok(view);
  const final = view.units.find((unit) => unit.unit === "final");
  assert.ok(final);
  assert.equal(final.state, "review-running");
  assert.equal(final.reviewRuns, 2);
  const labels = unitStages(final, "prl").map((stage) => stage.label);
  assert.ok(labels.includes("第2轮评审"));
  assert.deepEqual(unitStages(final, "prl").find((stage) => stage.label === "第2轮评审"), {
    label: "第2轮评审",
    state: "running",
  });
  assert.equal(unitStages(final, "prl").at(-1)?.label, "集成评审中");
  assert.equal(unitStages(final, "prl").at(-1)?.state, "running");
});

test("deriveWorkflow：集成 PASS 后 planning 清空仍显示集成完成", () => {
  const view = deriveWorkflow(session({
    executor: EXECUTOR,
    workflow: { skill: "prl", startedAt: STARTED },
    subagents: [scoped("[wf:prl:1/1:dev] 单元1", "completed", { taskId: "d1" })],
    messages: [
      reviewMessage({ index: 1, title: "单元1" }, "pass", 1, "2026-01-01T00:00:20.000Z"),
      reviewMessage(undefined, "pass", 1, "2026-01-01T00:00:30.000Z"),
    ],
  }), Date.parse("2026-01-01T00:01:00.000Z"));
  assert.ok(view);
  assert.equal(view.state, "running");
  assert.equal(view.units.find((unit) => unit.unit === "final")?.state, "done");
  assert.equal(view.stage, "集成完成");
  assert.equal(view.stageIndex, 4);
});

test("deriveWorkflow：终态集成未通过时标失败并提示人工确认", () => {
  const view = deriveWorkflow(session({
    phase: "completed",
    executor: EXECUTOR,
    workflow: { skill: "prl", startedAt: STARTED, endedAt: STARTED },
    subagents: [scoped("[wf:prl:1/1:dev] 单元1", "completed", { taskId: "d1" })],
    messages: [
      reviewMessage({ index: 1, title: "单元1" }, "pass", 1, "2026-01-01T00:00:10.000Z"),
      reviewMessage(undefined, "changes", 1, "2026-01-01T00:00:20.000Z"),
    ],
  }), Date.parse(STARTED));
  assert.ok(view);
  assert.equal(view.units.find((unit) => unit.unit === "final")?.state, "failed");
  assert.equal(view.hasFailures, true);
  assert.equal(view.stage, "集成未通过");
  assert.equal(view.detail, "需人工确认");
});

test("deriveWorkflow：真实 final 行存在时不叠加虚拟集成行", () => {
  const view = deriveWorkflow(session({
    executor: EXECUTOR,
    workflow: { skill: "prl", startedAt: STARTED },
    subagents: [
      scoped("[wf:prl:1/1:dev] 单元1", "completed", { taskId: "d1" }),
      scoped("[wf:prl:final:review] 集成检查", "completed", { taskId: "f1" }),
    ],
    messages: [
      reviewMessage({ index: 1, title: "单元1" }, "pass", 1, "2026-01-01T00:00:20.000Z"),
      reviewMessage(undefined, "pass", 1, "2026-01-01T00:00:30.000Z"),
    ],
  }), Date.parse(STARTED));
  assert.ok(view);
  const finals = view.units.filter((unit) => unit.unit === "final");
  assert.equal(finals.length, 1);
  assert.equal(finals[0]?.integration, undefined);
  assert.equal(finals[0]?.review?.status, "completed");
});

test("deriveWorkflow：真实 final 行回填集成评审结论", () => {
  const view = deriveWorkflow(session({
    executor: EXECUTOR,
    workflow: { skill: "prl", startedAt: STARTED },
    subagents: [
      scoped("[wf:prl:1/1:dev] 单元1", "completed", { taskId: "d1" }),
      scoped("[wf:prl:final:review] 集成检查", "completed", { taskId: "f1" }),
    ],
    messages: [
      reviewMessage({ index: 1, title: "单元1" }, "pass", 1, "2026-01-01T00:00:20.000Z"),
      reviewMessage(undefined, "changes", 2, "2026-01-01T00:00:30.000Z"),
    ],
  }), Date.parse("2026-01-01T00:01:00.000Z"));
  assert.ok(view);
  const final = view.units.find((unit) => unit.unit === "final");
  assert.ok(final);
  // 仍是真实 final 行，但集成 CHANGES 不能被忽略。
  assert.equal(final.integration, undefined);
  assert.equal(final.reviewRuns, 2);
  assert.equal(final.state, "fix-pending");
  assert.match(view.stage, /^修复复审/);

  // 集成评审进行中时，真实 final 的当前轮也标 running。
  const reviewing = deriveWorkflow(session({
    executor: EXECUTOR,
    workflow: { skill: "prl", startedAt: STARTED },
    planning: planning({ stage: "review_integration", round: 2 }),
    subagents: [
      scoped("[wf:prl:1/1:dev] 单元1", "completed", { taskId: "d1" }),
      scoped("[wf:prl:final:review] 集成检查", "completed", { taskId: "f1" }),
    ],
    messages: [reviewMessage(undefined, "pass", 1, "2026-01-01T00:00:30.000Z")],
  }), Date.parse("2026-01-01T00:01:00.000Z"));
  assert.ok(reviewing);
  const reviewingFinal = reviewing.units.find((unit) => unit.unit === "final");
  assert.ok(reviewingFinal);
  assert.equal(reviewingFinal.state, "review-running");
  assert.equal(unitStages(reviewingFinal, "prl").at(-1)?.state, "running");

  // 终态集成 CHANGES：真实 final 同样标失败并计入 hasFailures。
  const terminal = deriveWorkflow(session({
    phase: "completed",
    executor: EXECUTOR,
    workflow: { skill: "prl", startedAt: STARTED, endedAt: STARTED },
    subagents: [
      scoped("[wf:prl:1/1:dev] 单元1", "completed", { taskId: "d1" }),
      scoped("[wf:prl:final:review] 集成检查", "completed", { taskId: "f1" }),
    ],
    messages: [
      reviewMessage({ index: 1, title: "单元1" }, "pass", 1, "2026-01-01T00:00:10.000Z"),
      reviewMessage(undefined, "changes", 1, "2026-01-01T00:00:20.000Z"),
    ],
  }), Date.parse(STARTED));
  assert.ok(terminal);
  assert.equal(terminal.units.find((unit) => unit.unit === "final")?.state, "failed");
  assert.equal(terminal.hasFailures, true);
  assert.equal(terminal.stage, "集成未通过");
});

test("deriveWorkflow：无标签子任务分支也计入集成行", () => {
  const view = deriveWorkflow(session({
    executor: EXECUTOR,
    workflow: { skill: "prl", startedAt: STARTED },
    subagents: [
      scoped("查看项目结构", "completed", { taskId: "a1" }),
      scoped("实现接口", "completed", { taskId: "a2" }),
    ],
    messages: [reviewMessage(undefined, "pass", 1, "2026-01-01T00:00:30.000Z")],
  }), Date.parse(STARTED));
  assert.ok(view);
  assert.equal(view.units.length, 3);
  const final = view.units.find((unit) => unit.unit === "final");
  assert.equal(final?.integration, true);
  assert.equal(final?.state, "done");
  assert.equal(view.stepsTotal, 3);
  assert.equal(view.stepsDone, 3);
  assert.equal(view.stage, "集成完成");
});

test("deriveWorkflow：动作评审期间 current 与 stage 显示等待状态", () => {
  const view = deriveWorkflow(session({
    executor: EXECUTOR,
    workflow: { skill: "ser", startedAt: STARTED },
    planning: planning({ stage: "review" }),
    subagents: [],
  }), Date.parse(STARTED));
  assert.ok(view);
  assert.equal(view.current, "等待主模型返回");
  assert.equal(view.stage, "主模型评审中");
  assert.equal(view.stageIndex, 2);

  // 已有单元时也不能退回「串行推进」：planning 的评审阶段优先。
  const withUnit = deriveWorkflow(session({
    executor: EXECUTOR,
    workflow: { skill: "ser", startedAt: STARTED },
    planning: planning({ stage: "review" }),
    subagents: [scoped("[wf:ser:1/1:dev] 单元1", "completed")],
  }), Date.parse(STARTED));
  assert.ok(withUnit);
  assert.equal(withUnit.units.length, 1);
  assert.equal(withUnit.current, "等待主模型返回");
  assert.equal(withUnit.stage, "主模型评审中");
  assert.equal(withUnit.stageIndex, 2);
});

test("deriveWorkflow：还没有子任务时 planning 评审阶段与 current 一致", () => {
  const view = deriveWorkflow(session({
    executor: EXECUTOR,
    workflow: { skill: "prl", startedAt: STARTED },
    planning: planning({ stage: "review_unit", unitIndex: 3, round: 2 }),
    subagents: [],
  }), Date.parse(STARTED));
  assert.ok(view);
  assert.equal(view.units.length, 0);
  assert.equal(view.stage, "并行评审");
  assert.equal(view.current, "主模型评审中 · 单元 3 · 第 2 轮");
});

test("deriveWorkflow：终态即使残留 planning 也不再显示当前动作", () => {
  const view = deriveWorkflow(session({
    phase: "completed",
    executor: EXECUTOR,
    planning: planning({ stage: "review_unit", unitIndex: 1, round: 2 }),
    workflow: { skill: "prl", startedAt: STARTED, endedAt: STARTED },
    subagents: [scoped("[wf:prl:1/1:dev] 单元1", "completed", { taskId: "d1" })],
  }), Date.parse(STARTED));
  assert.ok(view);
  assert.equal(view.current, "");
  assert.equal(view.state, "done");
});

/** 窗口化后的尾部：只有最近的 assistant 输出，早期评审不在本地。 */
function windowedTail(count = 200): Transcript[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `m${index + 2800}`,
    role: "assistant" as const,
    text: "尾部输出",
  }));
}

test("deriveWorkflow：窗口化缺少早期 PASS 评审时，运行中暂时显示待评审", () => {
  // 运行中无法从窗口外恢复 PASS，进度宁可少计也不误报失败；本轮结束由
  // finished 分支收敛。这里锁定这个已知限制。
  const view = deriveWorkflow(session({
    executor: EXECUTOR,
    workflow: { skill: "prl", startedAt: STARTED },
    subagents: [scoped("[wf:prl:1/1:dev] 单元1", "completed", { taskId: "d1" })],
    messages: windowedTail(),
    messageCount: 3000,
    historyStart: 2800,
  }), Date.parse(STARTED));
  assert.ok(view);
  assert.equal(view.units[0]?.state, "waiting-review");
});

test("deriveWorkflow：窗口化缺少早期 PASS 评审时，终态仍收敛为完成", () => {
  const view = deriveWorkflow(session({
    phase: "completed",
    executor: EXECUTOR,
    workflow: { skill: "prl", startedAt: STARTED, endedAt: STARTED },
    subagents: [scoped("[wf:prl:1/1:dev] 单元1", "completed", { taskId: "d1" })],
    messages: windowedTail(),
    messageCount: 3000,
    historyStart: 2800,
  }), Date.parse(STARTED));
  assert.ok(view);
  assert.equal(view.units[0]?.state, "done");
});
