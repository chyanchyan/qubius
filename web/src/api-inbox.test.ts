import assert from "node:assert/strict";
import test from "node:test";
import {
  archiveInbox,
  getInbox,
  markInboxRead,
  markInboxUnread,
  snoozeInbox,
} from "./api-inbox";

/** 收件箱接口契约：路径、方法、请求体形状，以及动作响应就是最新快照。 */

const originalFetch = globalThis.fetch;

test.afterEach(() => {
  globalThis.fetch = originalFetch;
});

const SNAPSHOT = { items: [], counts: { unread: 0, total: 0 } };

function capture(): { url: string; method?: string; body: string } {
  const seen = { url: "", method: undefined as string | undefined, body: "" };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seen.url = String(input);
    seen.method = init?.method;
    seen.body = String(init?.body ?? "");
    return new Response(JSON.stringify(SNAPSHOT), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return seen;
}

test("getInbox 走 GET /api/inbox 并原样返回快照", async () => {
  const seen = capture();
  const result = await getInbox();
  assert.equal(seen.url, "/api/inbox");
  assert.equal(seen.method, undefined);
  assert.deepEqual(result, SNAPSHOT);
});

test("markInboxRead 不传 ids 时发送空对象，表示全部已读", async () => {
  const seen = capture();
  await markInboxRead();
  assert.equal(seen.url, "/api/inbox/read");
  assert.equal(seen.method, "POST");
  assert.deepEqual(JSON.parse(seen.body), {});
});

test("markInboxRead 传 ids 时只发送这些条目", async () => {
  const seen = capture();
  await markInboxRead(["session:a", "batch:b"]);
  assert.deepEqual(JSON.parse(seen.body), { ids: ["session:a", "batch:b"] });
});

test("markInboxUnread 用 POST /api/inbox/unread 发送 ids", async () => {
  const seen = capture();
  await markInboxUnread(["session:a"]);
  assert.equal(seen.url, "/api/inbox/unread");
  assert.equal(seen.method, "POST");
  assert.deepEqual(JSON.parse(seen.body), { ids: ["session:a"] });
});

test("snoozeInbox 区分设置时间和取消（null）", async () => {
  let seen = capture();
  await snoozeInbox("session:a", "2026-01-01T01:00:00.000Z");
  assert.equal(seen.url, "/api/inbox/snooze");
  assert.deepEqual(JSON.parse(seen.body), {
    id: "session:a",
    until: "2026-01-01T01:00:00.000Z",
  });

  seen = capture();
  await snoozeInbox("session:a", null);
  assert.deepEqual(JSON.parse(seen.body), { id: "session:a", until: null });
});

test("archiveInbox 默认归档，显式 false 表示取消归档", async () => {
  let seen = capture();
  await archiveInbox("session:a");
  assert.equal(seen.url, "/api/inbox/archive");
  assert.deepEqual(JSON.parse(seen.body), { id: "session:a", archived: true });

  seen = capture();
  await archiveInbox("session:a", false);
  assert.deepEqual(JSON.parse(seen.body), { id: "session:a", archived: false });
});
