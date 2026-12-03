import assert from "node:assert/strict";
import test from "node:test";
import { autoReadSessionInbox, sessionInboxId, shouldAutoReadInbox } from "./inbox-auto-read";

/** 会话在当前窗口结束时自动标已读的判定与请求形状。 */

test("非终态进入终态算“在窗口里结束”", () => {
  for (const previous of ["queued", "running", "needs_input", "setup"] as const) {
    for (const next of ["completed", "failed", "stopped"] as const) {
      assert.equal(shouldAutoReadInbox(previous, next), true, `${previous} → ${next}`);
    }
  }
});

test("还没有快照（直接打开会话）时不改变未读状态", () => {
  assert.equal(shouldAutoReadInbox(undefined, "completed"), false);
  assert.equal(shouldAutoReadInbox(null, "failed"), false);
});

test("未到终态、或终态之间抖动时不重复触发", () => {
  assert.equal(shouldAutoReadInbox("running", "running"), false);
  assert.equal(shouldAutoReadInbox("running", "needs_input"), false);
  assert.equal(shouldAutoReadInbox("needs_input", "running"), false);
  assert.equal(shouldAutoReadInbox("completed", "failed"), false);
  assert.equal(shouldAutoReadInbox("failed", "completed"), false);
});

test("会话条目 id 与收件箱服务端的稳定 id 一致", () => {
  assert.equal(sessionInboxId("abc"), "session:abc");
});

const originalFetch = globalThis.fetch;

test.afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("自动标已读只提交当前会话的条目", async () => {
  const seen = { url: "", method: undefined as string | undefined, body: "" };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seen.url = String(input);
    seen.method = init?.method;
    seen.body = String(init?.body ?? "");
    return new Response(JSON.stringify({ items: [], counts: { unread: 0, total: 0 } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  await autoReadSessionInbox("s1");
  assert.equal(seen.url, "/api/inbox/read");
  assert.equal(seen.method, "POST");
  assert.deepEqual(JSON.parse(seen.body), { ids: ["session:s1"] });
});

test("请求失败时静默，不影响会话页", async () => {
  globalThis.fetch = (async () => {
    throw new Error("network down");
  }) as typeof fetch;

  await assert.doesNotReject(autoReadSessionInbox("s1"));
});
