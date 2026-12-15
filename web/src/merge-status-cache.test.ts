import assert from "node:assert/strict";
import test from "node:test";
import type { MergeStatus, ProjectHeadStatus } from "./api-git";
import {
  clearMergeStatusCache,
  getCachedHeadStatus,
  getCachedMergeStatus,
  setCachedHeadStatus,
  setCachedMergeStatus,
} from "./merge-status-cache";

const status: MergeStatus = { base: "main", merged: [], untouched: [], dirty: [], tipTimes: {} };
const head: ProjectHeadStatus = {
  branch: "main",
  dirty: 0,
  added: 0,
  modified: 0,
  deleted: 0,
  ahead: 0,
  behind: 0,
  upstream: "origin/main",
};

test("merge-status-cache 按项目缓存并允许清空", () => {
  clearMergeStatusCache();
  assert.equal(getCachedMergeStatus("p1"), null);
  setCachedMergeStatus("p1", status);
  assert.equal(getCachedMergeStatus("p1"), status);

  assert.equal(getCachedHeadStatus("p1"), undefined);
  setCachedHeadStatus("p1", head);
  assert.deepEqual(getCachedHeadStatus("p1"), head);
  setCachedHeadStatus("p2", null);
  assert.equal(getCachedHeadStatus("p2"), null);

  clearMergeStatusCache();
  assert.equal(getCachedMergeStatus("p1"), null);
  assert.equal(getCachedHeadStatus("p1"), undefined);
});
