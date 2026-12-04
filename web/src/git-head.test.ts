import assert from "node:assert/strict";
import test from "node:test";
import { gitHeadTitle } from "./git-head.js";

test("gitHeadTitle 汇总工作区和上游状态", () => {
  assert.equal(
    gitHeadTitle({ branch: "main", dirty: 0, ahead: 0, behind: 0, upstream: "origin/main" }),
    "main · 工作区干净",
  );
  assert.equal(
    gitHeadTitle({ branch: "main", dirty: 2, ahead: 3, behind: 0, upstream: "origin/main" }),
    "main · 工作区有 2 个未提交改动 · 领先 origin/main 3 个提交",
  );
  assert.equal(
    gitHeadTitle({ branch: "main", dirty: 0, ahead: 0, behind: 1, upstream: "origin/main" }),
    "main · 工作区干净 · 落后 origin/main 1 个提交",
  );
  // 没有上游时 ahead/behind 都是 null，不能显示成「领先 0」。
  assert.equal(
    gitHeadTitle({ branch: "topic", dirty: 1, ahead: null, behind: null, upstream: null }),
    "topic · 工作区有 1 个未提交改动 · 没有上游分支",
  );
});
