import assert from "node:assert/strict";
import test from "node:test";
import { gitChangeSegments, gitHeadTitle } from "./git-head.js";

test("gitChangeSegments 按 posh-git 的 +~- 顺序给出固定三项", () => {
  assert.deepEqual(
    gitChangeSegments({ added: 2, modified: 1, deleted: 3 }),
    [
      { key: "added", text: "+2" },
      { key: "modified", text: "~1" },
      { key: "deleted", text: "-3" },
    ],
  );
  // 零也保留，和 posh-git 的 +0 ~1 -0 一致。
  assert.deepEqual(
    gitChangeSegments({ added: 1, modified: 0, deleted: 0 }),
    [
      { key: "added", text: "+1" },
      { key: "modified", text: "~0" },
      { key: "deleted", text: "-0" },
    ],
  );
  // 旧服务端没有分类计数：调用方退回 * 标记。
  assert.equal(gitChangeSegments({}), null);
});

test("gitHeadTitle 汇总工作区和上游状态", () => {
  assert.equal(
    gitHeadTitle({ branch: "main", dirty: 0, added: 0, modified: 0, deleted: 0, ahead: 0, behind: 0, upstream: "origin/main" }),
    "main · 工作区干净",
  );
  assert.equal(
    gitHeadTitle({ branch: "main", dirty: 2, added: 1, modified: 1, deleted: 0, ahead: 3, behind: 0, upstream: "origin/main" }),
    "main · 工作区有 2 个未提交改动（+1 ~1 -0） · 领先 origin/main 3 个提交",
  );
  assert.equal(
    gitHeadTitle({ branch: "main", dirty: 0, added: 0, modified: 0, deleted: 0, ahead: 0, behind: 1, upstream: "origin/main" }),
    "main · 工作区干净 · 落后 origin/main 1 个提交",
  );
  // 没有上游时 ahead/behind 都是 null，不能显示成「领先 0」。
  assert.equal(
    gitHeadTitle({ branch: "topic", dirty: 1, added: 0, modified: 1, deleted: 0, ahead: null, behind: null, upstream: null }),
    "topic · 工作区有 1 个未提交改动（+0 ~1 -0） · 没有上游分支",
  );
  // 旧服务端只给总数时，悬停提示不显示分类。
  assert.equal(
    gitHeadTitle({ branch: "main", dirty: 1, ahead: 0, behind: 0, upstream: "origin/main" }),
    "main · 工作区有 1 个未提交改动",
  );
});
