import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

/** 注册 .css 空模块后导入组件里的纯函数；不渲染组件，不需要 DOM。 */
const cssStubLoader = `
export async function load(url, context, nextLoad) {
  if (url.endsWith(".css")) {
    return { format: "module", source: "export default {};", shortCircuit: true };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(cssStubLoader)}`, import.meta.url);

type SettingsTab = "models" | "login" | "other";

const componentUrl = new URL("./components/SettingsPage.tsx", import.meta.url).href;
const {
  analyticsSavePatch,
  clearSettingsTabQuery,
  formatAnalyticsTestResult,
  machineIdSourceLabel,
  onSettingsTabRequest,
  projectRootsFromText,
  projectRootsToText,
  settingsCanSave,
  settingsTabFromRequest,
} = await import(componentUrl) as {
  settingsCanSave: (loadState: "loading" | "ready" | "error", saving: boolean) => boolean;
  projectRootsFromText: (text: string) => string[] | null;
  projectRootsToText: (roots: string[] | undefined) => string;
  machineIdSourceLabel: (source?: "config" | "env" | "hostname") => string;
  analyticsSavePatch: (state: {
    touched: boolean;
    cleared: boolean;
    url: string;
    savedUrl?: string;
  }) => { postgresUrl?: string | null } | undefined;
  formatAnalyticsTestResult: (result: {
    ok: boolean;
    detail: string;
    target?: string;
    serverVersion?: string;
    tableExists?: boolean;
    canCreate?: boolean;
  }) => string;
  settingsTabFromRequest: (detail: unknown) => SettingsTab | null;
  onSettingsTabRequest: (
    handler: (tab: SettingsTab) => void,
    target?: EventTarget,
  ) => () => void;
  clearSettingsTabQuery: () => void;
};

/* api.ts 不依赖 CSS，直接动态导入即可；保留在 register 之后以统一次序。 */
const apiUrl = new URL("./api.ts", import.meta.url).href;
const { SETTINGS_TAB_EVENT, testAnalyticsPostgres } = await import(apiUrl) as {
  SETTINGS_TAB_EVENT: string;
  testAnalyticsPostgres: (
    postgresUrl?: string,
  ) => Promise<{
    ok: boolean;
    detail: string;
    target?: string;
    serverVersion?: string;
    tableExists?: boolean;
    canCreate?: boolean;
  }>;
};

/*
 * 组件里保存按钮的 disabled 和 onSave 顶部的拦截都调用 settingsCanSave，
 * 这里锁定共享判定：加载中/失败或保存在途时都不能提交。
 */
test("读取设置成功前或失败后禁用保存，避免用默认值覆盖已保存配置", () => {
  assert.equal(settingsCanSave("loading", false), false);
  assert.equal(settingsCanSave("error", false), false);
  assert.equal(settingsCanSave("ready", false), true);
});

test("保存在途时禁用保存，防止连点重复提交", () => {
  assert.equal(settingsCanSave("ready", true), false);
  assert.equal(settingsCanSave("loading", true), false);
});

/*
 * PostgreSQL 分析连接串的保存语义：没动过不带字段，输入 URL 带字符串，
 * 点清除（或清空输入）带 null。顶栏图标和设置页共用这份判定。
 */
test("保存时输入 URL 会带 analytics.postgresUrl", () => {
  assert.deepEqual(
    analyticsSavePatch({ touched: true, cleared: false, url: " postgres://u:p@h:5432/db " }),
    { postgresUrl: "postgres://u:p@h:5432/db" },
  );
});

test("只有点「清除配置」才发送 analytics.postgresUrl: null", () => {
  assert.deepEqual(
    analyticsSavePatch({ touched: true, cleared: true, url: "" }),
    { postgresUrl: null },
  );
  // 点了清除后即使输入框里还留着内容，也以清除为准。
  assert.deepEqual(
    analyticsSavePatch({ touched: true, cleared: true, url: "postgres://x" }),
    { postgresUrl: null },
  );
});

test("已配置时输入后清空再保存：不带 analytics，且不清除已保存连接串", () => {
  // 外观和「从没输入」一样，语义也必须一致：不修改。
  assert.equal(
    analyticsSavePatch({ touched: true, cleared: false, url: "" }),
    undefined,
  );
  assert.equal(
    analyticsSavePatch({ touched: true, cleared: false, url: "   " }),
    undefined,
  );
});

test("改回已保存的脱敏连接串时按没改动处理", () => {
  const savedUrl = "postgres://u:***@h:5432/db";
  assert.equal(
    analyticsSavePatch({ touched: true, cleared: false, url: ` ${savedUrl} `, savedUrl }),
    undefined,
  );
  // 有编辑就发送；密码段的 *** 由服务端还原成旧密码。
  assert.deepEqual(
    analyticsSavePatch({
      touched: true,
      cleared: false,
      url: "postgres://u:***@h2:5432/db",
      savedUrl,
    }),
    { postgresUrl: "postgres://u:***@h2:5432/db" },
  );
});

test("未修改分析连接串时不带 analytics 字段", () => {
  assert.equal(analyticsSavePatch({ touched: false, cleared: false, url: "" }), undefined);
  // 只要没标记为动过，即使有残留输入也不发送，避免覆盖其它标签页的值。
  assert.equal(
    analyticsSavePatch({ touched: false, cleared: false, url: "postgres://x" }),
    undefined,
  );
});

/* 项目根目录文本框：每行一个，空行忽略；全空发送 null 表示回退到配置或默认目录。 */
test("项目根目录文本框解析为每行一个目录", () => {
  assert.deepEqual(
    projectRootsFromText(" D:\\projects\r\n\r\n/srv/repos\n"),
    ["D:\\projects", "/srv/repos"],
  );
  assert.equal(projectRootsFromText(""), null);
  assert.equal(projectRootsFromText("  \n \r\n"), null);
  assert.equal(projectRootsToText(undefined), "");
  assert.equal(projectRootsToText(["/srv/repos", "~/code"]), "/srv/repos\n~/code");
});

test("机器标识展示区分覆盖来源", () => {
  assert.match(machineIdSourceLabel("config"), /config\.yaml/);
  assert.match(machineIdSourceLabel("env"), /QUBIUS_MACHINE_ID/);
  assert.match(machineIdSourceLabel("hostname"), /os\.hostname/);
  // 旧服务端没有来源字段时按默认 hostname 说明。
  assert.match(machineIdSourceLabel(undefined), /os\.hostname/);
});

test("测试连接调用正确 API 并显示结果", async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; method?: string; body: unknown }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method,
      body: init?.body ? JSON.parse(String(init.body)) : null,
    });
    return new Response(
      JSON.stringify({
        ok: true,
        detail: "连接正常",
        target: "db.example:5432/qubius",
        serverVersion: "16.2",
        tableExists: false,
        canCreate: true,
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
  try {
    const result = await testAnalyticsPostgres("postgres://u:p@db.example:5432/qubius");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url, "/api/settings/postgres/test");
    assert.equal(calls[0]?.method, "POST");
    assert.deepEqual(calls[0]?.body, {
      postgresUrl: "postgres://u:p@db.example:5432/qubius",
    });
    assert.equal(result.ok, true);
    assert.equal(
      formatAnalyticsTestResult(result),
      "连接正常 · 目标 db.example:5432/qubius · 版本 16.2 · 表不存在 · 有建表权限",
    );

    // 输入框为空时测试已保存配置：请求体不带 postgresUrl。
    await testAnalyticsPostgres();
    assert.deepEqual(calls[1]?.body, {});
  } finally {
    globalThis.fetch = originalFetch;
  }
});

/*
 * 已在设置页时点击顶栏分析图标：pathname 不变、组件不会重新挂载，
 * 靠事件通知切换标签；这里用真实 EventTarget 覆盖订阅/派发/退订。
 */
test("已挂载时收到切标签事件会切换，非法值忽略", () => {
  const target = new EventTarget();
  const seen: SettingsTab[] = [];
  const off = onSettingsTabRequest((tab) => seen.push(tab), target);

  target.dispatchEvent(
    new CustomEvent(SETTINGS_TAB_EVENT, { detail: { tab: "other" } }),
  );
  target.dispatchEvent(
    new CustomEvent(SETTINGS_TAB_EVENT, { detail: { tab: "no-such-tab" } }),
  );
  // 没有 detail 的裸事件不能让处理函数抛错。
  target.dispatchEvent(new Event(SETTINGS_TAB_EVENT));
  assert.deepEqual(seen, ["other"]);

  off();
  target.dispatchEvent(
    new CustomEvent(SETTINGS_TAB_EVENT, { detail: { tab: "models" } }),
  );
  assert.deepEqual(seen, ["other"], "退订后不再响应");
});

test("settingsTabFromRequest 只接受合法标签", () => {
  assert.equal(settingsTabFromRequest({ tab: "login" }), "login");
  assert.equal(settingsTabFromRequest({ tab: "projects" }), null);
  assert.equal(settingsTabFromRequest({}), null);
  assert.equal(settingsTabFromRequest(null), null);
});

test("clearSettingsTabQuery 在没有 window 的测试环境里安全返回", () => {
  assert.doesNotThrow(() => clearSettingsTabQuery());
});
