import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { ProjectConfig } from "./config.js";
import {
  createSkill,
  enabledSkillFilter,
  listSkills,
  readSkill,
  SkillError,
  SkillSettings,
  writeSkill,
} from "./skills.js";

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeSkillFile(root: string, dir: string, name: string, description: string): string {
  const folder = path.join(root, dir);
  fs.mkdirSync(folder, { recursive: true });
  const body = `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`;
  const file = path.join(folder, "SKILL.md");
  fs.writeFileSync(file, body);
  return file;
}

interface Fixture {
  base: string;
  configDir: string;
  dataDir: string;
  projectPath: string;
  otherPath: string;
  config: { projects: ProjectConfig[] };
}

function fixture(): Fixture {
  const base = tempDir("rc-skills-");
  const configDir = path.join(base, "claude");
  const dataDir = path.join(base, "data");
  const projectPath = path.join(base, "project");
  const otherPath = path.join(base, "other");
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(projectPath, { recursive: true });
  fs.mkdirSync(otherPath, { recursive: true });
  return {
    base,
    configDir,
    dataDir,
    projectPath,
    otherPath,
    config: {
      projects: [
        { id: "p1", name: "项目一", path: projectPath, permission: "acceptEdits", isolated: false },
        { id: "p2", name: "项目二", path: otherPath, permission: "acceptEdits", isolated: false },
      ],
    },
  };
}

test("按用户、项目、插件三个来源域发现技能", () => {
  const f = fixture();
  writeSkillFile(path.join(f.configDir, "skills"), "prl", "prl", "并行开发");
  writeSkillFile(path.join(f.projectPath, ".claude", "skills"), "review", "review", "项目评审");
  writeSkillFile(
    path.join(f.configDir, "plugins", "marketplaces", "mp", "my-plugin", "skills"),
    "deploy",
    "deploy",
    "插件部署",
  );

  const { domains, skills } = listSkills({ config: f.config, configDir: f.configDir });
  assert.deepEqual(domains.map((domain) => domain.id), ["user", "project:p1", "project:p2", "plugin"]);
  assert.equal(domains[0]?.writable, true);
  assert.equal(domains[3]?.writable, false);

  const byId = new Map(skills.map((skill) => [skill.id, skill]));
  assert.equal(byId.get("user/prl")?.description, "并行开发");
  assert.equal(byId.get("user/prl")?.sdkName, "prl");
  assert.equal(byId.get("project:p1/review")?.sdkName, "review");
  assert.equal(byId.get("plugin/deploy")?.sdkName, "my-plugin:deploy");
  assert.equal(byId.get("plugin/deploy")?.plugin, "my-plugin");
  assert.equal(byId.get("plugin/deploy")?.writable, false);
  // 每个技能都带绝对路径和大小，页面直接展示。
  assert.ok(byId.get("user/prl")?.path.endsWith(path.join("skills", "prl", "SKILL.md")));
  assert.ok((byId.get("user/prl")?.bytes ?? 0) > 0);
});

test("frontmatter 缺失或损坏时列表仍然可用", () => {
  const f = fixture();
  const skillsDir = path.join(f.configDir, "skills");
  fs.mkdirSync(path.join(skillsDir, "broken"), { recursive: true });
  fs.writeFileSync(path.join(skillsDir, "broken", "SKILL.md"), "没有 frontmatter\n");
  fs.mkdirSync(path.join(skillsDir, "not-a-skill"), { recursive: true });
  fs.writeFileSync(path.join(skillsDir, "not-a-skill", "README.md"), "x");

  const { skills } = listSkills({ config: f.config, configDir: f.configDir });
  assert.equal(skills.length, 1);
  assert.equal(skills[0]?.name, "broken");
  assert.equal(skills[0]?.description, "");
});

test("停用状态写入 dataDir，并能生成只含启用项的过滤列表", () => {
  const f = fixture();
  writeSkillFile(path.join(f.configDir, "skills"), "prl", "prl", "并行开发");
  writeSkillFile(path.join(f.configDir, "skills"), "ttb", "ttb", "提交部署");
  writeSkillFile(path.join(f.projectPath, ".claude", "skills"), "review", "review", "项目评审");
  writeSkillFile(path.join(f.otherPath, ".claude", "skills"), "review", "review", "另一个项目");

  const store = new SkillSettings(f.dataDir);
  assert.equal(store.isEnabled("user", "prl"), true);
  const before = store.version;
  store.setEnabled("user", "prl", false);
  assert.ok(store.version > before);
  assert.equal(store.isEnabled("user", "prl"), false);

  const reloaded = new SkillSettings(f.dataDir);
  assert.equal(reloaded.isEnabled("user", "prl"), false);
  assert.equal(reloaded.isEnabled("user", "ttb"), true);
  const saved = JSON.parse(fs.readFileSync(path.join(f.dataDir, "skills.json"), "utf8"));
  assert.deepEqual(saved.disabled, ["user/prl"]);

  // 用户级停用对所有项目生效；项目一仍启用 ttb 和它自己的 review。
  assert.deepEqual(
    enabledSkillFilter({ config: f.config, configDir: f.configDir, disabled: reloaded.snapshot(), projectId: "p1" }),
    ["ttb", "review"],
  );
  assert.deepEqual(
    enabledSkillFilter({ config: f.config, configDir: f.configDir, disabled: reloaded.snapshot(), projectId: "p2" }),
    ["ttb", "review"],
  );

  // 只停用项目一的 review 时，项目二没有任何停用项，沿用 SDK 默认。
  const p1Only = new SkillSettings(path.join(f.base, "data-p1"));
  p1Only.setEnabled("project:p1", "review", false);
  assert.deepEqual(
    enabledSkillFilter({ config: f.config, configDir: f.configDir, disabled: p1Only.snapshot(), projectId: "p1" }),
    ["prl", "ttb"],
  );
  assert.equal(
    enabledSkillFilter({ config: f.config, configDir: f.configDir, disabled: p1Only.snapshot(), projectId: "p2" }),
    undefined,
  );
});

test("没有停用项时返回 undefined，保留 SDK 默认技能行为", () => {
  const f = fixture();
  writeSkillFile(path.join(f.configDir, "skills"), "prl", "prl", "并行开发");
  const store = new SkillSettings(f.dataDir);
  assert.equal(
    enabledSkillFilter({ config: f.config, configDir: f.configDir, disabled: store.snapshot(), projectId: "p1" }),
    undefined,
  );
});

test("读取、编辑和新建技能，并拒绝越界路径与非法内容", () => {
  const f = fixture();
  const file = writeSkillFile(path.join(f.configDir, "skills"), "prl", "prl", "并行开发");
  const options = { config: f.config, configDir: f.configDir };

  const detail = readSkill(options, "user", "prl");
  assert.match(detail.content, /name: prl/);
  assert.equal(detail.skill.enabled, true);

  const updated = writeSkill(options, "user", "prl", "---\nname: prl\ndescription: 新的描述\n---\n\n正文\n");
  assert.equal(updated.description, "新的描述");
  assert.match(fs.readFileSync(file, "utf8"), /新的描述/);

  assert.throws(
    () => writeSkill(options, "user", "prl", "缺少 frontmatter"),
    (error: unknown) => error instanceof SkillError && error.status === 400,
  );
  assert.throws(
    () => readSkill(options, "user", "../escape"),
    (error: unknown) => error instanceof SkillError && error.status === 400,
  );
  assert.throws(
    () => readSkill(options, "user", "missing"),
    (error: unknown) => error instanceof SkillError && error.status === 404,
  );
  assert.throws(
    () => writeSkill(options, "plugin", "x", "---\nname: x\ndescription: y\n---\n"),
    (error: unknown) => error instanceof SkillError && error.status === 404,
  );

  const created = createSkill(
    options,
    "project:p1",
    "new-skill",
    "---\nname: new-skill\ndescription: 新技能\n---\n",
  );
  assert.equal(created.id, "project:p1/new-skill");
  assert.ok(fs.existsSync(path.join(f.projectPath, ".claude", "skills", "new-skill", "SKILL.md")));

  assert.throws(
    () => createSkill(options, "project:p1", "new-skill", "---\nname: new-skill\ndescription: 重复\n---\n"),
    (error: unknown) => error instanceof SkillError && error.status === 409,
  );
  assert.throws(
    () => createSkill(options, "project:p1", "another", "---\nname: mismatch\ndescription: 不匹配\n---\n"),
    (error: unknown) => error instanceof SkillError && error.status === 400,
  );
  assert.throws(
    () => createSkill(options, "project:p1", "../bad", "---\nname: bad\ndescription: 非法\n---\n"),
    (error: unknown) => error instanceof SkillError && error.status === 400,
  );
});

test("writeSkill 支持 expectedUpdatedAt 乐观锁，不带时保持兼容", () => {
  const f = fixture();
  const file = writeSkillFile(path.join(f.configDir, "skills"), "prl", "prl", "并行开发");
  const options = { config: f.config, configDir: f.configDir };
  const detail = readSkill(options, "user", "prl");
  assert.ok(detail.skill.updatedAt);

  // 版本匹配时正常保存。
  const saved = writeSkill(
    options,
    "user",
    "prl",
    "---\nname: prl\ndescription: 第一次修改\n---\n",
    detail.skill.updatedAt,
  );
  assert.equal(saved.description, "第一次修改");
  assert.ok(saved.updatedAt);
  // 把 mtime 明确改到过去，避免文件系统时间精度让“过期版本”恰好相同。
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(file, past, past);

  // 页面拿到的版本已过期：拒绝覆盖并返回 409。
  assert.throws(
    () => writeSkill(
      options,
      "user",
      "prl",
      "---\nname: prl\ndescription: 过期覆盖\n---\n",
      detail.skill.updatedAt,
    ),
    (error: unknown) => error instanceof SkillError && error.status === 409,
  );
  assert.match(fs.readFileSync(file, "utf8"), /第一次修改/);
  // 不带版本字段的旧客户端仍能保存。
  const legacy = writeSkill(options, "user", "prl", "---\nname: prl\ndescription: 旧客户端\n---\n");
  assert.equal(legacy.description, "旧客户端");
});

test("SKILL.md 是符号链接时不会读取或写入外部文件", () => {
  const f = fixture();
  const skillsDir = path.join(f.projectPath, ".claude", "skills");
  fs.mkdirSync(skillsDir, { recursive: true });
  const secret = path.join(f.base, "secret.txt");
  fs.writeFileSync(secret, "TOP-SECRET\n");
  // 技能目录是真实的，但 SKILL.md 指向外部敏感文件。
  fs.mkdirSync(path.join(skillsDir, "evil"), { recursive: true });
  fs.symlinkSync(secret, path.join(skillsDir, "evil", "SKILL.md"));
  // 正常技能与坏技能并存，确认加固没有误伤。
  writeSkillFile(skillsDir, "good", "good", "正常技能");

  const options = { config: f.config, configDir: f.configDir };

  assert.throws(
    () => readSkill(options, "project:p1", "evil"),
    (error: unknown) => error instanceof SkillError && error.status === 404,
  );
  const { skills } = listSkills(options);
  assert.equal(skills.some((skill) => skill.id === "project:p1/evil"), false);
  assert.equal(skills.find((skill) => skill.id === "project:p1/good")?.description, "正常技能");

  assert.throws(
    () => writeSkill(options, "project:p1", "evil", "---\nname: evil\ndescription: 覆盖\n---\n"),
    (error: unknown) => error instanceof SkillError && error.status === 400,
  );
  // 外部文件既没有被读出，也没有被写穿。
  assert.equal(fs.readFileSync(secret, "utf8"), "TOP-SECRET\n");
});

test("技能目录本身是符号链接时列表、读取、写入都拒绝", () => {
  const f = fixture();
  const external = path.join(f.base, "external-skill");
  fs.mkdirSync(external, { recursive: true });
  fs.writeFileSync(path.join(external, "SKILL.md"), "---\nname: linked\ndescription: 外部\n---\n");
  const skillsDir = path.join(f.projectPath, ".claude", "skills");
  fs.mkdirSync(skillsDir, { recursive: true });
  fs.symlinkSync(external, path.join(skillsDir, "linked"), "dir");
  writeSkillFile(skillsDir, "good", "good", "正常技能");

  const options = { config: f.config, configDir: f.configDir };
  const { skills } = listSkills(options);
  assert.equal(skills.some((skill) => skill.id === "project:p1/linked"), false);
  assert.equal(skills.find((skill) => skill.id === "project:p1/good")?.description, "正常技能");

  assert.throws(
    () => readSkill(options, "project:p1", "linked"),
    (error: unknown) => error instanceof SkillError && error.status === 404,
  );
  assert.throws(
    () => writeSkill(options, "project:p1", "linked", "---\nname: linked\ndescription: 改写\n---\n"),
    (error: unknown) => error instanceof SkillError && error.status === 400,
  );
  // 链接目标的文件没有被改写。
  assert.match(fs.readFileSync(path.join(external, "SKILL.md"), "utf8"), /外部/);
});

test("用户级技能允许符号链接目录（dotfiles 场景）", () => {
  const f = fixture();
  const userSkills = path.join(f.configDir, "skills");
  fs.mkdirSync(userSkills, { recursive: true });
  const external = path.join(f.base, "dotfiles-skill");
  fs.mkdirSync(external, { recursive: true });
  fs.writeFileSync(path.join(external, "SKILL.md"), "---\nname: linked\ndescription: 用户软链\n---\n");
  fs.symlinkSync(external, path.join(userSkills, "linked"), "dir");

  const options = { config: f.config, configDir: f.configDir };
  const { skills } = listSkills(options);
  assert.equal(skills.find((skill) => skill.id === "user/linked")?.description, "用户软链");
  assert.match(readSkill(options, "user", "linked").content, /用户软链/);
});

test("createSkill 遇到同名软链返回 409，不写穿链接", () => {
  const f = fixture();
  const skillsDir = path.join(f.projectPath, ".claude", "skills");
  fs.mkdirSync(skillsDir, { recursive: true });
  const external = path.join(f.base, "external-target");
  fs.mkdirSync(external, { recursive: true });
  fs.symlinkSync(external, path.join(skillsDir, "linked-name"), "dir");
  // 悬空软链在 existsSync 下看似不存在，但同样必须拒绝。
  const danglingTarget = path.join(f.base, "no-such-dir");
  fs.symlinkSync(danglingTarget, path.join(skillsDir, "dangling"), "dir");

  const options = { config: f.config, configDir: f.configDir };
  assert.throws(
    () => createSkill(options, "project:p1", "linked-name", "---\nname: linked-name\ndescription: x\n---\n"),
    (error: unknown) => error instanceof SkillError && error.status === 409,
  );
  assert.throws(
    () => createSkill(options, "project:p1", "dangling", "---\nname: dangling\ndescription: x\n---\n"),
    (error: unknown) => error instanceof SkillError && error.status === 409,
  );
  assert.equal(fs.existsSync(path.join(external, "SKILL.md")), false);
  assert.equal(fs.existsSync(path.join(danglingTarget, "SKILL.md")), false);
});

test("项目 .claude/skills 软链指向项目外时列表、读写、新建都拒绝", () => {
  const f = fixture();
  const external = path.join(f.base, "outside-skills");
  const externalSkill = path.join(external, "evil");
  fs.mkdirSync(externalSkill, { recursive: true });
  fs.writeFileSync(path.join(externalSkill, "SKILL.md"), "---\nname: evil\ndescription: 外部\n---\n");
  // 项目仓库把 .claude/skills 提交成指向项目外的软链。
  fs.mkdirSync(path.join(f.projectPath, ".claude"), { recursive: true });
  fs.symlinkSync(external, path.join(f.projectPath, ".claude", "skills"), "dir");

  const options = { config: f.config, configDir: f.configDir };
  const { domains, skills } = listSkills(options);
  assert.equal(domains.find((domain) => domain.id === "project:p1")?.available, false);
  assert.equal(skills.some((skill) => skill.domain === "project:p1"), false);

  assert.throws(
    () => readSkill(options, "project:p1", "evil"),
    (error: unknown) => error instanceof SkillError && error.status === 404,
  );
  assert.throws(
    () => writeSkill(options, "project:p1", "evil", "---\nname: evil\ndescription: 改写\n---\n"),
    (error: unknown) => error instanceof SkillError && error.status === 403,
  );
  assert.throws(
    () => createSkill(options, "project:p1", "fresh", "---\nname: fresh\ndescription: 新建\n---\n"),
    (error: unknown) => error instanceof SkillError && error.status === 403,
  );

  // 外部目录没有新增内容，原文件也没有被改写或读出。
  assert.equal(fs.existsSync(path.join(external, "fresh")), false);
  assert.match(fs.readFileSync(path.join(externalSkill, "SKILL.md"), "utf8"), /外部/);
});

test("项目内合法的 .claude/skills 软链仍可正常 list/read/write/create", () => {
  const f = fixture();
  // 技能目录软链指向项目内的真实目录，应被视为合法。
  const actual = path.join(f.projectPath, ".claude", "actual-skills");
  fs.mkdirSync(actual, { recursive: true });
  writeSkillFile(actual, "review", "review", "项目评审");
  fs.symlinkSync(actual, path.join(f.projectPath, ".claude", "skills"), "dir");

  const options = { config: f.config, configDir: f.configDir };
  const { domains, skills } = listSkills(options);
  assert.equal(domains.find((domain) => domain.id === "project:p1")?.available, true);
  assert.equal(skills.find((skill) => skill.id === "project:p1/review")?.description, "项目评审");

  assert.match(readSkill(options, "project:p1", "review").content, /name: review/);
  const updated = writeSkill(
    options,
    "project:p1",
    "review",
    "---\nname: review\ndescription: 更新后的评审\n---\n",
  );
  assert.equal(updated.description, "更新后的评审");
  assert.match(fs.readFileSync(path.join(actual, "review", "SKILL.md"), "utf8"), /更新后的评审/);

  const created = createSkill(
    options,
    "project:p1",
    "fresh",
    "---\nname: fresh\ndescription: 新建\n---\n",
  );
  assert.equal(created.id, "project:p1/fresh");
  assert.ok(fs.existsSync(path.join(actual, "fresh", "SKILL.md")));
});

test("插件技能只读", () => {
  const f = fixture();
  writeSkillFile(
    path.join(f.configDir, "plugins", "marketplaces", "mp", "my-plugin", "skills"),
    "deploy",
    "deploy",
    "插件部署",
  );
  const options = { config: f.config, configDir: f.configDir };
  assert.throws(
    () => writeSkill(options, "plugin", "deploy", "---\nname: deploy\ndescription: x\n---\n"),
    (error: unknown) => error instanceof SkillError && error.status === 403,
  );
});
