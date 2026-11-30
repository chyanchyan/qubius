import assert from "node:assert/strict";
import test from "node:test";
import {
  createDiffComment,
  deleteDiffComment,
  getDiffComments,
  updateDiffComment,
  type DiffComment,
} from "./api-diff-comments";

/**
 * 分段是客户端本地记忆（服务端评论结构没有该字段）：这里用假 localStorage
 * 和 fetch 覆盖“新建时记住、刷新/更新时补回、删除时清理”的完整链路。
 */

const originalFetch = globalThis.fetch;
const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

class MemoryStorage {
  private data = new Map<string, string>();
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
  removeItem(key: string): void {
    this.data.delete(key);
  }
}

test.beforeEach(() => {
  Object.defineProperty(globalThis, "localStorage", {
    value: new MemoryStorage(),
    configurable: true,
  });
});

test.afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

function baseComment(overrides: Partial<DiffComment> = {}): DiffComment {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    file: "x.ts",
    side: "new",
    line: 1,
    text: "意见",
    resolved: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

test("新建评论发送 section 并在本地记住，读取/更新后仍带 section", async () => {
  const created = baseComment({ id: "22222222-2222-4222-8222-222222222222" });
  const requests: Array<{ url: string; method: string; body: unknown }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({
      url: String(input),
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    return new Response(JSON.stringify({ comment: created }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  const result = await createDiffComment("session-1", {
    file: "x.ts",
    section: "未暂存",
    side: "new",
    line: 1,
    text: "意见",
  });
  assert.equal(result.comment.section, "未暂存");
  assert.deepEqual(requests[0]?.body, {
    file: "x.ts",
    section: "未暂存",
    side: "new",
    line: 1,
    text: "意见",
  });

  globalThis.fetch = (async () => new Response(
    JSON.stringify({ comments: [created] }),
    { status: 200, headers: { "content-type": "application/json" } },
  )) as typeof fetch;
  const listed = await getDiffComments("session-1");
  assert.equal(listed.comments[0]?.section, "未暂存");

  globalThis.fetch = (async () => new Response(
    JSON.stringify({ comment: { ...created, text: "改过" } }),
    { status: 200, headers: { "content-type": "application/json" } },
  )) as typeof fetch;
  const updated = await updateDiffComment("session-1", created.id, { text: "改过" });
  assert.equal(updated.comment.section, "未暂存");
  assert.equal(updated.comment.text, "改过");

  let deleted = false;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    if ((init?.method ?? "GET") === "DELETE") {
      deleted = true;
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ comments: [created] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  await deleteDiffComment("session-1", created.id);
  assert.equal(deleted, true);
  const afterDelete = await getDiffComments("session-1");
  // 删除后本地记录已清，服务端（旧结构）返回的评论不再补 section。
  assert.equal(afterDelete.comments[0]?.section, undefined);
});
