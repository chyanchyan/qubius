import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { AppConfig } from "./config.js";
import { createAppServer } from "./http.js";
import { ProjectContextStore } from "./project-context.js";
import { Runtime } from "./runtime.js";
import type { StoredSettings } from "./settings.js";
import { Store } from "./store.js";
import type { Effort } from "./types.js";

interface Harness {
  url: string;
  dataDir: string;
  close: () => Promise<void>;
}

async function startHarness(withContexts = true): Promise<Harness> {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "rc-project-context-http-"));
  const dataDir = path.join(base, "data");
  const projectPath = path.join(base, "project");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(projectPath, { recursive: true });
  const config: AppConfig = {
    host: "127.0.0.1",
    port: 0,
    dataDir,
    maxConcurrent: 1,
    configDir: base,
    role: "primary",
    projects: [
      { id: "p1", name: "示例项目", path: projectPath, permission: "acceptEdits", isolated: true },
      // 内置「普通对话」也要能存上下文。
      { id: "chat", name: "普通对话", path: projectPath, permission: "acceptEdits", isolated: true, builtin: true },
    ],
  };
  const settings = {
    current: {
      effort: "high" as Effort,
      providers: [],
      maxConcurrent: 4,
    } satisfies StoredSettings,
  };
  const store = new Store(dataDir);
  const runtime = new Runtime(store, {
    maxConcurrent: config.maxConcurrent,
    fake: true,
    credential: () => ({ apiKey: "sk-integration-secret", baseUrl: "http://127.0.0.1:9" }),
    permission: () => "acceptEdits",
    secrets: () => ["sk-integration-secret"],
  });
  const server = createAppServer({
    config,
    store,
    runtime,
    webDist: path.join(base, "web"),
    settings,
    permissions: { current: {} },
    repoRoot: base,
    ...(withContexts ? { projectContexts: new ProjectContextStore(dataDir) } : {}),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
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

interface ContextBody {
  context: { text: string; resources: string[]; updatedAt: string };
  error?: string;
}

test("项目上下文：没记录时 GET 返回空，PUT 保存后能读回并落盘", async () => {
  const harness = await startHarness();
  try {
    const empty = await call<ContextBody>(harness, "GET", "/api/projects/p1/context");
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.data.context, { text: "", resources: [], updatedAt: "" });

    const saved = await call<ContextBody>(harness, "PUT", "/api/projects/p1/context", {
      text: "  这是项目背景  ",
      resources: [" docs/a.md ", "docs/a.md", "", "https://example.com"],
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.data.context.text, "这是项目背景");
    assert.deepEqual(saved.data.context.resources, ["docs/a.md", "https://example.com"]);
    assert.ok(saved.data.context.updatedAt);

    const read = await call<ContextBody>(harness, "GET", "/api/projects/p1/context");
    assert.deepEqual(read.data.context, saved.data.context);

    const file = path.join(harness.dataDir, "project-context.json");
    const onDisk = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    assert.deepEqual(Object.keys(onDisk), ["p1"]);
  } finally {
    await harness.close();
  }
});

test("项目上下文：内置 chat 项目也能保存，各项目互不影响", async () => {
  const harness = await startHarness();
  try {
    const saved = await call<ContextBody>(harness, "PUT", "/api/projects/chat/context", {
      text: "普通对话的背景",
      resources: [],
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.data.context.text, "普通对话的背景");

    const other = await call<ContextBody>(harness, "GET", "/api/projects/p1/context");
    assert.equal(other.data.context.text, "");
  } finally {
    await harness.close();
  }
});

test("项目上下文：空文本加空数组清除记录", async () => {
  const harness = await startHarness();
  try {
    await call(harness, "PUT", "/api/projects/p1/context", { text: "背景", resources: ["docs/a.md"] });
    const cleared = await call<ContextBody>(harness, "PUT", "/api/projects/p1/context", {
      text: "",
      resources: [],
    });
    assert.equal(cleared.status, 200);
    assert.deepEqual(cleared.data.context, { text: "", resources: [], updatedAt: "" });

    const read = await call<ContextBody>(harness, "GET", "/api/projects/p1/context");
    assert.deepEqual(read.data.context, { text: "", resources: [], updatedAt: "" });
  } finally {
    await harness.close();
  }
});

test("项目上下文：项目不存在时 GET/PUT 都是 404，且不受请求体影响", async () => {
  const harness = await startHarness();
  try {
    const missing = await call<ContextBody>(harness, "GET", "/api/projects/nope/context");
    assert.equal(missing.status, 404);
    assert.equal(missing.data.error, "找不到项目");

    // 请求体本身也不合法：仍然应该报项目不存在，而不是参数错误。
    const put = await call<ContextBody>(harness, "PUT", "/api/projects/nope/context", { text: 1 });
    assert.equal(put.status, 404);
    assert.equal(put.data.error, "找不到项目");
  } finally {
    await harness.close();
  }
});

test("项目上下文：请求体不合法返回 400，方法不支持返回 405", async () => {
  const harness = await startHarness();
  try {
    const notObject = await call<ContextBody>(harness, "PUT", "/api/projects/p1/context", ["背景"]);
    assert.equal(notObject.status, 400);

    const tooLong = await call<ContextBody>(harness, "PUT", "/api/projects/p1/context", {
      text: "字".repeat(20_001),
    });
    assert.equal(tooLong.status, 400);
    assert.ok(tooLong.data.error?.includes("上下文太长"));

    const tooMany = await call<ContextBody>(harness, "PUT", "/api/projects/p1/context", {
      resources: Array.from({ length: 21 }, (_, i) => `docs/${i}.md`),
    });
    assert.equal(tooMany.status, 400);

    const deleted = await call<ContextBody>(harness, "DELETE", "/api/projects/p1/context");
    assert.equal(deleted.status, 405);

    // 400 不应留下记录。
    const read = await call<ContextBody>(harness, "GET", "/api/projects/p1/context");
    assert.equal(read.data.context.text, "");
  } finally {
    await harness.close();
  }
});

test("项目上下文：PUT 非法 JSON body 返回 400，不退化成 500", async () => {
  const harness = await startHarness();
  const warn = console.error;
  let logged = 0;
  console.error = () => {
    logged += 1;
  };
  try {
    // 直接发坏字节：readJson 的 HttpError(400) 要原样冒泡，不能被保存兜底吞掉。
    const response = await fetch(`${harness.url}/api/projects/p1/context`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: "{ 这不是 json",
    });
    const data = JSON.parse(await response.text()) as { error?: string };
    assert.equal(response.status, 400);
    assert.notEqual(data.error, "保存失败，请检查服务器日志");
    // 坏请求体不是服务端故障，不该往日志写错误。
    assert.equal(logged, 0);

    // 坏请求体不留下记录。
    const read = await call<ContextBody>(harness, "GET", "/api/projects/p1/context");
    assert.equal(read.data.context.text, "");
  } finally {
    console.error = warn;
    await harness.close();
  }
});

test("项目上下文：落盘失败返回 500，错误消息不带内部文件路径", async () => {
  const harness = await startHarness();
  const warn = console.error;
  console.error = () => {};
  try {
    // 把数据目录换成文件，写盘必然失败（抛出的是带临时文件路径的原始 fs 错误）。
    fs.rmSync(harness.dataDir, { recursive: true, force: true });
    fs.writeFileSync(harness.dataDir, "占位");
    const result = await call<ContextBody>(harness, "PUT", "/api/projects/p1/context", {
      text: "背景",
      resources: [],
    });
    assert.equal(result.status, 500);
    assert.equal(result.data.error, "保存失败，请检查服务器日志");
    assert.ok(!result.data.error?.includes("project-context.json"), "不能泄露文件路径");
  } finally {
    console.error = warn;
    fs.rmSync(harness.dataDir, { force: true });
    await harness.close();
  }
});

test("项目上下文：未注入 store 时返回 503", async () => {
  const harness = await startHarness(false);
  try {
    const result = await call<ContextBody>(harness, "GET", "/api/projects/p1/context");
    assert.equal(result.status, 503);
    assert.equal(result.data.error, "项目上下文不可用");
  } finally {
    await harness.close();
  }
});
