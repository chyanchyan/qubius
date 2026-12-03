import assert from "node:assert/strict";
import test from "node:test";
import {
  describeSkillChanges,
  getSkillInstalls,
  installSkill,
  isSkillConflict,
  saveSkill,
  skillConflictSuggestion,
  skillErrorCode,
  skillSaveRequest,
  uninstallInstalledSkill,
  updateInstalledSkill,
} from "./api-skills";

/** 技能保存的版本冲突契约：expectedUpdatedAt 放进 PUT body，冲突返回 409。 */

const originalFetch = globalThis.fetch;

test.afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("saveSkill 把 expectedUpdatedAt 放进 PUT body", async () => {
  let captured: { method?: string; body?: string } = {};
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    captured = { method: init?.method, body: String(init?.body ?? "") };
    return new Response(JSON.stringify({ skill: { id: "user/demo" } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  await saveSkill("user", "demo", "content", { expectedUpdatedAt: "2026-01-01T00:00:00.000Z" });
  assert.equal(captured.method, "PUT");
  assert.deepEqual(JSON.parse(captured.body ?? "{}"), {
    content: "content",
    expectedUpdatedAt: "2026-01-01T00:00:00.000Z",
  });
});

test("覆盖保存（不传 expectedUpdatedAt）时 body 只有 content", async () => {
  let body = "";
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    body = String(init?.body ?? "");
    return new Response(JSON.stringify({ skill: { id: "user/demo" } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  await saveSkill("user", "demo", "content");
  assert.deepEqual(JSON.parse(body), { content: "content" });
});

test("普通保存使用详情加载时的基线，冲突中拦截普通保存，覆盖保存不带基线", () => {
  assert.deepEqual(skillSaveRequest("2026-01-01T00:00:00.000Z"), {
    allowed: true,
    expectedUpdatedAt: "2026-01-01T00:00:00.000Z",
  });
  // 冲突提示出现后，即使刷新过详情也不能用普通保存绕过显式覆盖。
  assert.deepEqual(
    skillSaveRequest("2026-01-01T00:00:00.000Z", { conflict: true }),
    { allowed: false },
  );
  // 用户明确点“覆盖保存”才省略基线。
  assert.deepEqual(
    skillSaveRequest("2026-01-01T00:00:00.000Z", { force: true, conflict: true }),
    { allowed: true },
  );
  // 旧服务端没有 updatedAt 时不带基线，保持兼容。
  assert.deepEqual(skillSaveRequest(undefined), { allowed: true });
});

test("isSkillConflict 只认 409", async () => {
  globalThis.fetch = (async () => new Response(
    JSON.stringify({ error: "文件已被其他会话修改" }),
    { status: 409, headers: { "content-type": "application/json" } },
  )) as typeof fetch;

  await assert.rejects(
    saveSkill("user", "demo", "content", { expectedUpdatedAt: "old" }),
    (reason: unknown) => {
      assert.equal(isSkillConflict(reason), true);
      return true;
    },
  );
  assert.equal(isSkillConflict(Object.assign(new Error("服务端错误"), { status: 500 })), false);
  assert.equal(isSkillConflict(new Error("网络错误")), false);
  assert.equal(isSkillConflict(null), false);
});

/** 技能仓库安装/更新/卸载的请求契约。 */
test("installSkill 发送来源、目标和可选字段", async () => {
  let captured: { url?: string; method?: string; body?: string } = {};
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    captured = { url: String(input), method: init?.method, body: String(init?.body ?? "") };
    return new Response(JSON.stringify({ skill: { id: "user/demo" }, record: {}, renamed: false }), {
      status: 201,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  await installSkill({
    source: "https://github.com/owner/repo",
    domain: "user",
    subdir: "skills/demo",
    ref: "main",
    name: "demo-copy",
    overwrite: true,
  });
  assert.equal(captured.url, "/api/skills/registry/install");
  assert.equal(captured.method, "POST");
  assert.deepEqual(JSON.parse(captured.body ?? "{}"), {
    source: "https://github.com/owner/repo",
    domain: "user",
    subdir: "skills/demo",
    ref: "main",
    name: "demo-copy",
    overwrite: true,
  });
});

test("updateInstalledSkill 默认不带 force，确认覆盖时带 force", async () => {
  const bodies: string[] = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    bodies.push(String(init?.body ?? ""));
    return new Response(JSON.stringify({ skill: {}, record: {}, changed: false, changes: {} }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  await updateInstalledSkill("user", "demo");
  await updateInstalledSkill("user", "demo", { force: true });
  assert.deepEqual(JSON.parse(bodies[0] ?? "{}"), { domain: "user", dir: "demo" });
  assert.deepEqual(JSON.parse(bodies[1] ?? "{}"), { domain: "user", dir: "demo", force: true });
});

test("uninstallInstalledSkill 和 getSkillInstalls 的路径与 body", async () => {
  const calls: Array<{ url: string; method: string; body: string }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method ?? "GET", body: String(init?.body ?? "") });
    return new Response(JSON.stringify({ removed: true, installs: [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  await uninstallInstalledSkill("user", "demo");
  await uninstallInstalledSkill("user", "demo", { force: true });
  await getSkillInstalls();
  assert.deepEqual(calls[0], {
    url: "/api/skills/registry/uninstall",
    method: "POST",
    body: JSON.stringify({ domain: "user", dir: "demo" }),
  });
  assert.deepEqual(JSON.parse(calls[1]?.body ?? "{}"), {
    domain: "user",
    dir: "demo",
    force: true,
  });
  assert.equal(calls[2]?.url, "/api/skills/registry");
  assert.equal(calls[2]?.method, "GET");
});

test("skillErrorCode 读取服务端结构化错误码", async () => {
  globalThis.fetch = (async () => new Response(
    JSON.stringify({ error: "技能目录 demo 已存在", code: "skill-exists", suggestedName: "demo-2" }),
    { status: 409, headers: { "content-type": "application/json" } },
  )) as typeof fetch;

  await assert.rejects(
    installSkill({ source: "owner/repo" }),
    (reason: unknown) => {
      assert.equal(skillErrorCode(reason), "skill-exists");
      assert.deepEqual(skillConflictSuggestion(reason), { suggestedName: "demo-2" });
      return true;
    },
  );
});

test("describeSkillChanges 汇总新增、修改和删除", () => {
  assert.match(
    describeSkillChanges({
      added: ["a.md"],
      modified: ["SKILL.md", "b.md"],
      removed: ["old.md"],
      unchanged: 2,
      bytesBefore: 10,
      bytesAfter: 20,
    }),
    /新增 1 个文件，修改 2 个，删除 1 个/,
  );
  assert.equal(
    describeSkillChanges({
      added: [],
      modified: [],
      removed: [],
      unchanged: 3,
      bytesBefore: 10,
      bytesAfter: 10,
    }),
    "内容没有变化",
  );
});
