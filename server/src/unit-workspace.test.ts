import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  type UnitWorkspace,
  UnitWorkspaceUnavailableError,
  createUnitWorkspace,
  listUnitWorkspaces,
  mergeUnitWorkspace,
  readUnitDiff,
  removeUnitWorkspace,
  unitWorkspaceBranch,
} from "./unit-workspace.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

interface RepoFixture {
  base: string;
  project: string;
  dataDir: string;
  sessionId: string;
  head: string;
}

function setupRepo(): RepoFixture {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "qubius-unit-"));
  const project = path.join(base, "project");
  fs.mkdirSync(project);
  execFileSync("git", ["init", "-b", "main", project], { encoding: "utf8" });
  git(project, "config", "user.name", "Test");
  git(project, "config", "user.email", "test@example.com");
  fs.writeFileSync(path.join(project, "a.txt"), "one\ntwo\nthree\n");
  fs.writeFileSync(path.join(project, "other.txt"), "other\n");
  fs.mkdirSync(path.join(project, "src"));
  fs.writeFileSync(path.join(project, "src", "x.ts"), "export const x = 1;\n");
  git(project, "add", "-A");
  git(project, "commit", "-m", "init");
  const head = git(project, "rev-parse", "HEAD");
  return {
    base,
    project,
    dataDir: path.join(base, "data"),
    sessionId: "sess-1",
    head,
  };
}

async function makeWorkspace(
  repo: RepoFixture,
  options: { unitIndex?: number; baseCommit?: string } = {},
): Promise<UnitWorkspace> {
  return createUnitWorkspace({
    projectPath: repo.project,
    projectId: "p1",
    sessionId: repo.sessionId,
    unitIndex: options.unitIndex ?? 0,
    baseCommit: options.baseCommit ?? repo.head,
    dataDir: repo.dataDir,
  });
}

function cleanup(repo: RepoFixture): void {
  fs.rmSync(repo.base, { recursive: true, force: true });
}

test("createUnitWorkspace 创建独立 worktree 和单元分支", async () => {
  const repo = setupRepo();
  try {
    const ws = await makeWorkspace(repo);
    assert.equal(ws.branch, `qubius/${repo.sessionId}-unit-0`);
    assert.equal(
      ws.cwd,
      path.join(repo.dataDir, "unit-worktrees", "p1", repo.sessionId, "unit-0"),
    );
    assert.equal(ws.id, `p1/${repo.sessionId}/unit-0`);
    assert.equal(ws.unitIndex, 0);
    assert.equal(ws.baseCommit, repo.head);
    assert.equal(ws.projectPath, path.resolve(repo.project));
    assert.equal(ws.dataDir, path.resolve(repo.dataDir));
    // 独立目录真的存在，且不在项目目录内部。
    assert.ok(fs.existsSync(path.join(ws.cwd, ".git")));
    assert.ok(!ws.cwd.startsWith(`${repo.project}${path.sep}`));
    // 分支已创建并检出在基线提交上。
    assert.equal(git(ws.cwd, "rev-parse", "--abbrev-ref", "HEAD"), ws.branch);
    assert.equal(git(ws.cwd, "rev-parse", "HEAD"), repo.head);
  } finally {
    cleanup(repo);
  }
});

test("createUnitWorkspace 与会话分支 qubius/<sessionId> 并存不冲突", async () => {
  const repo = setupRepo();
  try {
    // 先创建并保留会话分支，模拟 prl 会话 worktree 已占用 qubius/<sessionId>。
    git(repo.project, "branch", `qubius/${repo.sessionId}`);

    const ws = await makeWorkspace(repo);
    assert.equal(ws.branch, `qubius/${repo.sessionId}-unit-0`);
    assert.ok(fs.existsSync(path.join(ws.cwd, ".git")));
    assert.equal(git(ws.cwd, "rev-parse", "--abbrev-ref", "HEAD"), ws.branch);
    // 会话分支没有被顶掉。
    assert.equal(
      git(repo.project, "branch", "--list", `qubius/${repo.sessionId}`),
      `qubius/${repo.sessionId}`,
    );
    // 同会话的第二个单元也能并存（不构成 ref 嵌套）。
    const second = await makeWorkspace(repo, { unitIndex: 1 });
    assert.equal(second.branch, `qubius/${repo.sessionId}-unit-1`);
    assert.ok(fs.existsSync(path.join(second.cwd, ".git")));
  } finally {
    cleanup(repo);
  }
});

test("createUnitWorkspace 拒绝把工作区放进项目内的 ..data 目录", async () => {
  const repo = setupRepo();
  try {
    // `..data` 是普通目录名，不是父目录；不能因为相对路径以 `..` 开头就放行。
    const dataDir = path.join(repo.project, "..data");
    await assert.rejects(
      createUnitWorkspace({
        projectPath: repo.project,
        projectId: "p1",
        sessionId: repo.sessionId,
        unitIndex: 0,
        baseCommit: repo.head,
        dataDir,
      }),
      /项目目录内/,
    );
    assert.equal(fs.existsSync(path.join(dataDir, "unit-worktrees")), false);
    assert.equal(git(repo.project, "branch", "--list", `qubius/${repo.sessionId}-unit-0`), "");
  } finally {
    cleanup(repo);
  }
});

test("unitWorkspaceBranch 返回规范分支名并校验参数", () => {
  assert.equal(unitWorkspaceBranch("sess-1", 0), "qubius/sess-1-unit-0");
  assert.equal(unitWorkspaceBranch("sess-1", 12), "qubius/sess-1-unit-12");
  assert.throws(() => unitWorkspaceBranch("../evil", 0));
  assert.throws(() => unitWorkspaceBranch("", 0));
  assert.throws(() => unitWorkspaceBranch("sess-1", -1));
  assert.throws(() => unitWorkspaceBranch("sess-1", 1.5));
});

test("listUnitWorkspaces 扫描规范布局并忽略无关项", async () => {
  const repo = setupRepo();
  try {
    const ws0 = await makeWorkspace(repo, { unitIndex: 0 });
    const ws1 = await makeWorkspace(repo, { unitIndex: 1 });
    const sessionDir = path.join(
      repo.dataDir,
      "unit-worktrees",
      "p1",
      repo.sessionId,
    );

    // 无关目录/文件：非 unit 名、同名文件、缺 .git 的目录、非规范前导零。
    fs.mkdirSync(path.join(sessionDir, "not-a-unit"));
    fs.writeFileSync(path.join(sessionDir, "unit-9"), "not a directory\n");
    fs.mkdirSync(path.join(sessionDir, "unit-2"));
    fs.mkdirSync(path.join(sessionDir, "unit-01"));
    fs.writeFileSync(path.join(sessionDir, "unit-01", ".git"), "gitdir: nowhere\n");
    // 其它 session / 其它 project 的目录不应返回。
    fs.mkdirSync(path.join(repo.dataDir, "unit-worktrees", "p1", "other-session"), {
      recursive: true,
    });
    fs.mkdirSync(path.join(repo.dataDir, "unit-worktrees", "p2", repo.sessionId), {
      recursive: true,
    });

    const list = await listUnitWorkspaces({
      dataDir: repo.dataDir,
      projectId: "p1",
      sessionId: repo.sessionId,
      projectPath: repo.project,
    });
    assert.deepEqual(list.map((item) => item.unitIndex), [0, 1]);
    assert.deepEqual(list.map((item) => item.cwd), [ws0.cwd, ws1.cwd]);
    assert.deepEqual(list.map((item) => item.branch), [ws0.branch, ws1.branch]);
    assert.equal(list[0].id, `p1/${repo.sessionId}/unit-0`);
    assert.equal(list[0].projectPath, path.resolve(repo.project));
    assert.equal(list[0].dataDir, path.resolve(repo.dataDir));
    // baseCommit 读取各 worktree 当前 HEAD。
    assert.equal(list[0].baseCommit, git(ws0.cwd, "rev-parse", "HEAD"));
    assert.equal(list[1].baseCommit, git(ws1.cwd, "rev-parse", "HEAD"));
  } finally {
    cleanup(repo);
  }
});

test("listUnitWorkspaces 对缺失目录和非法参数返回空数组", async () => {
  const repo = setupRepo();
  try {
    assert.deepEqual(
      await listUnitWorkspaces({
        dataDir: path.join(repo.base, "missing"),
        projectId: "p1",
        sessionId: repo.sessionId,
        projectPath: repo.project,
      }),
      [],
    );
    for (const sessionId of ["../evil", "", "a/b"]) {
      assert.deepEqual(
        await listUnitWorkspaces({
          dataDir: repo.dataDir,
          projectId: "p1",
          sessionId,
          projectPath: repo.project,
        }),
        [],
        `sessionId=${sessionId} 应返回 []`,
      );
    }
    assert.deepEqual(
      await listUnitWorkspaces({
        dataDir: repo.dataDir,
        projectId: "..",
        sessionId: repo.sessionId,
        projectPath: repo.project,
      }),
      [],
    );
  } finally {
    cleanup(repo);
  }
});

test("createUnitWorkspace 失败回滚后清理空父目录", async () => {
  const repo = setupRepo();
  try {
    // `sess..bad` 能通过本模块的路径段校验，但 git 不接受含 `..` 的分支名，
    // 让 worktree add 在父目录建好之后失败，验证空父目录被清理。
    await assert.rejects(
      createUnitWorkspace({
        projectPath: repo.project,
        projectId: "p1",
        sessionId: "sess..bad",
        unitIndex: 0,
        baseCommit: repo.head,
        dataDir: repo.dataDir,
      }),
    );
    assert.equal(
      fs.existsSync(path.join(repo.dataDir, "unit-worktrees", "p1", "sess..bad")),
      false,
    );
    assert.equal(fs.existsSync(path.join(repo.dataDir, "unit-worktrees", "p1")), false);
    assert.equal(fs.existsSync(path.join(repo.dataDir, "unit-worktrees")), false);
  } finally {
    cleanup(repo);
  }
});

test("createUnitWorkspace 对非法 baseCommit 回退 HEAD", async () => {
  const repo = setupRepo();
  try {
    for (const invalid of ["not-a-sha", "deadbeef"]) {
      const ws = await makeWorkspace(repo, { baseCommit: invalid });
      assert.equal(ws.baseCommit, repo.head, `baseCommit=${invalid} 应回退 HEAD`);
      assert.equal(git(ws.cwd, "rev-parse", "HEAD"), repo.head);
      await removeUnitWorkspace(ws);
    }
  } finally {
    cleanup(repo);
  }
});

test("readUnitDiff 覆盖已提交、未暂存和未跟踪改动", async () => {
  const repo = setupRepo();
  try {
    const ws = await makeWorkspace(repo);
    // 已提交改动。
    fs.writeFileSync(path.join(ws.cwd, "a.txt"), "one\nTWO\nthree\n");
    git(ws.cwd, "add", "-A");
    git(ws.cwd, "commit", "-m", "unit committed change");
    // 未暂存改动。
    fs.writeFileSync(path.join(ws.cwd, "other.txt"), "other changed\n");
    // 未跟踪文件。
    fs.writeFileSync(path.join(ws.cwd, "src", "new.ts"), "export const y = 2;\n");

    const result = await readUnitDiff(ws);
    assert.equal(result.isolated, true);
    assert.equal(result.uncovered, undefined);
    assert.match(result.text, /\+TWO/);
    assert.match(result.text, /other changed/);
    assert.match(result.text, /未跟踪文件 src\/new\.ts/);
    assert.match(result.text, /export const y = 2;/);
  } finally {
    cleanup(repo);
  }
});

test("readUnitDiff 按 files 过滤，清单外改动进入 uncovered", async () => {
  const repo = setupRepo();
  try {
    const ws = await makeWorkspace(repo);
    fs.writeFileSync(path.join(ws.cwd, "a.txt"), "A\n");
    fs.writeFileSync(path.join(ws.cwd, "other.txt"), "O\n");
    fs.writeFileSync(path.join(ws.cwd, "src", "x.ts"), "export const x = 2;\n");
    fs.writeFileSync(path.join(ws.cwd, "src", "new.ts"), "export const z = 3;\n");

    const onlySrc = await readUnitDiff(ws, { files: ["src"] });
    assert.equal(onlySrc.isolated, true);
    // 目录前缀命中 src/x.ts 和 src/new.ts，other.txt 被过滤掉。
    assert.match(onlySrc.text, /src\/x\.ts/);
    assert.match(onlySrc.text, /src\/new\.ts/);
    assert.doesNotMatch(onlySrc.text, /other\.txt/);
    assert.deepEqual([...(onlySrc.uncovered ?? [])].sort(), ["a.txt", "other.txt"]);

    // files 为空 -> 不返回 uncovered。
    const noFilter = await readUnitDiff(ws, { files: [] });
    assert.equal(noFilter.uncovered, undefined);

    // 精确命中 a.txt 后，a.txt 不再算清单外。
    const onlyA = await readUnitDiff(ws, { files: ["a.txt"] });
    assert.match(onlyA.text, /a\.txt/);
    assert.ok(!(onlyA.uncovered ?? []).includes("a.txt"));
    assert.ok((onlyA.uncovered ?? []).includes("other.txt"));
  } finally {
    cleanup(repo);
  }
});

test("readUnitDiff 受 maxChars 限制并截断", async () => {
  const repo = setupRepo();
  try {
    const ws = await makeWorkspace(repo);
    const lines = Array.from({ length: 2_000 }, (_, index) => `line ${index}`);
    fs.writeFileSync(path.join(ws.cwd, "a.txt"), `${lines.join("\n")}\n`);

    const result = await readUnitDiff(ws, { maxChars: 200 });
    assert.equal(result.isolated, true);
    assert.ok(result.text.length <= 200, `text 长度 ${result.text.length} 应不超过 200`);
    assert.match(result.text, /已截断/);
    assert.doesNotMatch(result.text, /line 1999/);
  } finally {
    cleanup(repo);
  }
});

test("mergeUnitWorkspace 自动提交单元改动并合入目标", async () => {
  const repo = setupRepo();
  try {
    const ws = await makeWorkspace(repo);
    fs.writeFileSync(path.join(ws.cwd, "a.txt"), "unit\n");
    fs.writeFileSync(path.join(ws.cwd, "new.txt"), "new\n");

    const result = await mergeUnitWorkspace(ws, repo.project);
    assert.equal(result.ok, true);
    assert.deepEqual(result.conflicts, []);

    assert.equal(fs.readFileSync(path.join(repo.project, "a.txt"), "utf8"), "unit\n");
    assert.equal(fs.readFileSync(path.join(repo.project, "new.txt"), "utf8"), "new\n");
    // 单元改动已提交，提交进入 target。
    assert.equal(git(repo.project, "log", "-1", "--format=%s"), "qubius: merge unit 0");
    const unitHead = git(ws.cwd, "rev-parse", "HEAD");
    assert.equal(git(repo.project, "rev-parse", "HEAD"), unitHead);
    assert.equal(git(repo.project, "merge-base", "--is-ancestor", ws.branch, "HEAD"), "");
    const changed = git(ws.cwd, "show", "--name-only", "--format=", "HEAD");
    assert.match(changed, /a\.txt/);
    assert.match(changed, /new\.txt/);
  } finally {
    cleanup(repo);
  }
});

test("mergeUnitWorkspace 无提交身份时也能创建非快进合并提交", async () => {
  const repo = setupRepo();
  // CI 可能通过环境变量提供身份，一并清掉，确保真的走到缺省身份路径。
  const identityEnv = [
    "GIT_AUTHOR_NAME",
    "GIT_AUTHOR_EMAIL",
    "GIT_COMMITTER_NAME",
    "GIT_COMMITTER_EMAIL",
  ] as const;
  const savedEnv = identityEnv.map((name) => [name, process.env[name]] as const);
  for (const name of identityEnv) delete process.env[name];
  try {
    const ws = await makeWorkspace(repo);
    // 单元先提交一处非冲突改动。
    fs.writeFileSync(path.join(ws.cwd, "a.txt"), "unit\n");
    git(ws.cwd, "add", "-A");
    git(ws.cwd, "commit", "-m", "unit side");
    // 目标再提交另一处改动，迫使合并产生非 fast-forward 的 merge commit。
    fs.writeFileSync(path.join(repo.project, "other.txt"), "target\n");
    git(repo.project, "add", "-A");
    git(repo.project, "commit", "-m", "target side");
    // 清掉仓库级身份，模拟服务账号没有配置 user.name / user.email。
    git(repo.project, "config", "--unset", "user.name");
    git(repo.project, "config", "--unset", "user.email");

    const result = await mergeUnitWorkspace(ws, repo.project);
    assert.equal(result.ok, true, result.reason);
    assert.deepEqual(result.conflicts, []);
    // merge commit 的作者/提交者由本模块强制为 qubius。
    assert.equal(git(repo.project, "log", "-1", "--format=%an"), "qubius");
    assert.equal(git(repo.project, "log", "-1", "--format=%cn"), "qubius");
    const parents = git(repo.project, "rev-list", "--parents", "-n", "1", "HEAD").split(/\s+/);
    assert.equal(parents.length, 3, `期望合并提交有两个父提交：${parents.join(" ")}`);
    // 两边的改动都已进入目标。
    assert.equal(fs.readFileSync(path.join(repo.project, "a.txt"), "utf8"), "unit\n");
    assert.equal(fs.readFileSync(path.join(repo.project, "other.txt"), "utf8"), "target\n");
  } finally {
    for (const [name, value] of savedEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    cleanup(repo);
  }
});

test("mergeUnitWorkspace 在单元 worktree 检出于其它分支时拒绝", async () => {
  const repo = setupRepo();
  try {
    const ws = await makeWorkspace(repo);
    // agent 在单元 worktree 里切到别的分支后提交。
    git(ws.cwd, "checkout", "-b", "side-branch");
    fs.writeFileSync(path.join(ws.cwd, "a.txt"), "side\n");
    git(ws.cwd, "add", "-A");
    git(ws.cwd, "commit", "-m", "side branch change");

    const result = await mergeUnitWorkspace(ws, repo.project);
    assert.equal(result.ok, false);
    assert.deepEqual(result.conflicts, []);
    assert.match(result.reason ?? "", new RegExp(escapeRegExp(ws.branch)));
    // 目标完全没被改动，错误分支的提交也没有被合入。
    assert.equal(git(repo.project, "rev-parse", "HEAD"), repo.head);
    assert.equal(
      fs.readFileSync(path.join(repo.project, "a.txt"), "utf8"),
      "one\ntwo\nthree\n",
    );
    assert.equal(git(repo.project, "status", "--porcelain"), "");
    assert.equal(git(ws.cwd, "rev-parse", "--abbrev-ref", "HEAD"), "side-branch");
  } finally {
    cleanup(repo);
  }
});

test("mergeUnitWorkspace 拒绝被篡改的单元分支名", async () => {
  const repo = setupRepo();
  try {
    const ws = await makeWorkspace(repo);
    const tampered: UnitWorkspace = { ...ws, branch: `qubius/${repo.sessionId}-unit-9` };
    const result = await mergeUnitWorkspace(tampered, repo.project);
    assert.equal(result.ok, false);
    assert.match(result.reason ?? "", /不匹配/);
    assert.equal(git(repo.project, "rev-parse", "HEAD"), repo.head);
  } finally {
    cleanup(repo);
  }
});

test("mergeUnitWorkspace 在分支没有新提交时直接成功", async () => {
  const repo = setupRepo();
  try {
    const ws = await makeWorkspace(repo);
    const result = await mergeUnitWorkspace(ws, repo.project);
    assert.equal(result.ok, true);
    assert.deepEqual(result.conflicts, []);
    assert.equal(git(repo.project, "rev-parse", "HEAD"), repo.head);
  } finally {
    cleanup(repo);
  }
});

test("mergeUnitWorkspace 冲突时返回失败并回滚目标", async () => {
  const repo = setupRepo();
  try {
    const ws = await makeWorkspace(repo);
    // 单元侧修改第一行并提交。
    fs.writeFileSync(path.join(ws.cwd, "a.txt"), "UNIT\ntwo\nthree\n");
    git(ws.cwd, "add", "-A");
    git(ws.cwd, "commit", "-m", "unit side");
    // 目标侧在同一行产生冲突提交。
    fs.writeFileSync(path.join(repo.project, "a.txt"), "TARGET\ntwo\nthree\n");
    git(repo.project, "add", "-A");
    git(repo.project, "commit", "-m", "target side");
    const targetHead = git(repo.project, "rev-parse", "HEAD");

    const result = await mergeUnitWorkspace(ws, repo.project);
    assert.equal(result.ok, false);
    assert.ok(result.conflicts.includes("a.txt"), `conflicts=${JSON.stringify(result.conflicts)}`);
    assert.ok(result.reason, "应给出失败原因");

    // 已 abort：没有 MERGE_HEAD、没有半合并状态，文件恢复为目标版本。
    assert.throws(() => git(repo.project, "rev-parse", "--verify", "--quiet", "MERGE_HEAD"));
    assert.equal(git(repo.project, "status", "--porcelain"), "");
    assert.equal(git(repo.project, "rev-parse", "HEAD"), targetHead);
    assert.equal(
      fs.readFileSync(path.join(repo.project, "a.txt"), "utf8"),
      "TARGET\ntwo\nthree\n",
    );
    assert.doesNotMatch(
      fs.readFileSync(path.join(repo.project, "a.txt"), "utf8"),
      /<<<<<<<|=======|>>>>>>>/,
    );
  } finally {
    cleanup(repo);
  }
});

test("removeUnitWorkspace 清理 worktree 和分支，重复调用不抛", async () => {
  const repo = setupRepo();
  try {
    const ws = await makeWorkspace(repo);
    const cwd = ws.cwd;
    const branch = ws.branch;

    await removeUnitWorkspace(ws);
    assert.equal(fs.existsSync(cwd), false);
    assert.equal(git(repo.project, "branch", "--list", branch), "");
    assert.doesNotMatch(git(repo.project, "worktree", "list", "--porcelain"), new RegExp(escapeRegExp(cwd)));

    // 重复删除不应抛错。
    await assert.doesNotReject(removeUnitWorkspace(ws));

    // 删除后 readUnitDiff 安全降级，不抛错。
    const degraded = await readUnitDiff(ws);
    assert.equal(degraded.isolated, false);
    assert.match(degraded.text, /单元工作区不可用/);
  } finally {
    cleanup(repo);
  }
});

test("removeUnitWorkspace 在 Windows 直接删除目录并清理注册项", async () => {
  const repo = setupRepo();
  try {
    const ws = await makeWorkspace(repo);
    const cwd = ws.cwd;
    const branch = ws.branch;

    await removeUnitWorkspace(ws, { platform: "win32" });
    assert.equal(fs.existsSync(cwd), false);
    assert.equal(git(repo.project, "branch", "--list", branch), "");
    assert.doesNotMatch(git(repo.project, "worktree", "list", "--porcelain"), new RegExp(escapeRegExp(cwd)));
  } finally {
    cleanup(repo);
  }
});

test("removeUnitWorkspace 拒绝删除项目目录本身", async () => {
  const repo = setupRepo();
  try {
    const ws: UnitWorkspace = {
      id: "p1/sess-1/unit-0",
      unitIndex: 0,
      cwd: repo.project,
      branch: `qubius/${repo.sessionId}-unit-0`,
      baseCommit: repo.head,
      projectPath: repo.project,
      dataDir: repo.dataDir,
    };
    await assert.doesNotReject(removeUnitWorkspace(ws));
    assert.ok(fs.existsSync(path.join(repo.project, "a.txt")));
    assert.equal(git(repo.project, "rev-parse", "HEAD"), repo.head);
  } finally {
    cleanup(repo);
  }
});

test("removeUnitWorkspace 拒绝删除不在单元布局内的其它 worktree", async () => {
  const repo = setupRepo();
  try {
    const victim = path.join(repo.base, "other-worktree");
    git(repo.project, "worktree", "add", "-b", "other-branch", victim, "HEAD");
    assert.ok(fs.existsSync(path.join(victim, ".git")));

    // 篡改 state：id/分支都伪装成单元工作区，但 cwd 指向同项目的其它 worktree。
    const forged: UnitWorkspace = {
      id: "p1/sess-1/unit-0",
      unitIndex: 0,
      cwd: victim,
      branch: `qubius/${repo.sessionId}-unit-0`,
      baseCommit: repo.head,
      projectPath: repo.project,
      dataDir: repo.dataDir,
    };
    await assert.doesNotReject(removeUnitWorkspace(forged));

    // 目录、注册项和分支都不能被删掉。
    assert.ok(fs.existsSync(path.join(victim, ".git")));
    assert.ok(fs.existsSync(path.join(victim, "a.txt")));
    // 该分支还在另一个 worktree 里检出，`branch --list` 前缀会带 `*`/`+`。
    assert.match(git(repo.project, "branch", "--list", "other-branch"), /other-branch/);
    assert.match(
      git(repo.project, "worktree", "list", "--porcelain"),
      new RegExp(escapeRegExp(victim)),
    );
  } finally {
    cleanup(repo);
  }
});

test("removeUnitWorkspace 拒绝删除项目内部路径（dataDir 被篡改）", async () => {
  const repo = setupRepo();
  try {
    // dataDir 指向项目内部：布局校验本身会通过，必须在删目录前被 isInside 拦住。
    const dataDir = path.join(repo.project, "inner-data");
    const cwd = path.join(dataDir, "unit-worktrees", "p1", repo.sessionId, "unit-0");
    fs.mkdirSync(cwd, { recursive: true });
    fs.writeFileSync(path.join(cwd, "keep.txt"), "keep\n");

    const forged: UnitWorkspace = {
      id: `p1/${repo.sessionId}/unit-0`,
      unitIndex: 0,
      cwd,
      branch: `qubius/${repo.sessionId}-unit-0`,
      baseCommit: repo.head,
      projectPath: repo.project,
      dataDir,
    };
    await assert.doesNotReject(removeUnitWorkspace(forged));
    assert.ok(fs.existsSync(path.join(cwd, "keep.txt")));
  } finally {
    cleanup(repo);
  }
});

test("removeUnitWorkspace 拒绝删除 <project>/..data 下的伪造工作区", async () => {
  const repo = setupRepo();
  try {
    // 相对路径是 `..data/...`，不能被误判成跳出项目目录。
    const dataDir = path.join(repo.project, "..data");
    const cwd = path.join(dataDir, "unit-worktrees", "p1", repo.sessionId, "unit-0");
    fs.mkdirSync(cwd, { recursive: true });
    fs.writeFileSync(path.join(cwd, "keep.txt"), "keep\n");

    const forged: UnitWorkspace = {
      id: `p1/${repo.sessionId}/unit-0`,
      unitIndex: 0,
      cwd,
      branch: `qubius/${repo.sessionId}-unit-0`,
      baseCommit: repo.head,
      projectPath: repo.project,
      dataDir,
    };
    await assert.doesNotReject(removeUnitWorkspace(forged));
    assert.ok(fs.existsSync(path.join(cwd, "keep.txt")));
  } finally {
    cleanup(repo);
  }
});

test("removeUnitWorkspace 能清理 projectId 以 .. 开头的合法单元工作区", async () => {
  const repo = setupRepo();
  try {
    // 布局相对路径是 `..unit-proj/...`，同样不能被误判成跳出 unit-worktrees。
    const ws = await createUnitWorkspace({
      projectPath: repo.project,
      projectId: "..unit-proj",
      sessionId: repo.sessionId,
      unitIndex: 0,
      baseCommit: repo.head,
      dataDir: repo.dataDir,
    });
    const cwd = ws.cwd;
    const branch = ws.branch;

    await removeUnitWorkspace(ws);
    assert.equal(fs.existsSync(cwd), false);
    assert.equal(git(repo.project, "branch", "--list", branch), "");
  } finally {
    cleanup(repo);
  }
});

test("createUnitWorkspace 对非 git 目录抛 UnitWorkspaceUnavailableError", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qubius-unit-nongit-"));
  try {
    await assert.rejects(
      createUnitWorkspace({
        projectPath: dir,
        projectId: "p1",
        sessionId: "sess-1",
        unitIndex: 0,
        baseCommit: "",
        dataDir: path.join(os.tmpdir(), `qubius-unit-data-${process.pid}`),
      }),
      (error: unknown) =>
        error instanceof UnitWorkspaceUnavailableError && error.code === "not-git",
    );

    // readUnitDiff 对不可用工作区安全降级。
    const ws: UnitWorkspace = {
      id: "p1/sess-1/unit-0",
      unitIndex: 0,
      cwd: dir,
      branch: "qubius/sess-1-unit-0",
      baseCommit: "0".repeat(40),
      projectPath: dir,
      dataDir: dir,
    };
    const result = await readUnitDiff(ws, { files: ["a.txt"] });
    assert.equal(result.isolated, false);
    assert.match(result.text, /单元工作区不可用/);
    assert.equal(result.uncovered, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
