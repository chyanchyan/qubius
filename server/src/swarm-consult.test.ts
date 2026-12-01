import assert from "node:assert/strict";
import test from "node:test";
import { detectWorkflowSkill } from "./status.js";
import {
  createSwarmConsultServer,
  MAX_SWARM_INTEGRATION_ROUNDS,
  MAX_SWARM_PLAN_CALLS,
  runSwarmTool,
  SWARM_CONSULT_SERVER_NAME,
  type SwarmConsultDeps,
} from "./swarm-consult.js";
import { MAX_SWARM_REVIEW_ROUNDS } from "./swarm-role.js";
import type { SwarmWorkflowState } from "./types.js";

/**
 * 假 deps：把状态、令牌和计数都放在内存里，行为尽量贴近 runtime 的真实实现，
 * 但不访问文件、git 或网络。用于验证门禁、轮次、合并和晚到结果。
 */
interface Harness {
  deps: SwarmConsultDeps;
  state: SwarmWorkflowState;
  setState: (patch: SwarmWorkflowState) => void;
  invalidateTokens: () => void;
  /** 最近一次传给主模型的拆解/评审 prompt，用于断言动态上限。 */
  readonly lastConsultPrompt: string;
  hooks: { onConsult?: () => void };
  calls: {
    consult: number;
    readUnitDiff: number;
    readFullDiff: number;
    nextReviewRound: number;
    nextPlanCall: number;
    beginPlan: number;
    recordPlan: number;
    recordReview: number;
    recordFailure: number;
    merge: number;
    patchState: number;
    resetPlan: number;
  };
}

function makeHarness(options: {
  state?: SwarmWorkflowState;
  active?: boolean;
  consultText?: string;
  diffText?: string;
  mergeResults?: Record<number, { ok: boolean; conflicts: string[]; reason?: string }>;
  /** 项目级 swarm 单元上限；默认取服务端默认值 8。 */
  swarmMaxUnits?: number;
  /** 工作流基线；传空串表示非 git 工作区。 */
  baseCommit?: string;
  /** 单元 diff 里清单外但确有改动的路径。 */
  uncovered?: string[];
  /** readUnitDiff 是否来自可用的独立工作区；false 表示已降级。 */
  isolated?: boolean;
} = {}): Harness {
  let state: SwarmWorkflowState = { ...(options.state ?? {}) };
  let active = options.active ?? true;
  let lastConsultPrompt = "";
  const calls: Harness["calls"] = {
    consult: 0,
    readUnitDiff: 0,
    readFullDiff: 0,
    nextReviewRound: 0,
    nextPlanCall: 0,
    beginPlan: 0,
    recordPlan: 0,
    recordReview: 0,
    recordFailure: 0,
    merge: 0,
    patchState: 0,
    resetPlan: 0,
  };
  const hooks: Harness["hooks"] = {};
  const planTokens = new Set<string>();
  const reviewTokens = new Map<string, { key: string }>();
  const workspaces = new Map<number, {
    id: string;
    unitIndex: number;
    cwd: string;
    branch: string;
    baseCommit: string;
    projectPath: string;
    dataDir: string;
  }>();
  let seq = 0;

  const deps: SwarmConsultDeps = {
    active: () => active,
    getSwarmUnitLimit: () => options.swarmMaxUnits ?? 8,
    request: () => "原始需求",
    signal: new AbortController().signal,
    redact: (text) => text,
    state: () => (active ? state : undefined),
    patchState: (patch) => {
      calls.patchState += 1;
      state = { ...state, ...patch };
    },
    beginPlan: () => {
      calls.beginPlan += 1;
      if (!active) return undefined;
      const token = `plan-${++seq}`;
      planTokens.add(token);
      return token;
    },
    releasePlanToken: (token) => {
      planTokens.delete(token);
    },
    nextPlanCall: () => {
      calls.nextPlanCall += 1;
      if ((state.planCalls ?? 0) >= MAX_SWARM_PLAN_CALLS) {
        return { count: MAX_SWARM_PLAN_CALLS + 1, limit: MAX_SWARM_PLAN_CALLS };
      }
      const count = (state.planCalls ?? 0) + 1;
      state = { ...state, planCalls: count };
      return { count, limit: MAX_SWARM_PLAN_CALLS };
    },
    nextReviewRound: (input) => {
      calls.nextReviewRound += 1;
      const key = input.kind === "review_unit"
        ? `review_unit:${input.unitIndex}`
        : "review_integration";
      const used = state.rounds?.[key] ?? 0;
      let pending = 0;
      for (const entry of reviewTokens.values()) {
        if (entry.key === key) pending += 1;
      }
      const next = used + pending + 1;
      const baseLimit = input.kind === "review_unit"
        ? MAX_SWARM_REVIEW_ROUNDS
        : MAX_SWARM_INTEGRATION_ROUNDS;
      const limit = baseLimit + (state.allowance?.[key] ?? 0);
      if (next > limit) return { round: next, limit };
      const token = `review-${++seq}`;
      reviewTokens.set(token, { key });
      return { round: next, token, limit };
    },
    releaseToken: (token) => {
      reviewTokens.delete(token);
    },
    beginWait: (input) => ({ ...input, startedAt: new Date().toISOString() }),
    endWait: () => undefined,
    baseCommit: async () => options.baseCommit ?? "base-sha",
    createWorkspace: async (unitIndex) => {
      const workspace = {
        id: `ws-${unitIndex}`,
        unitIndex,
        cwd: `/tmp/wt/u${unitIndex}`,
        branch: `swarm/u${unitIndex}`,
        baseCommit: "base-sha",
        projectPath: "/tmp/project",
        dataDir: "/tmp/qubius",
      };
      workspaces.set(unitIndex, workspace);
      return workspace;
    },
    removeWorkspace: async (unitIndex) => {
      workspaces.delete(unitIndex);
    },
    workspace: (unitIndex) => workspaces.get(unitIndex),
    readUnitDiff: async () => {
      calls.readUnitDiff += 1;
      return {
        text: options.diffText ?? "diff --git a/src/a.ts b/src/a.ts",
        ...(options.uncovered && options.uncovered.length > 0
          ? { uncovered: options.uncovered }
          : {}),
        ...(options.isolated !== undefined ? { isolated: options.isolated } : {}),
      };
    },
    readFullDiff: async () => {
      calls.readFullDiff += 1;
      return { text: options.diffText ?? "diff --git a/src/a.ts b/src/a.ts" };
    },
    mergeUnit: async (unitIndex) => {
      calls.merge += 1;
      return options.mergeResults?.[unitIndex] ?? { ok: true, conflicts: [] };
    },
    fieldGuideRead: async () => "",
    fieldGuideAppend: async (text) => ({ ok: true, text }),
    consult: async (input) => {
      calls.consult += 1;
      lastConsultPrompt = input.prompt;
      hooks.onConsult?.();
      return { text: options.consultText ?? "结论：PASS" };
    },
    recordPlan: (input) => {
      calls.recordPlan += 1;
      if (input.token !== undefined) {
        if (!planTokens.has(input.token)) return false;
        planTokens.delete(input.token);
      } else if (!active) {
        return false;
      }
      return true;
    },
    recordReview: (input) => {
      calls.recordReview += 1;
      if (input.token !== undefined) {
        if (!reviewTokens.has(input.token)) return false;
        reviewTokens.delete(input.token);
      } else if (!active) {
        return false;
      }
      const key = input.unit
        ? `review_unit:${input.unit.index}`
        : input.integration
          ? "review_integration"
          : undefined;
      const rounds = key && input.round !== undefined
        ? { ...(state.rounds ?? {}), [key]: Math.max(state.rounds?.[key] ?? 0, input.round) }
        : state.rounds;
      const next: SwarmWorkflowState = { ...state };
      if (rounds) next.rounds = rounds;
      const reviewedUnit = input.unit;
      if (reviewedUnit) {
        next.verdicts = { ...(state.verdicts ?? {}), [String(reviewedUnit.index)]: input.verdict };
        if (input.verdict === "pass") {
          next.stale = (state.stale ?? []).filter((value) => value !== String(reviewedUnit.index));
        }
      }
      if (input.integration) next.integrationVerdict = input.verdict;
      state = next;
      return true;
    },
    recordFailure: (input) => {
      calls.recordFailure += 1;
      if (input.token !== undefined) {
        planTokens.delete(input.token);
        reviewTokens.delete(input.token);
      }
    },
    noteOutput: () => undefined,
    resetPlan: ({ units }) => {
      calls.resetPlan += 1;
      const unitsMap: Record<string, string[]> = {};
      const dependsOn: Record<string, number[]> = {};
      const unitsMeta: NonNullable<SwarmWorkflowState["unitsMeta"]> = {};
      for (const unit of units) {
        if (unit.files && unit.files.length > 0) unitsMap[String(unit.index)] = unit.files;
        if (unit.dependsOn && unit.dependsOn.length > 0) {
          dependsOn[String(unit.index)] = unit.dependsOn;
        }
        unitsMeta[String(unit.index)] = {
          title: unit.title,
          ...(unit.dependsOn && unit.dependsOn.length > 0 ? { dependsOn: unit.dependsOn } : {}),
          ...(unit.shared ? { shared: unit.shared } : {}),
          ...(unit.tier ? { tier: unit.tier } : {}),
        };
      }
      state = {
        ...state,
        decomposed: true,
        unitCount: units.length,
        units: unitsMap,
        dependsOn,
        unitsMeta,
        verdicts: {},
        rounds: {},
        merged: [],
        mergeOrder: [],
        mergeComplete: false,
        mergeFailed: undefined,
        mergeConflicts: undefined,
        integrationVerdict: undefined,
        stale: [],
        allowance: {},
        phase: "decompose",
      };
    },
  };

  return {
    deps,
    get state() {
      return state;
    },
    setState: (patch) => {
      state = { ...state, ...patch };
    },
    invalidateTokens: () => {
      planTokens.clear();
      reviewTokens.clear();
    },
    get lastConsultPrompt() {
      return lastConsultPrompt;
    },
    hooks,
    calls,
  };
}

function allPassState(overrides: SwarmWorkflowState = {}): SwarmWorkflowState {
  return {
    decomposed: true,
    unitCount: 3,
    units: { "1": ["src/a.ts"], "2": ["src/b.ts"], "3": ["src/c.ts"] },
    dependsOn: { "2": [1], "3": [1] },
    unitsMeta: { "1": { title: "A" }, "2": { title: "B" }, "3": { title: "C" } },
    verdicts: { "1": "pass", "2": "pass", "3": "pass" },
    ...overrides,
  };
}

function textOf(result: { content: Array<{ text: string }> }): string {
  return result.content.map((part) => part.text).join("\n");
}

/* ------------------------------------------------------------------ *
 * 检测
 * ------------------------------------------------------------------ */

test("detectWorkflowSkill 识别 swarm，且不改变旧工作流行为", () => {
  assert.equal(detectWorkflowSkill("做这个 swarm"), "swarm");
  assert.equal(detectWorkflowSkill("/swarm"), "swarm");
  assert.equal(detectWorkflowSkill("/swarm 实现登录"), "swarm");
  assert.equal(detectWorkflowSkill("SWARM"), "swarm");
  assert.equal(detectWorkflowSkill("做这个 Swarm。"), "swarm");
  // 词内子串不算（前面紧邻字母）。
  assert.equal(detectWorkflowSkill("fooswarm"), null);
  assert.equal(detectWorkflowSkill("swarms"), null);
  // 旧 token 行为不变。
  assert.equal(detectWorkflowSkill("做这个 prl"), "prl");
  assert.equal(detectWorkflowSkill("ser"), "ser");
  assert.equal(detectWorkflowSkill("做这个 plan"), "plan");
  // "the plan" 虽然 "plan" 前有空格满足独立 token 正则，但 status.ts 的
  // latinWordBefore() 会把前面紧邻拉丁单词的 plan 排除，因此返回 null。
  assert.equal(detectWorkflowSkill("the plan"), null);
  assert.equal(detectWorkflowSkill("discuss"), "discuss");
  assert.equal(detectWorkflowSkill("dis-prl"), "dis-prl");
  assert.equal(detectWorkflowSkill("prl-role"), "prl-role");
});

/* ------------------------------------------------------------------ *
 * 未拆解时的门禁
 * ------------------------------------------------------------------ */

test("未拆解时单元评审、集成评审、合并全部拒绝，且不读 diff / 调模型 / 记轮次", async () => {
  const h = makeHarness({ state: {} });
  const review = await runSwarmTool("swarm_review_unit", { unitIndex: 1, unitTitle: "A" }, h.deps);
  assert.equal(review.isError, true);
  const integration = await runSwarmTool("swarm_integration_review", {}, h.deps);
  assert.equal(integration.isError, true);
  const merge = await runSwarmTool("swarm_merge_unit", { unitIndex: 1 }, h.deps);
  assert.equal(merge.isError, true);
  assert.equal(h.calls.consult, 0);
  assert.equal(h.calls.readUnitDiff, 0);
  assert.equal(h.calls.readFullDiff, 0);
  assert.equal(h.calls.nextReviewRound, 0);
  assert.equal(h.calls.merge, 0);
});

/* ------------------------------------------------------------------ *
 * 依赖与越界
 * ------------------------------------------------------------------ */

test("前置单元未 PASS 时拒绝该单元评审；越界序号拒绝，均不读 diff / 调模型", async () => {
  const h = makeHarness({
    state: {
      decomposed: true,
      unitCount: 2,
      units: { "1": ["a.ts"], "2": ["b.ts"] },
      dependsOn: { "2": [1] },
      verdicts: {},
    },
  });
  const blocked = await runSwarmTool("swarm_review_unit", { unitIndex: 2, unitTitle: "B" }, h.deps);
  assert.equal(blocked.isError, true);
  assert.match(textOf(blocked), /前置单元 1/);
  const outOfRange = await runSwarmTool("swarm_review_unit", { unitIndex: 3, unitTitle: "C" }, h.deps);
  assert.equal(outOfRange.isError, true);
  assert.match(textOf(outOfRange), /超出|不存在/);
  assert.equal(h.calls.consult, 0);
  assert.equal(h.calls.readUnitDiff, 0);
  assert.equal(h.calls.nextReviewRound, 0);
});

/* ------------------------------------------------------------------ *
 * 合并顺序与集成前置
 * ------------------------------------------------------------------ */

test("合并必须按依赖拓扑序；未全部合并时集成被拒", async () => {
  const h = makeHarness({ state: allPassState() });
  const integration = await runSwarmTool("swarm_integration_review", {}, h.deps);
  assert.equal(integration.isError, true);
  assert.match(textOf(integration), /尚未合并/);
  assert.equal(h.calls.readFullDiff, 0);
  assert.equal(h.calls.consult, 0);

  // 下一个应合并单元是 1；先合 2 / 3 都被拒。
  for (const index of [2, 3]) {
    const early = await runSwarmTool("swarm_merge_unit", { unitIndex: index }, h.deps);
    assert.equal(early.isError, true);
    assert.match(textOf(early), /依赖顺序|下一个应合并单元/);
  }
  assert.equal(h.calls.merge, 0);

  const first = await runSwarmTool("swarm_merge_unit", { unitIndex: 1 }, h.deps);
  assert.equal(first.isError, undefined);
  assert.deepEqual(h.state.merged, ["1"]);
  assert.deepEqual(h.state.mergeOrder, ["1"]);

  // 1 合并后，2 和 3 都就绪，按编号先 2。
  const three = await runSwarmTool("swarm_merge_unit", { unitIndex: 3 }, h.deps);
  assert.equal(three.isError, true);
  const two = await runSwarmTool("swarm_merge_unit", { unitIndex: 2 }, h.deps);
  assert.equal(two.isError, undefined);
  const last = await runSwarmTool("swarm_merge_unit", { unitIndex: 3 }, h.deps);
  assert.equal(last.isError, undefined);
  assert.deepEqual(h.state.mergeOrder, ["1", "2", "3"]);
  assert.equal(h.state.mergeComplete, true);
  assert.equal(h.state.phase, "merge");
});

test("单元未全部 PASS 时拒绝合并与集成评审，且不调用 git / 不读 diff / 不调模型", async () => {
  const h = makeHarness({
    state: {
      decomposed: true,
      unitCount: 2,
      units: { "1": ["a.ts"], "2": ["b.ts"] },
      dependsOn: {},
      unitsMeta: { "1": { title: "A" }, "2": { title: "B" } },
      // 单元 2 还没通过，即便单元 1 已 PASS 也不能开始合并。
      verdicts: { "1": "pass", "2": "changes" },
    },
  });
  const merge = await runSwarmTool("swarm_merge_unit", { unitIndex: 1 }, h.deps);
  assert.equal(merge.isError, true);
  assert.match(textOf(merge), /单元 2 尚未通过评审/);
  const integration = await runSwarmTool("swarm_integration_review", {}, h.deps);
  assert.equal(integration.isError, true);
  assert.match(textOf(integration), /单元 2 尚未通过评审/);
  assert.equal(h.calls.merge, 0);
  assert.equal(h.calls.readFullDiff, 0);
  assert.equal(h.calls.consult, 0);
  assert.equal(h.calls.nextReviewRound, 0);
});

test("合并冲突不标记 merged；confirm 才标记；fail 设置 mergeFailed 并拒绝集成", async () => {
  const h = makeHarness({
    state: allPassState({ unitCount: 1, units: { "1": ["a.ts"] }, dependsOn: {}, unitsMeta: { "1": { title: "A" } } }),
    mergeResults: { 1: { ok: false, conflicts: ["a.ts"] } },
  });
  const conflict = await runSwarmTool("swarm_merge_unit", { unitIndex: 1 }, h.deps);
  assert.equal(conflict.isError, true);
  assert.match(textOf(conflict), /a\.ts/);
  assert.equal(h.state.merged, undefined);
  assert.deepEqual(h.state.mergeConflicts, ["a.ts"]);

  const confirm = await runSwarmTool("swarm_merge_unit", { unitIndex: 1, mode: "confirm" }, h.deps);
  assert.equal(confirm.isError, undefined);
  assert.deepEqual(h.state.merged, ["1"]);
  assert.equal(h.state.mergeComplete, true);
  // confirm 不调用 git。
  assert.equal(h.calls.merge, 1);

  const failed = makeHarness({
    state: allPassState({ unitCount: 1, units: { "1": ["a.ts"] }, dependsOn: {}, unitsMeta: { "1": { title: "A" } } }),
    mergeResults: { 1: { ok: false, conflicts: ["a.ts"] } },
  });
  await runSwarmTool("swarm_merge_unit", { unitIndex: 1 }, failed.deps);
  const failResult = await runSwarmTool(
    "swarm_merge_unit",
    { unitIndex: 1, mode: "fail", reason: "无法解决冲突" },
    failed.deps,
  );
  assert.equal(failResult.isError, undefined);
  assert.equal(failed.state.mergeFailed, "无法解决冲突");
  assert.equal(failed.state.phase, "failed");
  // fail 之后即使其它条件满足，集成评审也被拒。
  failed.setState({ merged: ["1"], mergeOrder: ["1"], mergeComplete: true });
  const blocked = await runSwarmTool("swarm_integration_review", {}, failed.deps);
  assert.equal(blocked.isError, true);
  assert.match(textOf(blocked), /合并失败/);
});

/* ------------------------------------------------------------------ *
 * 集成评审：退回与通过
 * ------------------------------------------------------------------ */

test("集成退回按阻塞项归因：stale、allowance、合并回退；修复后集成 PASS 进入 done", async () => {
  const state: SwarmWorkflowState = {
    decomposed: true,
    unitCount: 2,
    units: { "1": ["src/a.ts"], "2": ["src/b.ts"] },
    dependsOn: { "2": [1] },
    unitsMeta: { "1": { title: "A" }, "2": { title: "B" } },
    verdicts: { "1": "pass", "2": "pass" },
    merged: ["1", "2"],
    mergeOrder: ["1", "2"],
    mergeComplete: true,
    rounds: { "review_unit:1": 5, "review_unit:2": 5 },
  };
  const h = makeHarness({
    state,
    consultText: "问题\n- [阻塞] src/a.ts:10 需要修改\n结论：CHANGES_REQUESTED",
  });
  const changes = await runSwarmTool("swarm_integration_review", {}, h.deps);
  assert.equal(changes.isError, undefined);
  assert.equal(h.calls.readFullDiff, 1);
  assert.equal(h.calls.consult, 1);
  assert.deepEqual(h.state.stale, ["1"]);
  assert.equal(h.state.allowance?.["review_unit:1"], MAX_SWARM_REVIEW_ROUNDS);
  // 单元 1 及其传递依赖者（单元 2）都从合并记录移除。
  assert.deepEqual(h.state.merged, []);
  assert.deepEqual(h.state.mergeOrder, []);
  assert.equal(h.state.mergeComplete, false);
  assert.equal(h.state.integrationVerdict, "changes");
  assert.equal(h.state.phase, "review");
  assert.equal(h.state.rounds?.review_integration, 1);

  // allowance 让已用满 5 轮的单元可以进入第 6 轮。
  const h2 = makeHarness({
    state: { ...state, stale: ["1"], allowance: { "review_unit:1": MAX_SWARM_REVIEW_ROUNDS } },
    consultText: "结论：PASS",
  });
  const reReview = await runSwarmTool("swarm_review_unit", { unitIndex: 1, unitTitle: "A" }, h2.deps);
  assert.equal(reReview.isError, undefined);
  assert.equal(h2.calls.readUnitDiff, 1);
  assert.equal(h2.state.rounds?.["review_unit:1"], 6);
  assert.deepEqual(h2.state.verdicts, { "1": "pass", "2": "pass" });
  // 复审 PASS 后从 stale 移除。
  assert.deepEqual(h2.state.stale, []);

  // 集成通过后 phase=done。
  const pass = makeHarness({
    state: {
      decomposed: true,
      unitCount: 2,
      units: { "1": ["src/a.ts"], "2": ["src/b.ts"] },
      verdicts: { "1": "pass", "2": "pass" },
      merged: ["1", "2"],
      mergeOrder: ["1", "2"],
      mergeComplete: true,
    },
    consultText: "结论：PASS",
  });
  const passed = await runSwarmTool("swarm_integration_review", {}, pass.deps);
  assert.equal(passed.isError, undefined);
  assert.equal(pass.state.integrationVerdict, "pass");
  assert.equal(pass.state.phase, "done");
  assert.deepEqual(pass.state.stale, []);
  assert.equal(pass.state.rounds?.review_integration, 1);
});

/* ------------------------------------------------------------------ *
 * 轮次与调用上限
 * ------------------------------------------------------------------ */

test("单元评审第 6 轮（无 allowance）拒绝且不读 diff；allowance 后放行", async () => {
  const h = makeHarness({
    state: {
      decomposed: true,
      unitCount: 1,
      units: { "1": ["a.ts"] },
      unitsMeta: { "1": { title: "A" } },
      verdicts: {},
      rounds: { "review_unit:1": MAX_SWARM_REVIEW_ROUNDS },
    },
    consultText: "结论：PASS",
  });
  const blocked = await runSwarmTool("swarm_review_unit", { unitIndex: 1, unitTitle: "A" }, h.deps);
  assert.equal(blocked.isError, true);
  assert.match(textOf(blocked), /最多 5 轮/);
  assert.equal(h.calls.readUnitDiff, 0);
  assert.equal(h.calls.consult, 0);
  assert.equal(h.state.rounds?.["review_unit:1"], MAX_SWARM_REVIEW_ROUNDS);

  h.setState({ allowance: { "review_unit:1": MAX_SWARM_REVIEW_ROUNDS } });
  const allowed = await runSwarmTool("swarm_review_unit", { unitIndex: 1, unitTitle: "A" }, h.deps);
  assert.equal(allowed.isError, undefined);
  assert.equal(h.calls.readUnitDiff, 1);
  assert.equal(h.calls.consult, 1);
  assert.equal(h.state.rounds?.["review_unit:1"], MAX_SWARM_REVIEW_ROUNDS + 1);
});

test("拆解调用第 11 次被拒，且不再调用主模型", async () => {
  const h = makeHarness({ state: { planCalls: MAX_SWARM_PLAN_CALLS } });
  const result = await runSwarmTool("swarm_decompose", { context: "探索简报" }, h.deps);
  assert.equal(result.isError, true);
  assert.match(textOf(result), /最多调用 10 次/);
  assert.equal(h.calls.consult, 0);
  assert.equal(h.calls.beginPlan, 0);
  assert.equal(h.calls.recordFailure, 0);
});

test("重新拆解清空旧 verdicts / merged / stale，保留 planCalls 与 request", async () => {
  const h = makeHarness({
    state: {
      decomposed: true,
      unitCount: 2,
      units: { "1": ["old-a.ts"], "2": ["old-b.ts"] },
      verdicts: { "1": "pass", "2": "changes" },
      merged: ["1", "2"],
      mergeOrder: ["1", "2"],
      mergeComplete: true,
      stale: ["2"],
      allowance: { "review_unit:2": 5 },
      planCalls: 0,
      request: { text: "原始需求", extra: [{ id: "m1", text: "补充" }] },
    },
    consultText: JSON.stringify([
      { title: "A", files: ["a.ts"] },
      { title: "B", files: ["b.ts"], dependsOn: [1] },
    ]),
  });
  const result = await runSwarmTool("swarm_decompose", { context: "探索简报" }, h.deps);
  assert.equal(result.isError, undefined);
  assert.equal(h.calls.resetPlan, 1);
  assert.equal(h.calls.recordPlan, 1);
  assert.equal(h.calls.consult, 1);
  assert.equal(h.state.decomposed, true);
  assert.equal(h.state.unitCount, 2);
  assert.deepEqual(h.state.verdicts, {});
  assert.deepEqual(h.state.merged, []);
  assert.deepEqual(h.state.mergeOrder, []);
  assert.equal(h.state.mergeComplete, false);
  assert.deepEqual(h.state.stale, []);
  assert.deepEqual(h.state.allowance, {});
  assert.equal(h.state.phase, "decompose");
  assert.equal(h.state.planCalls, 1);
  assert.deepEqual(h.state.request, { text: "原始需求", extra: [{ id: "m1", text: "补充" }] });
});

/* ------------------------------------------------------------------ *
 * 拆解单元数上限：取项目并行上限
 * ------------------------------------------------------------------ */

test("拆解单元数上限取项目 swarm 配置，未配置默认 8", async () => {
  const units = (count: number) =>
    JSON.stringify(Array.from({ length: count }, (_, index) => ({ title: `单元${index + 1}` })));

  // 未配置项目上限：默认 8；默认拆 4 个。
  const fallback = makeHarness({ consultText: units(10) });
  const first = await runSwarmTool("swarm_decompose", { context: "探索简报" }, fallback.deps);
  assert.equal(first.isError, undefined);
  assert.equal(fallback.state.unitCount, 8);
  assert.match(fallback.lastConsultPrompt, /输出 1-8 个/);
  assert.match(fallback.lastConsultPrompt, /没有特别理由时输出 4 个/);

  // 项目配置 3：上限 3，默认拆 3 个。
  const capped = makeHarness({ swarmMaxUnits: 3, consultText: units(6) });
  await runSwarmTool("swarm_decompose", { context: "探索简报" }, capped.deps);
  assert.equal(capped.state.unitCount, 3);
  assert.match(capped.lastConsultPrompt, /输出 1-3 个/);
  assert.match(capped.lastConsultPrompt, /没有特别理由时输出 3 个/);

  // 显式 maxUnits 超过项目上限时截断到项目上限。
  const explicit = makeHarness({ swarmMaxUnits: 3, consultText: units(8) });
  await runSwarmTool("swarm_decompose", { context: "探索简报", maxUnits: 10 }, explicit.deps);
  assert.equal(explicit.state.unitCount, 3);

  // 显式 maxUnits 小于项目上限时按显式值。
  const smaller = makeHarness({ swarmMaxUnits: 8, consultText: units(4) });
  await runSwarmTool("swarm_decompose", { context: "探索简报", maxUnits: 1 }, smaller.deps);
  assert.equal(smaller.state.unitCount, 1);

  // 项目上限大于 8 时不再有固定的 8 个上限。
  const wide = makeHarness({ swarmMaxUnits: 10, consultText: units(10) });
  await runSwarmTool("swarm_decompose", { context: "探索简报" }, wide.deps);
  assert.equal(wide.state.unitCount, 10);

  // 非法项目上限回退默认 8。
  const invalid = makeHarness({ swarmMaxUnits: 0, consultText: units(10) });
  await runSwarmTool("swarm_decompose", { context: "探索简报" }, invalid.deps);
  assert.equal(invalid.state.unitCount, 8);
  assert.match(invalid.lastConsultPrompt, /输出 1-8 个/);
});

/* ------------------------------------------------------------------ *
 * 晚到结果
 * ------------------------------------------------------------------ */

test("评审令牌失效时结果整体丢弃，状态不变", async () => {
  const h = makeHarness({
    state: {
      decomposed: true,
      unitCount: 1,
      units: { "1": ["a.ts"] },
      unitsMeta: { "1": { title: "A" } },
      verdicts: {},
    },
    consultText: "结论：PASS",
  });
  // 主模型调用期间工作流被换走：晚到的记录令牌已失效。
  h.hooks.onConsult = () => h.invalidateTokens();
  const result = await runSwarmTool("swarm_review_unit", { unitIndex: 1, unitTitle: "A" }, h.deps);
  assert.equal(result.isError, true);
  assert.match(textOf(result), /已失效|已丢弃/);
  assert.deepEqual(h.state.verdicts, {});
  assert.equal(h.state.rounds, undefined);
});

/* ------------------------------------------------------------------ *
 * 创建 / 读取 / 报告
 * ------------------------------------------------------------------ */

test("创建单元工作区要求已拆解且返回 cwd；再次创建返回已有工作区", async () => {
  const h = makeHarness({
    state: {
      decomposed: true,
      unitCount: 1,
      units: { "1": ["a.ts"] },
      unitsMeta: { "1": { title: "A" } },
    },
  });
  const created = await runSwarmTool("swarm_create_workspace", { unitIndex: 1 }, h.deps);
  assert.equal(created.isError, undefined);
  assert.match(textOf(created), /\/tmp\/wt\/u1/);
  const again = await runSwarmTool("swarm_create_workspace", { unitIndex: 1 }, h.deps);
  assert.equal(again.isError, undefined);
  assert.match(textOf(again), /已存在/);
});

test("swarm_report_state 只列出已发生的步骤", async () => {
  const h = makeHarness({
    state: {
      decomposed: true,
      unitCount: 2,
      unitsMeta: { "1": { title: "A" }, "2": { title: "B" } },
      verdicts: { "1": "pass" },
      rounds: { "review_unit:1": 2 },
      merged: ["1"],
      mergeOrder: ["1"],
      planCalls: 1,
    },
  });
  const result = await runSwarmTool("swarm_report_state", {}, h.deps);
  assert.equal(result.isError, undefined);
  const text = textOf(result);
  assert.match(text, /单元数：2/);
  assert.match(text, /单元 1 A：pass（评审 2 轮）/);
  assert.match(text, /合并顺序：1/);
  assert.match(text, /集成结论：未完成/);
  assert.match(text, /不要补写/);
});

test("非 git 工作区：拆解在调用主模型前拒绝，不消耗拆解预算", async () => {
  const h = makeHarness({ baseCommit: "" });
  const result = await runSwarmTool("swarm_decompose", { context: "简报" }, h.deps);
  assert.equal(result.isError, true);
  assert.match(textOf(result), /不是 git 仓库/);
  assert.equal(h.calls.nextPlanCall, 0);
  assert.equal(h.calls.consult, 0);
});

test("单元工作区不可用时拒绝评审，不调用主模型", async () => {
  const h = makeHarness({
    state: { decomposed: true, unitCount: 1, unitsMeta: { "1": { title: "A" } } },
    isolated: false,
  });
  const result = await runSwarmTool("swarm_review_unit", { unitIndex: 1, unitTitle: "A" }, h.deps);
  assert.equal(result.isError, true);
  assert.match(textOf(result), /不可用/);
  assert.equal(h.calls.consult, 0);
  assert.equal(h.calls.recordReview, 0);
});

test("清单外改动存在时，主模型 PASS 被改为 CHANGES_REQUESTED", async () => {
  const h = makeHarness({
    state: {
      decomposed: true,
      unitCount: 1,
      units: { "1": ["src/a.ts"] },
      unitsMeta: { "1": { title: "A" } },
    },
    consultText: "结论：PASS",
    uncovered: ["src/other.ts"],
  });
  const result = await runSwarmTool("swarm_review_unit", { unitIndex: 1, unitTitle: "A" }, h.deps);
  assert.equal(result.isError, undefined);
  assert.equal(h.state.verdicts?.["1"], "changes");
  assert.match(textOf(result), /CHANGES_REQUESTED/);
  assert.match(textOf(result), /src\/other\.ts/);
});

test("评审提示从拆解记录补契约 / 验收 / 避免范围", async () => {
  const h = makeHarness({
    state: {
      decomposed: true,
      unitCount: 1,
      unitsMeta: {
        "1": { title: "A", contract: "接口 C", acceptance: "验收 A", avoid: "别碰 X" },
      },
    },
  });
  await runSwarmTool("swarm_review_unit", { unitIndex: 1, unitTitle: "A" }, h.deps);
  assert.match(h.lastConsultPrompt, /接口 C/);
  assert.match(h.lastConsultPrompt, /验收 A/);
  assert.match(h.lastConsultPrompt, /别碰 X/);
});

test("合并返回 reason 且无冲突时按失败原因报告，不标记冲突", async () => {
  const h = makeHarness({
    state: {
      decomposed: true,
      unitCount: 1,
      unitsMeta: { "1": { title: "A" } },
      verdicts: { "1": "pass" },
    },
    mergeResults: { 1: { ok: false, conflicts: [], reason: "单元 1 的工作区尚未创建" } },
  });
  const result = await runSwarmTool("swarm_merge_unit", { unitIndex: 1 }, h.deps);
  assert.equal(result.isError, true);
  assert.match(textOf(result), /工作区尚未创建/);
  assert.equal(h.state.mergeConflicts, undefined);
});

/* ------------------------------------------------------------------ *
 * MCP server schema 冒烟
 * ------------------------------------------------------------------ */

test("createSwarmConsultServer 暴露全部 swarm 工具", () => {
  const h = makeHarness();
  const server = createSwarmConsultServer(h.deps);
  assert.equal(SWARM_CONSULT_SERVER_NAME, "qubius-swarm");
  const instance = server.instance as unknown as {
    _registeredTools: Record<string, unknown>;
  };
  const names = Object.keys(instance._registeredTools).sort();
  assert.deepEqual(
    names,
    [
      "swarm_create_workspace",
      "swarm_decompose",
      "swarm_field_guide",
      "swarm_integration_review",
      "swarm_merge_unit",
      "swarm_read_unit_diff",
      "swarm_remove_workspace",
      "swarm_report_state",
      "swarm_review_unit",
    ].sort(),
  );
});
