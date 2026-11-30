import assert from "node:assert/strict";
import test from "node:test";
import {
  canReplaceProjectContext,
  getProjectContext,
  parseResources,
  projectContextLimitError,
  saveProjectContext,
} from "./api-project-context";

/** 项目上下文接口契约：路径带项目 id，PUT 整体替换 text 和 resources。 */

const originalFetch = globalThis.fetch;

test.afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("parseResources 按行拆分：trim、去空、去重并保留顺序", () => {
  assert.deepEqual(
    parseResources("  docs/a.md \n\n docs/a.md\n   \nhttps://example.com\n"),
    ["docs/a.md", "https://example.com"],
  );
  assert.deepEqual(parseResources(""), []);
  assert.deepEqual(parseResources("   \n  "), []);
});

test("没读到当前内容前不能保存：避免整体替换覆盖已存的上下文", () => {
  // 加载失败（loaded=false）时表单是空的，这时允许保存就会清掉服务端已有记录。
  assert.equal(canReplaceProjectContext({ loaded: false, busy: false }), false);
  assert.equal(canReplaceProjectContext({ loaded: false, busy: false, overLimit: false }), false);
  // 读到了才放行；保存中和超限仍然拦住。
  assert.equal(canReplaceProjectContext({ loaded: true, busy: false }), true);
  assert.equal(canReplaceProjectContext({ loaded: true, busy: true }), false);
  assert.equal(canReplaceProjectContext({ loaded: true, busy: false, overLimit: true }), false);
});

test("超限检查：分别指出是上下文、条数还是单条资料超了", () => {
  assert.equal(projectContextLimitError({ text: "背景", resources: ["docs/a.md"] }), "");
  // 刚好到上限不算超。
  assert.equal(projectContextLimitError({ text: "字".repeat(20_000), resources: [] }), "");
  assert.match(projectContextLimitError({ text: "字".repeat(20_001), resources: [] }), /上下文超出/);
  assert.match(
    projectContextLimitError({
      text: "",
      resources: Array.from({ length: 21 }, (_, i) => `docs/${i}.md`),
    }),
    /资料最多 20 条，当前 21 条/,
  );
  assert.match(
    projectContextLimitError({ text: "", resources: ["x".repeat(501)] }),
    /有资料超出 500 字/,
  );
  // 按字符计长：emoji 占两个 UTF-16 单元，不该被误判为超限。
  assert.equal(projectContextLimitError({ text: "🙂".repeat(20_000), resources: [] }), "");
});

test("清空的负载永远不超限：表单超限时也能清空", () => {
  const cleared = { text: "", resources: [] };
  assert.equal(projectContextLimitError(cleared), "");
  assert.equal(
    canReplaceProjectContext({
      loaded: true,
      busy: false,
      overLimit: projectContextLimitError(cleared) !== "",
    }),
    true,
  );
});

test("getProjectContext 对项目 id 做转义", async () => {
  let url = "";
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    url = String(input);
    return new Response(JSON.stringify({ context: { text: "", resources: [], updatedAt: "" } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  await getProjectContext("my project");
  assert.ok(url.endsWith("/api/projects/my%20project/context"), url);
});

test("saveProjectContext 用 PUT 发送 text 和 resources", async () => {
  let captured: { method?: string; body?: string } = {};
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    captured = { method: init?.method, body: String(init?.body ?? "") };
    return new Response(
      JSON.stringify({
        context: { text: "背景", resources: ["docs/a.md"], updatedAt: "2026-01-01T00:00:00.000Z" },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  const { context } = await saveProjectContext("p1", { text: "背景", resources: ["docs/a.md"] });
  assert.equal(captured.method, "PUT");
  assert.deepEqual(JSON.parse(captured.body ?? "{}"), { text: "背景", resources: ["docs/a.md"] });
  assert.equal(context.updatedAt, "2026-01-01T00:00:00.000Z");
});

test("清空时发送空文本和空数组", async () => {
  let body = "";
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    body = String(init?.body ?? "");
    return new Response(JSON.stringify({ context: { text: "", resources: [], updatedAt: "" } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  await saveProjectContext("p1", { text: "", resources: [] });
  assert.deepEqual(JSON.parse(body), { text: "", resources: [] });
});
