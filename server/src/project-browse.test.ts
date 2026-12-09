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

function browse(target: string, roots: string[], baseDir = roots[0] ?? os.tmpdir()) {
  return browseProjectDirs({ target, roots, baseDir });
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
  // 根目录的上一级不在允许范围内，不能导航出去。
  assert.equal(listing.parent, null);
});

test("默认进入第一个存在的根目录，并回报每个根目录是否存在", () => {
  const base = tempBase();
  const missing = path.join(base, "missing");
  const root = path.join(base, "root");
  fs.mkdirSync(root);

  const listing = browseProjectDirs({ roots: [missing, root], baseDir: base });
  assert.equal(listing.path, real(root));
  assert.deepEqual(
    listing.roots.map((item) => [item.path, item.name, item.exists]),
    [[missing, "missing", false], [root, "root", true]],
  );
});

test("子目录可以回到上一级，但不能越过允许的根目录", () => {
  const base = tempBase();
  const root = path.join(base, "root");
  const sub = path.join(root, "sub");
  fs.mkdirSync(sub, { recursive: true });

  const inSub = browse(sub, [root]);
  assert.equal(inSub.path, real(sub));
  assert.equal(inSub.parent, real(root));

  const atRoot = browse(root, [root]);
  assert.equal(atRoot.parent, null);
});

test("拒绝根目录外的路径和不接收 ~user 写法", () => {
  const base = tempBase();
  const root = path.join(base, "root");
  const outside = path.join(base, "outside");
  fs.mkdirSync(root);
  fs.mkdirSync(outside);

  assert.throws(() => browse(outside, [root]), (error: unknown) => (
    error instanceof BrowseError && error.status === 403
  ));
  assert.throws(() => browse("~other/repo", [root]), (error: unknown) => (
    error instanceof BrowseError && error.status === 400 && /~user/.test(error.message)
  ));
});

test("目录不存在时返回 404，相对路径按配置目录解析，支持 ~ 展开", () => {
  const base = tempBase();
  fs.mkdirSync(path.join(base, "sub"));

  const relative = browse("sub", [base], base);
  assert.equal(relative.path, real(path.join(base, "sub")));

  assert.throws(() => browse("missing", [base], base), (error: unknown) => (
    error instanceof BrowseError && error.status === 404
  ));

  fs.mkdirSync(path.join(base, "home", "code"), { recursive: true });
  const listing = browseProjectDirs({
    target: "~/code",
    roots: [path.join(base, "home")],
    baseDir: base,
    env: { ...process.env, HOME: path.join(base, "home") },
  });
  assert.equal(listing.path, real(path.join(base, "home", "code")));
});

test("指向根目录外的软链接不出现在列表里，直接访问也被拒绝", (t) => {
  const base = tempBase();
  const root = path.join(base, "root");
  const outside = path.join(base, "outside");
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  const link = path.join(root, "escape");
  try {
    fs.symlinkSync(outside, link, "dir");
  } catch {
    t.skip("当前平台不允许创建目录软链接");
    return;
  }

  const listing = browse(root, [root]);
  assert.equal(listing.entries.some((entry) => entry.name === "escape"), false);
  assert.throws(() => browse(link, [root]), (error: unknown) => (
    error instanceof BrowseError && error.status === 403
  ));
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

test("没有可访问的根目录时返回空列表而不是报错", () => {
  const base = tempBase();
  const listing = browseProjectDirs({
    roots: [path.join(base, "missing")],
    baseDir: base,
  });
  assert.equal(listing.path, null);
  assert.equal(listing.parent, null);
  assert.deepEqual(listing.entries, []);
  assert.equal(listing.roots[0]?.exists, false);
});
