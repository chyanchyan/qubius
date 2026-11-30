import assert from "node:assert/strict";
import test from "node:test";
import { isSkillConflict, saveSkill, skillSaveRequest } from "./api-skills";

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
