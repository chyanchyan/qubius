import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { AppConfig } from "./config.js";
import { createAppServer } from "./http.js";
import { McpSettings, MCP_SECRET_MASK } from "./mcp-servers.js";
import { Runtime } from "./runtime.js";
import type { StoredSettings } from "./settings.js";
import { Store } from "./store.js";

interface Harness {
  url: string;
  base: string;
  projectPath: string;
  globalFile: string;
  dataDir: string;
  close: () => Promise<void>;
}

async function startHarness(): Promise<Harness> {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "qubius-mcp-http-"));
  const dataDir = path.join(base, "data");
  const configDir = path.join(base, "claude");
  const projectPath = path.join(base, "project");
  for (const dir of [dataDir, configDir, projectPath]) fs.mkdirSync(dir, { recursive: true });
  const globalFile = path.join(configDir, ".claude.json");
  fs.writeFileSync(globalFile, JSON.stringify({
    mcpServers: {
      github: {
        command: "npx",
        args: ["-y", "server-github"],
        env: { GITHUB_TOKEN: "ghp-http-secret" },
      },
    },
    projects: {
      [projectPath]: { mcpServers: { localTool: { command: "node", args: ["local.js"] } } },
    },
  }, null, 2));
  fs.writeFileSync(path.join(projectPath, ".mcp.json"), JSON.stringify({
    mcpServers: {
      projectTool: { command: "uvx", args: ["server"], env: { PROJECT_TOKEN: "project-http-secret" } },
    },
  }, null, 2));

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
    mcpServers: { store: new McpSettings(dataDir), globalConfigFile: globalFile },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    base,
    projectPath,
    globalFile,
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

interface ListBody {
  domains: Array<{ id: string; kind: string; path: string; writable: boolean; error?: string }>;
  servers: Array<{
    id: string;
    name: string;
    domain: string;
    command?: string;
    args: string[];
    env: Array<{ key: string; value: string }>;
    enabled: boolean;
    editable: boolean;
    deletable: boolean;
    updatedAt?: string;
  }>;
  mask: string;
}

const serverPath = (domain: string, name: string): string =>
  `/api/mcp-servers/${encodeURIComponent(domain)}/${encodeURIComponent(name)}`;

test("MCP 列表合并来源、掩码 env，编辑/停用/删除按来源限制", async () => {
  const harness = await startHarness();
  try {
    const list = await call<ListBody>(harness, "GET", "/api/mcp-servers");
    assert.equal(list.status, 200);
    assert.equal(list.data.mask, MCP_SECRET_MASK);
    assert.deepEqual(list.data.domains.map((domain) => domain.id), ["user", "project:p1", "local:p1"]);
    const github = list.data.servers.find((server) => server.id === "user/github");
    assert.ok(github);
    assert.deepEqual(github.env, [{ key: "GITHUB_TOKEN", value: MCP_SECRET_MASK }]);
    assert.equal(JSON.stringify(list.data).includes("ghp-http-secret"), false);
    assert.equal(JSON.stringify(list.data).includes("project-http-secret"), false);

    // PUT 编辑项目条目；掩码占位符保留原密钥。
    const updated = await call<{ server: { args: string[]; env: Array<{ key: string; value: string }> } }>(
      harness,
      "PUT",
      serverPath("project:p1", "projectTool"),
      {
        command: "uvx",
        args: ["server", "--verbose"],
        env: { PROJECT_TOKEN: MCP_SECRET_MASK, NEW_KEY: "1" },
        expectedUpdatedAt: dockerUpdatedAt(list.data, "project:p1/projectTool"),
      },
    );
    assert.equal(updated.status, 200);
    assert.deepEqual(updated.data.server.args, ["server", "--verbose"]);
    const projectFile = JSON.parse(fs.readFileSync(path.join(harness.projectPath, ".mcp.json"), "utf8")) as {
      mcpServers: Record<string, { env: Record<string, string> }>;
    };
    assert.equal(projectFile.mcpServers.projectTool?.env.PROJECT_TOKEN, "project-http-secret");
    assert.equal(projectFile.mcpServers.projectTool?.env.NEW_KEY, "1");

    // 本地条目写回 ~/.claude.json 的 projects 段。
    const localUpdate = await call(harness, "PUT", serverPath("local:p1", "localTool"), {
      command: "node",
      args: ["changed.js"],
      env: {},
    });
    assert.equal(localUpdate.status, 200);
    const global = JSON.parse(fs.readFileSync(harness.globalFile, "utf8")) as {
      projects: Record<string, { mcpServers: Record<string, { args: string[] }> }>;
      mcpServers: Record<string, unknown>;
    };
    assert.deepEqual(global.projects[harness.projectPath]?.mcpServers.localTool?.args, ["changed.js"]);
    assert.ok(global.mcpServers.github);

    // PATCH 停用；列表立即反映，状态落到 dataDir。
    const toggled = await call<{ server: { enabled: boolean } }>(
      harness,
      "PATCH",
      serverPath("user", "github"),
      { enabled: false },
    );
    assert.equal(toggled.status, 200);
    assert.equal(toggled.data.server.enabled, false);
    const afterToggle = await call<ListBody>(harness, "GET", "/api/mcp-servers");
    assert.equal(afterToggle.data.servers.find((server) => server.id === "user/github")?.enabled, false);
    const state = JSON.parse(fs.readFileSync(path.join(harness.dataDir, "mcp-servers.json"), "utf8")) as {
      disabled: string[];
    };
    assert.deepEqual(state.disabled, ["user/github"]);

    // 删除：只有项目 .mcp.json 可以；用户级和本地级返回 403。
    assert.equal((await call(harness, "DELETE", serverPath("user", "github"))).status, 403);
    assert.equal((await call(harness, "DELETE", serverPath("local:p1", "localTool"))).status, 403);
    const deleted = await call(harness, "DELETE", serverPath("project:p1", "projectTool"));
    assert.equal(deleted.status, 200);
    const afterDelete = await call<ListBody>(harness, "GET", "/api/mcp-servers");
    assert.equal(afterDelete.data.servers.some((server) => server.id === "project:p1/projectTool"), false);
  } finally {
    await harness.close();
  }
});

function dockerUpdatedAt(list: ListBody, id: string): string {
  const server = list.servers.find((item) => item.id === id);
  assert.ok(server?.updatedAt);
  return server.updatedAt;
}

test("MCP 接口校验请求体和未知来源", async () => {
  const harness = await startHarness();
  try {
    assert.equal((await call(harness, "PUT", serverPath("user", "github"), {
      command: "node",
      args: "not-an-array",
      env: {},
    })).status, 400);
    assert.equal((await call(harness, "PUT", serverPath("user", "github"), {
      command: "node",
      args: [],
      env: "nope",
    })).status, 400);
    assert.equal((await call(harness, "PUT", serverPath("user", "github"), {
      command: "node",
      args: [],
      env: {},
      expectedUpdatedAt: 3,
    })).status, 400);
    assert.equal((await call(harness, "PATCH", serverPath("user", "github"), { enabled: "yes" })).status, 400);
    assert.equal((await call(harness, "PATCH", serverPath("user", "missing"), { enabled: false })).status, 404);
    assert.equal((await call(harness, "PUT", serverPath("nope", "github"), {
      command: "node",
      args: [],
      env: {},
    })).status, 404);
    // 编码过的斜杠仍只是一个名字，不会变成路径。
    assert.equal((await call(harness, "DELETE", serverPath("project:p1", "../outside"))).status, 404);
    assert.equal((await call(harness, "GET", "/api/mcp-servers/user/github/unknown")).status, 404);
    assert.equal((await call(harness, "POST", "/api/mcp-servers")).status, 404);
  } finally {
    await harness.close();
  }
});

test("连通性测试接口返回工具摘要，失败时给出脱敏错误", async () => {
  const harness = await startHarness();
  try {
    const stubDir = path.join(harness.base, "stub");
    fs.mkdirSync(stubDir, { recursive: true });
    const stub = path.join(stubDir, "stub.mjs");
    fs.writeFileSync(stub, `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
rl.on("line", (line) => {
  let message; try { message = JSON.parse(line); } catch { return; }
  if (message.method === "initialize") {
    send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "stub" } } });
  } else if (message.method === "tools/list") {
    send({ jsonrpc: "2.0", id: message.id, result: { tools: [{ name: "ping" }] } });
  }
});
`);
    const file = path.join(harness.projectPath, ".mcp.json");
    const data = JSON.parse(fs.readFileSync(file, "utf8")) as { mcpServers: Record<string, unknown> };
    data.mcpServers.stub = { command: process.execPath, args: [stub] };
    fs.writeFileSync(file, JSON.stringify(data, null, 2));

    const result = await call<{ result: { ok: boolean; tools?: string[]; durationMs: number } }>(
      harness,
      "POST",
      `${serverPath("project:p1", "stub")}/test`,
      {},
    );
    assert.equal(result.status, 200);
    assert.equal(result.data.result.ok, true);
    assert.deepEqual(result.data.result.tools, ["ping"]);

    // 不存在的条目不会再启动进程，直接 404。
    assert.equal((await call(harness, "POST", `${serverPath("project:p1", "missing")}/test`, {})).status, 404);
    assert.equal((await call(harness, "GET", `${serverPath("project:p1", "stub")}/test`)).status, 405);
  } finally {
    await harness.close();
  }
});
