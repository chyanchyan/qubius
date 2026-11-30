import assert from "node:assert/strict";
import test from "node:test";
import type { Transcript } from "./api";
import {
  isConsultReview,
  reviewSummary,
  reviewVerdictLabel,
  reviewVerdictTone,
} from "./review-meta";

type ReviewMeta = NonNullable<Transcript["review"]>;

function meta(overrides: Partial<ReviewMeta> = {}): ReviewMeta {
  return { phase: "before", ...overrides };
}

test("reviewSummary：单元评审带序号、标题和轮次", () => {
  assert.equal(
    reviewSummary(meta({ unit: { index: 2, title: "登录接口" }, round: 2 })),
    "单元 2 · 登录接口 · 第 2 轮",
  );
});

test("reviewSummary：单元评审缺少轮次时按第 1 轮", () => {
  assert.equal(
    reviewSummary(meta({ unit: { index: 1, title: "会话存储" } })),
    "单元 1 · 会话存储 · 第 1 轮",
  );
});

test("reviewSummary：集成评审（无单元）按轮次", () => {
  assert.equal(reviewSummary(meta({ integration: true, round: 3 })), "集成评审 · 第 3 轮");
  assert.equal(reviewSummary(meta({ integration: true })), "集成评审 · 第 1 轮");
});

test("reviewSummary：同时有 unit 和 integration 时单元优先", () => {
  const both = meta({
    unit: { index: 2, title: "登录接口" },
    integration: true,
    round: 2,
  });
  assert.equal(reviewSummary(both), "单元 2 · 登录接口 · 第 2 轮");
  assert.equal(isConsultReview(both), true);
});

test("reviewSummary：空标题不拼出多余的分隔符", () => {
  assert.equal(
    reviewSummary(meta({ unit: { index: 1, title: "" }, round: 1 })),
    "单元 1 · 第 1 轮",
  );
  assert.equal(
    reviewSummary(meta({ unit: { index: 1, title: "   " } })),
    "单元 1 · 第 1 轮",
  );
});

test("reviewSummary：轮次缺失、0 或负数一律按第 1 轮", () => {
  assert.equal(reviewSummary(meta({ integration: true })), "集成评审 · 第 1 轮");
  assert.equal(reviewSummary(meta({ integration: true, round: 0 })), "集成评审 · 第 1 轮");
  assert.equal(reviewSummary(meta({ integration: true, round: -2 })), "集成评审 · 第 1 轮");
  assert.equal(
    reviewSummary(meta({ unit: { index: 1, title: "a" }, round: 0 })),
    "单元 1 · a · 第 1 轮",
  );
});

test("reviewSummary：失败时摘要文本补「失败」，普通动作评审也保留", () => {
  assert.equal(
    reviewSummary(meta({ integration: true, round: 2, failed: true })),
    "集成评审 · 第 2 轮 · 失败",
  );
  assert.equal(
    reviewSummary(meta({ unit: { index: 1, title: "登录" }, round: 1, failed: true })),
    "单元 1 · 登录 · 第 1 轮 · 失败",
  );
  assert.equal(
    reviewSummary(meta({ phase: "after", toolName: "Edit", failed: true })),
    "执行后 · Edit · 失败",
  );
});

test("isConsultReview：失败的集成评审缺 integration 时按工具名和轮次兜底", () => {
  // 服务端补 integration 之前的历史记录：只有 toolName + round + failed。
  const legacy = meta({ phase: "after", toolName: "consult_primary", round: 2, failed: true });
  assert.equal(isConsultReview(legacy), true);
  assert.equal(reviewSummary(legacy), "集成评审 · 第 2 轮 · 失败");

  const sdk = meta({
    phase: "after",
    toolName: "mcp__qubius-primary__consult_primary",
    round: 3,
    failed: true,
  });
  assert.equal(isConsultReview(sdk), true);
  assert.equal(reviewSummary(sdk), "集成评审 · 第 3 轮 · 失败");

  // 缺轮次或不是主模型协作工具时不按集成评审处理。
  assert.equal(
    isConsultReview(meta({ toolName: "consult_primary", failed: true })),
    false,
  );
  assert.equal(
    isConsultReview(meta({ toolName: "Bash", round: 2, failed: true })),
    false,
  );
  assert.equal(
    isConsultReview(meta({ toolName: "mcp__other__consult_primary", round: 2, failed: true })),
    false,
  );
});

test("reviewSummary：普通动作评审保留执行前/后和工具名", () => {
  assert.equal(reviewSummary(meta({ phase: "before", toolName: "Edit" })), "执行前 · Edit");
  assert.equal(reviewSummary(meta({ phase: "after", toolName: "Bash" })), "执行后 · Bash");
  assert.equal(reviewSummary(meta({ phase: "after" })), "执行后");
});

test("isConsultReview：单元/集成视为节点评审", () => {
  assert.equal(isConsultReview(meta({ unit: { index: 1, title: "a" } })), true);
  assert.equal(isConsultReview(meta({ integration: true })), true);
  assert.equal(isConsultReview(meta({ toolName: "Edit" })), false);
});

test("reviewVerdictLabel：三种结论", () => {
  assert.equal(reviewVerdictLabel(meta({ verdict: "pass" })), "通过");
  assert.equal(reviewVerdictLabel(meta({ verdict: "changes" })), "需修改");
  assert.equal(reviewVerdictLabel(meta({ verdict: "unknown" })), "未识别");
  assert.equal(reviewVerdictLabel(meta()), undefined);
});

test("reviewVerdictTone：与 verdict 一致，无结论时为 undefined", () => {
  assert.equal(reviewVerdictTone(meta({ verdict: "pass" })), "pass");
  assert.equal(reviewVerdictTone(meta({ verdict: "changes" })), "changes");
  assert.equal(reviewVerdictTone(meta({ verdict: "unknown" })), "unknown");
  assert.equal(reviewVerdictTone(meta()), undefined);
});
