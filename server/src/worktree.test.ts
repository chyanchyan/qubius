import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  changedPaths,
  commitAndPush,
  createWorktree,
  diffSummary,
  dirtySessionBranches,
  gitStatus,
  headCommit,
  isGitRepo,
  mergedSessionBranches,
  normalizeReviewPaths,
  projectHeadStatus,
  redactGitCredentials,
  removeDirWithRetry,
  removeWorktree,
  resetWorktreeProbeCaches,
  sessionLandingStatus,
  untrackedText,
} from "./worktree.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

function setupRepo(): { base: string; remote: string; work: string } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "rc-git-"));
  const remote = path.join(base, "remote.git");
  const work = path.join(base, "work");
  fs.mkdirSync(work);
  execFileSync("git", ["init", "--bare", remote], { encoding: "utf8" });
  execFileSync("git", ["init", "-b", "main", work], { encoding: "utf8" });
  git(work, "config", "user.name", "Test");
  git(work, "config", "user.email", "test@example.com");
  fs.writeFileSync(path.join(work, "a.txt"), "one\n");
  git(work, "add", "-A");
  git(work, "commit", "-m", "init");
  git(work, "remote", "add", "origin", remote);
  return { base, remote, work };
}

test("untrackedText 把未跟踪文本文件拼成伪 diff，并跳过二进制", async () => {
  const { base, work } = setupRepo();
  try {
    fs.writeFileSync(path.join(work, "new.ts"), "export const x = 1;\n");
    fs.writeFileSync(path.join(work, "blob.bin"), Buffer.from([0, 1, 2]));
    const text = await untrackedText(work, true, 10_000);
    assert.match(text, /未跟踪文件 new\.ts/);
    assert.match(text, /\+export const x = 1;/);
    assert.match(text, /blob\.bin（二进制/);
    assert.equal(await untrackedText(work, false), "");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("diffSummary / untrackedText 支持按 paths 过滤，且不展开符号链接", async () => {
  const { base, work } = setupRepo();
  try {
    fs.writeFileSync(path.join(work, "a.txt"), "two\n");
    fs.writeFileSync(path.join(work, "new.ts"), "export const y = 2;\n");
    const secret = path.join(base, "secret.txt");
    fs.writeFileSync(secret, "SECRET-CONTENT\n");
    const link = path.join(work, "leak.txt");
    let linked = false;
    try {
      fs.symlinkSync(secret, link);
      linked = true;
    } catch {
      // 没有创建符号链接的权限时跳过这一项断言。
    }

    // 只读 a.txt：未跟踪的 new.ts 不应出现在 stat/patch 里。
    const onlyA = await diffSummary(work, true, ["a.txt"]);
    assert.match(onlyA.patch, /a\.txt/);
    assert.doesNotMatch(onlyA.patch, /new\.ts/);
    assert.equal(await untrackedText(work, true, 10_000, ["a.txt"]), "");
    assert.match(await untrackedText(work, true, 10_000, ["new.ts"]), /new\.ts/);

    // 未跟踪的符号链接不能跟随读取仓库外内容。
    const all = await untrackedText(work, true, 10_000);
    assert.doesNotMatch(all, /SECRET-CONTENT/);
    if (linked) assert.doesNotMatch(all, /leak\.txt/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("diffSummary 对中文文件名原样输出，不使用八进制转义", async () => {
  const { base, work } = setupRepo();
  try {
    const name = "中文 文件.txt";
    fs.writeFileSync(path.join(work, name), "one\n");
    git(work, "add", "-A");
    git(work, "commit", "-m", "add chinese file");
    fs.writeFileSync(path.join(work, name), "two\n");

    const diff = await diffSummary(work, true);
    assert.match(diff.stat, /中文 文件\.txt/);
    assert.match(diff.patch, /中文 文件\.txt/);
    // 默认 core.quotepath=true 会输出 \344\270\255 这类转义。
    assert.doesNotMatch(diff.stat, /\\[0-7]{3}/);
    assert.doesNotMatch(diff.patch, /\\[0-7]{3}/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("changedPaths 非 git 目录返回空", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "rc-git-changed-"));
  try {
    assert.deepEqual(await changedPaths(base, false), []);
    // git=true 但根本不是仓库时也安全返回空，不抛错。
    assert.deepEqual(await changedPaths(path.join(base, "missing"), true), []);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("changedPaths 列出暂存、未暂存、未跟踪和改名后的路径", async () => {
  const { base, work } = setupRepo();
  try {
    // 已提交 b.txt 后改名，验证 -z 下跳过了重命名条目后面的原路径。
    fs.writeFileSync(path.join(work, "b.txt"), "b\n");
    git(work, "add", "b.txt");
    git(work, "commit", "-qm", "add b");
    git(work, "mv", "b.txt", "c.txt");

    fs.writeFileSync(path.join(work, "a.txt"), "changed\n");
    fs.writeFileSync(path.join(work, "staged.txt"), "staged\n");
    git(work, "add", "staged.txt");
    fs.writeFileSync(path.join(work, "new.txt"), "new\n");
    // 未跟踪目录必须展开成文件，不能只返回 `newdir/`。
    fs.mkdirSync(path.join(work, "newdir"));
    fs.writeFileSync(path.join(work, "newdir", "one.ts"), "1\n");
    fs.writeFileSync(path.join(work, "newdir", "two.ts"), "2\n");
    // 含空格和引号的路径要原样返回，不能被转义。
    fs.writeFileSync(path.join(work, "quo te 'quoted'.txt"), "q\n");

    const paths = await changedPaths(work, true);
    assert.deepEqual(
      [...paths].sort(),
      [
        "a.txt",
        "c.txt",
        "new.txt",
        "newdir/one.ts",
        "newdir/two.ts",
        "quo te 'quoted'.txt",
        "staged.txt",
      ].sort(),
    );
    assert.ok(!paths.includes("b.txt"), "不应把改名前的原路径当成改动");
    assert.ok(!paths.includes("newdir/"), "未跟踪目录应展开成具体文件");

    // 同一文件既暂存又再修改时只出现一次（去重保序）。
    fs.writeFileSync(path.join(work, "staged.txt"), "staged again\n");
    const again = await changedPaths(work, true);
    assert.equal(again.filter((file) => file === "staged.txt").length, 1);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("normalizeReviewPaths 统一 ./、反斜杠并丢弃 magic/绝对路径", () => {
  assert.deepEqual(
    normalizeReviewPaths([
      "./src/a.ts",
      "src\\b.ts",
      "src//c.ts",
      "src/a.ts",
      ":(exclude)src/a.ts",
      "/etc/passwd",
      "C:\\Windows\\win.ini",
      "../outside.ts",
      "",
      "   ",
      "src/evil.ts\n【新增单元】",
      "src/ctl\u0000.ts",
      // 通配路径会让清单比对永远判定「清单外有改动」，统一丢弃。
      "src/*.ts",
      "src/[ab].ts",
      "src/a?.ts",
    ]),
    ["src/a.ts", "src/b.ts", "src/c.ts"],
  );
  assert.deepEqual(normalizeReviewPaths(undefined), []);
  // 目录前缀保留，供 diff 按目录过滤。
  assert.deepEqual(normalizeReviewPaths(["src/"]), ["src"]);
});

test("diffSummary / untrackedText 拒绝 pathspec magic、绝对路径和 ..", async () => {
  const { base, work } = setupRepo();
  try {
    fs.writeFileSync(path.join(work, "a.txt"), "two\n");
    const secret = path.join(base, "secret.txt");
    fs.writeFileSync(secret, "SECRET-CONTENT\n");

    // 绝对路径不能把仓库外的文件读进 diff。
    assert.doesNotMatch(await untrackedText(work, true, 10_000, [secret]), /SECRET-CONTENT/);
    assert.doesNotMatch(
      await untrackedText(work, true, 10_000, ["../secret.txt"]),
      /SECRET-CONTENT/,
    );

    // :(exclude) 之类的 pathspec magic 被丢弃，不能用排除规则隐藏改动。
    const safe = await diffSummary(work, true, ["a.txt", ":(exclude)a.txt"]);
    assert.match(safe.patch, /a\.txt/);
    assert.match(safe.patch, /\+two/);

    // 开头的 ./ 被去掉；目录前缀语义保留。
    fs.mkdirSync(path.join(work, "src"));
    fs.writeFileSync(path.join(work, "src", "x.ts"), "export const x = 1;\n");
    assert.match(await untrackedText(work, true, 10_000, ["./src/x.ts"]), /src\/x\.ts/);
    assert.match(await untrackedText(work, true, 10_000, ["src"]), /src\/x\.ts/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("diffSummary 直接按目录前缀过滤已跟踪改动", async () => {
  const { base, work } = setupRepo();
  try {
    fs.mkdirSync(path.join(work, "src"));
    fs.writeFileSync(path.join(work, "src", "tracked.ts"), "export const a = 1;\n");
    fs.writeFileSync(path.join(work, "other.ts"), "export const b = 1;\n");
    git(work, "add", "-A");
    git(work, "commit", "-qm", "add sources");
    fs.writeFileSync(path.join(work, "src", "tracked.ts"), "export const a = 2;\n");
    fs.writeFileSync(path.join(work, "other.ts"), "export const b = 2;\n");

    const onlySrc = await diffSummary(work, true, ["src"]);
    assert.match(onlySrc.patch, /src\/tracked\.ts/);
    assert.doesNotMatch(onlySrc.patch, /other\.ts/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("headCommit 返回当前 HEAD，非 git 或 unborn 分支返回 undefined", async () => {
  const { base, work } = setupRepo();
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), "rc-git-head-plain-"));
  const unborn = path.join(base, "unborn");
  fs.mkdirSync(unborn);
  try {
    const sha = await headCommit(work, true);
    assert.match(sha ?? "", /^[0-9a-f]{40}$/);
    assert.equal(sha, git(work, "rev-parse", "HEAD"));

    assert.equal(await headCommit(plain, false), undefined);
    assert.equal(await headCommit(plain, true), undefined);
    assert.equal(await headCommit(path.join(base, "missing"), true), undefined);

    // 还没有提交的分支读不到 HEAD。
    execFileSync("git", ["init", "-q", "-b", "main", unborn], { encoding: "utf8" });
    assert.equal(await headCommit(unborn, true), undefined);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(plain, { recursive: true, force: true });
  }
});

test("diffSummary 以 baseCommit 为基线包含后续提交和未提交改动", async () => {
  const { base, work } = setupRepo();
  try {
    const start = await headCommit(work, true);
    assert.ok(start);

    // 基线之后新增提交：默认 diffSummary 只读 staged/unstaged，看不到已提交的内容。
    fs.writeFileSync(path.join(work, "a.txt"), "committed\n");
    fs.writeFileSync(path.join(work, "b.txt"), "committed new\n");
    git(work, "add", "-A");
    git(work, "commit", "-qm", "second");

    const plain = await diffSummary(work, true);
    assert.equal(plain.stat, "没有改动");

    const sinceStart = await diffSummary(work, true, undefined, start);
    assert.match(sinceStart.stat, /a\.txt/);
    assert.match(sinceStart.stat, /b\.txt/);
    assert.match(sinceStart.patch, /\+committed/);
    assert.match(sinceStart.patch, /b\.txt/);

    // 基线之后的未提交改动同样包含。
    fs.writeFileSync(path.join(work, "a.txt"), "dirty\n");
    const withDirty = await diffSummary(work, true, undefined, start);
    assert.match(withDirty.patch, /\+dirty/);

    // 暂存但未提交的改动也包含。
    fs.writeFileSync(path.join(work, "staged.txt"), "staged\n");
    git(work, "add", "staged.txt");
    const withStaged = await diffSummary(work, true, undefined, start);
    assert.match(withStaged.patch, /staged\.txt/);
    assert.match(withStaged.patch, /\+staged/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("diffSummary 的 baseCommit 无效、为空或非 SHA 时回退且不丢失工作区改动", async () => {
  const { base, work } = setupRepo();
  try {
    fs.writeFileSync(path.join(work, "a.txt"), "dirty\n");
    // 格式非法（分支名、选项、任意字符串、过长）与格式合法但对象不存在都要回退。
    const invalid = [
      "",
      "main",
      "-p",
      "not-a-sha",
      "--no-index",
      "deadbeef",
      "a".repeat(40),
      "0".repeat(65),
    ];
    for (const bad of invalid) {
      const diff = await diffSummary(work, true, undefined, bad);
      assert.match(diff.patch, /\+dirty/, `baseCommit=${bad} 应回退到工作区 diff`);
      assert.match(diff.stat, /a\.txt/, `baseCommit=${bad} 的 stat 不应丢失改动`);
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("diffSummary 的 baseCommit 模式仍支持 paths 过滤并保留未跟踪列表", async () => {
  const { base, work } = setupRepo();
  try {
    const start = await headCommit(work, true);
    assert.ok(start);
    fs.mkdirSync(path.join(work, "src"));
    fs.writeFileSync(path.join(work, "src", "tracked.ts"), "export const a = 1;\n");
    fs.writeFileSync(path.join(work, "other.ts"), "export const b = 1;\n");
    git(work, "add", "-A");
    git(work, "commit", "-qm", "add sources");
    // 两次提交后的改动都相对基线。
    fs.writeFileSync(path.join(work, "src", "tracked.ts"), "export const a = 2;\n");
    fs.writeFileSync(path.join(work, "other.ts"), "export const b = 2;\n");
    fs.writeFileSync(path.join(work, "src", "new.ts"), "export const n = 1;\n");

    const onlySrc = await diffSummary(work, true, ["src"], start);
    assert.match(onlySrc.patch, /src\/tracked\.ts/);
    assert.match(onlySrc.patch, /\+export const a = 2/);
    assert.doesNotMatch(onlySrc.patch, /other\.ts/);
    // 未跟踪文件照旧从 status 取，并受 paths 过滤。
    assert.match(onlySrc.stat, /未跟踪/);
    assert.match(onlySrc.stat, /src\/new\.ts/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("changedPaths 带有效 baseCommit 时包含基线后已提交、未暂存和未跟踪的改动", async () => {
  const { base, work } = setupRepo();
  try {
    const baseCommit = git(work, "rev-parse", "HEAD");
    // 基线之后：先提交一个清单外文件。
    fs.writeFileSync(path.join(work, "b.txt"), "b\n");
    git(work, "add", "b.txt");
    git(work, "commit", "-qm", "add b");
    // 再留一个未暂存修改、一个未跟踪文件，以及一个完全未跟踪的新目录。
    fs.writeFileSync(path.join(work, "a.txt"), "changed\n");
    fs.writeFileSync(path.join(work, "new.txt"), "new\n");
    fs.mkdirSync(path.join(work, "src", "feature"), { recursive: true });
    fs.writeFileSync(path.join(work, "src", "feature", "new.ts"), "export const n = 1;\n");

    // 已提交的 b.txt 在工作区是干净的，只有基线能发现它。
    assert.equal(git(work, "status", "--porcelain", "b.txt"), "");
    const paths = await changedPaths(work, true, baseCommit);
    assert.deepEqual(
      [...paths].sort(),
      ["a.txt", "b.txt", "new.txt", "src/feature/new.ts"],
    );
    // 新目录必须展开成具体文件，不能退化成 `src/feature`。
    assert.ok(!paths.includes("src/feature"));
    assert.ok(!paths.includes("src/feature/"));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("changedPaths 的 baseCommit 无效或缺失时回退到 git status 行为", async () => {
  const { base, work } = setupRepo();
  try {
    // 基线提交后已提交的 b.txt 不算工作区改动。
    fs.writeFileSync(path.join(work, "b.txt"), "b\n");
    git(work, "add", "b.txt");
    git(work, "commit", "-qm", "add b");
    fs.writeFileSync(path.join(work, "a.txt"), "changed\n");
    fs.writeFileSync(path.join(work, "new.txt"), "new\n");

    for (const bad of [undefined, "", "not-a-sha", "deadbeef"]) {
      const paths = await changedPaths(work, true, bad);
      assert.deepEqual(
        [...paths].sort(),
        ["a.txt", "new.txt"],
        `baseCommit=${String(bad)} 应回退到 status`,
      );
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("changedPaths 达到上限时只返回已收集的前 1000 条", async () => {
  const { base, work } = setupRepo();
  try {
    const dir = path.join(work, "many");
    fs.mkdirSync(dir);
    for (let index = 0; index < 1_005; index += 1) {
      fs.writeFileSync(
        path.join(dir, `f${String(index).padStart(4, "0")}.txt`),
        "x\n",
      );
    }
    const paths = await changedPaths(work, true);
    assert.equal(paths.length, 1_000);
    assert.ok(paths.every((file) => file.startsWith("many/")));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("projectHeadStatus 报告分支、未提交改动和与上游的距离", async () => {
  const { base, work } = setupRepo();
  try {
    // 不是仓库或路径不存在时静默返回 null，顶栏据此隐藏。
    assert.equal(await projectHeadStatus(path.join(base, "missing")), null);

    git(work, "push", "-q", "-u", "origin", "main");
    let status = await projectHeadStatus(work);
    assert.deepEqual(status, {
      branch: "main",
      dirty: 0,
      added: 0,
      modified: 0,
      deleted: 0,
      ahead: 0,
      behind: 0,
      upstream: "origin/main",
    });

    // 多准备一个已跟踪文件，稍后用来验证删除计数。
    fs.writeFileSync(path.join(work, "remove.txt"), "bye\n");
    git(work, "add", "remove.txt");
    git(work, "commit", "-qm", "add remove.txt");

    // 新增（暂存）、修改、删除、未跟踪混合：分类计数和 posh-git 一致，
    // 未跟踪目录按一条条目计数，和命令行 `git status` 的显示一致。
    fs.writeFileSync(path.join(work, "created.txt"), "created\n");
    git(work, "add", "created.txt");
    fs.writeFileSync(path.join(work, "a.txt"), "two\n");
    fs.rmSync(path.join(work, "remove.txt"));
    fs.writeFileSync(path.join(work, "dirty.txt"), "dirty\n");
    fs.mkdirSync(path.join(work, "untracked-dir"));
    fs.writeFileSync(path.join(work, "untracked-dir", "a.txt"), "a\n");
    status = await projectHeadStatus(work);
    assert.equal(status?.dirty, 5);
    assert.equal(status?.added, 3);
    assert.equal(status?.modified, 1);
    assert.equal(status?.deleted, 1);

    // 提交后工作区干净，领先上游 2 个提交。
    fs.rmSync(path.join(work, "untracked-dir"), { recursive: true, force: true });
    git(work, "add", "-A");
    git(work, "commit", "-qm", "local");
    status = await projectHeadStatus(work);
    assert.deepEqual(status, {
      branch: "main",
      dirty: 0,
      added: 0,
      modified: 0,
      deleted: 0,
      ahead: 2,
      behind: 0,
      upstream: "origin/main",
    });

    // 分离 HEAD 没有当前分支名，用 HEAD 代替。
    git(work, "checkout", "-q", "--detach");
    status = await projectHeadStatus(work);
    assert.equal(status?.branch, "HEAD");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("mergedSessionBranches 只报告已合入 main 的会话分支", async () => {
  const { base, work } = setupRepo();
  try {
    const pendingBranch = `remote-coder/${randomUUID()}`;
    const mergedBranch = `qubius/${randomUUID()}`;

    git(work, "checkout", "-q", "-b", pendingBranch, "main");
    fs.writeFileSync(path.join(work, "pending.txt"), "pending\n");
    git(work, "add", "-A");
    git(work, "commit", "-qm", "pending");

    git(work, "checkout", "-q", "-b", mergedBranch, "main");
    fs.writeFileSync(path.join(work, "merged.txt"), "merged\n");
    git(work, "add", "-A");
    git(work, "commit", "-qm", "merged");
    git(work, "checkout", "-q", "main");
    git(work, "merge", "-q", "--ff-only", mergedBranch);

    const status = await mergedSessionBranches(work);
    assert.equal(status.base, "main");
    assert.deepEqual(status.merged, [mergedBranch]);
    // 两个分支都提交过代码，不算「从未改动」。
    assert.deepEqual(status.untouched, []);
    // 每个会话分支都带上 tip 的提交时间，供列表判断本轮有没有产出提交。
    assert.deepEqual(
      Object.keys(status.tipTimes).sort(),
      [mergedBranch, pendingBranch].sort(),
    );
    assert.ok(Number.isFinite(Date.parse(status.tipTimes[mergedBranch] ?? "")));
    assert.ok(Number.isFinite(Date.parse(status.tipTimes[pendingBranch] ?? "")));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("mergedSessionBranches 把 rebase / cherry-pick 后补丁等价的会话分支也算作已合入", async () => {
  const { base, work } = setupRepo();
  try {
    // 提交被 cherry-pick 到 main：内容已在 main，但分支 tip 不再是 main 的祖先。
    const pickedBranch = `qubius/${randomUUID()}`;
    git(work, "checkout", "-q", "-b", pickedBranch, "main");
    fs.writeFileSync(path.join(work, "picked.txt"), "picked\n");
    git(work, "add", "-A");
    git(work, "commit", "-qm", "picked");
    const pickedSha = git(work, "rev-parse", "HEAD");
    git(work, "checkout", "-q", "main");
    git(work, "cherry-pick", pickedSha);

    // 只有一部分提交进了 main：还有未合入的提交，不能算已合入。
    const partialBranch = `qubius/${randomUUID()}`;
    git(work, "checkout", "-q", "-b", partialBranch, "main");
    fs.writeFileSync(path.join(work, "partial.txt"), "partial\n");
    git(work, "add", "-A");
    git(work, "commit", "-qm", "partial");
    const partialSha = git(work, "rev-parse", "HEAD");
    git(work, "checkout", "-q", "main");
    git(work, "cherry-pick", partialSha);
    git(work, "checkout", "-q", partialBranch);
    fs.writeFileSync(path.join(work, "extra.txt"), "extra\n");
    git(work, "add", "-A");
    git(work, "commit", "-qm", "extra");

    const status = await mergedSessionBranches(work);
    assert.equal(status.base, "main");
    assert.deepEqual(status.merged, [pickedBranch]);
    // 两个分支都提交过代码，不算「从未改动」。
    assert.deepEqual(status.untouched, []);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("mergedSessionBranches 在分支或基准变化后立即刷新缓存", async () => {
  const { base, work } = setupRepo();
  try {
    const branch = `qubius/${randomUUID()}`;
    git(work, "checkout", "-q", "-b", branch, "main");
    fs.writeFileSync(path.join(work, "cached.txt"), "cached\n");
    git(work, "add", "-A");
    git(work, "commit", "-qm", "cached");

    let status = await mergedSessionBranches(work);
    assert.deepEqual(status.merged, []);
    // 同一分支再次查询命中指纹缓存，结果一致。
    assert.deepEqual((await mergedSessionBranches(work)).merged, []);

    // 合入 main 后基准分支 OID 变化，下一次查询必须立即看到已合入。
    git(work, "checkout", "-q", "main");
    git(work, "merge", "-q", "--ff-only", branch);
    status = await mergedSessionBranches(work);
    assert.deepEqual(status.merged, [branch]);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("mergedSessionBranches 没有 main 时退回 master，非仓库返回 null", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "rc-git-merge-"));
  const work = path.join(base, "work");
  const plain = path.join(base, "plain");
  fs.mkdirSync(work);
  fs.mkdirSync(plain);
  try {
    execFileSync("git", ["init", "-q", "-b", "master", work], { encoding: "utf8" });
    git(work, "config", "user.name", "Test");
    git(work, "config", "user.email", "test@example.com");
    fs.writeFileSync(path.join(work, "a.txt"), "a\n");
    git(work, "add", "-A");
    git(work, "commit", "-qm", "init");
    const branch = `qubius/${randomUUID()}`;
    git(work, "checkout", "-q", "-b", branch);

    const status = await mergedSessionBranches(work);
    assert.equal(status.base, "master");
    assert.deepEqual(status.merged, [branch]);
    // 分支创建后没有提交：已合入但从未改动，界面按青绿灯显示并参与全部归档。
    assert.deepEqual(status.untouched, [branch]);

    assert.deepEqual(await mergedSessionBranches(plain), {
      base: null,
      merged: [],
      untouched: [],
      tipTimes: {},
    });
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("dirtySessionBranches 报告有未提交改动的会话分支", async () => {
  const { base, work } = setupRepo();
  try {
    const branch = `qubius/${randomUUID()}`;
    git(work, "checkout", "-q", "-b", branch);
    assert.deepEqual(await dirtySessionBranches([{ branch, cwd: work }]), []);

    fs.writeFileSync(path.join(work, "a.txt"), "changed\n");
    assert.deepEqual(await dirtySessionBranches([{ branch, cwd: work }]), [branch]);

    // 未跟踪文件也算改动。
    git(work, "checkout", "--", "a.txt");
    fs.writeFileSync(path.join(work, "new.txt"), "new\n");
    assert.deepEqual(await dirtySessionBranches([{ branch, cwd: work }]), [branch]);

    // 目录已经不存在时按没有改动处理，不影响其它会话。
    assert.deepEqual(
      await dirtySessionBranches([
        { branch: `qubius/${randomUUID()}`, cwd: path.join(base, "missing") },
        { branch, cwd: work },
      ]),
      [branch],
    );
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("dirtySessionBranches 短缓存可复用，清理缓存后重新探测", async () => {
  const { base, work } = setupRepo();
  try {
    const branch = `qubius/${randomUUID()}`;
    git(work, "checkout", "-q", "-b", branch);
    assert.deepEqual(await dirtySessionBranches([{ branch, cwd: work }], { cacheTtlMs: 60_000 }), []);
    fs.writeFileSync(path.join(work, "cached-dirty.txt"), "dirty\n");
    // TTL 内复用上一次结果，不重复 spawn git status。
    assert.deepEqual(await dirtySessionBranches([{ branch, cwd: work }], { cacheTtlMs: 60_000 }), []);
    resetWorktreeProbeCaches();
    assert.deepEqual(await dirtySessionBranches([{ branch, cwd: work }], { cacheTtlMs: 60_000 }), [branch]);
  } finally {
    resetWorktreeProbeCaches();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("sessionLandingStatus 依次报告提交、合入、推送和部署", async () => {
  const { base, work } = setupRepo();
  try {
    git(work, "push", "-q", "-u", "origin", "main");
    const branch = `qubius/${randomUUID()}`;
    git(work, "checkout", "-q", "-b", branch);
    fs.writeFileSync(path.join(work, "landing.txt"), "landing\n");
    git(work, "add", "-A");
    git(work, "commit", "-qm", "landing");

    let status = await sessionLandingStatus({ projectPath: work, cwd: work, branch });
    assert.equal(status.base, "main");
    assert.equal(status.originBase, "origin/main");
    assert.equal(status.dirty, false);
    assert.equal(status.untouched, false);
    assert.equal(status.merged, false);
    assert.equal(status.pushed, false);
    // 没有构建信息时不猜测部署状态。
    assert.equal(status.deployed, null);

    // 未提交改动只影响「提交」那一步，不会篡改分支的合入/推送状态。
    fs.writeFileSync(path.join(work, "landing.txt"), "landing2\n");
    status = await sessionLandingStatus({ projectPath: work, cwd: work, branch });
    assert.equal(status.dirty, true);
    assert.equal(status.merged, false);
    git(work, "checkout", "--", "landing.txt");

    git(work, "checkout", "-q", "main");
    git(work, "merge", "-q", "--ff-only", branch);
    status = await sessionLandingStatus({ projectPath: work, cwd: work, branch });
    assert.equal(status.merged, true);
    assert.equal(status.pushed, false);

    git(work, "push", "-q", "origin", "main");
    const mainSha = git(work, "rev-parse", "main");
    status = await sessionLandingStatus({
      projectPath: work,
      cwd: work,
      branch,
      deployedHead: mainSha,
    });
    assert.equal(status.pushed, true);
    assert.equal(status.deployed, true);
    assert.equal(status.deployedHead, mainSha);

    // 本地 main 被回退 / 还没 fetch 时，远端 main 已包含分支仍算合入，
    // 不会出现「未合入 + 已推送」的矛盾状态。
    git(work, "reset", "-q", "--hard", "HEAD~1");
    status = await sessionLandingStatus({ projectPath: work, cwd: work, branch });
    assert.equal(status.pushed, true);
    assert.equal(status.merged, true);

    // 构建提交不在当前仓库里（例如别的项目）时保持未知，不误报未部署。
    status = await sessionLandingStatus({
      projectPath: work,
      cwd: work,
      branch,
      deployedHead: "0".repeat(40),
    });
    assert.equal(status.deployed, null);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("sessionLandingStatus 区分从未改动的分支和无法判断的状态", async () => {
  const { base, work } = setupRepo();
  try {
    const branch = `qubius/${randomUUID()}`;
    git(work, "checkout", "-q", "-b", branch);
    const status = await sessionLandingStatus({ projectPath: work, cwd: work, branch });
    assert.equal(status.dirty, false);
    assert.equal(status.untouched, true);
    assert.equal(status.merged, true);
    // 仓库没有 origin/main，推送状态未知而不是未推送。
    assert.equal(status.originBase, null);
    assert.equal(status.pushed, null);

    // 不存在的分支不抛错，字段保持 null。
    const missing = await sessionLandingStatus({
      projectPath: work,
      cwd: work,
      branch: `qubius/${randomUUID()}`,
    });
    assert.equal(missing.untouched, null);
    assert.equal(missing.merged, null);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

function remoteBranchSha(remote: string, branch: string): string {  return execFileSync("git", ["--git-dir", remote, "rev-parse", "--verify", `refs/heads/${branch}`], {
    encoding: "utf8",
  }).trim();
}

test("commitAndPush 提交并推送 qubius 会话分支", async () => {
  const { base, remote, work } = setupRepo();
  try {
    const branch = `qubius/${randomUUID()}`;
    git(work, "checkout", "-b", branch);
    fs.writeFileSync(path.join(work, "a.txt"), "two\n");

    const result = await commitAndPush(work, { message: "update a", push: true });

    assert.equal(result.branch, branch);
    assert.equal(result.committed, true);
    assert.equal(result.pushed, true);
    assert.match(result.output, /update a/);
    assert.match(remoteBranchSha(remote, branch), /^[0-9a-f]{40}$/);

    const status = await gitStatus(work);
    assert.equal(status.branch, branch);
    assert.equal(status.clean, true);
    assert.deepEqual(status.dirty, []);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("git 子进程不继承服务端凭据，PATH 保留", { skip: process.platform === "win32" ? "POSIX shell hook" : false }, async () => {
  const { base, work } = setupRepo();
  const envFile = path.join(base, "hook-env.txt");
  const names = ["GITEA_TOKEN", "ANTHROPIC_API_KEY", "QUBIUS_AUTH_TOKEN"] as const;
  const saved = names.map((name) => [name, process.env[name]] as const);
  try {
    // pre-commit hook 在 git commit 的子进程环境里运行，把当时的环境落到文件。
    fs.writeFileSync(
      path.join(work, ".git", "hooks", "pre-commit"),
      `#!/bin/sh\nenv > ${JSON.stringify(envFile)}\n`,
      { mode: 0o755 },
    );
    process.env.GITEA_TOKEN = "gitea-token-value-xyz";
    process.env.ANTHROPIC_API_KEY = "anthropic-key-value-xyz";
    process.env.QUBIUS_AUTH_TOKEN = "qubius-token-value-xyz";

    git(work, "checkout", "-q", "-b", `qubius/${randomUUID()}`);
    fs.writeFileSync(path.join(work, "a.txt"), "hooked\n");
    await commitAndPush(work, { message: "hooked commit", push: false });

    const hookEnv = fs.readFileSync(envFile, "utf8");
    assert.match(hookEnv, /^PATH=/m);
    for (const value of [
      "gitea-token-value-xyz",
      "anthropic-key-value-xyz",
      "qubius-token-value-xyz",
    ]) {
      assert.ok(!hookEnv.includes(value), value);
    }
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("只读探测禁用 fsmonitor，不执行仓库配置的外部监视脚本", { skip: process.platform === "win32" ? "POSIX 脚本" : false }, async (t) => {
  const { base, work } = setupRepo();
  const marker = path.join(base, "fsmonitor-ran.txt");
  const script = path.join(base, "fsmonitor.sh");
  try {
    fs.writeFileSync(script, `#!/bin/sh\necho ran >> ${JSON.stringify(marker)}\nexit 1\n`, {
      mode: 0o755,
    });
    git(work, "config", "core.fsmonitor", script);
    fs.writeFileSync(path.join(work, "a.txt"), "changed\n");

    // 对照组：未加 -c 的 status 应该调用外部 fsmonitor 脚本；调用不了就
    // 显式 skip，避免测试在不支持/被禁用的 git 上静默空转成假绿。
    const gitVersion = execFileSync("git", ["--version"], { encoding: "utf8" }).trim();
    git(work, "status", "--porcelain");
    if (!fs.existsSync(marker)) {
      t.skip(`${gitVersion} 未调用 core.fsmonitor 脚本，无法验证只读探测的禁用效果`);
      return;
    }
    fs.rmSync(marker);

    await diffSummary(work, true);
    await changedPaths(work, true);
    await gitStatus(work);
    assert.equal(fs.existsSync(marker), false, "只读探测不应执行 fsmonitor");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("gitStatus 列出改动文件，文件名里的 -> 原样保留", async () => {
  const { base, work } = setupRepo();
  try {
    git(work, "checkout", "-b", `qubius/${randomUUID()}`);
    fs.writeFileSync(path.join(work, "a.txt"), "changed\n");
    fs.writeFileSync(path.join(work, "new file.txt"), "new\n");
    fs.writeFileSync(path.join(work, "arrow -> name.txt"), "arrow\n");

    const status = await gitStatus(work);

    assert.equal(status.clean, false);
    assert.deepEqual(status.dirty.sort(), ["a.txt", "arrow -> name.txt", "new file.txt"]);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("unborn branch 也能读取当前分支", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "rc-git-"));
  try {
    const work = path.join(base, "work");
    fs.mkdirSync(work);
    execFileSync("git", ["init", "-b", "main", work], { encoding: "utf8" });
    git(work, "config", "user.name", "Test");
    git(work, "config", "user.email", "test@example.com");
    const branch = `qubius/${randomUUID()}`;
    git(work, "checkout", "-b", branch);

    const status = await gitStatus(work);

    assert.equal(status.branch, branch);
    assert.equal(status.clean, true);
    assert.deepEqual(status.dirty, []);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("isGitRepo 在 TTL 内复用探测结果，不重复 spawn", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-git-cache-"));
  let calls = 0;
  let now = 1_000;
  const probe = async () => {
    calls += 1;
    return true;
  };
  try {
    assert.equal(await isGitRepo(dir, { probe, now: () => now }), true);
    assert.equal(await isGitRepo(dir, { probe, now: () => now }), true);
    assert.equal(calls, 1, "TTL 内应复用缓存，不再 spawn");

    now += 31_000;
    assert.equal(await isGitRepo(dir, { probe, now: () => now }), true);
    assert.equal(calls, 2, "TTL 过期后应重新探测");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("目录在 TTL 内消失时 isGitRepo 立即失效", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-git-cache-gone-"));
  let calls = 0;
  const probe = async () => {
    calls += 1;
    return true;
  };
  const now = () => 5_000;
  try {
    assert.equal(await isGitRepo(dir, { probe, now }), true);
    fs.rmSync(dir, { recursive: true, force: true });
    assert.equal(await isGitRepo(dir, { probe, now }), false);
    assert.equal(calls, 1, "路径消失不应再 spawn git");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("凭证脱敏", () => {
  assert.equal(
    redactGitCredentials("fatal: unable to access 'https://user:secret@example.com/r.git/'"),
    "fatal: unable to access 'https://***@example.com/r.git/'",
  );
  assert.equal(
    redactGitCredentials("https://x-access-token:ghp_abc123@github.com/x.git"),
    "https://***@github.com/x.git",
  );
  assert.equal(
    redactGitCredentials("x-access-token:ghp_abc123"),
    "x-access-token:***",
  );
});

test("非会话分支被拒绝", async () => {
  const { base, work } = setupRepo();
  try {
    fs.writeFileSync(path.join(work, "a.txt"), "changed\n");
    await assert.rejects(
      commitAndPush(work, { message: "main change", push: false }),
      /只允许操作会话分支/,
    );
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("旧的 remote-coder/ 与 qoder/ 分支仍可提交推送", async () => {
  for (const prefix of ["remote-coder/", "qoder/"]) {
    const { base, remote, work } = setupRepo();
    try {
      const branch = `${prefix}${randomUUID()}`;
      git(work, "checkout", "-b", branch);
      fs.writeFileSync(path.join(work, "a.txt"), "legacy\n");

      const result = await commitAndPush(work, { message: "legacy commit", push: true });

      assert.equal(result.branch, branch);
      assert.equal(result.committed, true);
      assert.equal(result.pushed, true);
      assert.match(remoteBranchSha(remote, branch), /^[0-9a-f]{40}$/);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  }
});

test("没有改动时要求提交会报错", async () => {
  const { base, work } = setupRepo();
  try {
    git(work, "checkout", "-b", `qubius/${randomUUID()}`);
    await assert.rejects(
      commitAndPush(work, { message: "nothing", push: false }),
      /没有可提交的改动/,
    );
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("只推送时允许没有改动", async () => {
  const { base, remote, work } = setupRepo();
  try {
    const branch = `qubius/${randomUUID()}`;
    git(work, "checkout", "-b", branch);
    fs.writeFileSync(path.join(work, "a.txt"), "pushed\n");
    await commitAndPush(work, { message: "first", push: true });

    const result = await commitAndPush(work, { message: "", push: true });

    assert.equal(result.branch, branch);
    assert.equal(result.committed, false);
    assert.equal(result.pushed, true);
    assert.match(remoteBranchSha(remote, branch), /^[0-9a-f]{40}$/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("提交成功但推送失败时提示已提交", async () => {
  const { base, work } = setupRepo();
  try {
    git(work, "checkout", "-b", `qubius/${randomUUID()}`);
    git(work, "remote", "set-url", "origin", path.join(base, "missing.git"));
    fs.writeFileSync(path.join(work, "a.txt"), "changed\n");

    await assert.rejects(
      commitAndPush(work, { message: "will commit", push: true }),
      /已提交但推送失败/,
    );
    assert.equal(git(work, "log", "-1", "--format=%s"), "will commit");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("没有 origin 时推送被拒绝", async () => {
  const { base, work } = setupRepo();
  try {
    git(work, "checkout", "-b", `qubius/${randomUUID()}`);
    git(work, "remote", "remove", "origin");
    await assert.rejects(
      commitAndPush(work, { message: "", push: true }),
      /这个仓库没有 origin 远端/,
    );
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("createWorktree 只接受会话分支作为 startPoint，无效时回退 HEAD", async () => {
  const { base, work } = setupRepo();
  const dataDir = path.join(base, "data");
  try {
    const startId = randomUUID();
    const startBranch = `qubius/${startId}`;
    git(work, "checkout", "-q", "-b", startBranch, "main");
    fs.writeFileSync(path.join(work, "start.txt"), "from start point\n");
    git(work, "add", "-A");
    git(work, "commit", "-qm", "start point");
    const startTip = git(work, "rev-parse", "HEAD");
    git(work, "checkout", "-q", "main");
    const headTip = git(work, "rev-parse", "HEAD");
    assert.notEqual(startTip, headTip);

    const validId = randomUUID();
    const valid = await createWorktree({
      projectPath: work,
      projectId: "p1",
      sessionId: validId,
      dataDir,
      startPoint: startBranch,
    });
    try {
      assert.equal(git(valid.cwd, "rev-parse", "HEAD"), startTip);
      assert.ok(fs.existsSync(path.join(valid.cwd, "start.txt")));
    } finally {
      await removeWorktree(work, valid.cwd, valid.branch);
    }

    // 非会话分支：即使能解析成 commit 也回退 HEAD。
    const nonSessionId = randomUUID();
    const nonSession = await createWorktree({
      projectPath: work,
      projectId: "p1",
      sessionId: nonSessionId,
      dataDir,
      startPoint: "main",
    });
    try {
      assert.equal(git(nonSession.cwd, "rev-parse", "HEAD"), headTip);
    } finally {
      await removeWorktree(work, nonSession.cwd, nonSession.branch);
    }

    // 会话前缀但不存在：同样回退 HEAD。
    const missingId = randomUUID();
    const missing = await createWorktree({
      projectPath: work,
      projectId: "p1",
      sessionId: missingId,
      dataDir,
      startPoint: `qubius/${randomUUID()}`,
    });
    try {
      assert.equal(git(missing.cwd, "rev-parse", "HEAD"), headTip);
    } finally {
      await removeWorktree(work, missing.cwd, missing.branch);
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("worktree 注册项丢失但目录还在时仍能删除并清理分支", async () => {
  const { base, work } = setupRepo();
  const dataDir = path.join(base, "data");
  try {
    const id = randomUUID();
    const created = await createWorktree({
      projectPath: work,
      projectId: "p1",
      sessionId: id,
      dataDir,
    });
    // 复现 Windows 上「git 先删注册项、再删目录失败」留下的状态：
    // 注册项没了、目录还在，再调 git 只会得到 is not a working tree（exit 128）。
    fs.rmSync(path.join(work, ".git", "worktrees", path.basename(created.cwd)), {
      recursive: true,
      force: true,
    });
    fs.writeFileSync(path.join(created.cwd, "leftover.txt"), "still here\n");
    assert.throws(() => git(work, "worktree", "remove", "--force", created.cwd));

    await removeWorktree(work, created.cwd, created.branch, { sessionId: id });
    assert.equal(fs.existsSync(created.cwd), false);
    assert.equal(git(work, "branch", "--list", created.branch), "");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("Windows 直接删除会话 worktree 目录，随后 prune 清掉注册项", async () => {
  const { base, work } = setupRepo();
  const dataDir = path.join(base, "data");
  try {
    const id = randomUUID();
    const created = await createWorktree({
      projectPath: work,
      projectId: "p1",
      sessionId: id,
      dataDir,
    });
    fs.writeFileSync(path.join(created.cwd, "leftover.txt"), "still here\n");

    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map((item) => String(item)).join(" "));
    };
    try {
      await removeWorktree(work, created.cwd, created.branch, {
        sessionId: id,
        platform: "win32",
      });
    } finally {
      console.warn = originalWarn;
    }

    assert.equal(fs.existsSync(created.cwd), false);
    assert.equal(git(work, "branch", "--list", created.branch), "");
    // 注册项必须已经清掉，否则同路径以后无法再建 worktree。
    assert.equal(git(work, "worktree", "list", "--porcelain").includes(created.cwd), false);
    // 直接删目录是 Windows 的正常路径，不应再打「git worktree remove 失败」。
    assert.deepEqual(warnings.filter((line) => line.includes("worktree remove 失败")), []);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("非会话 worktree 路径删除失败时不会递归误删目录", async () => {
  const { base, work } = setupRepo();
  try {
    const victim = path.join(base, "victim");
    fs.mkdirSync(victim);
    fs.writeFileSync(path.join(victim, "keep.txt"), "keep");
    await assert.rejects(removeWorktree(work, victim));
    // Windows 上直接删目录的分支同样要拒绝非会话布局。
    await assert.rejects(removeWorktree(work, victim, undefined, { platform: "win32" }));
    assert.ok(fs.existsSync(path.join(victim, "keep.txt")));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("删除目录遇到 EBUSY 时退避重试，其它错误立即失败", async () => {
  const original = fs.promises.rm;
  const stubRm = (impl: () => Promise<void>) => {
    (fs.promises as unknown as { rm: unknown }).rm = impl;
  };
  try {
    // 模拟 Windows 上命令行的 CWD 刚释放：前两次 EBUSY，第三次成功。
    let calls = 0;
    stubRm(async () => {
      calls += 1;
      if (calls < 3) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    });
    await removeDirWithRetry(path.join(os.tmpdir(), "qubius-remove-retry-unused"));
    assert.equal(calls, 3);

    // 不是占用类错误时不要无谓地等退避窗口。
    let failedCalls = 0;
    stubRm(async () => {
      failedCalls += 1;
      throw Object.assign(new Error("not a directory"), { code: "ENOTDIR" });
    });
    await assert.rejects(removeDirWithRetry(path.join(os.tmpdir(), "qubius-remove-retry-unused")), /not a directory/);
    assert.equal(failedCalls, 1);
  } finally {
    (fs.promises as unknown as { rm: unknown }).rm = original;
  }
});
