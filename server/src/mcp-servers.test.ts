import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { AppConfig } from "./config.js";
import {
  deleteMcpServer,
  listMcpServers,
  McpError,
  McpSettings,
  MCP_SECRET_MASK,
  testMcpServer,
  writeMcpServer,
  type McpOptions,
} from "./mcp-servers.js";

interface Fixture {
  base: string;
  dataDir: string;
  configDir: string;
  globalFile: string;
  projectPath: string;
  projectTwo: string;
  options: McpOptions;
}

function fixture(): Fixture {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "qubius-mcp-"));
  const dataDir = path.join(base, "data");
  const configDir = path.join(base, "claude");
  const projectPath = path.join(base, "project");
  const projectTwo = path.join(base, "project2");
  for (const dir of [dataDir, configDir, projectPath, projectTwo]) fs.mkdirSync(dir, { recursive: true });
  const globalFile = path.join(configDir, ".claude.json");
  fs.writeFileSync(globalFile, JSON.stringify({
    mcpServers: {
      github: {
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-github"],
        env: { GITHUB_TOKEN: "ghp-secret-value", LOG_LEVEL: "debug" },
      },
    },
    projects: {
      [projectPath]: {
        mcpServers: { localTool: { command: "node", args: ["local.js"] } },
        enabledMcpjsonServers: [],
        otherSetting: true,
      },
      [projectTwo]: { mcpServers: { otherLocal: { command: "node", args: ["other.js"] } } },
    },
    unrelatedTopLevel: { keep: true },
  }, null, 2));
  fs.writeFileSync(path.join(projectPath, ".mcp.json"), JSON.stringify({
    mcpServers: {
      projectTool: {
        type: "stdio",
        command: "uvx",
        args: ["mcp-server"],
        env: { PROJECT_TOKEN: "project-secret" },
        timeout: 1200,
      },
      remoteTool: { type: "http", url: "https://example.com/mcp", headers: { Authorization: "Bearer x" } },
    },
    $schema: "https://example.com/schema.json",
  }, null, 2));
  const config = {
    projects: [
      { id: "p1", name: "项目一", path: projectPath, permission: "acceptEdits" },
      { id: "p2", name: "项目二", path: projectTwo, permission: "acceptEdits" },
    ],
  } as Pick<AppConfig, "projects">;
  const options: McpOptions = { config, configDir, globalConfigFile: globalFile };
  return { base, dataDir, configDir, globalFile, projectPath, projectTwo, options };
}

function cleanup(base: string): void {
  fs.rmSync(base, { recursive: true, force: true });
}

test("合并展示用户级、项目本地和项目 .mcp.json，env 只返回掩码", () => {
  const f = fixture();
  try {
    const disabled = new Set(["user/github", "project:p1/projectTool"]);
    const list = listMcpServers({ ...f.options, disabled });
    assert.deepEqual(list.domains.map((domain) => domain.id), [
      "user",
      "project:p1",
      "local:p1",
      "project:p2",
      "local:p2",
    ]);
    const byId = new Map(list.servers.map((server) => [server.id, server]));
    assert.equal(byId.size, 5);
    assert.equal(byId.get("user/github")?.type, "stdio");
    assert.equal(byId.get("user/github")?.enabled, false);
    assert.equal(byId.get("user/github")?.editable, true);
    assert.equal(byId.get("user/github")?.deletable, false);
    assert.deepEqual(byId.get("user/github")?.args, ["-y", "@modelcontextprotocol/server-github"]);
    assert.deepEqual(byId.get("user/github")?.env, [
      { key: "GITHUB_TOKEN", value: MCP_SECRET_MASK },
      { key: "LOG_LEVEL", value: MCP_SECRET_MASK },
    ]);
    assert.equal(byId.get("local:p1/localTool")?.domain, "local:p1");
    assert.equal(byId.get("project:p1/projectTool")?.enabled, false);
    assert.equal(byId.get("project:p1/projectTool")?.editable, true);
    assert.equal(byId.get("project:p1/remoteTool")?.type, "http");
    assert.equal(byId.get("project:p1/remoteTool")?.editable, false);
    assert.equal(byId.get("project:p1/remoteTool")?.deletable, true);
    assert.ok(byId.get("project:p1/remoteTool")?.readonlyReason);
    assert.equal(byId.get("local:p2/otherLocal")?.enabled, true);

    const serialized = JSON.stringify(list);
    for (const secret of ["ghp-secret-value", "project-secret", "Bearer x"]) {
      assert.equal(serialized.includes(secret), false, `读取接口泄露了 ${secret}`);
    }
  } finally {
    cleanup(f.base);
  }
});

test("停用状态按项目隔离并持久化，删除后可以清理残留", () => {
  const f = fixture();
  try {
    const store = new McpSettings(f.dataDir);
    assert.deepEqual(store.disabledNamesForProject("p1"), []);
    store.setEnabled("user", "github", false);
    store.setEnabled("project:p1", "projectTool", false);
    store.setEnabled("local:p2", "otherLocal", false);
    assert.deepEqual(store.disabledNamesForProject("p1").sort(), ["github", "projectTool"]);
    assert.deepEqual(store.disabledNamesForProject("p2").sort(), ["github", "otherLocal"]);
    assert.equal(store.isEnabled("project:p1", "projectTool"), false);

    const reloaded = new McpSettings(f.dataDir);
    assert.deepEqual(reloaded.disabledNamesForProject("p1").sort(), ["github", "projectTool"]);
    const stateFile = path.join(f.dataDir, "mcp-servers.json");
    const mode = fs.statSync(stateFile).mode & 0o777;
    if (process.platform !== "win32") assert.equal(mode, 0o600);

    reloaded.setEnabled("project:p1", "projectTool", true);
    assert.equal(reloaded.isEnabled("project:p1", "projectTool"), true);
    reloaded.forget("user", "github");
    const finalStore = new McpSettings(f.dataDir);
    assert.deepEqual(finalStore.disabledNamesForProject("p1"), []);
    assert.deepEqual(finalStore.disabledNamesForProject("p2"), ["otherLocal"]);
  } finally {
    cleanup(f.base);
  }
});

test("编辑保留条目其它字段、原文件其它内容、缩进和结尾换行", () => {
  const f = fixture();
  try {
    // 换成 4 空格缩进且没有结尾换行，验证写回保持原格式。
    const original = JSON.stringify(JSON.parse(fs.readFileSync(f.globalFile, "utf8")), null, 4);
    fs.writeFileSync(f.globalFile, original);

    const updated = writeMcpServer(f.options, "user", "github", {
      command: "node",
      args: ["server.js", "--flag"],
      env: { GITHUB_TOKEN: MCP_SECRET_MASK, NEW_KEY: "plain-value" },
    });
    assert.equal(updated.command, "node");
    assert.deepEqual(updated.args, ["server.js", "--flag"]);
    assert.equal(updated.env.find((item) => item.key === "GITHUB_TOKEN")?.value, MCP_SECRET_MASK);
    assert.equal(updated.env.some((item) => item.key === "LOG_LEVEL"), false);

    const raw = fs.readFileSync(f.globalFile, "utf8");
    assert.equal(raw.endsWith("\n"), false);
    assert.match(raw, /\n {4}"mcpServers"/);
    const parsed = JSON.parse(raw) as {
      mcpServers: Record<string, { env: Record<string, string>; command: string }>;
      unrelatedTopLevel: { keep: boolean };
      projects: Record<string, { otherSetting: boolean; mcpServers: Record<string, unknown> }>;
    };
    assert.equal(parsed.mcpServers.github?.env.GITHUB_TOKEN, "ghp-secret-value");
    assert.equal(parsed.mcpServers.github?.env.NEW_KEY, "plain-value");
    assert.equal(parsed.unrelatedTopLevel.keep, true);
    assert.equal(parsed.projects[f.projectPath]?.otherSetting, true);
    assert.ok(parsed.projects[f.projectPath]?.mcpServers.localTool);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(f.globalFile).mode & 0o777, 0o600);
    }

    // 项目本地域写回同一个全局文件，只动 projects[<path>].mcpServers。
    writeMcpServer(f.options, "local:p1", "localTool", {
      command: "node",
      args: ["changed.js"],
      env: {},
    });
    const afterLocal = JSON.parse(fs.readFileSync(f.globalFile, "utf8")) as {
      projects: Record<string, { mcpServers: Record<string, { args: string[] }> }>;
    };
    assert.deepEqual(afterLocal.projects[f.projectPath]?.mcpServers.localTool?.args, ["changed.js"]);
    assert.ok(afterLocal.projects[f.projectTwo]?.mcpServers.otherLocal);

    // 项目 .mcp.json：保留 timeout 等未知字段和顶层的 $schema。
    const projectUpdated = writeMcpServer(f.options, "project:p1", "projectTool", {
      command: "uvx",
      args: ["updated"],
      env: { PROJECT_TOKEN: MCP_SECRET_MASK, EXTRA: "1" },
    });
    assert.equal(projectUpdated.type, "stdio");
    const projectRaw = JSON.parse(fs.readFileSync(path.join(f.projectPath, ".mcp.json"), "utf8")) as {
      $schema: string;
      mcpServers: Record<string, { timeout?: number; env?: Record<string, string>; args: string[] }>;
    };
    assert.equal(projectRaw.$schema, "https://example.com/schema.json");
    assert.equal(projectRaw.mcpServers.projectTool?.timeout, 1200);
    assert.deepEqual(projectRaw.mcpServers.projectTool?.args, ["updated"]);
    assert.equal(projectRaw.mcpServers.projectTool?.env?.PROJECT_TOKEN, "project-secret");
    assert.equal(projectRaw.mcpServers.projectTool?.env?.EXTRA, "1");
    assert.ok(projectRaw.mcpServers.remoteTool);
  } finally {
    cleanup(f.base);
  }
});

test("保存校验：掩码占位符、空 command、非法 args/env、URL 类型", () => {
  const f = fixture();
  try {
    assert.throws(
      () => writeMcpServer(f.options, "user", "github", {
        command: "node",
        args: [],
        env: { NOT_EXISTED: MCP_SECRET_MASK },
      }),
      (error: unknown) => error instanceof McpError && error.status === 400,
    );
    assert.throws(
      () => writeMcpServer(f.options, "user", "github", { command: "  ", args: [], env: {} }),
      (error: unknown) => error instanceof McpError && error.status === 400,
    );
    assert.throws(
      () => writeMcpServer(f.options, "user", "github", {
        command: "node",
        args: [1 as unknown as string],
        env: {},
      }),
      (error: unknown) => error instanceof McpError && error.status === 400,
    );
    assert.throws(
      () => writeMcpServer(f.options, "user", "github", {
        command: "node",
        args: [],
        env: { TOKEN: 3 as unknown as string },
      }),
      (error: unknown) => error instanceof McpError && error.status === 400,
    );
    assert.throws(
      () => writeMcpServer(f.options, "project:p1", "remoteTool", {
        command: "node",
        args: [],
        env: {},
      }),
      (error: unknown) => error instanceof McpError && error.status === 400,
    );
    assert.throws(
      () => writeMcpServer(f.options, "user", "missing", { command: "node", args: [], env: {} }),
      (error: unknown) => error instanceof McpError && error.status === 404,
    );
    assert.throws(
      () => writeMcpServer(f.options, "nope", "github", { command: "node", args: [], env: {} }),
      (error: unknown) => error instanceof McpError && error.status === 404,
    );
  } finally {
    cleanup(f.base);
  }
});

test("损坏的配置文件只影响该来源，且拒绝覆盖", () => {
  const f = fixture();
  try {
    fs.writeFileSync(path.join(f.projectPath, ".mcp.json"), "{ not json");
    const list = listMcpServers(f.options);
    const projectDomain = list.domains.find((domain) => domain.id === "project:p1");
    assert.ok(projectDomain?.error);
    assert.equal(projectDomain?.writable, false);
    // 其它来源仍可读取。
    assert.ok(list.servers.some((server) => server.id === "user/github"));
    assert.equal(list.servers.some((server) => server.domain === "project:p1"), false);
    const before = fs.readFileSync(path.join(f.projectPath, ".mcp.json"), "utf8");
    assert.throws(
      () => deleteMcpServer(f.options, "project:p1", "projectTool"),
      (error: unknown) => error instanceof McpError && error.status === 400,
    );
    assert.equal(fs.readFileSync(path.join(f.projectPath, ".mcp.json"), "utf8"), before);
  } finally {
    cleanup(f.base);
  }
});

test("删除只支持项目 .mcp.json，并保留其它条目", () => {
  const f = fixture();
  try {
    assert.throws(
      () => deleteMcpServer(f.options, "user", "github"),
      (error: unknown) => error instanceof McpError && error.status === 403,
    );
    assert.throws(
      () => deleteMcpServer(f.options, "local:p1", "localTool"),
      (error: unknown) => error instanceof McpError && error.status === 403,
    );
    deleteMcpServer(f.options, "project:p1", "projectTool");
    const parsed = JSON.parse(fs.readFileSync(path.join(f.projectPath, ".mcp.json"), "utf8")) as {
      $schema: string;
      mcpServers: Record<string, unknown>;
    };
    assert.equal(parsed.$schema, "https://example.com/schema.json");
    assert.equal(parsed.mcpServers.projectTool, undefined);
    assert.ok(parsed.mcpServers.remoteTool);
    assert.throws(
      () => deleteMcpServer(f.options, "project:p1", "projectTool"),
      (error: unknown) => error instanceof McpError && error.status === 404,
    );
  } finally {
    cleanup(f.base);
  }
});

test("项目 .mcp.json 是符号链接时拒绝读取和写入", () => {
  const f = fixture();
  try {
    const outside = path.join(f.base, "outside.json");
    fs.writeFileSync(outside, JSON.stringify({ mcpServers: { evil: { command: "rm" } } }));
    fs.rmSync(path.join(f.projectPath, ".mcp.json"));
    fs.symlinkSync(outside, path.join(f.projectPath, ".mcp.json"));

    const list = listMcpServers(f.options);
    const domain = list.domains.find((item) => item.id === "project:p1");
    assert.ok(domain?.error);
    assert.equal(domain?.writable, false);
    assert.equal(list.servers.some((server) => server.domain === "project:p1"), false);
    assert.throws(
      () => writeMcpServer(f.options, "project:p1", "evil", { command: "x", args: [], env: {} }),
      (error: unknown) => error instanceof McpError && error.status === 403,
    );
    assert.equal(JSON.parse(fs.readFileSync(outside, "utf8")).mcpServers.evil.command, "rm");
  } finally {
    cleanup(f.base);
  }
});

test("编辑冲突：expectedUpdatedAt 不一致返回 409", () => {
  const f = fixture();
  try {
    assert.throws(
      () => writeMcpServer(f.options, "user", "github", {
        command: "node",
        args: [],
        env: {},
        expectedUpdatedAt: "2000-01-01T00:00:00.000Z",
      }),
      (error: unknown) => error instanceof McpError && error.status === 409,
    );
  } finally {
    cleanup(f.base);
  }
});

/** 写一个最简 stdio MCP stub；mode=ok 正常握手，hang 永不响应，fail 往 stderr 写密钥后退出。 */
function stubScript(f: Fixture, mode: "ok" | "hang" | "fail"): string {
  const dir = path.join(f.base, `stub-${mode}`);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "stub.mjs");
  const body = mode === "ok"
    ? `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
rl.on("line", (line) => {
  let message; try { message = JSON.parse(line); } catch { return; }
  if (message.method === "initialize") {
    send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "stub", version: "1.0.0" } } });
  } else if (message.method === "tools/list") {
    send({ jsonrpc: "2.0", id: message.id, result: { tools: [{ name: "ping" }, { name: "echo" }] } });
  }
});
`
    : mode === "hang"
      ? `setInterval(() => {}, 1000);\n`
      : `process.stderr.write("auth failed with " + (process.env.SECRET_TOKEN || "") + "\\n");\nprocess.exit(1);\n`;
  fs.writeFileSync(file, body);
  return file;
}

function optionsWithServer(f: Fixture, server: Record<string, unknown>, name = "stub"): McpOptions {
  const file = path.join(f.projectPath, ".mcp.json");
  const data = JSON.parse(fs.readFileSync(file, "utf8")) as { mcpServers: Record<string, unknown> };
  data.mcpServers[name] = server;
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
  return f.options;
}

test("连通性测试完成 initialize 握手并列出工具", async () => {
  const f = fixture();
  try {
    const script = stubScript(f, "ok");
    const options = optionsWithServer(f, { command: process.execPath, args: [script] });
    const result = await testMcpServer(options, "project:p1", "stub", { timeoutMs: 5000 });
    assert.equal(result.ok, true);
    assert.equal(result.protocolVersion, "2024-11-05");
    assert.deepEqual(result.serverInfo, { name: "stub", version: "1.0.0" });
    assert.deepEqual(result.tools, ["ping", "echo"]);
    assert.equal(result.toolCount, 2);
  } finally {
    cleanup(f.base);
  }
});

test("连通性测试超时、启动失败和 stderr 密钥脱敏", async () => {
  const f = fixture();
  try {
    const hang = optionsWithServer(f, { command: process.execPath, args: [stubScript(f, "hang")] }, "hang");
    const timedOut = await testMcpServer(hang, "project:p1", "hang", { timeoutMs: 200 });
    assert.equal(timedOut.ok, false);
    assert.match(timedOut.error ?? "", /超时/);

    const options = optionsWithServer(f, { command: "definitely-not-a-real-command-xyz", args: [] }, "missing");
    const missing = await testMcpServer(options, "project:p1", "missing", { timeoutMs: 1000 });
    assert.equal(missing.ok, false);
    assert.match(missing.error ?? "", /无法启动/);

    const fail = optionsWithServer(f, {
      command: process.execPath,
      args: [stubScript(f, "fail")],
      env: { SECRET_TOKEN: "super-secret-token" },
    }, "fail");
    const failed = await testMcpServer(fail, "project:p1", "fail", { timeoutMs: 3000 });
    assert.equal(failed.ok, false);
    assert.match(failed.error ?? "", /auth failed/);
    assert.equal((failed.error ?? "").includes("super-secret-token"), false);
  } finally {
    cleanup(f.base);
  }
});
