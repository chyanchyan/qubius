import assert from "node:assert/strict";
import test from "node:test";
import type { Session, Subagent, Transcript } from "./api";
import { deriveSwarmProgress } from "./swarm-progress";
import { detectWorkflowSkill, WORKFLOW_OPTIONS } from "./workflow-mode";
import { parseAgentTag } from "./workflow-progress";

const START = "2026-01-01T00:00:00.000Z";
const NOW = Date.parse("2026-01-01T00:10:00.000Z");

function makeSession(overrides: Record<string, unknown> = {}): Session {
  const base: Record<string, unknown> = {
    id: "s1",
    projectId: "p1",
    title: "t",
    providerId: "prov",
    providerName: "Prov",
    model: "m",
    effort: "medium",
    phase: "running",
    summary: "",
    git: true,
    cwd: "/tmp/repo",
    isolated: false,
    subagentDone: 0,
    subagentTotal: 0,
    subagents: [],
    pending: null,
    createdAt: START,
    updatedAt: START,
    messages: [],
  };
  return { ...base, ...overrides } as unknown as Session;
}

function swarmSession(
  swarm: Record<string, unknown> | undefined,
  overrides: Record<string, unknown> = {},
): Session {
  return makeSession({
    workflow: { skill: "swarm", startedAt: START, swarm },
    ...overrides,
  });
}

function devAgent(
  unit: number,
  total: number,
  title: string,
  status: Subagent["status"],
): Subagent {
  return {
    taskId: `u${unit}-${status}`,
    description: `[wf:swarm:${unit}/${total}:dev] ${title}`,
    status,
    workflowAt: START,
  };
}

function reviewMessage(unit: number): Transcript {
  return {
    id: `r${unit}`,
    role: "assistant",
    text: "",
    kind: "review",
    at: START,
    review: { phase: "after", unit: { index: unit, title: "" }, verdict: "unknown" },
  };
}

test("非 swarm 工作流返回 null", () => {
  assert.equal(deriveSwarmProgress(makeSession(), NOW), null);
  assert.equal(
    deriveSwarmProgress(makeSession({ workflow: { skill: "prl", startedAt: START } }), NOW),
    null,
  );
});

test("无单元时运行中为探索；decompose planning 或 plan 消息进入拆解", () => {
  const explore = deriveSwarmProgress(swarmSession(undefined), NOW);
  assert.ok(explore);
  assert.equal(explore.phase, "explore");
  assert.equal(explore.phaseLabel, "探索代码");

  const planning = deriveSwarmProgress(
    swarmSession({ unitCount: 0 }, {
      planning: {
        startedAt: START,
        providerId: "p",
        providerName: "P",
        model: "m",
        stage: "decompose",
      },
    }),
    NOW,
  );
  assert.ok(planning);
  assert.equal(planning.phase, "decompose");
  assert.equal(planning.phaseLabel, "拆解任务");

  const planMessage = deriveSwarmProgress(
    makeSession({
      workflow: { skill: "swarm", startedAt: START },
      messages: [{ id: "m1", role: "assistant", text: "计划", kind: "plan", at: START }],
    }),
    NOW,
  );
  assert.ok(planMessage);
  assert.equal(planMessage.phase, "decompose");
});

test("有单元且开发子任务运行中时为并行开发", () => {
  const progress = deriveSwarmProgress(
    swarmSession({ unitCount: 2 }, {
      subagents: [devAgent(1, 2, "登录接口", "running")],
    }),
    NOW,
  );
  assert.ok(progress);
  assert.equal(progress.phase, "develop");
  assert.equal(progress.phaseLabel, "并行开发");
  assert.equal(progress.units.length, 2);
  assert.equal(progress.units[0]!.dev, "running");
  assert.equal(progress.units[0]!.title, "登录接口");
});

test("开发完成但没有评审结论时进入并行评审", () => {
  const progress = deriveSwarmProgress(
    swarmSession({ unitCount: 1 }, {
      subagents: [devAgent(1, 1, "登录接口", "completed")],
    }),
    NOW,
  );
  assert.ok(progress);
  assert.equal(progress.phase, "review");
  assert.equal(progress.phaseLabel, "并行评审");
  assert.equal(progress.units[0]!.dev, "done");
  assert.equal(progress.units[0]!.review, "pending");
});

test("全部单元评审通过且未合并时为按依赖合并", () => {
  const progress = deriveSwarmProgress(
    swarmSession({ unitCount: 2, verdicts: { "1": "pass", "2": "pass" } }),
    NOW,
  );
  assert.ok(progress);
  assert.equal(progress.phase, "merge");
  assert.equal(progress.phaseLabel, "按依赖合并");
  assert.equal(progress.doneUnits, 2);
  assert.equal(progress.mergedUnits, 0);
});

test("合并完成后集成评审未通过时为集成评审", () => {
  const progress = deriveSwarmProgress(
    swarmSession({
      unitCount: 2,
      verdicts: { "1": "pass", "2": "pass" },
      merged: ["1", "2"],
      mergeComplete: true,
    }),
    NOW,
  );
  assert.ok(progress);
  assert.equal(progress.phase, "integrate");
  assert.equal(progress.phaseLabel, "集成评审");
});

test("集成评审通过后进入完成", () => {
  const progress = deriveSwarmProgress(
    swarmSession({
      unitCount: 2,
      verdicts: { "1": "pass", "2": "pass" },
      merged: ["1", "2"],
      mergeComplete: true,
      integrationVerdict: "pass",
    }),
    NOW,
  );
  assert.ok(progress);
  assert.equal(progress.phase, "done");
  assert.equal(progress.phaseLabel, "完成");
  assert.equal(progress.doneUnits, 2);
  assert.equal(progress.mergedUnits, 2);
});

test("单元行推导开发/评审/合并状态与轮次", () => {
  const progress = deriveSwarmProgress(
    swarmSession({
      unitCount: 2,
      units: { "1": ["a.ts"], "2": ["b.ts"] },
      verdicts: { "1": "pass" },
      merged: ["1"],
      rounds: { "review_unit:1": 2 },
    }, {
      subagents: [
        devAgent(1, 2, "登录", "completed"),
        devAgent(2, 2, "注册", "running"),
      ],
    }),
    NOW,
  );
  assert.ok(progress);

  const first = progress.units[0]!;
  assert.equal(first.dev, "done");
  assert.equal(first.review, "passed");
  assert.equal(first.merge, "merged");
  assert.equal(first.rounds, 2);
  assert.equal(first.title, "登录");

  const second = progress.units[1]!;
  assert.equal(second.dev, "running");
  assert.equal(second.review, "pending");
  assert.equal(second.merge, "pending");
  assert.equal(second.rounds, 0);
  assert.equal(second.title, "注册");
});

test("review 消息或 verdict changes 推导待评审/待修改", () => {
  const changes = deriveSwarmProgress(
    swarmSession({ unitCount: 1, verdicts: { "1": "changes" } }, {
      subagents: [devAgent(1, 1, "登录", "completed")],
    }),
    NOW,
  );
  assert.ok(changes);
  assert.equal(changes.units[0]!.review, "changes");
  assert.equal(changes.phase, "review");

  const waiting = deriveSwarmProgress(
    makeSession({
      workflow: { skill: "swarm", startedAt: START, swarm: { unitCount: 1 } },
      subagents: [devAgent(1, 1, "登录", "completed")],
      messages: [reviewMessage(1)],
    }),
    NOW,
  );
  assert.ok(waiting);
  assert.equal(waiting.units[0]!.review, "waiting");
});

test("mergeFailed 进入失败并显示冲突文件", () => {
  const progress = deriveSwarmProgress(
    swarmSession({
      unitCount: 2,
      verdicts: { "1": "pass", "2": "pass" },
      merged: ["1"],
      mergeFailed: "单元 2 合并冲突",
      mergeConflicts: ["src/app.ts"],
    }),
    NOW,
  );
  assert.ok(progress);
  assert.equal(progress.phase, "failed");
  assert.equal(progress.failed, true);
  assert.equal(progress.units[1]!.merge, "conflict");
  assert.ok(progress.message?.includes("src/app.ts"));
  assert.ok(progress.message?.includes("单元 2"));
});

test("needs_input 暂停并显示等待确认", () => {
  const progress = deriveSwarmProgress(
    swarmSession({ unitCount: 1, verdicts: { "1": "pass" } }, {
      phase: "needs_input",
      pending: {
        requestId: "req",
        kind: "permission",
        toolName: "Bash",
        inputPreview: "ls",
      },
    }),
    NOW,
  );
  assert.ok(progress);
  assert.equal(progress.phase, "paused");
  assert.equal(progress.paused, true);
  assert.equal(progress.phaseLabel, "等待确认");
  assert.ok(progress.message?.includes("等待确认"));
});

test("phase failed / stopped 文案明确", () => {
  const failed = deriveSwarmProgress(
    swarmSession({ unitCount: 1 }, { phase: "failed", lastError: "模型超时" }),
    NOW,
  );
  assert.ok(failed);
  assert.equal(failed.phase, "failed");
  assert.equal(failed.phaseLabel, "失败");
  assert.equal(failed.failed, true);
  assert.ok(failed.message?.includes("模型超时"));

  const stopped = deriveSwarmProgress(
    swarmSession({ unitCount: 1 }, { phase: "stopped" }),
    NOW,
  );
  assert.ok(stopped);
  assert.equal(stopped.phase, "stopped");
  assert.equal(stopped.phaseLabel, "已停止");
  assert.equal(stopped.stopped, true);
  assert.ok(stopped.message?.includes("停止"));
});

test("swarm 字段缺失、非法时间和非法 unitCount 不抛错", () => {
  const cases: Session[] = [
    makeSession({ workflow: { skill: "swarm", startedAt: "not-a-date" } }),
    makeSession({ workflow: { skill: "swarm", startedAt: START }, subagents: undefined, messages: undefined }),
    swarmSession({ unitCount: 0 }),
    swarmSession({ unitCount: Number.NaN }),
    swarmSession({ unitCount: -3 }),
    swarmSession({ units: { bad: ["a.ts"] }, verdicts: { x: "pass" }, rounds: { "review_unit:no": 1 } }),
  ];
  for (const session of cases) {
    assert.doesNotThrow(() => deriveSwarmProgress(session, NOW));
  }
  const invalidTime = deriveSwarmProgress(cases[0]!, NOW);
  assert.ok(invalidTime);
  assert.equal(invalidTime.elapsedMs, 0);
});

test("parseAgentTag 识别 swarm 标签", () => {
  const tag = parseAgentTag("[wf:swarm:2/3:dev] 登录接口");
  assert.ok(tag);
  assert.equal(tag.skill, "swarm");
  assert.equal(tag.unit, 2);
  assert.equal(tag.total, 3);
  assert.equal(tag.role, "dev");
  assert.equal(tag.title, "登录接口");
});

test("detectWorkflowSkill：swarm 末尾 token/斜杠/大小写，词内子串不触发", () => {
  assert.equal(detectWorkflowSkill("拆成集群 swarm"), "swarm");
  assert.equal(detectWorkflowSkill("帮我实现 swarm。"), "swarm");
  assert.equal(detectWorkflowSkill("SWARM"), "swarm");
  assert.equal(detectWorkflowSkill("/swarm 做这个"), "swarm");

  assert.equal(detectWorkflowSkill("fooswarm"), null);
  assert.equal(detectWorkflowSkill("swarms"), null);
  assert.equal(detectWorkflowSkill("swarmish"), null);
  assert.equal(detectWorkflowSkill("用 swarm 模式"), null);

  // 旧工作流行为不变。
  assert.equal(detectWorkflowSkill("prl"), "prl");
  assert.equal(detectWorkflowSkill("ser"), "ser");
  assert.equal(detectWorkflowSkill("plan"), "plan");
  assert.equal(detectWorkflowSkill("discuss"), "discuss");
  assert.equal(detectWorkflowSkill("dis-prl"), "dis-prl");
  assert.equal(detectWorkflowSkill("prl-role"), "prl-role");
});

test("WORKFLOW_OPTIONS：swarm 紧跟 prl，带强调色和说明", () => {
  const values = WORKFLOW_OPTIONS.map((option) => option.value);
  assert.deepEqual(values.slice(0, 3), ["", "prl", "swarm"]);
  const swarm = WORKFLOW_OPTIONS.find((option) => option.value === "swarm");
  assert.ok(swarm);
  assert.equal(swarm.tone, "swarm");
  assert.match(swarm.description, /worktree/);
});

test("上一轮工作流的 plan/review 消息不污染新一轮 swarm 进度", () => {
  const earlier = "2025-12-31T23:59:00.000Z";
  const oldPlan: Transcript = {
    id: "old-plan",
    role: "assistant",
    text: "",
    kind: "plan",
    at: earlier,
  };
  const oldReview = { ...reviewMessage(1), id: "old-review", at: earlier };

  const exploring = deriveSwarmProgress(
    swarmSession(undefined, { messages: [oldPlan] }),
    NOW,
  );
  assert.equal(exploring?.phase, "explore");

  const reviewing = deriveSwarmProgress(
    swarmSession({ decomposed: true, unitCount: 1 }, { messages: [oldReview] }),
    NOW,
  );
  assert.equal(reviewing?.units[0]?.review, "pending");
});

test("自动合并冲突（只有 mergeConflicts、未标 mergeFailed）显示冲突和冲突文件", () => {
  const progress = deriveSwarmProgress(
    swarmSession({
      decomposed: true,
      unitCount: 2,
      verdicts: { "1": "pass", "2": "pass" },
      merged: ["1"],
      mergeOrder: ["1"],
      mergeConflicts: ["src/a.ts", "src/b.ts"],
    }),
    NOW,
  );
  assert.equal(progress?.units[0]?.merge, "merged");
  assert.equal(progress?.units[1]?.merge, "conflict");
  assert.match(progress?.message ?? "", /合并冲突/);
  assert.match(progress?.message ?? "", /src\/a\.ts/);
});

test("swarm 标签允许最多 256 个单元，prl 仍限制 50", () => {
  assert.equal(parseAgentTag("[wf:swarm:60/60:dev] 大任务")?.total, 60);
  assert.equal(parseAgentTag("[wf:swarm:256/256:dev] 上限")?.total, 256);
  assert.equal(parseAgentTag("[wf:swarm:257/257:dev] 超出"), null);
  assert.equal(parseAgentTag("[wf:prl:51/51:dev] 旧上限"), null);
});
