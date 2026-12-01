import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { applyUnifiedDiff } from "./apply-diff.js";

const exec = promisify(execFile);

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

async function makeRepo(): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-apply-diff-"));
  await exec("git", ["-C", dir, "init", "-q"], { env: GIT_ENV });
  fs.writeFileSync(path.join(dir, "a.txt"), "hello\n");
  await exec("git", ["-C", dir, "add", "."], { env: GIT_ENV });
  await exec("git", ["-C", dir, "commit", "-qm", "init"], { env: GIT_ENV });
  return dir;
}

const MODIFY_AND_ADD = `diff --git a/a.txt b/a.txt
--- a/a.txt
+++ b/a.txt
@@ -1 +1,2 @@
 hello
+world
diff --git a/new.txt b/new.txt
new file mode 100644
--- /dev/null
+++ b/new.txt
@@ -0,0 +1,2 @@
+one
+two
`;

test("应用 unified diff：返回修改文件概要，改动写入工作区", async () => {
  const dir = await makeRepo();
  try {
    const applied = await applyUnifiedDiff(dir, MODIFY_AND_ADD);
    assert.ok(applied.files.includes("a.txt"));
    assert.ok(applied.files.includes("new.txt"));
    assert.match(applied.stat, /a\.txt/);
    assert.match(applied.stat, /new\.txt/);
    assert.match(applied.stat, /files changed/);
    assert.equal(fs.readFileSync(path.join(dir, "a.txt"), "utf8"), "hello\nworld\n");
    assert.equal(fs.readFileSync(path.join(dir, "new.txt"), "utf8"), "one\ntwo\n");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("补丁无法应用时整体失败，不留下半套改动", async () => {
  const dir = await makeRepo();
  try {
    const bad = `diff --git a/a.txt b/a.txt
--- a/a.txt
+++ b/a.txt
@@ -1 +1,2 @@
 不存在的上下文
+world
`;
    await assert.rejects(() => applyUnifiedDiff(dir, bad), /应用|patch|context|失败|error/i);
    assert.equal(fs.readFileSync(path.join(dir, "a.txt"), "utf8"), "hello\n");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("空 diff 和含 NUL 的 diff 直接拒绝", async () => {
  const dir = await makeRepo();
  try {
    await assert.rejects(() => applyUnifiedDiff(dir, "   \n"), /为空/);
    await assert.rejects(() => applyUnifiedDiff(dir, "diff --git a/a.txt b/a.txt\0"), /NUL/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
