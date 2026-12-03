import assert from "node:assert/strict";
import test from "node:test";
import { setLanPassword } from "./api-deploy";

const originalFetch = globalThis.fetch;

test.afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("setLanPassword 以 POST 提交两次密码", async () => {
  let called = "";
  let init: RequestInit | undefined;
  globalThis.fetch = (async (input: RequestInfo | URL, options?: RequestInit) => {
    called = String(input);
    init = options;
    return new Response(
      JSON.stringify({ ok: true, lan: { urls: ["http://192.168.0.2:8789"], note: "已生效" } }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  const result = await setLanPassword("new-password", "new-password");

  assert.equal(called, "/api/deploy/lan-credentials");
  assert.equal(init?.method, "POST");
  assert.deepEqual(JSON.parse(String(init?.body)), {
    password: "new-password",
    confirm: "new-password",
  });
  assert.deepEqual(result.lan.urls, ["http://192.168.0.2:8789"]);
  assert.equal(result.lan.note, "已生效");
});
