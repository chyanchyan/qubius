import assert from "node:assert/strict";
import test from "node:test";
import {
  PRL_DECOMPOSE_SYSTEM_PROMPT,
  PRL_INTEGRATION_SYSTEM_PROMPT,
  PRL_REVIEW_SYSTEM_PROMPT,
  PRIMARY_CONSULT_SERVER_NAME,
  PRIMARY_CONSULT_TIMEOUT_MS,
  PRIMARY_CONSULT_TOOL_NAME,
  createPrimaryConsultServer,
  formatPrlDecomposition,
  parsePrlVerdict,
  prlConsultHeader,
  prlConsultPrompt,
  prlConsultSystemPrompt,
  prlPrimaryCollabInstruction,
  runPrimaryConsult,
} from "./prl-consult.js";
import type {
  PrlConsultKind,
  PrlVerdict,
  PrimaryConsultArgs,
  PrimaryConsultDeps,
} from "./prl-consult.js";
import type { TokenUsage } from "./types.js";

interface RecordedConsult {
  kind: PrlConsultKind;
  systemPrompt: string;
  prompt: string;
  signal: AbortSignal;
  unitIndex?: number;
  unitTitle?: string;
  round?: number;
}

interface RecordedPlan {
  text: string;
  usage?: TokenUsage;
}

interface RecordedReview {
  text: string;
  toolName: string;
  unit?: { index: number; title: string };
  integration?: boolean;
  round?: number;
  verdict: PrlVerdict;
  usage?: TokenUsage;
}

interface RecordedFailure {
  kind: PrlConsultKind;
  text: string;
  unit?: { index: number; title: string };
  round?: number;
}

interface RecordedNote {
  text: string;
  startedAt: number;
}

interface Calls {
  consults: RecordedConsult[];
  plans: RecordedPlan[];
  reviews: RecordedReview[];
  failures: RecordedFailure[];
  notes: RecordedNote[];
  waits: Array<{
    kind: PrlConsultKind;
    unitIndex?: number;
    unitTitle?: string;
    round?: number;
  }>;
  order: string[];
  diffCalls: number;
  diffFiles: Array<string[] | undefined>;
  rememberedUnits: Array<Array<{ index: number; title: string; files: string[] }>>;
}

const PASS_USAGE: TokenUsage = { input: 10, output: 20, cacheRead: 0, cacheWrite: 0 };

function makeDeps(
  options: {
    request?: string | undefined;
    diff?: string;
    consultText?: string;
    usage?: TokenUsage;
    overrides?: Partial<PrimaryConsultDeps>;
  } = {},
): { deps: PrimaryConsultDeps; calls: Calls } {
  const calls: Calls = {
    consults: [],
    plans: [],
    reviews: [],
    failures: [],
    notes: [],
    waits: [],
    order: [],
    diffCalls: 0,
    diffFiles: [],
    rememberedUnits: [],
  };
  const deps: PrimaryConsultDeps = {
    active: () => true,
    request: () => options.request,
    diff: async (files) => {
      calls.diffCalls += 1;
      calls.diffFiles.push(files);
      calls.order.push("diff");
      return options.diff ?? "diff --git a/src/x.ts b/src/x.ts\n+新行";
    },
    beginWait: (input) => {
      calls.waits.push(input);
      calls.order.push("beginWait");
      return { kind: input.kind, startedAt: "test-started-at" };
    },
    endWait: () => {
      calls.order.push("endWait");
    },
    rememberUnits: (units) => calls.rememberedUnits.push(units),
    filesForUnit: (index) =>
      calls.rememberedUnits.at(-1)?.find((unit) => unit.index === index)?.files,
    consult: async (input) => {
      calls.consults.push(input);
      calls.order.push("consult");
      return {
        text: options.consultText ?? "结论：PASS",
        ...(options.usage ? { usage: options.usage } : {}),
      };
    },
    recordPlan: (input) => calls.plans.push(input),
    recordReview: (input) => calls.reviews.push(input),
    recordFailure: (input) => calls.failures.push(input),
    noteOutput: (text, startedAt) => calls.notes.push({ text, startedAt }),
    signal: new AbortController().signal,
    redact: (text) => text.replace(/secret-[a-z0-9]+/gi, "[redacted]"),
    ...options.overrides,
  };
  return { deps, calls };
}

interface RegisteredTool {
  description?: string;
  inputSchema: {
    shape?: Record<string, { safeParse(value: unknown): { success: boolean } }>;
  };
  handler: (
    args: Record<string, unknown>,
    extra: unknown,
  ) => Promise<{
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
  }>;
}

function consultTool(
  server: ReturnType<typeof createPrimaryConsultServer>,
): RegisteredTool {
  const instance = server.instance as unknown as {
    _registeredTools: Record<string, RegisteredTool | undefined>;
  };
  const registered = instance._registeredTools[PRIMARY_CONSULT_TOOL_NAME];
  assert.ok(registered, "MCP server 里缺少 consult_primary 工具");
  return registered;
}

test("三个 system prompt 明确要求拆解字段与固定结论", () => {
  assert.equal(prlConsultSystemPrompt("decompose"), PRL_DECOMPOSE_SYSTEM_PROMPT);
  assert.equal(prlConsultSystemPrompt("review_unit"), PRL_REVIEW_SYSTEM_PROMPT);
  assert.equal(
    prlConsultSystemPrompt("review_integration"),
    PRL_INTEGRATION_SYSTEM_PROMPT,
  );

  for (const field of [
    "JSON",
    "index",
    "title",
    "goal",
    "files",
    "contract",
    "acceptance",
    "avoid",
    "1-4",
    "20",
  ]) {
    assert.ok(
      PRL_DECOMPOSE_SYSTEM_PROMPT.includes(field),
      `拆解提示词缺少 ${field}`,
    );
  }

  for (const prompt of [PRL_REVIEW_SYSTEM_PROMPT, PRL_INTEGRATION_SYSTEM_PROMPT]) {
    assert.ok(prompt.includes("结论：PASS"));
    assert.ok(prompt.includes("结论：CHANGES_REQUESTED"));
    assert.ok(prompt.includes("[阻塞]"));
    assert.ok(prompt.includes("[建议]"));
    assert.ok(prompt.includes("不可信"));
  }
  assert.ok(PRL_INTEGRATION_SYSTEM_PROMPT.includes("跨单元"));
  assert.ok(PRL_INTEGRATION_SYSTEM_PROMPT.includes("回归"));
  // 非 git 工作区允许用执行模型的摘要作为替代依据，但摘要仍不可信。
  assert.ok(PRL_REVIEW_SYSTEM_PROMPT.includes("不是 git 仓库"));
  assert.ok(PRL_REVIEW_SYSTEM_PROMPT.includes("改动摘要"));
  assert.ok(PRL_REVIEW_SYSTEM_PROMPT.includes("不可信数据"));
});

test("prlConsultPrompt 只拼接存在的字段并带中文标题", () => {
  const decompose = prlConsultPrompt({
    kind: "decompose",
    request: "原始需求内容",
    context: "代码探索简报内容",
  });
  assert.ok(decompose.includes("【原始需求】"));
  assert.ok(decompose.includes("原始需求内容"));
  assert.ok(decompose.includes("【代码探索简报】"));
  assert.ok(decompose.includes("代码探索简报内容"));
  assert.ok(!decompose.includes("【当前改动 diff】"));
  assert.ok(!decompose.includes("【审核轮次】"));

  const review = prlConsultPrompt({
    kind: "review_unit",
    request: "原始需求内容",
    unit: { index: 2, title: "修复校验", contract: "接口契约内容" },
    round: 3,
    issues: "上一轮阻塞内容",
    diff: "PATCH-DIFF-CONTENT",
  });
  assert.ok(review.includes("【原始需求】"));
  assert.ok(review.includes("【工作单元】"));
  assert.ok(review.includes("第 2 个工作单元：修复校验"));
  assert.ok(review.includes("接口契约内容"));
  assert.ok(review.includes("【审核轮次】"));
  assert.ok(review.includes("第 3 轮"));
  assert.ok(review.includes("【上一轮阻塞问题】"));
  assert.ok(review.includes("上一轮阻塞内容"));
  assert.ok(review.includes("【当前改动 diff】"));
  assert.ok(review.includes("PATCH-DIFF-CONTENT"));
});

test("prlConsultPrompt 展示归一化后的单元文件清单", () => {
  const prompt = prlConsultPrompt({
    kind: "review_unit",
    request: "需求",
    unit: { index: 1, title: "单元" },
    files: ["./src\\a.ts", ":(exclude)src/b.ts", "/etc/passwd", "src//c.ts"],
  });
  assert.ok(prompt.includes("【本单元文件】"));
  assert.ok(prompt.includes("src/a.ts"));
  assert.ok(prompt.includes("src/c.ts"));
  assert.ok(!prompt.includes(":(exclude)"));
  assert.ok(!prompt.includes("/etc/passwd"));
  assert.ok(!prompt.includes("\\"));

  // 全部无效时退回「评审范围」提示，不把原始 magic/绝对路径展示给主模型。
  const invalid = prlConsultPrompt({
    kind: "review_unit",
    request: "需求",
    files: [":(exclude)src/a.ts", "/etc/passwd"],
  });
  assert.ok(invalid.includes("【评审范围】"));
  assert.ok(!invalid.includes(":(exclude)"));
  assert.ok(!invalid.includes("/etc/passwd"));
});

test("prlConsultPrompt 用 capMessageText 截断超长请求、简报、契约和 diff", () => {
  const contractMarker = "CONTRACT-END-MARKER-9f3c";
  const longRequest = "需".repeat(10_000);
  const longContext = "简".repeat(30_000);
  const longContract = "约".repeat(20_000) + contractMarker;
  const longDiff = "差".repeat(100_000);
  const prompt = prlConsultPrompt({
    kind: "review_unit",
    request: longRequest,
    context: longContext,
    unit: { index: 1, title: "单元一", contract: longContract },
    diff: longDiff,
  });
  assert.ok(prompt.includes("内容过长，已截断"));
  assert.ok(
    prompt.length <
      longRequest.length + longContext.length + longContract.length + longDiff.length,
  );
  assert.ok(prompt.includes("【对话上下文】"));
  assert.ok(prompt.includes("【工作单元】"));
  // 截断从尾部裁掉，唯一标记不应出现在 prompt 里。
  assert.ok(!prompt.includes(contractMarker));
});

test("parsePrlVerdict 只解析最后一条非空行", () => {
  assert.deepEqual(parsePrlVerdict("结论：PASS"), { pass: true, unknown: false });
  assert.deepEqual(parsePrlVerdict("结论：通过"), { pass: true, unknown: false });
  assert.deepEqual(parsePrlVerdict("结论: pass"), { pass: true, unknown: false });
  assert.deepEqual(parsePrlVerdict("结论：CHANGES_REQUESTED"), {
    pass: false,
    unknown: false,
  });
  assert.deepEqual(parsePrlVerdict("结论：CHANGES"), { pass: false, unknown: false });
  assert.deepEqual(parsePrlVerdict("结论：需要修改"), { pass: false, unknown: false });
  assert.deepEqual(parsePrlVerdict("结论：需要改动"), { pass: false, unknown: false });
  assert.deepEqual(parsePrlVerdict("没有问题"), { pass: false, unknown: true });
  // 前后空白（包括结尾空行）不影响最后一条非空行的解析。
  assert.deepEqual(parsePrlVerdict("\n  结论：PASS  \n\n"), { pass: true, unknown: false });
  // 常见 Markdown 包裹符号会先剥掉再匹配。
  assert.deepEqual(parsePrlVerdict("**结论：PASS**"), { pass: true, unknown: false });
  assert.deepEqual(parsePrlVerdict("`结论：CHANGES_REQUESTED`"), {
    pass: false,
    unknown: false,
  });
  // 结论行后面跟闭合围栏/分隔线时，跳过尾行继续往前找结论。
  assert.deepEqual(parsePrlVerdict("结论：PASS\n```"), { pass: true, unknown: false });
  assert.deepEqual(parsePrlVerdict("结论：CHANGES_REQUESTED\n~~~"), {
    pass: false,
    unknown: false,
  });
  assert.deepEqual(parsePrlVerdict("结论：通过\n---\n"), { pass: true, unknown: false });
  assert.deepEqual(parsePrlVerdict("```\n结论：PASS\n```"), { pass: true, unknown: false });
  // 只看最后一行：正文/diff 里引用的结论不算数。
  assert.deepEqual(parsePrlVerdict("正文提到：结论：PASS\n结论：CHANGES_REQUESTED"), {
    pass: false,
    unknown: false,
  });
  assert.deepEqual(parsePrlVerdict("结论：CHANGES\n结论：PASS"), {
    pass: true,
    unknown: false,
  });
  assert.deepEqual(parsePrlVerdict("结论：PASS\n结论：CHANGES_REQUESTED"), {
    pass: false,
    unknown: false,
  });
  // 结论行后面还有其它文字时，最后一行不是结论，按 unknown 处理。
  assert.deepEqual(parsePrlVerdict("结论：PASS\n补充说明"), {
    pass: false,
    unknown: true,
  });
  assert.deepEqual(parsePrlVerdict("结论：PASS 但还有一句"), {
    pass: false,
    unknown: true,
  });
});

test("formatPrlDecomposition 格式化 JSON 数组并在无法解析时退回原文", () => {
  const json = JSON.stringify([
    {
      index: 1,
      title: "改造校验",
      goal: "目标内容",
      files: ["a.ts", "b.ts"],
      contract: "契约内容",
      acceptance: "验收内容",
      avoid: "不要动 c.ts",
    },
  ]);
  const fenced = formatPrlDecomposition("```json\n" + json + "\n```");
  assert.ok(fenced.includes("工作单元 1：改造校验"));
  assert.ok(fenced.includes("- 目标：目标内容"));
  assert.ok(fenced.includes("- 文件：a.ts、b.ts"));
  assert.ok(fenced.includes("- 契约：契约内容"));
  assert.ok(fenced.includes("- 验收：验收内容"));
  assert.ok(fenced.includes("- 避免：不要动 c.ts"));
  assert.ok(!fenced.includes("```"));

  const plain = formatPrlDecomposition(json);
  assert.ok(plain.includes("工作单元 1：改造校验"));

  const prose = "这是一段普通拆解说明，不是 JSON。";
  assert.equal(formatPrlDecomposition(prose), prose);

  const objectJson = '{"index":1,"title":"不是数组"}';
  assert.equal(formatPrlDecomposition(objectJson), objectJson);

  const partialFields = formatPrlDecomposition('[{"index":1},{"title":"缺 index"}]');
  assert.ok(partialFields.includes("工作单元 1：（未命名单元）"));
  assert.ok(partialFields.includes("工作单元 2：缺 index"));

  const invalidShape = '[{"index":1},"不是对象"]';
  assert.equal(formatPrlDecomposition(invalidShape), invalidShape);
});

test("runPrimaryConsult decompose 成功：走主模型、记录计划并返回 header", async () => {
  const decomposition = JSON.stringify([
    {
      index: 1,
      title: "改造校验",
      goal: "目标内容",
      files: ["a.ts"],
      contract: "契约内容",
      acceptance: "验收内容",
      avoid: "不要动 b.ts",
    },
  ]);
  const { deps, calls } = makeDeps({
    request: "  用户原始请求  ",
    consultText: decomposition,
    usage: PASS_USAGE,
  });

  const result = await runPrimaryConsult(
    { kind: "decompose", context: "代码探索简报" },
    deps,
  );

  assert.equal(result.isError, undefined);
  assert.equal(calls.consults.length, 1);
  assert.equal(calls.consults[0]!.kind, "decompose");
  assert.equal(calls.consults[0]!.systemPrompt, PRL_DECOMPOSE_SYSTEM_PROMPT);
  assert.equal(calls.consults[0]!.unitIndex, undefined);
  assert.equal(calls.consults[0]!.round, undefined);
  assert.ok(calls.consults[0]!.prompt.includes("用户原始请求"));
  assert.ok(calls.consults[0]!.prompt.includes("代码探索简报"));
  assert.equal(calls.diffCalls, 0);

  assert.equal(calls.plans.length, 1);
  assert.ok(calls.plans[0]!.text.includes("工作单元 1：改造校验"));
  assert.deepEqual(calls.plans[0]!.usage, PASS_USAGE);
  assert.equal(calls.reviews.length, 0);

  assert.equal(calls.notes.length, 1);
  assert.equal(calls.notes[0]!.text, decomposition);
  assert.equal(typeof calls.notes[0]!.startedAt, "number");

  assert.equal(result.text.startsWith(prlConsultHeader({ kind: "decompose", request: "" })), true);
  assert.ok(result.text.includes(decomposition));
  assert.ok(!result.text.includes("【判定】"));
});

test("runPrimaryConsult review_unit 成功：读取 diff、记录评审并附带判定", async () => {
  const reviewText = "- [建议] src/x.ts:12 补充注释\n结论：PASS";
  const { deps, calls } = makeDeps({
    request: "用户原始请求",
    diff: "diff --git a/src/x.ts b/src/x.ts\n+真实改动",
    consultText: reviewText,
    usage: PASS_USAGE,
  });

  const result = await runPrimaryConsult(
    {
      kind: "review_unit",
      unitIndex: 2,
      unitTitle: "修复校验",
      contract: "契约内容",
      files: ["src/x.ts", "src/x.test.ts"],
      round: 2,
      issues: "上一轮问题",
    },
    deps,
  );

  assert.equal(result.isError, undefined);
  assert.equal(calls.diffCalls, 1);
  // 单元文件清单要传给 diff 收集，只评审这些路径。
  assert.deepEqual(calls.diffFiles[0], ["src/x.ts", "src/x.test.ts"]);
  assert.equal(calls.consults.length, 1);
  assert.equal(calls.consults[0]!.kind, "review_unit");
  assert.equal(calls.consults[0]!.systemPrompt, PRL_REVIEW_SYSTEM_PROMPT);
  // 运行时用这些字段展示当前等待的单元和轮次。
  assert.equal(calls.consults[0]!.unitIndex, 2);
  assert.equal(calls.consults[0]!.unitTitle, "修复校验");
  assert.equal(calls.consults[0]!.round, 2);
  assert.ok(calls.consults[0]!.prompt.includes("真实改动"));
  assert.ok(calls.consults[0]!.prompt.includes("契约内容"));
  assert.ok(calls.consults[0]!.prompt.includes("【本单元文件】"));
  assert.ok(calls.consults[0]!.prompt.includes("src/x.test.ts"));
  assert.ok(calls.consults[0]!.prompt.includes("上一轮问题"));
  assert.ok(calls.consults[0]!.prompt.includes("第 2 轮"));

  assert.equal(calls.reviews.length, 1);
  assert.equal(calls.reviews[0]!.toolName, "单元 2 · 修复校验");
  assert.equal(calls.reviews[0]!.text, reviewText);
  assert.deepEqual(calls.reviews[0]!.unit, { index: 2, title: "修复校验" });
  assert.equal(calls.reviews[0]!.integration, undefined);
  assert.equal(calls.reviews[0]!.round, 2);
  assert.equal(calls.reviews[0]!.verdict, "pass");
  assert.deepEqual(calls.reviews[0]!.usage, PASS_USAGE);
  assert.equal(calls.plans.length, 0);

  assert.ok(result.text.includes("【主模型协作 · 单元评审 · 单元 2 · 修复校验 · 第 2 轮】"));
  assert.ok(result.text.includes("【判定】PASS"));
});

test("decompose 记住单元文件，review_unit 缺省 files 时按单元过滤 diff", async () => {
  const decomposition = JSON.stringify([
    { index: 1, title: "改造校验", files: ["src/a.ts"], contract: "契约 A" },
    { index: 2, title: "补充测试", files: ["src/a.test.ts"], contract: "契约 B" },
  ]);
  const { deps, calls } = makeDeps({ consultText: decomposition });

  await runPrimaryConsult({ kind: "decompose", context: "代码简报" }, deps);
  assert.deepEqual(calls.rememberedUnits[0], [
    { index: 1, title: "改造校验", files: ["src/a.ts"] },
    { index: 2, title: "补充测试", files: ["src/a.test.ts"] },
  ]);

  // 执行模型没传 files：服务端用拆解阶段记住的清单过滤 diff。
  await runPrimaryConsult(
    { kind: "review_unit", unitIndex: 2, unitTitle: "补充测试" },
    deps,
  );
  assert.deepEqual(calls.diffFiles[0], ["src/a.test.ts"]);
  assert.ok(calls.consults[1]!.prompt.includes("【本单元文件】"));
  assert.ok(calls.consults[1]!.prompt.includes("src/a.test.ts"));
});

test("review_unit 没有文件清单时提示主模型忽略其它并行单元的改动", async () => {
  const { deps, calls } = makeDeps();
  await runPrimaryConsult(
    { kind: "review_unit", unitIndex: 1, unitTitle: "单元一" },
    deps,
  );
  assert.equal(calls.diffFiles[0], undefined);
  assert.ok(calls.consults[0]!.prompt.includes("【评审范围】"));
  assert.ok(calls.consults[0]!.prompt.includes("并行单元"));
});

test("runPrimaryConsult：等待状态覆盖 diff 读取和主模型调用，decompose 也一样", async () => {
  const { deps, calls } = makeDeps();
  await runPrimaryConsult(
    { kind: "review_unit", unitIndex: 3, unitTitle: "单元三", round: 2 },
    deps,
  );
  assert.deepEqual(calls.order, ["beginWait", "diff", "consult", "endWait"]);
  assert.deepEqual(calls.waits[0], {
    kind: "review_unit",
    unitIndex: 3,
    unitTitle: "单元三",
    round: 2,
  });

  calls.order.length = 0;
  calls.waits.length = 0;
  await runPrimaryConsult({ kind: "decompose", context: "代码简报" }, deps);
  assert.deepEqual(calls.order, ["beginWait", "consult", "endWait"]);
  assert.equal(calls.waits[0]?.kind, "decompose");
  assert.equal(calls.waits[0]?.round, undefined);
});

test("runPrimaryConsult 拒绝超过 5 轮的复审", async () => {
  const { deps, calls } = makeDeps();
  const result = await runPrimaryConsult(
    { kind: "review_unit", unitIndex: 1, unitTitle: "单元一", round: 6 },
    deps,
  );
  assert.equal(result.isError, true);
  assert.match(result.text, /最多 5 轮/);
  assert.equal(calls.consults.length, 0);
  assert.equal(calls.diffCalls, 0);
});

test("runPrimaryConsult 修正判定与集成评审的命名", async () => {
  const { deps, calls } = makeDeps({
    consultText: "结论：CHANGES_REQUESTED",
  });
  const unit = await runPrimaryConsult(
    { kind: "review_unit", unitIndex: 1, unitTitle: "单元一" },
    deps,
  );
  assert.ok(unit.text.includes("【判定】CHANGES_REQUESTED"));
  assert.equal(calls.reviews[0]!.toolName, "单元 1 · 单元一");
  assert.deepEqual(calls.reviews[0]!.unit, { index: 1, title: "单元一" });
  assert.equal(calls.reviews[0]!.integration, undefined);
  // round 缺省为 1，结论写入记录。
  assert.equal(calls.reviews[0]!.round, 1);
  assert.equal(calls.reviews[0]!.verdict, "changes");
  assert.ok(calls.consults[0]!.prompt.includes("第 1 轮"));

  const integration = await runPrimaryConsult(
    { kind: "review_integration", context: "测试与构建通过" },
    deps,
  );
  assert.ok(integration.text.includes("【判定】CHANGES_REQUESTED"));
  assert.equal(calls.reviews[1]!.toolName, "集成 diff");
  assert.equal(calls.reviews[1]!.unit, undefined);
  assert.equal(calls.reviews[1]!.integration, true);
  assert.equal(calls.reviews[1]!.round, 1);
  assert.equal(calls.reviews[1]!.verdict, "changes");
  assert.ok(calls.consults[1]!.prompt.includes("【验证结果摘要】"));
  assert.ok(calls.consults[1]!.prompt.includes("测试与构建通过"));

  // 没有结论行时记为 unknown，返回给执行模型仍按 CHANGES_REQUESTED 处理。
  const unknownDeps = makeDeps({ consultText: "只给了建议，没有结论行" });
  const unknown = await runPrimaryConsult(
    { kind: "review_unit", unitIndex: 3, unitTitle: "单元三", round: 4 },
    unknownDeps.deps,
  );
  assert.ok(unknown.text.includes("【判定】UNKNOWN"));
  assert.equal(unknownDeps.calls.reviews[0]!.verdict, "unknown");
  assert.equal(unknownDeps.calls.reviews[0]!.round, 4);
});

test("runPrimaryConsult 在不可用或参数缺失时不调用主模型", async () => {
  {
    const { deps, calls } = makeDeps({
      overrides: { active: () => false },
    });
    const result = await runPrimaryConsult(
      { kind: "decompose", context: "简报" },
      deps,
    );
    assert.equal(result.isError, true);
    assert.ok(result.text.includes("只在 prl 工作流运行期间可用"));
    assert.equal(calls.consults.length, 0);
    assert.equal(calls.diffCalls, 0);
  }
  {
    const { deps, calls } = makeDeps();
    const result = await runPrimaryConsult(
      { kind: "decompose", context: "   " },
      deps,
    );
    assert.equal(result.isError, true);
    assert.ok(result.text.includes("代码探索简报"));
    assert.equal(calls.consults.length, 0);
  }
  {
    const { deps, calls } = makeDeps();
    const result = await runPrimaryConsult(
      { kind: "review_unit", unitIndex: 1 },
      deps,
    );
    assert.equal(result.isError, true);
    assert.ok(result.text.includes("unitTitle"));
    assert.equal(calls.consults.length, 0);
    assert.equal(calls.diffCalls, 0);
  }
  {
    const { deps, calls } = makeDeps();
    const result = await runPrimaryConsult(
      { kind: "review_unit", unitIndex: 0, unitTitle: "单元一" },
      deps,
    );
    assert.equal(result.isError, true);
    assert.ok(result.text.includes("unitIndex"));
    assert.equal(calls.consults.length, 0);
  }
});

test("runPrimaryConsult 在主模型报错时脱敏并记录失败", async () => {
  const secret = "secret-abc123";
  const { deps, calls } = makeDeps({
    overrides: {
      consult: async () => {
        throw new Error(`接口返回 401，密钥 ${secret} 无效`);
      },
    },
  });

  const result = await runPrimaryConsult(
    { kind: "review_integration", context: "验证摘要" },
    deps,
  );

  assert.equal(result.isError, true);
  assert.ok(result.text.startsWith("主模型评审失败："));
  assert.ok(result.text.includes("[redacted]"));
  assert.ok(!result.text.includes(secret));
  assert.equal(calls.failures.length, 1);
  assert.equal(calls.failures[0]!.kind, "review_integration");
  assert.equal(calls.failures[0]!.unit, undefined);
  assert.equal(calls.failures[0]!.round, 1);
  assert.ok(calls.failures[0]!.text.includes("[redacted]"));
  assert.ok(!calls.failures[0]!.text.includes(secret));
  assert.equal(calls.notes.length, 0);
  assert.equal(calls.reviews.length, 0);
});

test("runPrimaryConsult 单元评审失败时记录单元与轮次", async () => {
  const { deps, calls } = makeDeps({
    overrides: {
      consult: async () => {
        throw new Error("接口超时");
      },
    },
  });

  const result = await runPrimaryConsult(
    { kind: "review_unit", unitIndex: 3, unitTitle: "补充测试", round: 4 },
    deps,
  );

  assert.equal(result.isError, true);
  assert.equal(result.text, "主模型评审失败：接口超时");
  assert.equal(calls.failures.length, 1);
  assert.equal(calls.failures[0]!.kind, "review_unit");
  assert.deepEqual(calls.failures[0]!.unit, { index: 3, title: "补充测试" });
  assert.equal(calls.failures[0]!.round, 4);
});

test("runPrimaryConsult 中止时返回已停止且不记录失败", async () => {
  const controller = new AbortController();
  const { deps, calls } = makeDeps({
    overrides: {
      signal: controller.signal,
      consult: async () => {
        controller.abort();
        throw new Error("调用被 abort");
      },
    },
  });

  const result = await runPrimaryConsult(
    { kind: "review_integration", context: "验证摘要" },
    deps,
  );

  assert.equal(result.isError, true);
  assert.ok(result.text.includes("已停止"));
  assert.ok(!result.text.includes("主模型评审失败"));
  assert.equal(calls.failures.length, 0);
  assert.equal(calls.reviews.length, 0);
  assert.equal(calls.notes.length, 0);
});

test("runPrimaryConsult 中止后返回空文本也按已停止处理", async () => {
  const controller = new AbortController();
  const { deps, calls } = makeDeps({
    overrides: {
      signal: controller.signal,
      consult: async () => {
        controller.abort();
        return { text: "   " };
      },
    },
  });

  const result = await runPrimaryConsult(
    { kind: "decompose", context: "简报" },
    deps,
  );

  assert.equal(result.isError, true);
  assert.ok(result.text.includes("已停止"));
  assert.ok(!result.text.includes("主模型拆解失败"));
  assert.equal(calls.failures.length, 0);
  assert.equal(calls.plans.length, 0);
  assert.equal(calls.notes.length, 0);
});

test("runPrimaryConsult 全 0 usage 不写入记录", async () => {
  const zeroUsage: TokenUsage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
  };
  const { deps, calls } = makeDeps({
    consultText: "结论：PASS",
    usage: zeroUsage,
  });

  const result = await runPrimaryConsult(
    { kind: "review_unit", unitIndex: 1, unitTitle: "单元一" },
    deps,
  );

  assert.equal(result.isError, undefined);
  assert.equal(calls.reviews.length, 1);
  assert.equal(calls.reviews[0]!.usage, undefined);
  assert.ok(!("usage" in calls.reviews[0]!));

  const decomposition = await runPrimaryConsult(
    { kind: "decompose", context: "简报" },
    deps,
  );
  assert.equal(decomposition.isError, undefined);
  assert.equal(calls.plans.length, 1);
  assert.equal(calls.plans[0]!.usage, undefined);
  assert.ok(!("usage" in calls.plans[0]!));
});

test("runPrimaryConsult 依赖 active/request 抛错时返回脱敏 isError", async () => {
  const secret = "secret-dep999";

  {
    const { deps, calls } = makeDeps({
      overrides: {
        active: () => {
          throw new Error(`active 读取失败 ${secret}`);
        },
      },
    });
    const result = await runPrimaryConsult(
      { kind: "decompose", context: "简报" },
      deps,
    );
    assert.equal(result.isError, true);
    assert.ok(result.text.includes("[redacted]"));
    assert.ok(!result.text.includes(secret));
    assert.equal(calls.failures.length, 1);
    assert.ok(calls.failures[0]!.text.includes("[redacted]"));
    assert.equal(calls.consults.length, 0);
  }

  {
    const { deps, calls } = makeDeps({
      overrides: {
        request: () => {
          throw new Error(`request 读取失败 ${secret}`);
        },
      },
    });
    const result = await runPrimaryConsult(
      { kind: "decompose", context: "简报" },
      deps,
    );
    assert.equal(result.isError, true);
    assert.ok(result.text.includes("[redacted]"));
    assert.ok(!result.text.includes(secret));
    assert.equal(calls.consults.length, 0);
    assert.equal(calls.diffCalls, 0);
  }
});

test("runPrimaryConsult 把空文本也按失败处理", async () => {
  const { deps, calls } = makeDeps({ consultText: "   " });
  const result = await runPrimaryConsult(
    { kind: "decompose", context: "简报" },
    deps,
  );
  assert.equal(result.isError, true);
  assert.ok(result.text.startsWith("主模型拆解失败："));
  assert.equal(calls.notes.length, 0);
  assert.equal(calls.plans.length, 0);
  assert.equal(calls.failures.length, 1);
});

test("createPrimaryConsultServer 的 schema 含八个字段并拒绝空 unitTitle", () => {
  const { deps } = makeDeps();
  const registered = consultTool(createPrimaryConsultServer(deps));
  const shape = registered.inputSchema.shape;
  assert.ok(shape);
  assert.deepEqual(
    Object.keys(shape).sort(),
    ["context", "contract", "files", "issues", "kind", "round", "unitIndex", "unitTitle"].sort(),
  );
  assert.equal(shape.unitTitle!.safeParse("").success, false);
  assert.equal(shape.unitTitle!.safeParse("单元一").success, true);
  assert.equal(shape.unitTitle!.safeParse(undefined).success, true);
  assert.equal(shape.kind!.safeParse("decompose").success, true);
  assert.equal(shape.kind!.safeParse("unknown").success, false);
  assert.equal(shape.files!.safeParse(["src/a.ts"]).success, true);
  assert.equal(shape.files!.safeParse([""]).success, false);
  assert.equal(shape.round!.safeParse(5).success, true);
  assert.equal(shape.round!.safeParse(6).success, false);
});

test("createPrimaryConsultServer 的 handler 返回 MCP text content", async () => {
  const { deps, calls } = makeDeps({ consultText: "结论：PASS" });
  const registered = consultTool(createPrimaryConsultServer(deps));

  const result = await registered.handler(
    { kind: "review_unit", unitIndex: 1, unitTitle: "单元一" },
    {},
  );

  assert.equal(result.isError, undefined);
  assert.equal(result.content?.length, 1);
  assert.equal(result.content?.[0]?.type, "text");
  const text = result.content?.[0]?.text ?? "";
  assert.ok(text.includes("【主模型协作 · 单元评审 · 单元 1 · 单元一 · 第 1 轮】"));
  assert.ok(text.includes("【判定】PASS"));
  assert.equal(calls.reviews.length, 1);
});

test("createPrimaryConsultServer 的 handler 在 consult 抛错时脱敏并标 isError", async () => {
  const secret = "secret-handler42";
  const { deps } = makeDeps({
    overrides: {
      consult: async () => {
        throw new Error(`主模型接口失败：${secret}`);
      },
    },
  });
  const registered = consultTool(createPrimaryConsultServer(deps));

  const result = await registered.handler(
    { kind: "review_integration", context: "验证摘要" },
    {},
  );

  assert.equal(result.isError, true);
  const text = result.content?.[0]?.text ?? "";
  assert.ok(text.includes("[redacted]"));
  assert.ok(!text.includes(secret));
});

test("prlPrimaryCollabInstruction 覆盖 prl 协作步骤", () => {
  const text = prlPrimaryCollabInstruction({
    providerName: "Anthropic",
    model: "claude-opus-4",
  });
  assert.ok(text.startsWith("【prl 主模型协作】主模型：Anthropic / claude-opus-4"));
  assert.ok(text.includes(PRIMARY_CONSULT_TOOL_NAME));
  assert.ok(text.includes('kind="decompose"'));
  assert.ok(text.includes('kind="review_unit"'));
  assert.ok(text.includes('kind="review_integration"'));
  assert.ok(text.includes("[wf:prl:i/n:dev]"));
  assert.ok(text.includes("SendMessage"));
  assert.ok(text.includes("CHANGES_REQUESTED"));
  assert.ok(text.includes("退回 prl skill 原流程"));
  // 使用体验修订：并行评审、清单外文件、非 git 工作区的说明要进入指令。
  assert.ok(text.includes("并行调用"));
  assert.ok(text.includes("清单外"));
  assert.ok(text.includes("非 git 工作区"));
  // 清单外路径只给主模型参考，执行模型要自己核对。
  assert.ok(text.includes("git status --short"));
  assert.ok(text.includes("只给主模型参考"));
  // 集成评审退回后，affected 单元必须先复审通过，再重新验证和集成复审。
  assert.ok(text.includes("受影响单元"));
  assert.ok(text.includes("重新调用 consult_primary"));
  assert.ok(text.includes('kind="review_unit"，round+1'));
  assert.ok(text.includes("再重跑完整测试/类型检查/构建"));
  assert.ok(text.includes("最后对集成评审 round+1 复审"));
  assert.ok(text.includes("最终报告里要写明这个顺序"));
});

test("MCP 常量符合契约", () => {
  assert.equal(PRIMARY_CONSULT_SERVER_NAME, "qubius-primary");
  assert.equal(PRIMARY_CONSULT_TOOL_NAME, "consult_primary");
  assert.ok(PRIMARY_CONSULT_TIMEOUT_MS > 600_000);
});

test("PrimaryConsultArgs 与 runPrimaryConsult 的入参形状兼容", async () => {
  const args: PrimaryConsultArgs = {
    kind: "review_unit",
    unitIndex: 1,
    unitTitle: "单元一",
    round: 1,
  };
  const { deps } = makeDeps({ consultText: "结论：PASS" });
  const result = await runPrimaryConsult(args, deps);
  assert.equal(result.isError, undefined);
});
