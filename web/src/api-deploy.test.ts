import assert from "node:assert/strict";
import test from "node:test";
import { githubRepoAddress, setLanPassword } from "./api-deploy";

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

test("githubRepoAddress 把 GitHub 仓库统一显示成完整 HTTPS 地址", () => {
  assert.equal(githubRepoAddress("chyanchyan/qubius"), "https://github.com/chyanchyan/qubius");
  assert.equal(githubRepoAddress(" https://github.com/chyanchyan/qubius.git "), "https://github.com/chyanchyan/qubius");
  assert.equal(githubRepoAddress("git@github.com:chyanchyan/qubius.git"), "https://github.com/chyanchyan/qubius");
  assert.equal(githubRepoAddress("ssh://git@github.com/chyanchyan/qubius"), "https://github.com/chyanchyan/qubius");
  assert.equal(githubRepoAddress(""), "");
  // 不是 GitHub 镜像的地址原样保留，避免把自定义仓库误写成 github.com。
  assert.equal(githubRepoAddress("http://git.example.com/owner/repo.git"), "http://git.example.com/owner/repo.git");
});
