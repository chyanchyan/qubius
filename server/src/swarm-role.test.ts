import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  affectedSwarmUnits,
  appendFieldGuide,
  canIntegrationReview,
  canUnitMerge,
  canUnitReview,
  createUnitWorkspace,
  FIELD_GUIDE_MAX_BYTES,
  injectFieldGuide,
  mergeUnitWorkspace,
  nextMergeUnit,
  parseSwarmUnits,
  parseSwarmVerdict,
  readFieldGuide,
  readUnitDiff,
  removeUnitWorkspace,
  swarmUnitLimit,
  topologicalSort,
  type SwarmGateState,
  type UnitWorkspace,
} from "./swarm-role.js";

function runGit(dir: string, ...args: string[]): string {
  return String(execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" })).trim();
}

/** 建一个临时 git 仓库并提交初始文件；测试结束后调用 cleanup 删除。 */
function makeRepo(): {
  root: string;
  project: string;
  baseCommit: string;
  cleanup: () => void;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "qubius-swarm-test-"));
  const project = path.join(root, "project");
  fs.mkdirSync(project, { recursive: true });
  runGit(project, "init", "-b", "main");
  runGit(project, "config", "user.email", "swarm-test@example.com");
  runGit(project, "config", "user.name", "Swarm Test");
  fs.writeFileSync(path.join(project, "a.txt"), "line1\nline2\nline3\n");
  runGit(project, "add", "-A");
  runGit(project, "commit", "-m", "init");
  const baseCommit = runGit(project, "rev-parse", "HEAD");
  return {
    root,
    project,
    baseCommit,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

test("parseSwarmUnits 解析完整字段、净化 dependsOn 并保留共享/tier", () => {
  const text = [
    "```json",
    JSON.stringify([
      {
        title: "实现 A",
        files: ["./src/a.ts", "src\\b.ts", "src/a.ts", "/etc/passwd", "../secret.ts"],
        contract: "契约 A",
        acceptance: "验收 A",
        avoid: "避免 A",
        shared: "共享 A",
        tier: "frontend",
        dependsOn: [2, 3, "1"],
      },
      { title: "实现 B", dependsOn: [1, "3", 9, 0] },
      { title: "实现 C" },
    ]),
    "```",
  ].join("\n");
  const parsed = parseSwarmUnits(text);
  assert.equal(parsed.error, undefined);
  assert.equal(parsed.defaultUnitCount, 4);
  assert.deepEqual(parsed.units, [
    {
      index: 1,
      title: "实现 A",
      files: ["src/a.ts", "src/b.ts"],
      contract: "契约 A",
      acceptance: "验收 A",
      avoid: "避免 A",
      shared: "共享 A",
      tier: "frontend",
      dependsOn: [2, 3],
    },
    { index: 2, title: "实现 B", dependsOn: [1, 3] },
    { index: 3, title: "实现 C" },
  ]);
});

test("parseSwarmUnits 支持 number 形式的 dependsOn 和正文里的 JSON 片段", () => {
  const parsed = parseSwarmUnits(
    '拆分结果：\n[{"title":"只改 a.ts","files":"src/a.ts,src/c.ts"},{"title":"接着改","dependsOn":1}]\n请确认。',
  );
  assert.deepEqual(parsed.units, [
    { index: 1, title: "只改 a.ts", files: ["src/a.ts", "src/c.ts"] },
    { index: 2, title: "接着改", dependsOn: [1] },
  ]);
});

test("parseSwarmUnits 按项目上限截断，缺省上限 8、默认拆 4 个", () => {
  const many = Array.from({ length: 12 }, (_, index) => ({ title: `单元${index + 1}` }));

  // 没有传 maxUnits 时按默认上限 8 兜底；默认单元数仍是 4。
  const parsed = parseSwarmUnits(JSON.stringify(many));
  assert.equal(parsed.units.length, 8);
  assert.equal(parsed.defaultUnitCount, 4);
  assert.deepEqual(parsed.units.map((unit) => unit.index), [1, 2, 3, 4, 5, 6, 7, 8]);

  // 显式上限（模拟项目配置 5）生效；默认数仍取 min(4, 上限)。
  const limited = parseSwarmUnits(JSON.stringify(many), { maxUnits: 5 });
  assert.equal(limited.units.length, 5);
  assert.equal(limited.defaultUnitCount, 4);

  // 显式 defaultUnitCount 会被收敛到 1..maxUnits。
  const overridden = parseSwarmUnits(JSON.stringify(many), { maxUnits: 5, defaultUnitCount: 9 });
  assert.equal(overridden.units.length, 5);
  assert.equal(overridden.defaultUnitCount, 5);

  // 上限大于返回数量时全部保留。
  const wide = parseSwarmUnits(JSON.stringify(many), { maxUnits: 99 });
  assert.equal(wide.units.length, 12);
  assert.equal(wide.defaultUnitCount, 4);

  // 项目上限小于 4 时默认单元数跟随取小。
  const small = parseSwarmUnits(JSON.stringify(many), { maxUnits: 2 });
  assert.equal(small.units.length, 2);
  assert.equal(small.defaultUnitCount, 2);

  // 项目上限 3：默认拆 3 个，显式要 10 个也截断到 3。
  const three = parseSwarmUnits(JSON.stringify(many), { maxUnits: 3, defaultUnitCount: 10 });
  assert.equal(three.units.length, 3);
  assert.equal(three.defaultUnitCount, 3);

  // 上限自身也收敛到 1..256。
  const huge = Array.from({ length: 300 }, (_, index) => ({ title: `单元${index + 1}` }));
  assert.equal(parseSwarmUnits(JSON.stringify(huge), { maxUnits: 999 }).units.length, 256);
});

test("swarmUnitLimit 净化项目手动配置的上限：非法回退 8", () => {
  assert.equal(swarmUnitLimit(1), 1);
  assert.equal(swarmUnitLimit(4), 4);
  assert.equal(swarmUnitLimit(8), 8);
  assert.equal(swarmUnitLimit(256), 256);
  assert.equal(swarmUnitLimit(0), 8);
  assert.equal(swarmUnitLimit(-3), 8);
  assert.equal(swarmUnitLimit(4.5), 8);
  assert.equal(swarmUnitLimit(257), 8);
  assert.equal(swarmUnitLimit(undefined), 8);
  assert.equal(swarmUnitLimit("8"), 8);
  assert.equal(swarmUnitLimit(Number.NaN), 8);
  assert.equal(swarmUnitLimit(Number.POSITIVE_INFINITY), 8);
});

test("parseSwarmUnits 丢弃没有标题的条目，非法/空输入返回 error", () => {
  const parsed = parseSwarmUnits('[{"files":["a.ts"]},{"title":"  "},{"title":"保留"}]');
  assert.deepEqual(parsed.units, [{ index: 1, title: "保留" }]);

  const empty = parseSwarmUnits("这里没有可用的拆分结果");
  assert.deepEqual(empty.units, []);
  assert.equal(empty.defaultUnitCount, 4);
  assert.ok(empty.error);
  assert.match(empty.error!, /没有可识别的工作单元/);
});

test("parseSwarmUnits JSON 不合法时按 Markdown 列表兜底", () => {
  const parsed = parseSwarmUnits("可以拆成两个单元：\n- 单元一\n1. 单元二");
  assert.deepEqual(parsed.units, [
    { index: 1, title: "单元一" },
    { index: 2, title: "单元二" },
  ]);
});

test("parseSwarmVerdict 锚定最后一行结论，兼容围栏和 Markdown 包裹", () => {
  assert.deepEqual(parseSwarmVerdict("结论：PASS"), { conclusion: "PASS", blocks: [] });
  assert.deepEqual(parseSwarmVerdict("**结论：PASS**。"), { conclusion: "PASS", blocks: [] });
  assert.deepEqual(parseSwarmVerdict("结论：CHANGES_REQUESTED"), {
    conclusion: "CHANGES_REQUESTED",
    blocks: [],
  });
  assert.equal(parseSwarmVerdict("结论：PASS\n```").conclusion, "PASS");
  assert.equal(parseSwarmVerdict("**结论：PASS**\n\n---\n\n").conclusion, "PASS");
  assert.equal(parseSwarmVerdict("结论：PASS\n*").conclusion, "PASS");
  // 没有可识别结论时保守按需要修改处理。
  assert.equal(parseSwarmVerdict("没有给出结论").conclusion, "CHANGES_REQUESTED");
});

test("parseSwarmVerdict 提取所有阻塞行，忽略建议", () => {
  const parsed = parseSwarmVerdict([
    "- [阻塞] src/a.ts:10 需要校验",
    "* [阻塞] src/b.ts#L20 补测试",
    "- [建议] 命名可以更清晰",
    "结论：CHANGES_REQUESTED",
  ].join("\n"));
  assert.equal(parsed.conclusion, "CHANGES_REQUESTED");
  assert.deepEqual(parsed.blocks, [
    "- [阻塞] src/a.ts:10 需要校验",
    "* [阻塞] src/b.ts#L20 补测试",
  ]);
});

test("affectedSwarmUnits 按路径归因到单元，支持反引号、行号和目录前缀", () => {
  const units = [
    { index: 1, files: ["src/a.ts"] },
    { index: 2, files: ["src/b.ts"] },
    { index: 3, files: ["lib/"] },
  ];
  assert.deepEqual(affectedSwarmUnits(["- [阻塞] src/a.ts:10 问题"], units), [1]);
  assert.deepEqual(affectedSwarmUnits("- [阻塞] `src/b.ts`:3 问题", units), [2]);
  assert.deepEqual(affectedSwarmUnits(["- [阻塞] src/b.ts#L7 问题"], units), [2]);
  assert.deepEqual(affectedSwarmUnits(["- [阻塞] lib/deep/c.ts:1 问题"], units), [3]);
});

test("affectedSwarmUnits 没有阻塞行或定位不到路径时保守回退全部单元", () => {
  const units = [
    { index: 1, files: ["src/a.ts"] },
    { index: 2, files: ["src/b.ts"] },
  ];
  assert.deepEqual(affectedSwarmUnits(["- [建议] 只是建议"], units), [1, 2]);
  assert.deepEqual(affectedSwarmUnits([], units), [1, 2]);
  assert.deepEqual(affectedSwarmUnits(["- [阻塞] 需要补充测试"], units), [1, 2]);
  assert.deepEqual(affectedSwarmUnits(["- [阻塞] other/unrelated.ts:1 问题"], units), [1, 2]);
});

test("topologicalSort 无依赖按编号升序，链式依赖保持顺序", () => {
  assert.deepEqual(topologicalSort([{ index: 3 }, { index: 1 }, { index: 2 }]).order, [1, 2, 3]);
  assert.deepEqual(
    topologicalSort([
      { index: 1 },
      { index: 2, dependsOn: [1] },
      { index: 3, dependsOn: [2] },
    ]).order,
    [1, 2, 3],
  );
  // 就绪队列里编号小的先出：1 合并后 2 就绪，编号比 3 小，因此先 2 再 3。
  assert.deepEqual(
    topologicalSort([
      { index: 1 },
      { index: 2, dependsOn: [1] },
      { index: 3 },
    ]).order,
    [1, 2, 3],
  );
});

test("topologicalSort 对循环依赖和越界依赖报错", () => {
  const cyclic = topologicalSort([
    { index: 1, dependsOn: [3] },
    { index: 2, dependsOn: [1] },
    { index: 3, dependsOn: [2] },
  ]);
  assert.deepEqual(cyclic.order, []);
  assert.ok(cyclic.error);
  assert.match(cyclic.error!, /循环依赖/);
  assert.match(cyclic.error!, /1/);

  const missing = topologicalSort([{ index: 1, dependsOn: [5] }]);
  assert.deepEqual(missing.order, []);
  assert.ok(missing.error);
  assert.match(missing.error!, /不存在的单元 5/);

  const self = topologicalSort([{ index: 1, dependsOn: [1] }]);
  assert.ok(self.error);
});

type GateOverrides = Partial<SwarmGateState>;

function gateState(overrides: GateOverrides = {}): SwarmGateState {
  return {
    decomposed: true,
    unitCount: 2,
    units: { "1": ["a.ts"], "2": ["b.ts"] },
    verdicts: { "1": "pass", "2": "pass" },
    dependsOn: {},
    merged: [],
    stale: [],
    mergeComplete: false,
    ...overrides,
  };
}

test("canUnitReview 检查拆解状态、编号范围和前置单元结论", () => {
  assert.equal(canUnitReview(gateState({ decomposed: false }), 1).ok, false);
  assert.equal(canUnitReview(gateState({ unitCount: 2 }), 3).ok, false);

  const blocked = canUnitReview(
    gateState({ dependsOn: { "2": [1] }, verdicts: { "1": "changes", "2": "pass" } }),
    2,
  );
  assert.equal(blocked.ok, false);
  assert.match(blocked.reason!, /前置单元 1/);

  assert.equal(
    canUnitReview(gateState({ dependsOn: { "2": [1] } }), 2).ok,
    true,
  );
});

test("nextMergeUnit 按拓扑序返回下一个单元，全部合并或合并失败时拒绝", () => {
  const state = gateState({ dependsOn: { "2": [1] } });
  assert.deepEqual(nextMergeUnit(state), { ok: true, index: 1 });
  assert.deepEqual(nextMergeUnit({ ...state, merged: ["1"] }), { ok: true, index: 2 });

  const done = nextMergeUnit({ ...state, merged: ["1", "2"] });
  assert.equal(done.ok, false);
  if (!done.ok) assert.match(done.reason, /全部单元已合并/);

  const failed = nextMergeUnit({ ...state, mergeFailed: "a.ts 冲突" });
  assert.equal(failed.ok, false);
  if (!failed.ok) assert.match(failed.reason, /合并失败/);
});

test("canUnitMerge 要求全部 PASS、未合并且严格按拓扑序", () => {
  const state = gateState({ dependsOn: { "2": [1] } });
  // 全部 PASS 时先合 1。
  assert.equal(canUnitMerge(state, 1).ok, true);
  // 越序合 2 被拒绝。
  const outOfOrder = canUnitMerge(state, 2);
  assert.equal(outOfOrder.ok, false);
  assert.match(outOfOrder.reason!, /下一个应合并单元 1/);

  // 还有单元未通过评审。
  const notAllPass = canUnitMerge(
    gateState({ dependsOn: { "2": [1] }, verdicts: { "1": "pass", "2": "changes" } }),
    1,
  );
  assert.equal(notAllPass.ok, false);
  assert.match(notAllPass.reason!, /尚未通过评审/);

  // 已合并的单元不能重复合并。
  const already = canUnitMerge({ ...state, merged: ["1"] }, 1);
  assert.equal(already.ok, false);
  assert.match(already.reason!, /已合并/);

  // 合并失败后禁止继续。
  const failed = canUnitMerge({ ...state, mergeFailed: "冲突" }, 1);
  assert.equal(failed.ok, false);
  assert.match(failed.reason!, /合并失败/);

  // 合完 1 之后，2 才允许。
  assert.equal(canUnitMerge({ ...state, merged: ["1"] }, 2).ok, true);
});

test("canIntegrationReview 要求全部 PASS、全部合并、无失败和无 stale", () => {
  assert.equal(canIntegrationReview(gateState({ decomposed: false })).ok, false);

  const notMerged = canIntegrationReview(gateState());
  assert.equal(notMerged.ok, false);
  assert.match(notMerged.reason!, /尚未合并/);

  assert.equal(canIntegrationReview(gateState({ merged: ["1", "2"] })).ok, true);

  const notPass = canIntegrationReview(
    gateState({ merged: ["1", "2"], verdicts: { "1": "pass", "2": "unknown" } }),
  );
  assert.equal(notPass.ok, false);

  const stale = canIntegrationReview(gateState({ merged: ["1", "2"], stale: ["2"] }));
  assert.equal(stale.ok, false);
  assert.match(stale.reason!, /过期/);

  const failed = canIntegrationReview(gateState({ merged: ["1", "2"], mergeFailed: "冲突" }));
  assert.equal(failed.ok, false);
  assert.match(failed.reason!, /合并失败/);
});

test("临时适配层：创建 worktree、读取 diff（含未跟踪与 uncovered）、合并、清理", async () => {
  const repo = makeRepo();
  const sessionId = `swarm-${process.pid}-${Date.now()}-a`;
  let ws: UnitWorkspace | undefined;
  try {
    ws = await createUnitWorkspace({
      projectPath: repo.project,
      projectId: "p",
      sessionId,
      unitIndex: 1,
      baseCommit: repo.baseCommit,
    });
    assert.equal(ws.unitIndex, 1);
    assert.equal(ws.baseCommit, repo.baseCommit);
    assert.equal(ws.branch, `qubius-swarm/${sessionId}/u1`);
    assert.ok(ws.cwd.includes("qubius-swarm"));
    assert.ok(fs.existsSync(path.join(ws.cwd, "a.txt")));

    // 修改已跟踪文件，并新增一个未跟踪文件。
    fs.writeFileSync(path.join(ws.cwd, "a.txt"), "line1\nCHANGED\nline3\n");
    fs.writeFileSync(path.join(ws.cwd, "new.txt"), "brand new\n");

    const full = await readUnitDiff(ws, {});
    assert.match(full.text, /CHANGED/);
    assert.match(full.text, /brand new/);
    assert.equal(full.uncovered, undefined);

    // 只过滤 a.txt：diff 不含 new.txt，且 new.txt 属于清单外改动。
    const filtered = await readUnitDiff(ws, { files: ["a.txt"] });
    assert.match(filtered.text, /CHANGED/);
    assert.doesNotMatch(filtered.text, /brand new/);
    assert.deepEqual(filtered.uncovered, ["new.txt"]);

    // 提交单元改动后合并进目标工作区。
    runGit(ws.cwd, "add", "-A");
    runGit(ws.cwd, "commit", "-m", "unit change");
    const merged = await mergeUnitWorkspace(ws, repo.project);
    assert.deepEqual(merged, { ok: true, conflicts: [] });
    assert.match(fs.readFileSync(path.join(repo.project, "a.txt"), "utf8"), /CHANGED/);
    assert.equal(fs.readFileSync(path.join(repo.project, "new.txt"), "utf8"), "brand new\n");

    await removeUnitWorkspace(ws);
    assert.equal(fs.existsSync(ws.cwd), false);
    assert.equal(runGit(repo.project, "branch", "--list", ws.branch), "");
    ws = undefined;
  } finally {
    if (ws) await removeUnitWorkspace(ws).catch(() => undefined);
    repo.cleanup();
  }
});

test("临时适配层：合并冲突返回 conflicts 并回滚，目标工作区无冲突标记", async () => {
  const repo = makeRepo();
  const sessionId = `swarm-${process.pid}-${Date.now()}-b`;
  let ws: UnitWorkspace | undefined;
  try {
    ws = await createUnitWorkspace({
      projectPath: repo.project,
      projectId: "p",
      sessionId,
      unitIndex: 1,
      baseCommit: repo.baseCommit,
    });
    // 单元分支和主分支都改同一行，制造冲突。
    fs.writeFileSync(path.join(ws.cwd, "a.txt"), "line1\nUNIT\nline3\n");
    runGit(ws.cwd, "add", "-A");
    runGit(ws.cwd, "commit", "-m", "unit change");

    fs.writeFileSync(path.join(repo.project, "a.txt"), "line1\nMAIN\nline3\n");
    runGit(repo.project, "add", "-A");
    runGit(repo.project, "commit", "-m", "main change");

    const before = fs.readFileSync(path.join(repo.project, "a.txt"), "utf8");
    const result = await mergeUnitWorkspace(ws, repo.project);
    assert.equal(result.ok, false);
    assert.ok(result.conflicts.some((entry) => entry.includes("a.txt")));

    const after = fs.readFileSync(path.join(repo.project, "a.txt"), "utf8");
    assert.equal(after, before);
    assert.doesNotMatch(after, /<{7}|={7}|>{7}/);
    assert.equal(runGit(repo.project, "status", "--porcelain"), "");
  } finally {
    if (ws) await removeUnitWorkspace(ws).catch(() => undefined);
    repo.cleanup();
  }
});

test("field guide：初始为空、追加、超限截断保留最新、注入标题", async () => {
  const sessionId = `swarm-fg-${process.pid}-${Date.now()}`;
  const dir = path.join(os.tmpdir(), "qubius-swarm", sessionId);
  try {
    assert.equal(await readFieldGuide(sessionId), "");

    const first = await appendFieldGuide(sessionId, "第一条决策");
    assert.equal(first.ok, true);
    assert.match(first.text, /第一条决策/);
    assert.notEqual(first.truncated, true);

    const second = await appendFieldGuide(sessionId, "第二条决策");
    assert.match(second.text, /第一条决策/);
    assert.match(second.text, /第二条决策/);

    // 追加超长内容：从最旧截断，保留最新结尾。
    const huge = `${"x".repeat(FIELD_GUIDE_MAX_BYTES + 4_000)}-最新结尾`;
    const third = await appendFieldGuide(sessionId, huge);
    assert.equal(third.ok, true);
    assert.equal(third.truncated, true);
    assert.ok(Buffer.byteLength(third.text, "utf8") <= FIELD_GUIDE_MAX_BYTES);
    assert.match(third.text, /最新结尾/);
    assert.match(third.text, /较早的 field guide 内容已截断/);
    assert.doesNotMatch(third.text, /第一条决策/);
    assert.equal(await readFieldGuide(sessionId), third.text);

    assert.equal(injectFieldGuide(""), "");
    const injected = injectFieldGuide("共享约定");
    assert.match(injected, /【共享决策文件（field guide）】/);
    assert.match(injected, /共享约定/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
