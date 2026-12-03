import assert from "node:assert/strict";
import test from "node:test";
import {
  getFollowUp,
  setAutoMerge,
  updateFollowUp,
  type FollowUpState,
  type PullRequestStatus,
} from "./api-pull-request";

const originalFetch = globalThis.fetch;

interface Call {
  url: string;
  init?: RequestInit;
}

function mockJson(body: unknown, calls: Call[]): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
}

test.afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("setAutoMerge POST 到 auto-merge 接口并带方式", async () => {
  const calls: Call[] = [];
  mockJson({ supported: true, host: "github", exists: true, checks: [] }, calls);
  const result = await setAutoMerge("s1", { enabled: true, method: "squash" });
  assert.equal(result.exists, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, "/api/sessions/s1/pull-request/auto-merge");
  assert.equal(calls[0]?.init?.method, "POST");
  assert.deepEqual(JSON.parse(String(calls[0]?.init?.body)), {
    enabled: true,
    method: "squash",
  });
});

test("关闭 auto-merge 时 method 不发送", async () => {
  const calls: Call[] = [];
  mockJson({ supported: true, host: "github", exists: true, checks: [] }, calls);
  await setAutoMerge("s1", { enabled: false });
  assert.deepEqual(JSON.parse(String(calls[0]?.init?.body)), { enabled: false });
});

test("updateFollowUp POST 配置，getFollowUp 读取配置", async () => {
  const followUp: FollowUpState = {
    enabled: true,
    mode: "session",
    onChecks: true,
    onComments: true,
    minIntervalMs: 60_000,
    maxPerHour: 6,
  };
  const calls: Call[] = [];
  mockJson({ followUp }, calls);

  const updated = await updateFollowUp("s1", { enabled: true, mode: "new" });
  assert.equal(updated.followUp.enabled, true);
  assert.equal(calls[0]?.url, "/api/sessions/s1/pull-request/follow-up");
  assert.equal(calls[0]?.init?.method, "POST");
  assert.deepEqual(JSON.parse(String(calls[0]?.init?.body)), {
    enabled: true,
    mode: "new",
  });

  const read = await getFollowUp("s1");
  assert.deepEqual(read.followUp, followUp);
  assert.equal(calls[1]?.url, "/api/sessions/s1/pull-request/follow-up");
  assert.equal(calls[1]?.init?.method, undefined);
});

test("状态响应可带 autoMerge/followUp/comments", () => {
  // 类型层面的契约：服务端新增字段不是必填，旧响应仍然可用。
  const status: PullRequestStatus = {
    supported: true,
    host: "github",
    exists: true,
    checks: [],
  };
  const extended: PullRequestStatus = {
    ...status,
    headSha: "abc",
    autoMerge: { supported: true, enabled: true, method: "squash" },
    comments: [{ id: "1", body: "hi", kind: "comment" }],
    followUp: {
      enabled: false,
      mode: "session",
      onChecks: true,
      onComments: true,
      minIntervalMs: 60_000,
      maxPerHour: 6,
    },
  };
  assert.equal(extended.autoMerge?.method, "squash");
});
