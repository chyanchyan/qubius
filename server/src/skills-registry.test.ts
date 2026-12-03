import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { ProjectConfig } from "./config.js";
import {
  installSkill,
  listInstalledSkills,
  normalizeGitUrl,
  normalizeRef,
  normalizeSubdir,
  uninstallInstalledSkill,
  updateInstalledSkill,
  type SkillRegistryOptions,
} from "./skills-registry.js";
import { listSkills, SkillError } from "./skills.js";

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFile(root: string, rel: string, content: string): string {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

function skillMarkdown(name: string, description: string, body = ""): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n${body}`;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

function makeRepo(): string {
  const repo = tempDir("rc-skill-repo-");
  git(repo, "init", "-q");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test");
  return repo;
}

function commitAll(repo: string, message = "commit"): string {
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

interface Fixture {
  base: string;
  configDir: string;
  dataDir: string;
  projectPath: string;
  config: { projects: ProjectConfig[] };
  options: SkillRegistryOptions;
}

function fixture(overrides: Partial<SkillRegistryOptions> = {}): Fixture {
  const base = tempDir("rc-skill-registry-");
  const configDir = path.join(base, "claude");
  const dataDir = path.join(base, "data");
  const projectPath = path.join(base, "project");
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(projectPath, { recursive: true });
  const config = {
    projects: [
      { id: "p1", name: "项目一", path: projectPath, permission: "acceptEdits", isolated: false } as ProjectConfig,
    ],
  };
  return {
    base,
    configDir,
    dataDir,
    projectPath,
    config,
    options: {
      dataDir,
      skills: { config, configDir },
      allowLocalGitSources: true,
      now: () => new Date("2026-01-02T03:04:05.000Z"),
      ...overrides,
    },
  };
}

function userSkillPath(f: Fixture, dir: string): string {
  return path.join(f.configDir, "skills", dir);
}

function expectSkillError(status: number, code?: string) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof SkillError, "应该是 SkillError");
    assert.equal(error.status, status);
    if (code) assert.equal(error.details?.code, code);
    return true;
  };
}

test("从 Git 仓库安装技能，复制文件和子目录并记录 commit", async () => {
  const f = fixture();
  const repo = makeRepo();
  writeFile(repo, "skills/demo/SKILL.md", skillMarkdown("demo", "演示技能"));
  writeFile(repo, "skills/demo/references/notes.md", "参考资料\n");
  const commit = commitAll(repo, "v1");

  const result = await installSkill(f.options, {
    source: repo,
    sourceType: "git",
    subdir: "skills/demo",
  });

  assert.equal(result.skill.id, "user/demo");
  assert.equal(result.skill.description, "演示技能");
  assert.equal(result.renamed, false);
  assert.equal(result.record.source.type, "git");
  assert.equal(result.record.source.type === "git" ? result.record.source.url : "", path.resolve(repo));
  assert.equal(result.record.source.subdir, "skills/demo");
  assert.equal(result.record.commit, commit);
  assert.equal(result.record.installedAt, "2026-01-02T03:04:05.000Z");
  assert.equal(result.record.fileCount, 2);
  assert.ok(result.record.digest.startsWith("sha256:"));
  assert.equal(
    fs.readFileSync(path.join(userSkillPath(f, "demo"), "references", "notes.md"), "utf8"),
    "参考资料\n",
  );
  // .git 不能被复制进技能目录。
  assert.equal(fs.existsSync(path.join(userSkillPath(f, "demo"), ".git")), false);

  const records = listInstalledSkills(f.options);
  assert.equal(records.length, 1);
  assert.equal(records[0]?.id, "user/demo");
  assert.deepEqual(
    listSkills({ config: f.config, configDir: f.configDir }).skills.map((skill) => skill.id),
    ["user/demo"],
  );
  // 安装记录写在 dataDir，0600。
  const recordFile = path.join(f.dataDir, "skills-installed.json");
  assert.ok(fs.existsSync(recordFile));
  assert.equal(fs.statSync(recordFile).mode & 0o777, 0o600);
});

test("名称冲突时返回 409，可改名或覆盖安装", async () => {
  const f = fixture();
  const repo = makeRepo();
  writeFile(repo, "skills/demo/SKILL.md", skillMarkdown("demo", "演示技能"));
  commitAll(repo);
  const request = { source: repo, sourceType: "git" as const, subdir: "skills/demo" };
  await installSkill(f.options, request);

  await assert.rejects(
    installSkill(f.options, request),
    (error: unknown) => {
      expectSkillError(409, "skill-exists")(error);
      assert.equal((error as SkillError).details?.suggestedName, "demo-2");
      return true;
    },
  );

  // 改名安装：目录名和 frontmatter name 都改成新名字。
  const renamedResult = await installSkill(f.options, { ...request, name: "demo-alt" });
  assert.equal(renamedResult.skill.id, "user/demo-alt");
  assert.equal(renamedResult.renamed, true);
  assert.match(
    fs.readFileSync(path.join(userSkillPath(f, "demo-alt"), "SKILL.md"), "utf8"),
    /name: demo-alt/,
  );

  // 覆盖安装：旧目录先备份。
  const overwritten = await installSkill(f.options, { ...request, name: "demo-alt", overwrite: true });
  assert.equal(overwritten.skill.id, "user/demo-alt");
  assert.ok(overwritten.backup);
  assert.ok(overwritten.backup!.startsWith(path.join(f.dataDir, "skill-backups", "user", "demo-alt")));
  assert.ok(fs.existsSync(path.join(overwritten.backup!, "SKILL.md")));
});

test("备份写在 dataDir，不跟随技能根下的 .qubius-backups 符号链接", async () => {
  if (process.platform === "win32") return;
  const f = fixture();
  const repo = makeRepo();
  writeFile(repo, "skills/demo/SKILL.md", skillMarkdown("demo", "第一版"));
  commitAll(repo);
  const request = { source: repo, sourceType: "git" as const, subdir: "skills/demo" };
  await installSkill(f.options, request);

  const outside = path.join(f.base, "outside");
  fs.mkdirSync(outside, { recursive: true });
  fs.symlinkSync(outside, path.join(f.configDir, "skills", ".qubius-backups"));

  const overwritten = await installSkill(f.options, { ...request, overwrite: true });
  assert.ok(overwritten.backup);
  assert.ok(overwritten.backup!.startsWith(path.join(f.dataDir, "skill-backups")));
  assert.deepEqual(fs.readdirSync(outside), []);
});

test("更新会拉取上游、返回变化摘要并备份旧版本", async () => {
  const f = fixture();
  const repo = makeRepo();
  writeFile(repo, "skills/demo/SKILL.md", skillMarkdown("demo", "第一版"));
  writeFile(repo, "skills/demo/references/notes.md", "旧笔记\n");
  commitAll(repo, "v1");
  await installSkill(f.options, { source: repo, sourceType: "git", subdir: "skills/demo" });

  // 上游：改 SKILL.md，新增文件，删除旧笔记。
  writeFile(repo, "skills/demo/SKILL.md", skillMarkdown("demo", "第二版"));
  writeFile(repo, "skills/demo/references/new.md", "新文件\n");
  fs.rmSync(path.join(repo, "skills/demo/references/notes.md"));
  const commit2 = commitAll(repo, "v2");

  const updated = await updateInstalledSkill(f.options, { domain: "user", dir: "demo" });
  assert.equal(updated.changed, true);
  assert.deepEqual(updated.changes.added, ["references/new.md"]);
  assert.deepEqual(updated.changes.modified, ["SKILL.md"]);
  assert.deepEqual(updated.changes.removed, ["references/notes.md"]);
  assert.equal(updated.record.commit, commit2);
  assert.equal(updated.skill.description, "第二版");
  assert.ok(updated.backup);
  assert.match(fs.readFileSync(path.join(updated.backup!, "SKILL.md"), "utf8"), /第一版/);
  assert.ok(fs.existsSync(path.join(userSkillPath(f, "demo"), "references", "new.md")));

  // 上游没变：不重写、不新增备份。
  const unchanged = await updateInstalledSkill(f.options, { domain: "user", dir: "demo" });
  assert.equal(unchanged.changed, false);
  assert.deepEqual(unchanged.changes.added, []);
  assert.equal(unchanged.backup, undefined);
});

test("本地有未提交修改时更新被拒绝，force 覆盖前先备份", async () => {
  const f = fixture();
  const repo = makeRepo();
  writeFile(repo, "SKILL.md", skillMarkdown("demo", "上游一"));
  writeFile(repo, "notes.md", "上游笔记\n");
  commitAll(repo, "v1");
  await installSkill(f.options, { source: repo, sourceType: "git" });

  // 本地改一个已安装文件。
  fs.writeFileSync(path.join(userSkillPath(f, "demo"), "notes.md"), "本地手改\n");

  writeFile(repo, "SKILL.md", skillMarkdown("demo", "上游二"));
  commitAll(repo, "v2");

  await assert.rejects(
    updateInstalledSkill(f.options, { domain: "user", dir: "demo" }),
    expectSkillError(409, "local-modified"),
  );
  // 拒绝时没有改动本地文件。
  assert.equal(fs.readFileSync(path.join(userSkillPath(f, "demo"), "notes.md"), "utf8"), "本地手改\n");

  const forced = await updateInstalledSkill(f.options, { domain: "user", dir: "demo", force: true });
  assert.equal(forced.changed, true);
  assert.equal(forced.skill.description, "上游二");
  assert.ok(forced.backup);
  // 备份里保留了本地修改。
  assert.equal(fs.readFileSync(path.join(forced.backup!, "notes.md"), "utf8"), "本地手改\n");
});

test("卸载只删除有安装记录且目录匹配的技能", async () => {
  const f = fixture();
  const repo = makeRepo();
  writeFile(repo, "SKILL.md", skillMarkdown("demo", "演示"));
  commitAll(repo);
  await installSkill(f.options, { source: repo, sourceType: "git" });

  // 用户自己手写的技能没有安装记录。
  const handmade = path.join(userSkillPath(f, "handmade"));
  fs.mkdirSync(handmade, { recursive: true });
  fs.writeFileSync(path.join(handmade, "SKILL.md"), skillMarkdown("handmade", "手写"));

  // 内容与安装记录不一致（本地改过）时默认拒绝，确认后强制删除。
  fs.appendFileSync(path.join(userSkillPath(f, "demo"), "SKILL.md"), "\n本地补充\n");
  assert.throws(
    () => uninstallInstalledSkill(f.options, { domain: "user", dir: "demo" }),
    expectSkillError(409, "local-modified"),
  );
  assert.ok(fs.existsSync(userSkillPath(f, "demo")));

  const removed = uninstallInstalledSkill(f.options, { domain: "user", dir: "demo", force: true });
  assert.equal(removed.removed, true);
  assert.equal(fs.existsSync(userSkillPath(f, "demo")), false);
  assert.equal(listInstalledSkills(f.options).length, 0);

  assert.throws(
    () => uninstallInstalledSkill(f.options, { domain: "user", dir: "handmade" }),
    expectSkillError(404, "not-installed"),
  );
  assert.ok(fs.existsSync(path.join(handmade, "SKILL.md")));

  // 重复卸载返回 404，不会误删别的目录。
  assert.throws(
    () => uninstallInstalledSkill(f.options, { domain: "user", dir: "demo" }),
    expectSkillError(404, "not-installed"),
  );
});

test("路径安全：拒绝符号链接、路径穿越和绝对子目录", async () => {
  const f = fixture();
  const outside = path.join(f.base, "outside-secret.txt");
  fs.writeFileSync(outside, "TOP-SECRET\n");

  // 本地导入时技能目录里带符号链接。
  const source = path.join(f.base, "local-skill");
  fs.mkdirSync(source, { recursive: true });
  fs.writeFileSync(path.join(source, "SKILL.md"), skillMarkdown("linked", "带链接"));
  fs.symlinkSync(outside, path.join(source, "leak.txt"));
  await assert.rejects(
    installSkill(f.options, { source, sourceType: "local" }),
    expectSkillError(400, "symlink"),
  );
  assert.equal(fs.existsSync(userSkillPath(f, "linked")), false);
  assert.equal(fs.readFileSync(outside, "utf8"), "TOP-SECRET\n");

  const repo = makeRepo();
  writeFile(repo, "skills/demo/SKILL.md", skillMarkdown("demo", "演示"));
  commitAll(repo);

  await assert.rejects(
    installSkill(f.options, { source: repo, sourceType: "git", subdir: "../outside" }),
    expectSkillError(400),
  );
  await assert.rejects(
    installSkill(f.options, { source: repo, sourceType: "git", subdir: "/etc" }),
    expectSkillError(400),
  );
  // 子目录不存在 / 没有 SKILL.md。
  await assert.rejects(
    installSkill(f.options, { source: repo, sourceType: "git", subdir: "skills" }),
    expectSkillError(400),
  );
  assert.equal(listInstalledSkills(f.options).length, 0);
});

test("限制技能文件数和总大小", async () => {
  const f = fixture({ maxFiles: 3, maxBytes: 1024 });
  const repo = makeRepo();
  writeFile(repo, "SKILL.md", skillMarkdown("big", "文件太多"));
  for (let index = 0; index < 3; index += 1) {
    writeFile(repo, `assets/${index}.txt`, "x");
  }
  commitAll(repo);
  await assert.rejects(
    installSkill(f.options, { source: repo, sourceType: "git" }),
    (error: unknown) => {
      expectSkillError(400)(error);
      assert.match((error as Error).message, /文件/);
      return true;
    },
  );
  assert.equal(listInstalledSkills(f.options).length, 0);

  const bigRepo = makeRepo();
  writeFile(bigRepo, "SKILL.md", skillMarkdown("big", "内容太大"));
  writeFile(bigRepo, "assets/blob.bin", "z".repeat(2048));
  commitAll(bigRepo);
  await assert.rejects(
    installSkill(f.options, { source: bigRepo, sourceType: "git" }),
    (error: unknown) => {
      expectSkillError(400)(error);
      assert.match((error as Error).message, /MB|大小|超过/);
      return true;
    },
  );
  assert.equal(fs.existsSync(userSkillPath(f, "big")), false);
});

test("不指定子目录时自动发现 SKILL.md，多个技能要求指定", async () => {
  const f = fixture();
  const rootRepo = makeRepo();
  writeFile(rootRepo, "SKILL.md", skillMarkdown("root-skill", "根目录技能"));
  commitAll(rootRepo);
  const rootResult = await installSkill(f.options, { source: rootRepo, sourceType: "git" });
  assert.equal(rootResult.skill.id, "user/root-skill");
  assert.equal(rootResult.record.source.type === "git" ? rootResult.record.source.subdir : "x", undefined);

  const nestedRepo = makeRepo();
  writeFile(nestedRepo, "skills/only/SKILL.md", skillMarkdown("only", "唯一技能"));
  commitAll(nestedRepo);
  const nestedResult = await installSkill(f.options, { source: nestedRepo, sourceType: "git" });
  assert.equal(nestedResult.skill.id, "user/only");
  assert.equal(nestedResult.record.source.type === "git" ? nestedResult.record.source.subdir : "", "skills/only");

  const multiRepo = makeRepo();
  writeFile(multiRepo, "a/SKILL.md", skillMarkdown("skill-a", "A"));
  writeFile(multiRepo, "b/SKILL.md", skillMarkdown("skill-b", "B"));
  commitAll(multiRepo);
  await assert.rejects(
    installSkill(f.options, { source: multiRepo, sourceType: "git" }),
    (error: unknown) => {
      expectSkillError(409, "multiple-skills")(error);
      assert.deepEqual((error as SkillError).details?.candidates, ["a", "b"]);
      return true;
    },
  );
});

test("本地目录导入和更新（无 commit）", async () => {
  const f = fixture();
  const source = path.join(f.base, "plain-skill");
  fs.mkdirSync(source, { recursive: true });
  fs.writeFileSync(path.join(source, "SKILL.md"), skillMarkdown("plain", "本地一"));

  const installed = await installSkill(f.options, { source, sourceType: "local" });
  assert.equal(installed.skill.id, "user/plain");
  assert.equal(installed.record.source.type, "local");
  assert.equal(installed.record.commit, undefined);

  fs.writeFileSync(path.join(source, "SKILL.md"), skillMarkdown("plain", "本地二"));
  const updated = await updateInstalledSkill(f.options, { domain: "user", dir: "plain" });
  assert.equal(updated.changed, true);
  assert.equal(updated.skill.description, "本地二");

  const removed = uninstallInstalledSkill(f.options, { domain: "user", dir: "plain" });
  assert.equal(removed.removed, true);
  assert.equal(fs.existsSync(userSkillPath(f, "plain")), false);
});

test("只接受 HTTPS Git 地址，支持 owner/repo 简写", async () => {
  assert.equal(normalizeGitUrl("owner/repo"), "https://github.com/owner/repo.git");
  assert.equal(normalizeGitUrl("owner/repo.git"), "https://github.com/owner/repo.git");
  assert.equal(
    normalizeGitUrl("https://git.example.com/team/repo.git"),
    "https://git.example.com/team/repo.git",
  );
  assert.throws(() => normalizeGitUrl("http://git.example.com/team/repo.git"), expectSkillError(400));
  assert.throws(() => normalizeGitUrl("ssh://git@example.com/team/repo.git"), expectSkillError(400));
  assert.throws(() => normalizeGitUrl("git@github.com:owner/repo.git"), expectSkillError(400));
  assert.throws(() => normalizeGitUrl("https://user:pass@example.com/team/repo.git"), expectSkillError(400));
  assert.throws(() => normalizeGitUrl("-oops/owner"), expectSkillError(400));

  // 子目录和分支名同样要拒绝穿越/命令行选项。
  assert.equal(normalizeSubdir("skills/demo"), "skills/demo");
  assert.equal(normalizeSubdir("./skills//demo"), "skills/demo");
  assert.throws(() => normalizeSubdir("../escape"), expectSkillError(400));
  assert.throws(() => normalizeSubdir("/abs"), expectSkillError(400));
  assert.throws(() => normalizeSubdir("C:\\abs"), expectSkillError(400));
  assert.equal(normalizeRef("feature/x"), "feature/x");
  assert.throws(() => normalizeRef("-branch"), expectSkillError(400));
  assert.throws(() => normalizeRef("a..b"), expectSkillError(400));

  const f = fixture();
  await assert.rejects(
    installSkill(f.options, { source: "http://git.example.com/team/repo.git", sourceType: "git" }),
    expectSkillError(400),
  );
  // 校验失败时不会留下安装记录或目录。
  assert.equal(listInstalledSkills(f.options).length, 0);
  assert.equal(fs.existsSync(path.join(f.configDir, "skills")), false);
});

test("可以按分支安装，更新继续跟随该分支", async () => {
  const f = fixture();
  const repo = makeRepo();
  writeFile(repo, "SKILL.md", skillMarkdown("branch-skill", "默认分支"));
  commitAll(repo, "v1");
  git(repo, "checkout", "-q", "-b", "dev");
  writeFile(repo, "SKILL.md", skillMarkdown("branch-skill", "开发分支"));
  commitAll(repo, "dev-v1");

  const installed = await installSkill(f.options, {
    source: repo,
    sourceType: "git",
    ref: "dev",
  });
  assert.equal(installed.skill.description, "开发分支");
  assert.equal(installed.record.source.type === "git" ? installed.record.source.ref : "", "dev");

  writeFile(repo, "SKILL.md", skillMarkdown("branch-skill", "开发分支二"));
  commitAll(repo, "dev-v2");
  const updated = await updateInstalledSkill(f.options, { domain: "user", dir: "branch-skill" });
  assert.equal(updated.changed, true);
  assert.equal(updated.skill.description, "开发分支二");
  assert.equal(updated.record.source.type === "git" ? updated.record.source.ref : "", "dev");
});

test("SKILL.md 缺少 name/description 时拒绝安装", async () => {
  const f = fixture();
  const repo = makeRepo();
  writeFile(repo, "SKILL.md", "# 没有 frontmatter\n");
  commitAll(repo);
  await assert.rejects(
    installSkill(f.options, { source: repo, sourceType: "git" }),
    expectSkillError(400),
  );
  assert.equal(fs.existsSync(path.join(f.configDir, "skills")), false);

  const noDesc = makeRepo();
  writeFile(noDesc, "SKILL.md", "---\nname: demo\n---\n");
  commitAll(noDesc);
  await assert.rejects(
    installSkill(f.options, { source: noDesc, sourceType: "git" }),
    expectSkillError(400),
  );
});
