import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { AppConfig } from "./config.js";
import { createAppServer } from "./http.js";
import { Runtime } from "./runtime.js";
import type { StoredSettings } from "./settings.js";
import { SkillSettings } from "./skills.js";
import { Store } from "./store.js";

interface Harness {
  url: string;
  base: string;
  configDir: string;
  dataDir: string;
  close: () => Promise<void>;
}

async function startHarness(): Promise<Harness> {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "rc-skills-http-"));
  const dataDir = path.join(base, "data");
  const configDir = path.join(base, "claude");
  const projectPath = path.join(base, "project");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(projectPath, { recursive: true });

  function skill(root: string, dir: string, name: string, description: string): void {
    const folder = path.join(root, dir);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(
      path.join(folder, "SKILL.md"),
      `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`,
    );
  }

  skill(path.join(configDir, "skills"), "prl", "prl", "并行开发");
  skill(path.join(projectPath, ".claude", "skills"), "review", "review", "项目评审");
  skill(
    path.join(configDir, "plugins", "marketplaces", "mp", "my-plugin", "skills"),
    "deploy",
    "deploy",
    "插件部署",
  );

  const config: AppConfig = {
    host: "127.0.0.1",
    port: 0,
    dataDir,
    maxConcurrent: 1,
    configDir: base,
    role: "primary",
    projects: [{ id: "p1", name: "项目一", path: projectPath, permission: "acceptEdits", isolated: true }],
  };
  const settings = {
    current: { effort: "high", providers: [], maxConcurrent: 4 } satisfies StoredSettings,
  };
  const store = new Store(dataDir);
  const runtime = new Runtime(store, {
    maxConcurrent: 1,
    fake: true,
    credential: () => ({ apiKey: "sk-test", baseUrl: "http://127.0.0.1:9" }),
    permission: () => "acceptEdits",
    secrets: () => [],
  });
  const server = createAppServer({
    config,
    store,
    runtime,
    webDist: path.join(base, "web"),
    settings,
    permissions: { current: {} },
    repoRoot: base,
    skills: { store: new SkillSettings(dataDir), configDir, allowLocalGitSources: true },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    base,
    configDir,
    dataDir,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await runtime.shutdown().catch(() => undefined);
      await store.flush().catch(() => undefined);
      fs.rmSync(base, { recursive: true, force: true });
    },
  };
}

async function call<T = Record<string, unknown>>(
  harness: Harness,
  method: string,
  pathname: string,
  body?: unknown,
): Promise<{ status: number; data: T }> {
  const response = await fetch(`${harness.url}${pathname}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, data: text ? JSON.parse(text) as T : {} as T };
}

interface SkillsBody {
  domains: Array<{ id: string; kind: string; writable: boolean; path: string }>;
  skills: Array<{ id: string; name: string; enabled: boolean; writable: boolean; sdkName: string }>;
}

test("技能列表按来源域返回，可读取和编辑", async () => {
  const harness = await startHarness();
  try {
    const list = await call<SkillsBody>(harness, "GET", "/api/skills");
    assert.equal(list.status, 200);
    assert.deepEqual(list.data.domains.map((domain) => domain.id), ["user", "project:p1", "plugin"]);
    assert.deepEqual(
      list.data.skills.map((skill) => `${skill.id}:${skill.enabled}`),
      ["user/prl:true", "project:p1/review:true", "plugin/deploy:true"],
    );
    assert.equal(list.data.skills[2]?.sdkName, "my-plugin:deploy");
    assert.equal(list.data.skills[2]?.writable, false);

    const detail = await call<{ skill: { name: string; updatedAt?: string }; content: string }>(
      harness,
      "GET",
      "/api/skills/user/prl",
    );
    assert.equal(detail.status, 200);
    assert.match(detail.data.content, /name: prl/);
    assert.ok(detail.data.skill.updatedAt);

    // expectedUpdatedAt 存在但类型不对时明确 400，不能静默当“未提供”让乐观锁失效。
    const badExpected = await call(harness, "PUT", "/api/skills/user/prl", {
      content: "---\nname: prl\ndescription: 类型错误\n---\n",
      expectedUpdatedAt: 123,
    });
    assert.equal(badExpected.status, 400);
    assert.match(String(badExpected.data.error), /expectedUpdatedAt/);

    // 带过期 updatedAt 的保存被拒绝，避免覆盖其他会话的修改。
    const stale = await call(harness, "PUT", "/api/skills/user/prl", {
      content: "---\nname: prl\ndescription: 过期覆盖\n---\n",
      expectedUpdatedAt: "2000-01-01T00:00:00.000Z",
    });
    assert.equal(stale.status, 409);
    assert.match(String(stale.data.error), /已被其他会话修改/);

    // 版本匹配时正常保存。
    const saved = await call<{ skill: { description: string } }>(
      harness,
      "PUT",
      "/api/skills/user/prl",
      {
        content: "---\nname: prl\ndescription: 更新后的描述\n---\n",
        expectedUpdatedAt: detail.data.skill.updatedAt,
      },
    );
    assert.equal(saved.status, 200);
    assert.equal(saved.data.skill.description, "更新后的描述");

    // 不带 expectedUpdatedAt 的旧客户端仍然兼容。
    const compatible = await call<{ skill: { description: string } }>(
      harness,
      "PUT",
      "/api/skills/user/prl",
      { content: "---\nname: prl\ndescription: 旧客户端\n---\n" },
    );
    assert.equal(compatible.status, 200);
    assert.equal(compatible.data.skill.description, "旧客户端");

    const invalid = await call(harness, "PUT", "/api/skills/user/prl", { content: "没有 frontmatter" });
    assert.equal(invalid.status, 400);
  } finally {
    await harness.close();
  }
});

test("启用/停用持久化到 skills.json", async () => {
  const harness = await startHarness();
  try {
    const toggled = await call<{ skill: { enabled: boolean } }>(
      harness,
      "PATCH",
      "/api/skills/user/prl",
      { enabled: false },
    );
    assert.equal(toggled.status, 200);
    assert.equal(toggled.data.skill.enabled, false);
    const saved = JSON.parse(fs.readFileSync(path.join(harness.dataDir, "skills.json"), "utf8"));
    assert.deepEqual(saved.disabled, ["user/prl"]);

    const list = await call<SkillsBody>(harness, "GET", "/api/skills");
    assert.equal(list.data.skills.find((skill) => skill.id === "user/prl")?.enabled, false);

    const missing = await call(harness, "PATCH", "/api/skills/user/nope", { enabled: false });
    assert.equal(missing.status, 404);
    const badBody = await call(harness, "PATCH", "/api/skills/user/prl", { enabled: "no" });
    assert.equal(badBody.status, 400);
  } finally {
    await harness.close();
  }
});

test("新建技能、重复名、只读插件和非法路径", async () => {
  const harness = await startHarness();
  try {
    const created = await call<{ skill: { id: string } }>(harness, "POST", "/api/skills", {
      domain: "project:p1",
      name: "new-skill",
      content: "---\nname: new-skill\ndescription: 新技能\n---\n",
    });
    assert.equal(created.status, 201);
    assert.equal(created.data.skill.id, "project:p1/new-skill");
    assert.ok(fs.existsSync(path.join(harness.base, "project", ".claude", "skills", "new-skill", "SKILL.md")));

    const duplicate = await call(harness, "POST", "/api/skills", {
      domain: "project:p1",
      name: "new-skill",
      content: "---\nname: new-skill\ndescription: 重复\n---\n",
    });
    assert.equal(duplicate.status, 409);

    const plugin = await call(harness, "PUT", "/api/skills/plugin/deploy", {
      content: "---\nname: deploy\ndescription: x\n---\n",
    });
    assert.equal(plugin.status, 403);

    const escape = await call(harness, "GET", "/api/skills/user/..%2Fescape");
    assert.equal(escape.status, 400);

    const unknownDomain = await call(harness, "GET", "/api/skills/nope/x");
    assert.equal(unknownDomain.status, 404);
  } finally {
    await harness.close();
  }
});

test("符号链接技能不会通过 HTTP 读出或写入外部文件", async () => {
  const harness = await startHarness();
  try {
    const secret = path.join(harness.base, "secret.txt");
    fs.writeFileSync(secret, "TOP-SECRET\n");
    const projectSkills = path.join(harness.base, "project", ".claude", "skills");
    fs.mkdirSync(path.join(projectSkills, "evil"), { recursive: true });
    fs.symlinkSync(secret, path.join(projectSkills, "evil", "SKILL.md"));

    const list = await call<SkillsBody>(harness, "GET", "/api/skills");
    assert.equal(list.data.skills.some((skill) => skill.id === "project:p1/evil"), false);

    const detail = await call<{ content?: unknown; error?: unknown }>(
      harness,
      "GET",
      "/api/skills/project:p1/evil",
    );
    assert.equal(detail.status, 404);
    assert.equal(detail.data.content, undefined);
    assert.doesNotMatch(JSON.stringify(detail.data), /TOP-SECRET/);

    const put = await call(harness, "PUT", "/api/skills/project:p1/evil", {
      content: "---\nname: evil\ndescription: 覆盖\n---\n",
    });
    assert.equal(put.status, 400);
    // 外部文件没有被改写。
    assert.equal(fs.readFileSync(secret, "utf8"), "TOP-SECRET\n");
  } finally {
    await harness.close();
  }
});

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, {
    cwd,
    stdio: "ignore",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
}

test("HTTP 安装、更新、卸载 Git 仓库技能", async () => {
  const harness = await startHarness();
  try {
    const repo = path.join(harness.base, "skill-repo");
    const skillDir = path.join(repo, "skills", "remote-skill");
    fs.mkdirSync(skillDir, { recursive: true });
    const skillFile = path.join(skillDir, "SKILL.md");
    fs.writeFileSync(skillFile, "---\nname: remote-skill\ndescription: 远程技能\n---\n");
    fs.writeFileSync(path.join(skillDir, "notes.md"), "v1\n");
    git(repo, "init", "-q");
    git(repo, "config", "user.email", "test@example.com");
    git(repo, "config", "user.name", "Test");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "v1");

    const installBody = {
      source: repo,
      sourceType: "git",
      subdir: "skills/remote-skill",
    };
    const installed = await call<{
      skill: { id: string; description: string };
      record: { commit?: string; installedAt: string };
      renamed: boolean;
    }>(harness, "POST", "/api/skills/registry/install", installBody);
    assert.equal(installed.status, 201);
    assert.equal(installed.data.skill.id, "user/remote-skill");
    assert.equal(installed.data.skill.description, "远程技能");
    assert.ok(installed.data.record.commit);
    assert.equal(installed.data.renamed, false);

    const registry = await call<{ installs: Array<{ id: string; commit?: string }> }>(
      harness,
      "GET",
      "/api/skills/registry",
    );
    assert.equal(registry.status, 200);
    assert.deepEqual(registry.data.installs.map((item) => item.id), ["user/remote-skill"]);

    // 重名返回 409 和建议目录名。
    const conflict = await call<{ code?: string; suggestedName?: string }>(
      harness,
      "POST",
      "/api/skills/registry/install",
      installBody,
    );
    assert.equal(conflict.status, 409);
    assert.equal(conflict.data.code, "skill-exists");
    assert.equal(conflict.data.suggestedName, "remote-skill-2");

    // 上游更新后重新拉取。
    fs.writeFileSync(skillFile, "---\nname: remote-skill\ndescription: 远程技能二版\n---\n");
    fs.writeFileSync(path.join(skillDir, "notes.md"), "v2\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "v2");
    const updated = await call<{
      changed: boolean;
      changes: { modified: string[] };
      skill: { description: string };
      backup?: string;
    }>(harness, "POST", "/api/skills/registry/update", { domain: "user", dir: "remote-skill" });
    assert.equal(updated.status, 200);
    assert.equal(updated.data.changed, true);
    assert.deepEqual([...updated.data.changes.modified].sort(), ["SKILL.md", "notes.md"]);
    assert.equal(updated.data.skill.description, "远程技能二版");
    assert.ok(updated.data.backup);

    // 本地修改时普通更新被拒绝，force 才能覆盖。
    fs.appendFileSync(
      path.join(harness.configDir, "skills", "remote-skill", "SKILL.md"),
      "\n本地补充\n",
    );
    fs.writeFileSync(skillFile, "---\nname: remote-skill\ndescription: 远程技能三版\n---\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "v3");
    const blocked = await call<{ code?: string }>(
      harness,
      "POST",
      "/api/skills/registry/update",
      { domain: "user", dir: "remote-skill" },
    );
    assert.equal(blocked.status, 409);
    assert.equal(blocked.data.code, "local-modified");
    const forced = await call<{ changed: boolean }>(
      harness,
      "POST",
      "/api/skills/registry/update",
      { domain: "user", dir: "remote-skill", force: true },
    );
    assert.equal(forced.status, 200);
    assert.equal(forced.data.changed, true);

    const removed = await call<{ removed: boolean }>(
      harness,
      "POST",
      "/api/skills/registry/uninstall",
      { domain: "user", dir: "remote-skill" },
    );
    assert.equal(removed.status, 200);
    assert.equal(removed.data.removed, true);
    const list = await call<SkillsBody>(harness, "GET", "/api/skills");
    assert.equal(list.data.skills.some((skill) => skill.id === "user/remote-skill"), false);

    const again = await call<{ code?: string }>(
      harness,
      "POST",
      "/api/skills/registry/uninstall",
      { domain: "user", dir: "remote-skill" },
    );
    assert.equal(again.status, 404);
    assert.equal(again.data.code, "not-installed");
  } finally {
    await harness.close();
  }
});
