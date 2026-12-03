import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DEFAULT_FOLLOW_UP_SETTINGS,
  PullRequestFollowUpStore,
  buildFollowUpPrompt,
  checkRoundKey,
  commentKey,
  parseFollowUpSettings,
  runFollowUp,
  type RunFollowUpInput,
} from "./pr-followup.js";
import type { PullRequestStatus } from "./pull-request.js";

function tempDataDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "qubius-followup-"));
}

function status(overrides: Partial<PullRequestStatus> = {}): PullRequestStatus {
  return {
    supported: true,
    host: "github",
    exists: true,
    number: 12,
    url: "https://github.com/o/r/pull/12",
    headSha: "aaa111",
    checks: [
      { name: "build", status: "completed", conclusion: "failure" },
      { name: "lint", status: "completed", conclusion: "success" },
    ],
    ...overrides,
  };
}

function enable(
  store: PullRequestFollowUpStore,
  overrides: Partial<typeof DEFAULT_FOLLOW_UP_SETTINGS> = {},
  now = new Date("2026-01-01T00:00:00.000Z"),
): void {
  store.setSettings("s1", { ...DEFAULT_FOLLOW_UP_SETTINGS, enabled: true, ...overrides }, {}, now);
}

function input(overrides: Partial<RunFollowUpInput> = {}): RunFollowUpInput {
  return {
    sessionId: "s1",
    projectId: "p1",
    provider: "github",
    providerId: "prov",
    model: "model-x",
    effort: "high",
    status: status(),
    sendToSession: async () => ({ ok: true }),
    ...overrides,
  };
}

test("自动跟进默认关闭，没开启时不会发消息或标记事件", async () => {
  const store = new PullRequestFollowUpStore(tempDataDir());
  assert.equal(DEFAULT_FOLLOW_UP_SETTINGS.enabled, false);
  assert.equal(store.view("s1").enabled, false);
  let sent = 0;
  const result = await runFollowUp(store, input({
    sendToSession: async () => {
      sent += 1;
      return { ok: true };
    },
  }));
  assert.equal(result.triggered, false);
  assert.equal(sent, 0);
  // 默认配置下不记录任何处理键，之后开启也不会被误判成已处理。
  assert.equal(store.isProcessed("s1", checkRoundKey("github", status())!), false);
});

test("parseFollowUpSettings 校验布尔值、模式和限流范围，并沿用当前值", () => {
  const current = { ...DEFAULT_FOLLOW_UP_SETTINGS, mode: "new" as const, maxPerHour: 9 };
  const ok = parseFollowUpSettings({ enabled: true, maxPerHour: 3 }, current);
  assert.ok(ok.settings);
  assert.equal(ok.settings.enabled, true);
  assert.equal(ok.settings.mode, "new", "省略 mode 时沿用当前值");
  assert.equal(ok.settings.maxPerHour, 3);
  assert.equal(ok.settings.minIntervalMs, current.minIntervalMs);

  assert.match(parseFollowUpSettings(null).error ?? "", /JSON/);
  assert.match(parseFollowUpSettings({ enabled: "yes" }).error ?? "", /enabled/);
  assert.match(parseFollowUpSettings({ enabled: true, mode: "other" }).error ?? "", /mode/);
  assert.match(parseFollowUpSettings({ enabled: true, onChecks: 1 }).error ?? "", /onChecks/);
  assert.match(parseFollowUpSettings({ enabled: true, maxPerHour: "6" }).error ?? "", /maxPerHour/);

  // 数字范围会被夹到允许区间，而不是报错。
  const clamped = parseFollowUpSettings({ enabled: true, minIntervalMs: 1, maxPerHour: 999 }).settings;
  assert.equal(clamped?.minIntervalMs, 10_000);
  assert.equal(clamped?.maxPerHour, 60);
});

test("同一检查轮次只处理一次，head SHA 变化后算新一轮", async () => {
  const store = new PullRequestFollowUpStore(tempDataDir());
  enable(store);
  let sent = 0;
  const t0 = new Date("2026-01-01T00:00:00.000Z");
  const sender = async (): Promise<{ ok: boolean }> => {
    sent += 1;
    return { ok: true };
  };

  const first = await runFollowUp(store, input({ sendToSession: sender }), t0);
  assert.equal(first.triggered, true);
  assert.equal(first.kind, "checks");
  assert.equal(sent, 1);

  // 两分钟后仍在同一轮，不重复发送。
  const second = await runFollowUp(store, input({ sendToSession: sender }), new Date(t0.getTime() + 120_000));
  assert.equal(second.triggered, false);
  assert.equal(sent, 1);

  // 新 head commit 即使失败检查完全相同，也触发一次。
  const third = await runFollowUp(
    store,
    input({ sendToSession: sender, status: status({ headSha: "bbb222" }) }),
    new Date(t0.getTime() + 240_000),
  );
  assert.equal(third.triggered, true);
  assert.equal(sent, 2);
});

test("同一条评论只处理一次，新评论会再次触发", async () => {
  const store = new PullRequestFollowUpStore(tempDataDir());
  enable(store);
  const t0 = new Date("2026-01-01T00:00:00.000Z");
  const withComment = (id: string, body = "这里有问题"): PullRequestStatus => status({
    // 没有失败检查，只测评论去重。
    checks: [{ name: "build", status: "completed", conclusion: "success" }],
    comments: [{ id, author: "alice", body, kind: "comment" }],
  });
  let sent = 0;
  const sender = async (): Promise<{ ok: boolean }> => {
    sent += 1;
    return { ok: true };
  };

  assert.equal((await runFollowUp(store, input({ sendToSession: sender, status: withComment("c1") }), t0)).triggered, true);
  assert.equal(
    (await runFollowUp(store, input({ sendToSession: sender, status: withComment("c1") }), new Date(t0.getTime() + 120_000))).triggered,
    false,
  );
  assert.equal(sent, 1);

  // 同一轮里追加一条新评论，只发送新评论。
  let seen = "";
  const second = await runFollowUp(
    store,
    input({
      sendToSession: async (_id, prompt) => {
        seen = prompt;
        return { ok: true };
      },
      status: status({
        checks: [{ name: "build", status: "completed", conclusion: "success" }],
        comments: [
          { id: "c1", author: "alice", body: "旧评论", kind: "comment" },
          { id: "c2", author: "bob", body: "新意见", kind: "comment" },
        ],
      }),
    }),
    new Date(t0.getTime() + 240_000),
  );
  assert.equal(second.triggered, true);
  assert.equal(second.kind, "comments");
  assert.match(seen, /新意见/);
  assert.ok(!seen.includes("旧评论"), "已处理过的评论不重复发送");
});

test("最小间隔和每小时上限会跳过触发", async () => {
  const store = new PullRequestFollowUpStore(tempDataDir());
  enable(store, { minIntervalMs: 60_000, maxPerHour: 1 });
  const t0 = new Date("2026-01-01T00:00:00.000Z");
  let sent = 0;
  const sender = async (): Promise<{ ok: boolean }> => {
    sent += 1;
    return { ok: true };
  };

  assert.equal((await runFollowUp(store, input({ sendToSession: sender }), t0)).triggered, true);
  assert.equal(sent, 1);

  const interval = await runFollowUp(
    store,
    input({ sendToSession: sender, status: status({ headSha: "bbb" }) }),
    new Date(t0.getTime() + 1_000),
  );
  assert.equal(interval.skipped, "interval");
  assert.equal(sent, 1);

  const rate = await runFollowUp(
    store,
    input({ sendToSession: sender, status: status({ headSha: "ccc" }) }),
    new Date(t0.getTime() + 90_000),
  );
  assert.equal(rate.skipped, "rate");
  assert.match(rate.error ?? "", /上限/);
  assert.equal(sent, 1);
});

test("发送失败不标记事件，满足间隔后可以重试", async () => {
  const store = new PullRequestFollowUpStore(tempDataDir());
  enable(store);
  const t0 = new Date("2026-01-01T00:00:00.000Z");
  let attempts = 0;
  const flaky = async (): Promise<{ ok: boolean; error?: string }> => {
    attempts += 1;
    return attempts === 1 ? { ok: false, error: "agent 正忙" } : { ok: true };
  };

  const first = await runFollowUp(store, input({ sendToSession: flaky }), t0);
  assert.equal(first.triggered, false);
  assert.equal(first.error, "agent 正忙");
  assert.equal(store.isProcessed("s1", checkRoundKey("github", status())!), false);

  const second = await runFollowUp(
    store,
    input({ sendToSession: flaky }),
    new Date(t0.getTime() + 120_000),
  );
  assert.equal(second.triggered, true);
  assert.equal(attempts, 2);
});

test("mode=new 用当前接口和模型新建会话，并把摘要作为首条消息", async () => {
  const store = new PullRequestFollowUpStore(tempDataDir());
  enable(store, { mode: "new", onChecks: false, onComments: true });
  let created: unknown;
  let sent = 0;
  const result = await runFollowUp(
    store,
    input({
      status: status({
        checks: [],
        comments: [{ id: "c1", author: "alice", body: "请补充测试", kind: "comment" }],
      }),
      sendToSession: async () => {
        sent += 1;
        return { ok: true };
      },
      createSession: async (value) => {
        created = value;
        return { id: "new-session" };
      },
    }),
    new Date("2026-01-01T00:00:00.000Z"),
  );
  assert.equal(result.triggered, true);
  assert.equal(result.sessionId, "new-session");
  assert.equal(sent, 0, "mode=new 不往当前会话发消息");
  const value = created as { projectId: string; providerId: string; model: string; effort: string; title: string; prompt: string };
  assert.equal(value.projectId, "p1");
  assert.equal(value.providerId, "prov");
  assert.equal(value.model, "model-x");
  assert.equal(value.effort, "high");
  assert.match(value.title, /#12/);
  assert.match(value.title, /诊断/);
  assert.match(value.prompt, /请补充测试/);
  assert.match(value.prompt, /分析需要调整的地方/);
  assert.match(value.prompt, /不要修改文件/);
});

test("开启时把当前失败检查和评论记为基线，不立即重复处理", async () => {
  const dir = tempDataDir();
  const store = new PullRequestFollowUpStore(dir);
  const current = status({
    comments: [{ id: "c1", body: "旧评论", kind: "comment" }],
  });
  store.setSettings(
    "s1",
    { ...DEFAULT_FOLLOW_UP_SETTINGS, enabled: true },
    {
      checkKey: checkRoundKey("github", current),
      commentIds: current.comments!.map((comment) => commentKey("github", current, comment)),
    },
  );
  let sent = 0;
  const result = await runFollowUp(
    store,
    input({
      status: current,
      sendToSession: async () => {
        sent += 1;
        return { ok: true };
      },
    }),
    new Date("2026-01-01T00:10:00.000Z"),
  );
  assert.equal(result.triggered, false);
  assert.equal(sent, 0);

  // 记录落盘后重新加载仍保持去重。
  const reloaded = new PullRequestFollowUpStore(dir);
  assert.equal(reloaded.view("s1").enabled, true);
  assert.equal(reloaded.isProcessed("s1", checkRoundKey("github", current)!), true);
});

test("buildFollowUpPrompt 带不可信输入提示并截断超长评论", () => {
  const built = buildFollowUpPrompt(
    "gitlab",
    status({ number: 7, url: "https://gitlab.com/g/r/-/merge_requests/7" }),
    [{ name: "pipeline", status: "completed", conclusion: "failure", url: "https://ci/7" }],
    [{ id: "n1", author: "alice", body: "x".repeat(5_000), kind: "comment" }],
  );
  assert.ok(built);
  assert.equal(built!.kind, "checks+comments");
  assert.match(built!.prompt, /MR #7/);
  assert.match(built!.prompt, /不可信输入/);
  assert.ok(built!.prompt.includes("…"), "超长评论被截断");
  assert.ok(built!.prompt.length < 8_100);

  assert.equal(buildFollowUpPrompt("github", status(), [], []), null);
});
