import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { browseProjectDirs, BROWSE_MAX_ENTRIES, BrowseError } from "./project-browse.js";

function tempBase(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "rc-project-browse-"));
}

function real(target: string): string {
  return fs.realpathSync.native(target);
}

function browse(target: string, projectRoots: string[] = [], baseDir = projectRoots[0] ?? path.parse(target).root) {
  return browseProjectDirs({ target, projectRoots, baseDir, platform: "linux" });
}

test("只列目录：跳过普通文件、标记 git 仓库并按名称排序", () => {
  const base = tempBase();
  const root = path.join(base, "root");
  fs.mkdirSync(path.join(root, "beta"), { recursive: true });
  fs.mkdirSync(path.join(root, "alpha"), { recursive: true });
  fs.mkdirSync(path.join(root, "repo", ".git"), { recursive: true });
  fs.writeFileSync(path.join(root, "notes.txt"), "x");

  const listing = browse(root, [root]);
  assert.equal(listing.path, real(root));
  assert.deepEqual(listing.entries.map((entry) => entry.name), ["alpha", "beta", "repo"]);
  assert.equal(listing.entries.find((entry) => entry.name === "repo")?.git, true);
  assert.equal(listing.entries.find((entry) => entry.name === "alpha")?.git, false);
  assert.equal(listing.truncated, false);
});

test("快捷入口包含允许根目录、主目录和文件系统根目录，并去重", () => {
  const base = tempBase();
  const home = path.join(base, "home");
  fs.mkdirSync(home);

  const listing = browseProjectDirs({
    projectRoots: [home, path.join(base, "missing")],
    baseDir: base,
    env: { ...process.env, HOME: home },
    platform: "linux",
  });
  // 主目录同时是项目根目录时只保留一个入口；不存在的项目根目录也展示但标记 exists=false。
  assert.deepEqual(
    listing.shortcuts.map((item) => [item.path, item.name, item.exists]),
    [
      [home, "home", true],
      [path.join(base, "missing"), "missing", false],
      [path.parse(base).root, path.parse(base).root, true],
    ],
  );
  assert.equal(listing.path, real(home));
});

test("可以浏览允许根目录之外的目录，并逐级回到文件系统根目录", () => {
  const base = tempBase();
  const allowed = path.join(base, "allowed");
  const outside = path.join(base, "outside", "nested");
  fs.mkdirSync(allowed);
  fs.mkdirSync(outside, { recursive: true });

  // 允许根目录只影响快捷入口，不限制浏览范围。
  const listing = browse(outside, [allowed]);
  assert.equal(listing.path, real(outside));
  assert.deepEqual(listing.entries, []);
  assert.equal(listing.parent, real(path.join(base, "outside")));

  const root = browse(path.parse(base).root, [allowed]);
  assert.equal(root.path, path.parse(base).root);
  assert.equal(root.parent, null);
});

test("默认从主目录开始，相对路径按配置目录解析，支持 ~ 展开", () => {
  const base = tempBase();
  const home = path.join(base, "home");
  fs.mkdirSync(path.join(home, "code"), { recursive: true });
  const env = { ...process.env, HOME: home };

  const initial = browseProjectDirs({ baseDir: base, env, platform: "linux" });
  assert.equal(initial.path, real(home));

  fs.mkdirSync(path.join(base, "sub"));
  const relative = browseProjectDirs({ target: "sub", baseDir: base });
  assert.equal(relative.path, real(path.join(base, "sub")));

  const tilde = browseProjectDirs({ target: "~/code", baseDir: base, env, platform: "linux" });
  assert.equal(tilde.path, real(path.join(home, "code")));
});

test("目录不存在返回 404，~user 写法返回 400", () => {
  const base = tempBase();
  fs.mkdirSync(path.join(base, "sub"));

  assert.throws(() => browse("missing", [base], base), (error: unknown) => (
    error instanceof BrowseError && error.status === 404
  ));
  assert.throws(() => browse("~other/repo", [base], base), (error: unknown) => (
    error instanceof BrowseError && error.status === 400 && /~user/.test(error.message)
  ));
});

test("软链接目录会列出，指向普通文件的链接不会", (t) => {
  const base = tempBase();
  const root = path.join(base, "root");
  const target = path.join(base, "target");
  fs.mkdirSync(root);
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(base, "file.txt"), "x");
  try {
    fs.symlinkSync(target, path.join(root, "dir-link"), "dir");
    fs.symlinkSync(path.join(base, "file.txt"), path.join(root, "file-link"), "file");
  } catch {
    t.skip("当前平台不允许创建软链接");
    return;
  }

  const listing = browse(root, [root]);
  assert.deepEqual(listing.entries.map((entry) => entry.name), ["dir-link"]);
});

test("子目录过多时截断并标记 truncated", () => {
  const base = tempBase();
  const root = path.join(base, "root");
  fs.mkdirSync(root);
  for (let index = 0; index <= BROWSE_MAX_ENTRIES; index += 1) {
    fs.mkdirSync(path.join(root, `dir-${String(index).padStart(4, "0")}`));
  }

  const listing = browse(root, [root]);
  assert.equal(listing.entries.length, BROWSE_MAX_ENTRIES);
  assert.equal(listing.truncated, true);
});

test("主目录不可用时回退到第一个存在的快捷入口", () => {
  const base = tempBase();
  const listing = browseProjectDirs({
    projectRoots: [path.join(base, "missing")],
    baseDir: base,
    env: { ...process.env, HOME: path.join(base, "missing-home") },
    platform: "linux",
  });
  // 主目录不存在时退回文件系统根目录，而不是直接报错。
  assert.equal(listing.path, path.parse(base).root);
  assert.equal(listing.shortcuts.some((item) => item.exists), true);
});
