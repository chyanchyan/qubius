import assert from "node:assert/strict";
import test from "node:test";
import { landingPills } from "./landing-pills";
import type { SessionLandingStatus } from "./api-git";

function status(overrides: Partial<SessionLandingStatus> = {}): SessionLandingStatus {
  return {
    git: true,
    branch: "qubius/55ed0a2e",
    base: "main",
    originBase: "origin/main",
    dirty: false,
    untouched: false,
    merged: false,
    pushed: false,
    deployed: false,
    ...overrides,
  };
}

test("非 git、没有分支或状态未加载时不显示胶囊", () => {
  assert.deepEqual(landingPills(null), []);
  assert.deepEqual(landingPills(undefined), []);
  assert.deepEqual(landingPills(status({ git: false })), []);
  assert.deepEqual(landingPills(status({ branch: null })), []);
});

test("四步都完成时显示四个已完成胶囊", () => {
  const pills = landingPills(status({
    merged: true,
    pushed: true,
    deployed: true,
    deployedHead: "659c4cd9707e10cc6cde7eb0922572f5430f7864",
  }));
  assert.deepEqual(pills.map((pill) => pill.label), ["已提交", "已合入", "已推送", "已部署"]);
  assert.ok(pills.every((pill) => pill.state === "done"));
  assert.equal(pills[1]?.title, "已合入 main");
  assert.equal(pills[2]?.title, "已推送到 origin/main");
  assert.match(pills[3]?.title ?? "", /659c4cd/);
});

test("未提交改动单独标橙，后面几步仍按已落地的事实展示", () => {
  const pills = landingPills(status({
    dirty: true,
    merged: true,
    pushed: true,
    deployed: true,
  }));
  assert.equal(pills[0]?.label, "未提交");
  assert.equal(pills[0]?.state, "attention");
  assert.deepEqual(pills.slice(1).map((pill) => pill.state), ["done", "done", "done"]);
});

test("从未改动的分支只显示一个无改动胶囊", () => {
  const pills = landingPills(status({ untouched: true, merged: true, pushed: true, deployed: true }));
  assert.deepEqual(pills.map((pill) => pill.label), ["无改动"]);
  assert.equal(pills[0]?.state, "muted");
});

test("无法判断的步骤直接隐藏，不显示成未完成", () => {
  const pills = landingPills(status({ merged: null, pushed: null, deployed: null, originBase: null }));
  assert.deepEqual(pills.map((pill) => pill.label), ["已提交"]);

  const noDeployInfo = landingPills(status({ deployed: null }));
  assert.deepEqual(noDeployInfo.map((pill) => pill.label), ["已提交", "未合入", "未推送"]);
});

test("基准分支名写进提示文案，支持 master", () => {
  const pills = landingPills(status({ base: "master", merged: false }));
  const merge = pills.find((pill) => pill.key === "merge");
  assert.equal(merge?.label, "未合入");
  assert.equal(merge?.title, "还没有合入 master");
});
