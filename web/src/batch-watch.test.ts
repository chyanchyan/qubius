import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_WATCH_SESSIONS,
  WATCH_HISTORY_PAGE_SIZE,
  WATCH_REVIEW_TITLE_PREFIX,
  activeWatchCount,
  defaultWatchSessionIds,
  isWatchInBoard,
  paginateWatches,
  summarizeActions,
  summarizePostReview,
  toggleWatchAction,
  watchCanEditSettings,
  watchExcludedSessionIds,
  watchReadyCount,
  watchReviewSessionIds,
  watchTargetSessionIds,
  watchTitle,
} from "./batch-watch";
import type { BatchWatch } from "./api-batch-watch";
import type { Session } from "./api";

function makeSession(id: string, phase: Session["phase"], extra: Partial<Session> = {}): Session {
  return {
    id,
    projectId: "p1",
    title: id,
    providerId: "prov",
    providerName: "Prov",
    model: "m1",
    effort: "high",
    cwd: "/tmp/p1",
    git: true,
    isolated: false,
    summary: "",
    phase,
    pending: null,
    subagentTotal: 0,
    subagentDone: 0,
    subagents: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...extra,
  };
}

function makeWatch(overrides: Partial<BatchWatch> = {}): BatchWatch {
  return {
    id: "watch-1",
    projectId: "p1",
    providerId: "prov",
    providerName: "Prov",
    model: "m1",
    effort: "high",
    actions: { commit: true, mergeMode: "merge", push: false, deploy: false },
    status: "waiting",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    targetViews: [
      {
        sessionId: "s1",
        title: "会话一",
        currentTitle: "会话一",
        phase: "running",
        ready: false,
      },
      {
        sessionId: "s2",
        title: "会话二",
        currentTitle: "会话二",
        phase: "completed",
        ready: true,
      },
    ],
    ...overrides,
  };
}

test("监听任务的列表标题、就绪进度与可编辑状态", () => {
  const watch = makeWatch();
  assert.equal(watchTitle(watch), "监听 · 会话一 等 2 个会话");
  assert.equal(watchReadyCount(watch), 1);
  assert.equal(isWatchInBoard(watch), true);
  assert.equal(watchCanEditSettings(watch), true);

  const single = makeWatch({
    targetViews: [{
      sessionId: "s1",
      title: "会话一",
      currentTitle: "最新标题",
      phase: "running",
      ready: false,
    }],
  });
  assert.equal(watchTitle(single), "监听 · 最新标题");

  // 进入审核整合后仍作为列表条目保留（胶囊显示「审核整合中」），但不能改设置。
  const reviewing = makeWatch({ status: "reviewing" });
  assert.equal(isWatchInBoard(reviewing), true);
  assert.equal(watchCanEditSettings(reviewing), false);

  // 集成评审阶段同样保留条目，且不能再改设置。
  const postReviewing = makeWatch({ status: "post_reviewing" });
  assert.equal(isWatchInBoard(postReviewing), true);
  assert.equal(watchCanEditSettings(postReviewing), false);

  // 暂停的任务仍在列表里，可以继续编辑。
  const paused = makeWatch({ status: "paused" });
  assert.equal(isWatchInBoard(paused), true);
  assert.equal(watchCanEditSettings(paused), true);

  // 启动整合审核就失败的任务没有审核会话代表，必须留在列表里让用户看到原因，
  // 并且允许先改好设置再重试。
  const failed = makeWatch({ status: "failed" });
  assert.equal(isWatchInBoard(failed), true);
  assert.equal(watchCanEditSettings(failed), true);
  // 审核会话已经创建后失败/停止的任务不能再改设置，改动不会影响已发出的 prompt。
  const failedReview = makeWatch({ status: "failed", reviewSessionId: "review-1" });
  assert.equal(isWatchInBoard(failedReview), false);
  assert.equal(watchCanEditSettings(failedReview), false);
});

test("toggleWatchAction 保持动作组合的一致性", () => {
  const initial = { commit: false, mergeMode: "none" as const, push: false, deploy: false };
  const merged = toggleWatchAction(initial, { mergeMode: "rebase" });
  assert.deepEqual(merged, { commit: true, mergeMode: "rebase", push: false, deploy: false });

  const deployed = toggleWatchAction(initial, { deploy: true });
  assert.deepEqual(deployed, { commit: true, mergeMode: "rebase", push: false, deploy: true });

  const noMerge = toggleWatchAction(deployed, { mergeMode: "none" });
  assert.deepEqual(noMerge, { commit: true, mergeMode: "none", push: false, deploy: false });

  const noCommit = toggleWatchAction({ commit: true, mergeMode: "merge", push: true, deploy: true }, { commit: false });
  assert.deepEqual(noCommit, { commit: false, mergeMode: "none", push: false, deploy: false });
});

test("summarizeActions 输出简洁可读的动作摘要", () => {
  assert.equal(
    summarizeActions({ commit: false, mergeMode: "none", push: false, deploy: false }),
    "仅审核修订（不提交）",
  );
  assert.equal(
    summarizeActions({ commit: true, mergeMode: "rebase", push: true, deploy: true, baseBranch: "main" }),
    "提交 · Rebase→main · 推送 · 部署",
  );
});

test("summarizePostReview 只在启用时输出评审模型", () => {
  assert.equal(summarizePostReview(undefined), "");
  assert.equal(summarizePostReview({ enabled: false, providerName: "接口一", model: "model-a" }), "");
  assert.equal(
    summarizePostReview({ enabled: true, providerName: "评审接口", model: "model-post" }),
    "集成评审：评审接口 · model-post",
  );
  assert.equal(summarizePostReview({ enabled: true }), "集成评审：未选择模型");
});

test("defaultWatchSessionIds 预选活跃会话和已完成但有改动的会话", () => {
  const dirtyBranch = "qubius/dirty";
  const ids = defaultWatchSessionIds([
    makeSession("s1", "running"),
    makeSession("s2", "completed"),
    makeSession("s3", "queued"),
    makeSession("s4", "needs_input"),
    makeSession("s5", "completed", { branch: dirtyBranch }),
    makeSession("s6", "failed", { branch: dirtyBranch }),
    makeSession("s7", "stopped", { branch: dirtyBranch }),
    makeSession("s8", "completed", { branch: "qubius/clean" }),
  ], new Set([dirtyBranch]));
  // 已完成且橙灯的会话也要预选；失败/停止的橙灯会话会让任务暂停，仍然跳过。
  assert.deepEqual(ids, ["s1", "s3", "s4", "s5"]);

  // 没有改动信息时退回只选活跃会话（生产路径传空 Set，与省略参数等价）。
  assert.deepEqual(
    defaultWatchSessionIds([
      makeSession("s1", "running"),
      makeSession("s5", "completed", { branch: dirtyBranch }),
    ], new Set()),
    ["s1"],
  );

  // 配置中（setup）的会话同样不预选，避免任务创建后立即暂停。
  assert.deepEqual(
    defaultWatchSessionIds([
      makeSession("s1", "setup", { branch: dirtyBranch }),
      makeSession("s2", "completed", { branch: dirtyBranch }),
    ], new Set([dirtyBranch])),
    ["s2"],
  );

  const watches = [
    { status: "waiting" },
    { status: "paused" },
    { status: "completed" },
    { status: "reviewing" },
    { status: "post_reviewing" },
    { status: "cancelled" },
  ] as unknown as BatchWatch[];
  assert.equal(activeWatchCount(watches), 4);
});

test("defaultWatchSessionIds 排除已在活跃监听任务里的会话", () => {
  const dirty = "qubius/dirty";
  const watches = [
    makeWatch({ id: "w1", status: "waiting" }),
    makeWatch({ id: "w2", status: "reviewing" }),
    makeWatch({ id: "w3", status: "cancelled" }),
  ];
  const excluded = watchTargetSessionIds(watches);
  // 等待中/审核中的任务都占着会话；已取消的任务不再占用。
  assert.deepEqual([...excluded].sort(), ["s1", "s2"]);

  const ids = defaultWatchSessionIds([
    makeSession("s1", "running"),
    makeSession("s2", "completed", { branch: dirty }),
    makeSession("s3", "completed", { branch: dirty }),
  ], new Set([dirty]), excluded);
  assert.deepEqual(ids, ["s3"]);
});

test("默认预选不选中之前监听任务创建的整合审核会话", () => {
  const dirty = "qubius/dirty";
  const watches = [
    makeWatch({ id: "w1", status: "completed", reviewSessionId: "review-1" }),
    makeWatch({ id: "w2", status: "cancelled", reviewSessionId: "review-2" }),
    makeWatch({ id: "w3", status: "completed", postReviewSessionId: "post-review-1" }),
  ];
  // 已完成/已取消任务的审核会话也要排除，集成评审会话同样不参与下一轮预选。
  assert.deepEqual(
    [...watchReviewSessionIds(watches)].sort(),
    ["post-review-1", "review-1", "review-2"],
  );
  const excluded = watchExcludedSessionIds(watches);
  assert.equal(excluded.has("review-1"), true);
  assert.equal(excluded.has("review-2"), true);
  assert.equal(excluded.has("s1"), false, "非活跃任务不再占用来源会话");

  const sessions = [
    makeSession("review-1", "completed", { branch: dirty }),
    makeSession("review-2", "running"),
    makeSession("review-3", "completed", {
      title: `${WATCH_REVIEW_TITLE_PREFIX} 整合审核 · 记录已删除`,
      branch: dirty,
    }),
    makeSession("normal", "completed", { branch: dirty }),
  ];
  // review-3 没有监听记录可查，靠标题前缀兜底排除。
  assert.deepEqual(defaultWatchSessionIds(sessions, new Set([dirty]), excluded), ["normal"]);

  // 没有排除集时，标题前缀兜底同样生效（例如监听记录已被删除）。
  assert.deepEqual(
    defaultWatchSessionIds([
      makeSession("review-3", "running", { title: `${WATCH_REVIEW_TITLE_PREFIX} 整合审核 · 记录已删除` }),
      makeSession("normal", "running"),
    ]),
    ["normal"],
  );
});

test("审核整合中的监听条目留在列表，但审核会话不会被再次预选", () => {
  const dirty = "qubius/dirty";
  const reviewing = makeWatch({ id: "w1", status: "reviewing", reviewSessionId: "review-1" });
  // 状态胶囊继续展示在项目列表里。
  assert.equal(isWatchInBoard(reviewing), true);

  const excluded = watchExcludedSessionIds([reviewing]);
  // 来源会话仍被这条审核中的任务占用，审核会话本身也不再作为新的来源。
  assert.equal(excluded.has("s1"), true);
  assert.equal(excluded.has("review-1"), true);
  assert.deepEqual(
    defaultWatchSessionIds([
      makeSession("s1", "completed", { branch: dirty }),
      makeSession("review-1", "running"),
      makeSession("next", "completed", { branch: dirty }),
    ], new Set([dirty]), excluded),
    ["next"],
  );
});

test("paginateWatches 按页截取监听记录，越界页码收敛到有效范围", () => {
  const watches = Array.from(
    { length: 12 },
    (_, index) => makeWatch({ id: `w${index}`, createdAt: `2026-01-01T00:${String(index).padStart(2, "0")}:00.000Z` }),
  );

  const first = paginateWatches(watches, 1);
  assert.equal(first.page, 1);
  assert.equal(first.pageCount, 3);
  assert.equal(first.total, 12);
  assert.deepEqual(first.items.map((item) => item.id), ["w0", "w1", "w2", "w3", "w4"]);

  const second = paginateWatches(watches, 2);
  assert.deepEqual(second.items.map((item) => item.id), ["w5", "w6", "w7", "w8", "w9"]);

  const last = paginateWatches(watches, 3);
  assert.equal(last.items.length, 2);

  // 删除最后一页的记录后页码越界：显示最后一页，而不是空白页。
  const clipped = paginateWatches(watches.slice(0, 10), 3);
  assert.equal(clipped.page, 2);
  assert.equal(clipped.pageCount, 2);
  assert.deepEqual(clipped.items.map((item) => item.id), ["w5", "w6", "w7", "w8", "w9"]);

  // 0、负数等非法页码回到第 1 页；空列表也保持稳定的 1/1。
  assert.equal(paginateWatches(watches, 0).page, 1);
  assert.equal(paginateWatches(watches, -3).page, 1);
  const empty = paginateWatches([], 2);
  assert.equal(empty.page, 1);
  assert.equal(empty.pageCount, 1);
  assert.deepEqual(empty.items, []);
  assert.equal(WATCH_HISTORY_PAGE_SIZE, 5);
});

test("defaultWatchSessionIds 活跃会话优先并截断到服务端上限", () => {
  const sessions = Array.from(
    { length: MAX_WATCH_SESSIONS + 5 },
    (_, index) => makeSession(`c${index}`, "completed", { branch: "qubius/dirty" }),
  );
  sessions.push(makeSession("active", "running"));
  const ids = defaultWatchSessionIds(sessions, new Set(["qubius/dirty"]));
  assert.equal(ids.length, MAX_WATCH_SESSIONS);
  assert.equal(ids[0], "active", "运行中的会话优先保留");
});
