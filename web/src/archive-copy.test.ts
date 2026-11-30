import assert from "node:assert/strict";
import test from "node:test";
import {
  archiveBulkDetail,
  archiveRestoreNote,
  archiveWording,
  deleteDetail,
} from "./archive-copy";

test("archiveWording：开启归档时用归档措辞", () => {
  const wording = archiveWording(true);
  assert.equal(wording.enabled, true);
  assert.equal(wording.verb, "归档");
  assert.equal(wording.busy, "归档中");
  assert.equal(wording.all, "全部归档");
  assert.equal(wording.done, "已归档");
  assert.equal(wording.title, "归档对话");
});

test("archiveWording：未开启或状态未知时用删除措辞", () => {
  for (const enabled of [false, null, undefined]) {
    const wording = archiveWording(enabled);
    assert.equal(wording.enabled, false);
    assert.equal(wording.verb, "删除");
    assert.equal(wording.busy, "删除中");
    assert.equal(wording.all, "全部删除");
    assert.equal(wording.done, "已删除");
    assert.equal(wording.title, "永久删除对话");
  }
});

test("deleteDetail：只有开启归档时才说明归档保留内容", () => {
  assert.match(deleteDetail({ git: true, isolated: false }, true), /归档里会保留/);
  assert.match(deleteDetail({ git: true, isolated: false }, false), /git worktree 和分支/);
  assert.doesNotMatch(deleteDetail({ git: true, isolated: false }, false), /归档/);
  assert.doesNotMatch(deleteDetail({ git: false, isolated: true }, false), /归档/);
  assert.doesNotMatch(deleteDetail({ git: false, isolated: false }, false), /归档/);
});

test("批量与恢复说明跟着归档状态切换", () => {
  assert.match(archiveBulkDetail(true), /归档里会保留/);
  assert.match(archiveBulkDetail(false), /永久删除，无法恢复/);
  assert.match(archiveRestoreNote(true), /可.*恢复/);
  assert.match(archiveRestoreNote(false), /未开启归档.*无法恢复/);
});
