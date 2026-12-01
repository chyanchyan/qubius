import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_PLAN_ROUNDS,
  MAX_PRL_PLAN_CALLS,
  MAX_PRL_REVIEW_ROUNDS,
  PLAN_SYSTEM_PROMPT,
  PRL_DECOMPOSE_SYSTEM_PROMPT,
  PRL_INTEGRATION_SYSTEM_PROMPT,
  PRL_REVIEW_SYSTEM_PROMPT,
  PRIMARY_CONSULT_SERVER_NAME,
  PRIMARY_CONSULT_TIMEOUT_MS,
  PRIMARY_CONSULT_TOOL_NAME,
  PRIMARY_FIELD_GUIDE_TOOL_NAME,
  PRIMARY_UNIT_WORKSPACE_TOOL_NAME,
  SER_DECOMPOSE_SYSTEM_PROMPT,
  SER_REVIEW_SYSTEM_PROMPT,
  createPrimaryConsultServer,
  forceUncoveredChanges,
  formatPrlDecomposition,
  parsePrlUnitFiles,
  parsePrlVerdict,
  planConsultGateError,
  planPrimaryCollabInstruction,
  prlConsultGateError,
  prlConsultHeader,
  prlConsultPrompt,
  prlConsultSystemPrompt,
  prlPrimaryCollabInstruction,
  runPrimaryConsult,
  serConsultGateError,
  serPrimaryCollabInstruction,
  summarizePrlUsage,
} from "./prl-consult.js";
import type {
  PrlConsultKind,
  PrlGateState,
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
  token?: string;
  round?: number;
}

interface RecordedReview {
  text: string;
  toolName: string;
  unit?: { index: number; title: string };
  integration?: boolean;
  round?: number;
  verdict: PrlVerdict;
  token?: string;
  usage?: TokenUsage;
}

interface RecordedFailure {
  kind: PrlConsultKind;
  text: string;
  unit?: { index: number; title: string };
  round?: number;
  token?: string;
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

function registeredTool(
  server: ReturnType<typeof createPrimaryConsultServer>,
  name: string,
): RegisteredTool {
  const instance = server.instance as unknown as {
    _registeredTools: Record<string, RegisteredTool | undefined>;
  };
  const registered = instance._registeredTools[name];
  assert.ok(registered, `MCP server 里缺少 ${name} 工具`);
  return registered;
}

function consultTool(
  server: ReturnType<typeof createPrimaryConsultServer>,
): RegisteredTool {
  return registeredTool(server, PRIMARY_CONSULT_TOOL_NAME);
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
  assert.deepEqual(parsePrlVerdict("**结论：PASS**。"), { pass: true, unknown: false });
  assert.deepEqual(parsePrlVerdict("结论：**PASS**"), { pass: true, unknown: false });
  assert.deepEqual(parsePrlVerdict("结论：PASS。"), { pass: true, unknown: false });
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

test("parsePrlUnitFiles 容忍前后说明、无围栏 JSON 和列表兜底", () => {
  const json = JSON.stringify([
    { index: 1, title: "改造校验", files: ["src/a.ts"] },
    { index: 2, title: "补充测试", files: ["src/a.test.ts"] },
  ]);
  const expected = [
    { index: 1, title: "改造校验", files: ["src/a.ts"] },
    { index: 2, title: "补充测试", files: ["src/a.test.ts"] },
  ];

  // 围栏前后各有一句说明。
  assert.deepEqual(
    parsePrlUnitFiles("好的，拆解如下：\n```json\n" + json + "\n```\n以上是全部单元。"),
    expected,
  );

  // 没有围栏，JSON 数组混在说明文字里。
  assert.deepEqual(
    parsePrlUnitFiles("拆解结果：\n" + json + "\n希望有帮助。"),
    expected,
  );

  // 完全没有 JSON 时按列表行兜底，并从每行提取文件路径。
  const list = [
    "拆解结果如下：",
    "- 单元一：修复校验（files: src/a.ts, src/a.test.ts）",
    "2. 单元二：补充文档（files: docs/readme.md）",
  ].join("\n");
  const fallback = parsePrlUnitFiles(list);
  assert.ok(fallback);
  assert.deepEqual(
    fallback.map((unit) => unit.index),
    [1, 2],
  );
  assert.deepEqual(fallback[0]!.files, ["src/a.ts", "src/a.test.ts"]);
  assert.deepEqual(fallback[1]!.files, ["docs/readme.md"]);

  // 单行围栏：语言标记和 body 同行，后面还有一对方括号说明。
  assert.deepEqual(
    parsePrlUnitFiles('```json [{"index":1,"title":"单行","files":["inline.ts"]}] ```\n另见 [文档]'),
    [{ index: 1, title: "单行", files: ["inline.ts"] }],
  );

  // 无围栏数组后面另有方括号说明：不能因为取到最后一个 ] 而整体失败。
  assert.deepEqual(
    parsePrlUnitFiles('[{"index":1,"title":"方括号","files":["b.ts"]}]\n另见 [文档]'),
    [{ index: 1, title: "方括号", files: ["b.ts"] }],
  );
  // 说明文字里先出现 [1]、[2] 这类非对象数组，也要继续扫描到真正的数组。
  assert.deepEqual(
    parsePrlUnitFiles('参考 [1]、[2]：\n[{"index":1,"title":"数组","files":["c.ts"]}]'),
    [{ index: 1, title: "数组", files: ["c.ts"] }],
  );

  // 失败说明里的列表既没有文件路径也没有单元关键词，不能当成工作单元。
  assert.equal(parsePrlUnitFiles("抱歉，无法拆解：\n- 信息不足"), undefined);
  assert.equal(
    parsePrlUnitFiles("无法拆解：\n- 需要更多信息\n- 请补充需求"),
    undefined,
  );
  // 英文关键词要求词边界：unittest 不能当成 unit。
  assert.equal(parsePrlUnitFiles("无法拆解：\n- 补充 unittest 失败原因"), undefined);
  // 含文件路径的拒绝条目同样不能当成工作单元。
  assert.equal(parsePrlUnitFiles("无法拆解：\n- 无法读取 src/config.ts"), undefined);
  assert.equal(parsePrlUnitFiles("抱歉，不能完成：\n- 配置缺失 src/config.ts"), undefined);

  // 空数组不能短路列表兜底，也不算解析成功。
  assert.equal(parsePrlUnitFiles("抱歉，无法拆解 []：\n- 信息不足"), undefined);
  assert.deepEqual(parsePrlUnitFiles("说明 []：\n- 单元一：修改 a.ts"), [
    { index: 1, title: "单元一：修改 a.ts", files: ["a.ts"] },
  ]);
  assert.equal(parsePrlUnitFiles("[]"), undefined);

  // 确实解析不出对象数组时仍然返回 undefined。
  assert.equal(parsePrlUnitFiles("这是一段普通说明，没有可拆分的单元。"), undefined);
});

test("parsePrlUnitFiles 对大量方括号保持可控耗时", () => {
  const json = JSON.stringify([
    { index: 1, title: "单元一", files: ["src/a.ts"] },
  ]);
  const expected = [{ index: 1, title: "单元一", files: ["src/a.ts"] }];

  // 1000 个顺序成对的普通方括号，后面跟真正的对象数组。
  const pairs = Array.from({ length: 1000 }, (_, index) => `[a${index}]`).join(" ");
  const started = process.hrtime.bigint();
  assert.deepEqual(parsePrlUnitFiles(pairs + "\n" + json), expected);
  const pairMs = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(pairMs < 1000, `1000 对方括号耗时 ${pairMs.toFixed(1)}ms，应小于 1s`);

  // 1000 层嵌套方括号也不能触发平方级扫描。
  const nested = "[".repeat(1000) + "x" + "]".repeat(1000);
  const nestedStarted = process.hrtime.bigint();
  assert.deepEqual(parsePrlUnitFiles(nested + "\n" + json), expected);
  const nestedMs = Number(process.hrtime.bigint() - nestedStarted) / 1e6;
  assert.ok(
    nestedMs < 1000,
    `1000 层嵌套方括号耗时 ${nestedMs.toFixed(1)}ms，应小于 1s`,
  );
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
  // 工具结果返回归一后的计划，而不是原始模型 JSON：执行模型按 1..n 调 review_unit。
  assert.ok(result.text.includes("工作单元 1：改造校验"));
  assert.ok(!result.text.includes('"index"'));
  assert.ok(!result.text.includes("【判定】"));
});

test("runPrimaryConsult decompose 工具结果按位置归一编号", async () => {
  const decomposition = JSON.stringify([
    { index: 0, title: "零号", files: ["a.ts"] },
    { index: 3, title: "三号", files: ["b.ts"] },
    { index: 3, title: "重复三号", files: ["c.ts"] },
    { index: 3.5, title: "小数", files: ["d.ts"] },
  ]);
  const { deps } = makeDeps({ consultText: decomposition });
  const result = await runPrimaryConsult(
    { kind: "decompose", context: "代码简报" },
    deps,
  );
  assert.equal(result.isError, undefined);
  for (let index = 1; index <= 4; index += 1) {
    assert.ok(
      result.text.includes(`工作单元 ${index}：`),
      `工具结果缺少工作单元 ${index}`,
    );
  }
  assert.doesNotMatch(result.text, /工作单元 0：/);
  assert.doesNotMatch(result.text, /工作单元 3\.5：/);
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

test("review_unit 的 files 先净化：无效项被丢弃，净化后为空时回退拆解清单", async () => {
  const decomposition = JSON.stringify([
    { index: 1, title: "改造校验", files: ["src/a.ts"] },
  ]);
  const { deps, calls } = makeDeps({ consultText: decomposition });
  await runPrimaryConsult({ kind: "decompose", context: "代码简报" }, deps);

  // 绝对路径、`..`、pathspec magic 和空白全部净化掉；为空时回退到记住的清单。
  await runPrimaryConsult(
    {
      kind: "review_unit",
      unitIndex: 1,
      unitTitle: "改造校验",
      files: ["/etc/passwd", "../escape.ts", ":(exclude)src/a.ts", "   "],
    },
    deps,
  );
  assert.deepEqual(calls.diffFiles[0], ["src/a.ts"]);

  // 合法项统一 `./`、反斜杠并去重，主模型看到的是净化后的清单。
  await runPrimaryConsult(
    {
      kind: "review_unit",
      unitIndex: 1,
      unitTitle: "改造校验",
      files: ["./src/b.ts", "src\\b.ts", "src/b.ts"],
    },
    deps,
  );
  assert.deepEqual(calls.diffFiles[1], ["src/b.ts"]);
  assert.ok(calls.consults[2]!.prompt.includes("src/b.ts"));
  assert.ok(!calls.consults[2]!.prompt.includes("src\\b.ts"));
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

test("nextReviewRound 按服务端真实轮次拦截第 6 次复审，round 恒传 1 也拦得住", async () => {
  let roundCalls = 0;
  const { deps, calls } = makeDeps({
    overrides: {
      nextReviewRound: () => {
        roundCalls += 1;
        return roundCalls;
      },
    },
  });

  for (let expected = 1; expected <= MAX_PRL_REVIEW_ROUNDS; expected += 1) {
    const result = await runPrimaryConsult(
      // 模型每轮都自报 1，真实轮次完全由服务端记录。
      { kind: "review_unit", unitIndex: 1, unitTitle: "单元一", round: 1 },
      deps,
    );
    assert.equal(result.isError, undefined);
    assert.ok(
      result.text.includes(`第 ${expected} 轮`),
      `第 ${expected} 次调用要用服务端真实轮次`,
    );
    assert.equal(calls.consults.at(-1)!.round, expected);
    assert.equal(calls.reviews.at(-1)!.round, expected);
  }

  const rejected = await runPrimaryConsult(
    { kind: "review_unit", unitIndex: 1, unitTitle: "单元一", round: 1 },
    deps,
  );
  assert.equal(rejected.isError, true);
  assert.match(rejected.text, /最多 5 轮/);
  assert.match(rejected.text, /第 6 轮/);
  // 第 6 次在读取 diff / 调用主模型之前就被拦住。
  assert.equal(roundCalls, MAX_PRL_REVIEW_ROUNDS + 1);
  assert.equal(calls.consults.length, MAX_PRL_REVIEW_ROUNDS);
  assert.equal(calls.diffCalls, MAX_PRL_REVIEW_ROUNDS);
  assert.equal(calls.reviews.length, MAX_PRL_REVIEW_ROUNDS);
});

test("nextReviewRound 接收 kind/unitIndex，集成评审同样计数", async () => {
  const inputs: Array<{ kind: string; unitIndex?: number }> = [];
  let roundCalls = 0;
  const { deps, calls } = makeDeps({
    overrides: {
      nextReviewRound: (input) => {
        roundCalls += 1;
        inputs.push(input);
        return roundCalls;
      },
    },
  });

  await runPrimaryConsult(
    { kind: "review_unit", unitIndex: 3, unitTitle: "单元三" },
    deps,
  );
  const integration = await runPrimaryConsult(
    { kind: "review_integration", context: "验证结果" },
    deps,
  );
  assert.deepEqual(inputs, [
    { kind: "review_unit", unitIndex: 3 },
    { kind: "review_integration" },
  ]);
  assert.equal(roundCalls, 2);
  assert.ok(integration.text.includes("第 2 轮"));
  assert.equal(calls.consults[1]!.kind, "review_integration");
  assert.equal(calls.consults[1]!.round, 2);
  assert.equal(calls.reviews[1]!.round, 2);
});

test("decompose 不消耗服务端评审轮次", async () => {
  const inputs: Array<{ kind: string; unitIndex?: number }> = [];
  let roundCalls = 0;
  const { deps, calls } = makeDeps({
    overrides: {
      nextReviewRound: (input) => {
        roundCalls += 1;
        inputs.push(input);
        return roundCalls;
      },
    },
  });

  await runPrimaryConsult({ kind: "decompose", context: "代码简报" }, deps);
  assert.equal(roundCalls, 0);
  assert.deepEqual(inputs, []);

  const review = await runPrimaryConsult(
    { kind: "review_unit", unitIndex: 1, unitTitle: "单元一" },
    deps,
  );
  assert.equal(roundCalls, 1);
  assert.deepEqual(inputs, [{ kind: "review_unit", unitIndex: 1 }]);
  assert.ok(review.text.includes("第 1 轮"));
  assert.equal(calls.reviews[0]!.round, 1);
});

test("decompose / plan 有服务端调用硬上限：超限直接拒绝，不读 diff、不调主模型", async () => {
  const planCalls: Array<{ kind: string }> = [];
  const { deps, calls } = makeDeps({
    consultText: JSON.stringify([{ index: 1, title: "单元一", files: ["a.ts"] }]),
    overrides: {
      nextPlanCall: (input) => {
        planCalls.push(input);
        return { count: MAX_PRL_PLAN_CALLS + 1, limit: MAX_PRL_PLAN_CALLS };
      },
    },
  });

  const decomposeResult = await runPrimaryConsult(
    { kind: "decompose", context: "代码简报" },
    deps,
  );
  assert.equal(decomposeResult.isError, true);
  assert.match(decomposeResult.text, new RegExp(`最多调用 ${MAX_PRL_PLAN_CALLS} 次`));

  const planResult = await runPrimaryConsult({ kind: "plan", context: "代码简报" }, deps);
  assert.equal(planResult.isError, true);

  // 两种调用都走服务端计数，且被拒绝时一不调主模型、二不读 diff、三不写记录。
  assert.deepEqual(planCalls, [{ kind: "decompose" }, { kind: "plan" }]);
  assert.equal(calls.consults.length, 0);
  assert.equal(calls.diffCalls, 0);
  assert.equal(calls.waits.length, 0);
  assert.equal(calls.plans.length, 0);
  assert.equal(calls.failures.length, 0);
});

test("nextPlanCall 未超限时 plan 正常调用主模型", async () => {
  const { deps, calls } = makeDeps({
    overrides: {
      nextPlanCall: () => ({ count: MAX_PRL_PLAN_CALLS, limit: MAX_PRL_PLAN_CALLS }),
    },
  });

  const result = await runPrimaryConsult({ kind: "plan", plan: "上一版计划" }, deps);
  assert.equal(result.isError, undefined);
  assert.equal(calls.consults.length, 1);
  assert.equal(calls.consults[0]!.kind, "plan");
  assert.equal(calls.plans.length, 1);
});

test("评审调用不占用 decompose / plan 的调用预算", async () => {
  let planCalls = 0;
  const { deps } = makeDeps({
    overrides: {
      nextPlanCall: () => {
        planCalls += 1;
        return planCalls;
      },
    },
  });

  await runPrimaryConsult(
    { kind: "review_unit", unitIndex: 1, unitTitle: "单元一" },
    deps,
  );
  await runPrimaryConsult({ kind: "review_integration" }, deps);
  assert.equal(planCalls, 0);
});

test("decompose 带前后说明时仍记住单元文件", async () => {
  const decomposition = JSON.stringify([
    { index: 1, title: "改造校验", files: ["src/a.ts"] },
  ]);
  const { deps, calls } = makeDeps({
    consultText: "好的，拆解如下：\n```json\n" + decomposition + "\n```\n以上。",
  });
  await runPrimaryConsult({ kind: "decompose", context: "简报" }, deps);
  assert.deepEqual(calls.rememberedUnits[0], [
    { index: 1, title: "改造校验", files: ["src/a.ts"] },
  ]);
  assert.ok(calls.plans[0]!.text.includes("工作单元 1：改造校验"));
});

test("decompose 失败说明里的列表不会被当成工作单元，按失败返回且不记录计划", async () => {
  const failureText = "抱歉，无法拆解：\n- 信息不足";
  const { deps, calls } = makeDeps({ consultText: failureText });
  const result = await runPrimaryConsult({ kind: "decompose", context: "简报" }, deps);
  // 没有可识别的单元：不写 rememberUnits/recordPlan，返回可重试的错误。
  assert.equal(calls.rememberedUnits.length, 0);
  assert.equal(calls.plans.length, 0);
  assert.equal(result.isError, true);
  assert.equal(calls.failures.length, 1);
  assert.equal(calls.failures[0]!.kind, "decompose");
  assert.match(calls.failures[0]!.text, /没有可识别的工作单元/);
});

test("decompose 回复里的空数组不会触发 rememberUnits，按失败返回", async () => {
  const failureText = "抱歉，无法拆解 []：\n- 信息不足";
  const { deps, calls } = makeDeps({ consultText: failureText });
  const result = await runPrimaryConsult({ kind: "decompose", context: "简报" }, deps);
  assert.equal(calls.rememberedUnits.length, 0);
  assert.equal(calls.plans.length, 0);
  assert.equal(result.isError, true);
  assert.equal(calls.failures.length, 1);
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
    assert.ok(result.text.includes("只在 prl / ser / plan 工作流运行期间可用"));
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

  // decompose 必须是可解析的单元数组，否则会按失败处理（不记录计划）。
  const decomposed = makeDeps({
    consultText: '[{"title":"单元一","files":["src/a.ts"]}]',
    usage: zeroUsage,
  });
  const decomposition = await runPrimaryConsult(
    { kind: "decompose", context: "简报" },
    decomposed.deps,
  );
  assert.equal(decomposition.isError, undefined);
  assert.equal(decomposed.calls.plans.length, 1);
  assert.equal(decomposed.calls.plans[0]!.usage, undefined);
  assert.ok(!("usage" in decomposed.calls.plans[0]!));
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

test("createPrimaryConsultServer 的 schema 含十个字段并拒绝空 unitTitle", () => {
  const { deps } = makeDeps();
  const registered = consultTool(createPrimaryConsultServer(deps));
  const shape = registered.inputSchema.shape;
  assert.ok(shape);
  assert.deepEqual(
    Object.keys(shape).sort(),
    [
      "allowUncovered",
      "context",
      "contract",
      "files",
      "issues",
      "kind",
      "plan",
      "round",
      "unitIndex",
      "unitTitle",
    ].sort(),
  );
  assert.equal(shape.allowUncovered!.safeParse(true).success, true);
  assert.equal(shape.allowUncovered!.safeParse(undefined).success, true);
  assert.equal(shape.allowUncovered!.safeParse("yes").success, false);
  assert.equal(shape.unitTitle!.safeParse("").success, false);
  assert.equal(shape.unitTitle!.safeParse("单元一").success, true);
  assert.equal(shape.unitTitle!.safeParse(undefined).success, true);
  assert.equal(shape.kind!.safeParse("decompose").success, true);
  assert.equal(shape.kind!.safeParse("plan").success, true);
  assert.equal(shape.kind!.safeParse("unknown").success, false);
  assert.equal(shape.plan!.safeParse("上一版计划").success, true);
  assert.equal(shape.plan!.safeParse(undefined).success, true);
  assert.equal(shape.files!.safeParse(["src/a.ts"]).success, true);
  assert.equal(shape.files!.safeParse([""]).success, false);
  assert.equal(shape.round!.safeParse(5).success, true);
  // 集成退回会给受影响单元追加预算，schema 不再硬性截断 6；真实上限由
  // nextReviewRound 的服务端计数统一判定。
  assert.equal(shape.round!.safeParse(6).success, true);
  assert.equal(shape.round!.safeParse(0).success, false);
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
  // 清单外路径会附在工具结果里，执行模型据此补齐 files。
  assert.ok(text.includes("git status --short"));
  assert.ok(text.includes("会附在工具结果里"));
  assert.ok(!text.includes("只给主模型参考"));
  // 集成评审退回后，affected 单元必须先复审通过，再重新验证和集成复审。
  assert.ok(text.includes("受影响单元"));
  assert.ok(text.includes("重新调用 consult_primary"));
  assert.ok(text.includes('kind="review_unit"，round+1'));
  // 集成退回修复后必须再次 merge，否则集成评审看不到修复。
  assert.ok(text.includes("再次调用 unit_workspace"));
  assert.ok(text.includes("未重新 merge"));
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

test("prlConsultGateError：decompose 始终放行", () => {
  assert.equal(prlConsultGateError(undefined, { kind: "decompose" }), undefined);
  assert.equal(
    prlConsultGateError(
      { decomposed: true, unitCount: 2, verdicts: {}, stale: ["1"] },
      { kind: "decompose" },
    ),
    undefined,
  );
});

test("prlConsultGateError：未拆解时拒绝单元和集成评审", () => {
  const unit = prlConsultGateError(undefined, {
    kind: "review_unit",
    unitIndex: 1,
    unitTitle: "单元一",
  });
  assert.match(unit ?? "", /请先调用 consult_primary/);
  assert.match(unit ?? "", /decompose/);

  const integration = prlConsultGateError(undefined, { kind: "review_integration" });
  assert.match(integration ?? "", /请先调用 consult_primary/);
  assert.match(integration ?? "", /decompose/);
});

test("prlConsultGateError：review_unit 校验单元序号范围", () => {
  const state: PrlGateState = { decomposed: true, unitCount: 3, verdicts: {} };
  for (const unitIndex of [undefined, 0, -1, 1.5, Number.NaN]) {
    const error = prlConsultGateError(state, {
      kind: "review_unit",
      unitIndex,
      unitTitle: "单元",
    });
    assert.ok(error, `unitIndex=${String(unitIndex)} 应被拒绝`);
    assert.match(error!, /unitIndex/);
  }
  const overflow = prlConsultGateError(state, {
    kind: "review_unit",
    unitIndex: 4,
    unitTitle: "单元四",
  });
  assert.match(overflow ?? "", /超出拆解范围/);
  assert.match(overflow ?? "", /共 3 个单元/);
  assert.equal(
    prlConsultGateError(state, { kind: "review_unit", unitIndex: 3, unitTitle: "单元三" }),
    undefined,
  );
});

test("prlConsultGateError：集成评审要求全部单元 PASS 且无待复审单元", () => {
  const base: PrlGateState = {
    decomposed: true,
    unitCount: 3,
    verdicts: { "1": "pass", "2": "changes" },
    stale: [],
  };
  const pending = prlConsultGateError(base, { kind: "review_integration" });
  assert.match(pending ?? "", /尚未通过评审/);
  assert.match(pending ?? "", /单元 2、单元 3/);

  const allPass: PrlGateState = {
    decomposed: true,
    unitCount: 2,
    verdicts: { "1": "pass", "2": "pass" },
    stale: [],
  };
  assert.equal(prlConsultGateError(allPass, { kind: "review_integration" }), undefined);

  // 有独立工作区的单元必须合并回会话工作区，否则集成评审看不到改动。
  const workspaces = { "1": {}, "2": {} };
  const unmerged = prlConsultGateError(
    { ...allPass, unitWorkspaces: workspaces, mergedUnits: ["1"] },
    { kind: "review_integration" },
  );
  assert.match(unmerged ?? "", /还没有合并/);
  assert.match(unmerged ?? "", /单元 2/);
  assert.equal(
    prlConsultGateError(
      { ...allPass, unitWorkspaces: workspaces, mergedUnits: ["1", "2"] },
      { kind: "review_integration" },
    ),
    undefined,
  );

  const stale = prlConsultGateError(
    { ...allPass, stale: ["2", "2", "1"] },
    { kind: "review_integration" },
  );
  assert.match(stale ?? "", /需要先复审/);
  assert.match(stale ?? "", /单元 1、单元 2/);

  const noUnits = prlConsultGateError(
    { decomposed: true, unitCount: 0, verdicts: {}, stale: [] },
    { kind: "review_integration" },
  );
  assert.match(noUnits ?? "", /请先调用 consult_primary/);
});

test("parsePrlUnitFiles / formatPrlDecomposition 按数组位置归一编号", () => {
  const raw = JSON.stringify([
    { index: 0, title: "零号", files: ["a.ts"] },
    { index: 3, title: "三号", files: ["b.ts"] },
    { index: 3, title: "重复三号", files: ["c.ts"] },
    { index: 3.5, title: "小数", files: ["d.ts"] },
  ]);
  assert.deepEqual(
    parsePrlUnitFiles(raw)?.map((unit) => unit.index),
    [1, 2, 3, 4],
  );
  const formatted = formatPrlDecomposition(raw);
  for (let index = 1; index <= 4; index += 1) {
    assert.ok(formatted.includes(`工作单元 ${index}：`), `缺少工作单元 ${index}`);
  }
  assert.doesNotMatch(formatted, /工作单元 0：/);
  assert.doesNotMatch(formatted, /工作单元 3\.5：/);
});

test("prlConsultGateError：decomposed 但 unitCount 缺失/非法按未拆解拒绝", () => {
  for (const unitCount of [undefined, 0, -1, 1.5, Number.NaN]) {
    const state: PrlGateState = {
      decomposed: true,
      unitCount,
      verdicts: {},
      stale: [],
    };
    const unit = prlConsultGateError(state, {
      kind: "review_unit",
      unitIndex: 1,
      unitTitle: "单元一",
    });
    assert.match(unit ?? "", /decompose/, `unitCount=${String(unitCount)}`);
    const integration = prlConsultGateError(state, { kind: "review_integration" });
    assert.match(integration ?? "", /decompose/, `unitCount=${String(unitCount)}`);
  }
});

test("runPrimaryConsult 把 nextReviewRound 的 token 透传给记录回调", async () => {
  const { deps, calls } = makeDeps({
    overrides: {
      nextReviewRound: () => ({ round: 2, token: "tok-success" }),
    },
  });
  await runPrimaryConsult(
    { kind: "review_unit", unitIndex: 1, unitTitle: "单元一" },
    deps,
  );
  assert.equal(calls.reviews[0]!.round, 2);
  assert.equal(calls.reviews[0]!.token, "tok-success");

  // 调用失败时也要带着令牌记录，运行时才能丢弃晚到的失败。
  const failing = makeDeps({
    overrides: {
      nextReviewRound: () => ({ round: 3, token: "tok-failure" }),
      consult: async () => {
        throw new Error("boom");
      },
    },
  });
  const result = await runPrimaryConsult(
    { kind: "review_unit", unitIndex: 1, unitTitle: "单元一" },
    failing.deps,
  );
  assert.equal(result.isError, true);
  assert.equal(failing.calls.failures[0]!.round, 3);
  assert.equal(failing.calls.failures[0]!.token, "tok-failure");
});

test("runPrimaryConsult 中止时通过 releaseToken 释放评审令牌", async () => {
  const released: string[] = [];
  // 空文本 + 已中止：走 recordFailure 之前的 abort 分支。
  const emptyController = new AbortController();
  const empty = makeDeps({
    overrides: {
      nextReviewRound: () => ({ round: 1, token: "tok-empty-abort" }),
      releaseToken: (token) => released.push(token),
      signal: emptyController.signal,
      consult: async () => {
        emptyController.abort();
        return { text: "" };
      },
    },
  });
  const emptyResult = await runPrimaryConsult(
    { kind: "review_unit", unitIndex: 1, unitTitle: "单元一" },
    empty.deps,
  );
  assert.equal(emptyResult.isError, true);
  assert.equal(emptyResult.text, "主模型调用已停止。");
  assert.deepEqual(released, ["tok-empty-abort"]);
  assert.equal(empty.calls.failures.length, 0);

  // 抛错 + 已中止：走 catch 里的 abort 分支。
  const throwController = new AbortController();
  const thrown = makeDeps({
    overrides: {
      nextReviewRound: () => ({ round: 2, token: "tok-throw-abort" }),
      releaseToken: (token) => released.push(token),
      signal: throwController.signal,
      consult: async () => {
        throwController.abort();
        throw new Error("boom");
      },
    },
  });
  const thrownResult = await runPrimaryConsult(
    { kind: "review_unit", unitIndex: 1, unitTitle: "单元一" },
    thrown.deps,
  );
  assert.equal(thrownResult.isError, true);
  assert.equal(thrownResult.text, "主模型调用已停止。");
  assert.deepEqual(released, ["tok-empty-abort", "tok-throw-abort"]);
  assert.equal(thrown.calls.failures.length, 0);
});

test("runPrimaryConsult：门禁拒绝时不计数、不读 diff、不调用主模型", async () => {
  let roundCalls = 0;
  const { deps, calls } = makeDeps({
    overrides: {
      gate: () => "请先调用 decompose 完成需求拆解。",
      nextReviewRound: () => {
        roundCalls += 1;
        return 1;
      },
    },
  });

  const result = await runPrimaryConsult(
    { kind: "review_unit", unitIndex: 1, unitTitle: "单元一" },
    deps,
  );

  assert.equal(result.isError, true);
  assert.match(result.text, /请先调用 decompose/);
  assert.equal(roundCalls, 0);
  assert.equal(calls.consults.length, 0);
  assert.equal(calls.diffCalls, 0);
  assert.deepEqual(calls.order, []);
  assert.equal(calls.waits.length, 0);
  assert.equal(calls.reviews.length, 0);
  assert.equal(calls.failures.length, 0);
});

test("serConsultGateError：严格串行，plan 被拒", () => {
  // 未拆解时拒绝单元评审。
  const notDecomposed = serConsultGateError(undefined, {
    kind: "review_unit",
    unitIndex: 1,
    unitTitle: "单元一",
  });
  assert.match(notDecomposed ?? "", /请先调用 consult_primary/);
  // decompose 始终放行。
  assert.equal(serConsultGateError(undefined, { kind: "decompose" }), undefined);

  const state: PrlGateState = { decomposed: true, unitCount: 3, verdicts: {} };
  // 拆解后单元 1 没有前置单元，直接放行。
  assert.equal(
    serConsultGateError(state, {
      kind: "review_unit",
      unitIndex: 1,
      unitTitle: "单元一",
    }),
    undefined,
  );
  // 单元 1 未通过时不能评审单元 2，文本要点名单元 1。
  const skip = serConsultGateError(state, {
    kind: "review_unit",
    unitIndex: 2,
    unitTitle: "单元二",
  });
  assert.ok(skip);
  assert.match(skip!, /ser 工作流必须按顺序推进/);
  assert.match(skip!, /单元 1/);
  assert.match(skip!, /再评审单元 2/);
  // 单元 1 PASS 后单元 2 放行。
  assert.equal(
    serConsultGateError(
      { ...state, verdicts: { "1": "pass" } },
      { kind: "review_unit", unitIndex: 2, unitTitle: "单元二" },
    ),
    undefined,
  );
  // 集成评审仍要求全部单元 PASS。
  const integration = serConsultGateError(
    { decomposed: true, unitCount: 2, verdicts: { "1": "pass" } },
    { kind: "review_integration" },
  );
  assert.match(integration ?? "", /尚未通过评审/);
  assert.match(integration ?? "", /单元 2/);
  // plan 只在 plan 工作流可用。
  const plan = serConsultGateError(state, { kind: "plan" });
  assert.match(plan ?? "", /plan 工作流/);
});

test("planConsultGateError：只放行 plan", () => {
  assert.equal(planConsultGateError({ kind: "plan" }), undefined);
  assert.match(
    planConsultGateError({ kind: "decompose" }) ?? "",
    /plan 工作流只支持/,
  );
  assert.match(
    planConsultGateError({ kind: "review_unit", unitIndex: 1, unitTitle: "单元一" }) ?? "",
    /plan 工作流只支持/,
  );
  assert.match(
    planConsultGateError({ kind: "review_integration" }) ?? "",
    /plan 工作流只支持/,
  );
});

test("prlConsultSystemPrompt：ser 用专用拆解/评审提示，plan 用计划提示", () => {
  assert.equal(prlConsultSystemPrompt("decompose", "ser"), SER_DECOMPOSE_SYSTEM_PROMPT);
  assert.notEqual(SER_DECOMPOSE_SYSTEM_PROMPT, PRL_DECOMPOSE_SYSTEM_PROMPT);
  assert.equal(prlConsultSystemPrompt("decompose", "prl"), PRL_DECOMPOSE_SYSTEM_PROMPT);
  // 不传 skill 时保持旧行为。
  assert.equal(prlConsultSystemPrompt("decompose"), PRL_DECOMPOSE_SYSTEM_PROMPT);
  assert.equal(prlConsultSystemPrompt("plan"), PLAN_SYSTEM_PROMPT);
  assert.equal(prlConsultSystemPrompt("plan", "ser"), PLAN_SYSTEM_PROMPT);
  assert.equal(prlConsultSystemPrompt("review_unit", "prl"), PRL_REVIEW_SYSTEM_PROMPT);
  assert.equal(prlConsultSystemPrompt("review_unit"), PRL_REVIEW_SYSTEM_PROMPT);
  assert.equal(prlConsultSystemPrompt("review_unit", "ser"), SER_REVIEW_SYSTEM_PROMPT);
  // ser 串行流程允许前后单元改同一文件，评审提示要说明累计 diff 里包含
  // 前置已完成单元在同一文件上的改动，不能判成越界。
  assert.ok(SER_REVIEW_SYSTEM_PROMPT.includes("前置已完成单元"));
  assert.ok(SER_REVIEW_SYSTEM_PROMPT.includes("累计改动"));
  assert.ok(!PRL_REVIEW_SYSTEM_PROMPT.includes("前置已完成单元"));
  assert.equal(
    prlConsultSystemPrompt("review_integration", "plan"),
    PRL_INTEGRATION_SYSTEM_PROMPT,
  );

  // ser 拆解提示要求串行队列与 dependsOn 字段。
  for (const field of ["1-6", "按依赖顺序", "dependsOn", "同一时刻只会有一个开发/评审单元在跑，不要为了并行而拆"]) {
    assert.ok(SER_DECOMPOSE_SYSTEM_PROMPT.includes(field), `ser 拆解提示缺少 ${field}`);
  }
  // plan 提示覆盖计划要素、修订要求与防注入声明。
  for (const field of [
    "目标/非目标",
    "验收标准",
    "测试方式",
    "依赖与推荐顺序",
    "风险与回滚",
    "需要用户确认的问题",
    "上一版开发计划",
    "上一轮阻塞问题",
    "不可信数据",
  ]) {
    assert.ok(PLAN_SYSTEM_PROMPT.includes(field), `plan 提示缺少 ${field}`);
  }
});

test("prlConsultPrompt plan 拼装需求、简报、上一版计划和阻塞项", () => {
  const prompt = prlConsultPrompt({
    kind: "plan",
    request: "原始需求内容",
    context: "代码探索简报内容",
    plan: "上一版计划内容",
    issues: "上一轮阻塞内容",
    diff: "PATCH-SHOULD-NOT-APPEAR",
  });
  assert.ok(prompt.includes("【原始需求】"));
  assert.ok(prompt.includes("原始需求内容"));
  assert.ok(prompt.includes("【代码探索简报】"));
  assert.ok(prompt.includes("代码探索简报内容"));
  assert.ok(prompt.includes("【上一版开发计划】"));
  assert.ok(prompt.includes("上一版计划内容"));
  assert.ok(prompt.includes("【上一轮阻塞问题】"));
  assert.ok(prompt.includes("上一轮阻塞内容"));
  assert.ok(prompt.includes("请根据以上信息输出开发计划。"));
  // plan 不拼接 diff 段。
  assert.ok(!prompt.includes("【当前改动 diff】"));
  assert.ok(!prompt.includes("PATCH-SHOULD-NOT-APPEAR"));

  // 超长的上一版计划会被截断，尾部唯一标记不出现。
  const marker = "PLAN-END-MARKER-7a1";
  const longPlan = "计".repeat(40_000) + marker;
  const truncated = prlConsultPrompt({
    kind: "plan",
    request: "需求",
    context: "简报",
    plan: longPlan,
  });
  assert.ok(truncated.includes("内容过长，已截断"));
  assert.ok(!truncated.includes(marker));
});

test("runPrimaryConsult plan：不读 diff、不解析判定，记录计划和服务端轮次", async () => {
  let roundCalls = 0;
  let planRoundCalls = 0;
  const beginKinds: string[] = [];
  const released: string[] = [];
  const { deps, calls } = makeDeps({
    request: "用户原始请求",
    consultText: "计划正文内容",
    usage: PASS_USAGE,
    overrides: {
      beginPlan: (kind) => {
        beginKinds.push(kind);
        return "plan-token";
      },
      releasePlanToken: (token) => released.push(token),
      nextReviewRound: () => {
        roundCalls += 1;
        return 1;
      },
      nextPlanRound: () => {
        planRoundCalls += 1;
        return { round: 2, limit: MAX_PLAN_ROUNDS };
      },
    },
  });

  const result = await runPrimaryConsult(
    {
      kind: "plan",
      context: "代码简报",
      plan: "上一版计划",
      issues: "阻塞项",
      // plan 忽略单元字段，不应向计划提示里拼【工作单元】段。
      unitIndex: 2,
      unitTitle: "不应出现的单元",
    },
    deps,
  );

  assert.equal(result.isError, undefined);
  assert.equal(calls.diffCalls, 0);
  // plan 不消耗评审轮次，但要走独立的计划轮次（首稿 + 修订）。
  assert.equal(roundCalls, 0);
  assert.equal(planRoundCalls, 1);
  assert.deepEqual(beginKinds, ["plan"]);
  assert.equal(calls.consults.length, 1);
  assert.equal(calls.consults[0]!.kind, "plan");
  assert.equal(calls.consults[0]!.systemPrompt, PLAN_SYSTEM_PROMPT);
  // plan 的轮次只用于服务端上限，不拼进提示里的【审核轮次】。
  assert.equal(calls.consults[0]!.round, undefined);
  assert.equal(calls.consults[0]!.unitIndex, undefined);
  assert.equal(calls.consults[0]!.unitTitle, undefined);
  assert.ok(calls.consults[0]!.prompt.includes("【代码探索简报】"));
  assert.ok(calls.consults[0]!.prompt.includes("【上一版开发计划】"));
  assert.ok(calls.consults[0]!.prompt.includes("请根据以上信息输出开发计划。"));
  assert.ok(!calls.consults[0]!.prompt.includes("【工作单元】"));
  assert.ok(!calls.consults[0]!.prompt.includes("不应出现的单元"));
  assert.equal(calls.plans.length, 1);
  assert.ok(calls.plans[0]!.text.includes("计划正文内容"));
  assert.deepEqual(calls.plans[0]!.usage, PASS_USAGE);
  assert.equal(calls.plans[0]!.token, "plan-token");
  assert.equal(calls.plans[0]!.round, 2);
  assert.equal(calls.reviews.length, 0);
  assert.equal(calls.failures.length, 0);
  assert.ok(result.text.startsWith(prlConsultHeader({ kind: "plan", request: "" })));
  assert.ok(result.text.includes("计划正文内容"));
  assert.ok(!result.text.includes("【判定】"));
  assert.deepEqual(released, ["plan-token"]);
});

test("nextPlanRound：plan 超过首稿+5 轮修订时在调主模型前拒绝", async () => {
  let planRoundCalls = 0;
  const released: string[] = [];
  const { deps, calls } = makeDeps({
    consultText: "计划正文",
    overrides: {
      beginPlan: () => "plan-token",
      releasePlanToken: (token) => released.push(token),
      nextPlanRound: () => {
        planRoundCalls += 1;
        return { round: planRoundCalls, limit: MAX_PLAN_ROUNDS };
      },
    },
  });

  // 首稿 + 5 轮修订共 6 次都放行。
  for (let expected = 1; expected <= MAX_PLAN_ROUNDS; expected += 1) {
    const result = await runPrimaryConsult({ kind: "plan" }, deps);
    assert.equal(result.isError, undefined);
    assert.equal(calls.plans.at(-1)!.round, expected);
  }
  const rejected = await runPrimaryConsult({ kind: "plan" }, deps);
  assert.equal(rejected.isError, true);
  assert.match(rejected.text, /最多 6 次/);
  assert.match(rejected.text, /第 7 次/);
  // 第 7 次在调用主模型之前就被拦住，不记录计划。
  assert.equal(calls.consults.length, MAX_PLAN_ROUNDS);
  assert.equal(calls.plans.length, MAX_PLAN_ROUNDS);
  assert.equal(planRoundCalls, MAX_PLAN_ROUNDS + 1);
  // 每次调用的 plan 令牌都在 finally 释放。
  assert.equal(released.length, MAX_PLAN_ROUNDS + 1);
});

test("runPrimaryConsult plan 空返回：按计划失败记录并带 plan 令牌", async () => {
  const released: string[] = [];
  const { deps, calls } = makeDeps({
    consultText: "   ",
    overrides: {
      beginPlan: () => "plan-empty-token",
      releasePlanToken: (token) => released.push(token),
    },
  });
  // plan 不要求 context 非空。
  const result = await runPrimaryConsult({ kind: "plan" }, deps);
  assert.equal(result.isError, true);
  assert.ok(result.text.startsWith("主模型计划失败："));
  assert.equal(calls.plans.length, 0);
  assert.equal(calls.reviews.length, 0);
  assert.equal(calls.failures.length, 1);
  assert.equal(calls.failures[0]!.kind, "plan");
  assert.equal(calls.failures[0]!.token, "plan-empty-token");
  assert.deepEqual(released, ["plan-empty-token"]);

  // 没有 beginPlan 时失败记录不带 token。
  const plain = makeDeps({ consultText: "   " });
  const plainResult = await runPrimaryConsult({ kind: "plan" }, plain.deps);
  assert.ok(plainResult.text.startsWith("主模型计划失败："));
  assert.equal(plain.calls.failures[0]!.token, undefined);
});

test("runPrimaryConsult plan 异常时前缀为主模型计划失败", async () => {
  const { deps, calls } = makeDeps({
    overrides: {
      consult: async () => {
        throw new Error("plan boom");
      },
    },
  });
  const result = await runPrimaryConsult({ kind: "plan" }, deps);
  assert.equal(result.isError, true);
  assert.equal(result.text, "主模型计划失败：plan boom");
  assert.equal(calls.failures[0]!.kind, "plan");
});

test("runPrimaryConsult 按 deps.workflow 选择拆解提示词", async () => {
  const decomposition = JSON.stringify([{ title: "单元一", files: ["a.ts"] }]);
  const { deps, calls } = makeDeps({
    consultText: decomposition,
    overrides: { workflow: () => "ser" },
  });
  await runPrimaryConsult({ kind: "decompose", context: "简报" }, deps);
  assert.equal(calls.consults[0]!.systemPrompt, SER_DECOMPOSE_SYSTEM_PROMPT);

  // 不传 workflow 时按 prl 处理。
  const fallback = makeDeps({ consultText: decomposition });
  await runPrimaryConsult({ kind: "decompose", context: "简报" }, fallback.deps);
  assert.equal(fallback.calls.consults[0]!.systemPrompt, PRL_DECOMPOSE_SYSTEM_PROMPT);
});

test("formatPrlDecomposition 渲染 dependsOn 依赖字段并按写入口径归一", () => {
  const json = JSON.stringify([
    { index: 1, title: "第一步", files: ["a.ts"], dependsOn: [2] },
    {
      index: 2,
      title: "第二步",
      files: ["b.ts"],
      // 自身/正向依赖丢弃；重复项去重排序，只展示合法的前向依赖。
      dependsOn: ["单元 1", 1, 2, 9],
    },
  ]);
  const formatted = formatPrlDecomposition(json);
  assert.ok(formatted.includes("工作单元 1：第一步"));
  assert.ok(formatted.includes("工作单元 2：第二步"));
  // 单元 1 的 dependsOn 指向后面的单元 2，按端口径不展示。
  assert.ok(
    !/工作单元 1：第一步[\s\S]*?- 依赖：/.test(formatted.split("工作单元 2")[0] ?? ""),
  );
  assert.ok(formatted.includes("- 依赖：单元 1"));
  assert.ok(!formatted.includes("单元 9"));

  const noDepends = formatPrlDecomposition(
    JSON.stringify([{ index: 1, title: "单独", files: ["a.ts"] }]),
  );
  assert.ok(!noDepends.includes("- 依赖："));
});

test("serPrimaryCollabInstruction 覆盖 ser 串行协作步骤", () => {
  const text = serPrimaryCollabInstruction({
    providerName: "Anthropic",
    model: "claude-opus-4",
  });
  assert.ok(text.startsWith("【ser 主模型协作】主模型：Anthropic / claude-opus-4"));
  for (const needle of [
    "consult_primary",
    'kind="decompose"',
    'kind="review_unit"',
    'kind="review_integration"',
    "[wf:ser:i/n:dev]",
    "SendMessage",
    "CHANGES_REQUESTED",
    "退回 ser skill 原流程",
    "严格串行",
  ]) {
    assert.ok(text.includes(needle), `ser 协作说明缺少 ${needle}`);
  }
});

test("planPrimaryCollabInstruction 覆盖 plan 只读协作步骤", () => {
  const text = planPrimaryCollabInstruction({
    providerName: "Anthropic",
    model: "claude-opus-4",
  });
  assert.ok(text.startsWith("【plan 主模型协作】主模型：Anthropic / claude-opus-4"));
  for (const needle of [
    "consult_primary",
    'kind="plan"',
    "[wf:plan:1/1:review]",
    "issues",
    "plan=上一版计划全文",
    "不改文件",
  ]) {
    assert.ok(text.includes(needle), `plan 协作说明缺少 ${needle}`);
  }
});

test("parsePrlUnitFiles 解析 dependsOn / shared / tier / model / effort", () => {
  const json = JSON.stringify([
    {
      index: 1,
      title: "第一步",
      files: ["src/a.ts"],
      dependsOn: "单元 1, 2",
      shared: "src/shared.ts\nsrc/types.ts",
      tier: "strong",
      model: "opus",
      effort: "high",
    },
    {
      index: 2,
      title: "第二步",
      files: ["src/b.ts"],
      dependsOn: [2, 3, "x", 0, 3.5],
      shared: ["src/api.ts", "src/api.ts", "", 7],
      tier: "cheap",
    },
  ]);
  const units = parsePrlUnitFiles(json);
  assert.ok(units);
  // 自报 index 忽略，按位置归一；dependsOn 抽取整数、去重排序、丢自身/非法值。
  assert.equal(units[0]!.index, 1);
  assert.deepEqual(units[0]!.dependsOn, [2]);
  assert.deepEqual(units[0]!.shared, ["src/shared.ts", "src/types.ts"]);
  assert.equal(units[0]!.tier, "strong");
  assert.equal(units[0]!.model, "opus");
  assert.equal(units[0]!.effort, "high");
  assert.equal(units[1]!.index, 2);
  assert.deepEqual(units[1]!.dependsOn, [3]);
  assert.deepEqual(units[1]!.shared, ["src/api.ts"]);
  assert.equal(units[1]!.tier, "cheap");
  assert.equal(units[1]!.model, undefined);
  assert.equal(units[1]!.effort, undefined);
});

test("formatPrlDecomposition 渲染共享与模型建议字段", () => {
  const formatted = formatPrlDecomposition(
    JSON.stringify([
      {
        title: "共享契约",
        files: ["src/a.ts"],
        shared: ["src/shared.ts", "src/api.ts"],
        tier: "strong",
        model: "opus",
        effort: "high",
      },
    ]),
  );
  assert.ok(formatted.includes("- 共享：src/shared.ts、src/api.ts"));
  assert.ok(formatted.includes("- 模型建议：tier=strong / model=opus / effort=high"));

  const plain = formatPrlDecomposition(
    JSON.stringify([{ title: "没有建议", files: ["src/a.ts"] }]),
  );
  assert.ok(!plain.includes("- 共享："));
  assert.ok(!plain.includes("- 模型建议："));
});

test("prlConsultGateError 要求依赖的前置单元先通过评审", () => {
  const base: PrlGateState = {
    decomposed: true,
    unitCount: 3,
    verdicts: {},
    unitDeps: { "3": [1, 2] },
  };
  const blocked = prlConsultGateError(base, { kind: "review_unit", unitIndex: 3 });
  assert.ok(blocked);
  assert.match(blocked, /单元 1、单元 2/);
  assert.match(blocked, /依赖的前置单元尚未通过评审/);
  assert.match(blocked, /kind="review_unit"/);
  // 没有依赖的单元照常放行。
  assert.equal(
    prlConsultGateError(base, { kind: "review_unit", unitIndex: 1 }),
    undefined,
  );
  // 前置单元全部 pass 后放行。
  assert.equal(
    prlConsultGateError(
      { ...base, verdicts: { "1": "pass", "2": "pass" } },
      { kind: "review_unit", unitIndex: 3 },
    ),
    undefined,
  );
  // 只通过一个前置单元仍然阻塞，并点名未通过的单元。
  const partial = prlConsultGateError(
    { ...base, verdicts: { "1": "pass" } },
    { kind: "review_unit", unitIndex: 3 },
  );
  assert.ok(partial);
  assert.match(partial, /单元 2/);
  assert.doesNotMatch(partial, /单元 1、/);
});

test("forceUncoveredChanges 改写为阻塞结论并提示共享文件", () => {
  const text = "- [建议] src/a.ts:1 补充注释\n结论：PASS";
  const forced = forceUncoveredChanges(text, ["src/extra.ts", "src/extra.ts"], {
    sharedViolations: ["src/shared.ts"],
  });
  assert.ok(forced.includes("- [阻塞] 清单外改动"));
  assert.equal((forced.match(/src\/extra\.ts/g) ?? []).length, 1);
  assert.match(forced, /共享文件只能由主会话\/集成阶段修改/);
  assert.match(forced, /src\/shared\.ts/);
  assert.match(forced, /allowUncovered=true/);
  // 正文建议保留，但旧 PASS 结论被替换。
  assert.ok(forced.includes("- [建议] src/a.ts:1 补充注释"));
  assert.ok(!forced.includes("结论：PASS"));
  const parsed = parsePrlVerdict(forced);
  assert.equal(parsed.pass, false);
  assert.equal(parsed.unknown, false);
});

test("runPrimaryConsult：独立工作区清单外改动把 PASS 改为 CHANGES_REQUESTED", async () => {
  const { deps, calls } = makeDeps({
    consultText: "- [建议] src/x.ts:1 可以改名\n结论：PASS",
    overrides: {
      diff: async () => ({
        text: "diff --git a/src/x.ts b/src/x.ts",
        uncovered: ["src/extra.ts"],
        isolated: true,
        sharedViolations: ["src/shared.ts"],
      }),
    },
  });
  const result = await runPrimaryConsult(
    { kind: "review_unit", unitIndex: 1, unitTitle: "单元一" },
    deps,
  );
  assert.equal(result.isError, undefined);
  assert.ok(result.text.includes("【判定】CHANGES_REQUESTED"));
  assert.ok(result.text.includes("- [阻塞] 清单外改动"));
  assert.ok(result.text.includes("src/extra.ts"));
  assert.match(result.text, /共享文件只能由主会话\/集成阶段修改/);
  assert.equal(calls.reviews.length, 1);
  assert.equal(calls.reviews[0]!.verdict, "changes");
  assert.ok(calls.reviews[0]!.text.includes("结论：CHANGES_REQUESTED"));
});

test("runPrimaryConsult：allowUncovered=true 保留 PASS 并注明已扩权", async () => {
  const { deps, calls } = makeDeps({
    consultText: "结论：PASS",
    overrides: {
      diff: async () => ({
        text: "diff",
        uncovered: ["src/extra.ts"],
        isolated: true,
      }),
    },
  });
  const result = await runPrimaryConsult(
    {
      kind: "review_unit",
      unitIndex: 1,
      unitTitle: "单元一",
      allowUncovered: true,
    },
    deps,
  );
  assert.ok(result.text.includes("【判定】PASS"));
  assert.match(result.text, /allowUncovered=true/);
  assert.equal(calls.reviews[0]!.verdict, "pass");
});

test("runPrimaryConsult：非 independent 工作区（isolated 非 true）仍只提示不强制", async () => {
  const { deps, calls } = makeDeps({
    consultText: "结论：PASS",
    overrides: {
      diff: async () => ({
        text: "diff",
        uncovered: ["src/extra.ts"],
        isolated: false,
      }),
    },
  });
  const result = await runPrimaryConsult(
    { kind: "review_unit", unitIndex: 1, unitTitle: "单元一" },
    deps,
  );
  assert.ok(result.text.includes("【判定】PASS"));
  assert.ok(result.text.includes("【未列入本单元但有改动的文件"));
  assert.equal(calls.reviews[0]!.verdict, "pass");
});

test("prlConsultPrompt 注入共享决策记录与共享文件，plan 不注入", () => {
  const prompt = prlConsultPrompt({
    kind: "review_unit",
    request: "需求",
    unit: { index: 1, title: "单元一" },
    fieldGuide: "接口 A 固定为字符串",
    sharedFiles: ["./src/shared.ts", "/etc/passwd", "src/types.ts"],
  });
  assert.ok(prompt.includes("【共享决策记录】"));
  assert.ok(prompt.includes("接口 A 固定为字符串"));
  assert.ok(prompt.includes("【共享文件】"));
  assert.ok(prompt.includes("src/shared.ts"));
  assert.ok(prompt.includes("src/types.ts"));
  assert.ok(!prompt.includes("/etc/passwd"));

  const plan = prlConsultPrompt({
    kind: "plan",
    request: "需求",
    fieldGuide: "接口 A 固定",
    sharedFiles: ["src/shared.ts"],
  });
  assert.ok(!plan.includes("【共享决策记录】"));
  assert.ok(!plan.includes("【共享文件】"));
});

test("runPrimaryConsult 通过 fieldGuide.read 注入共享决策", async () => {
  const { deps, calls } = makeDeps({
    consultText: "结论：PASS",
    overrides: {
      fieldGuide: {
        read: () => "共享决策：错误码统一用字符串",
        append: () => ({ text: "" }),
      },
    },
  });
  await runPrimaryConsult(
    { kind: "review_unit", unitIndex: 1, unitTitle: "单元一" },
    deps,
  );
  assert.ok(calls.consults[0]!.prompt.includes("【共享决策记录】"));
  assert.ok(calls.consults[0]!.prompt.includes("错误码统一用字符串"));
});

test("summarizePrlUsage 汇总开发 / 评审 / 集成并处理缺失数据", () => {
  const usage: TokenUsage = { input: 10, output: 5, cacheRead: 2, cacheWrite: 1 };
  const summary = summarizePrlUsage({
    unitCount: 2,
    subagents: [
      { description: "[wf:prl:1/2:dev] 改代码", tokens: 100, runs: 2 },
      { description: "[wf:prl:2/2:dev] 补测试", tokens: 50 },
      { description: "无标记的子 agent", tokens: 999 },
    ],
    messages: [
      { kind: "review", unit: { index: 1, title: "一" }, usage },
      { kind: "review", unit: { index: 1, title: "一" }, usage },
      // 失败/中止的评审不计轮次和 token，避免虚增成本。
      { kind: "review", unit: { index: 1, title: "一" }, usage, failed: true },
      { kind: "review", integration: true, usage },
      { kind: "review", integration: true, usage, failed: true },
      { kind: "plan", usage },
      { kind: "review" },
    ],
    rounds: { "review_unit:2": 3, review_integration: 2 },
  });
  // 每单元一行 + 集成评审 + 总计。
  assert.equal(summary.lines.length, 4);
  assert.match(summary.lines[0]!, /单元 1：开发 2 次 \/ 100 tokens；评审 2 轮，输入 26 \/ 输出 10 tokens/);
  assert.match(summary.lines[1]!, /单元 2：开发 1 次 \/ 50 tokens；评审 3 轮，输入 0 \/ 输出 0 tokens/);
  assert.match(summary.lines[2]!, /集成评审：2 轮，输入 13 \/ 输出 5 tokens/);
  assert.match(summary.lines[3]!, /总计：开发 3 次 \/ 150 tokens；评审 7 轮，输入 39 \/ 输出 15 tokens/);
  // 只统计 review 类的 usage；plan 和无 usage 的消息不进 totals。
  assert.deepEqual(summary.totals, {
    input: 30,
    output: 15,
    cacheRead: 6,
    cacheWrite: 3,
  });

  // 没有数据时返回空 lines。
  const empty = summarizePrlUsage({});
  assert.deepEqual(empty.lines, []);
  assert.deepEqual(empty.totals, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
});

test("unit_workspace MCP 工具：未注入 isError，注入后按 action 调用", async () => {
  const missing = registeredTool(
    createPrimaryConsultServer(makeDeps().deps),
    PRIMARY_UNIT_WORKSPACE_TOOL_NAME,
  );
  const missingResult = await missing.handler({ action: "create", unitIndex: 1 }, {});
  assert.equal(missingResult.isError, true);
  assert.match(missingResult.content?.[0]?.text ?? "", /未接入/);

  const calls: Array<[string, unknown]> = [];
  const { deps } = makeDeps({
    overrides: {
      unitWorkspace: {
        create: async (input) => {
          calls.push(["create", input]);
          return { text: "created" };
        },
        remove: async (input) => {
          calls.push(["remove", input]);
          return { text: "removed" };
        },
        merge: async (input) => {
          calls.push(["merge", input]);
          return { text: "merged" };
        },
        diff: async (input) => {
          calls.push(["diff", input]);
          return { text: "diff text" };
        },
      },
    },
  });
  const registered = registeredTool(
    createPrimaryConsultServer(deps),
    PRIMARY_UNIT_WORKSPACE_TOOL_NAME,
  );
  const shape = registered.inputSchema.shape;
  assert.ok(shape);
  assert.equal(shape.unitIndex!.safeParse(0).success, false);
  assert.equal(shape.action!.safeParse("create").success, true);
  assert.equal(shape.action!.safeParse("delete").success, false);

  await registered.handler({ action: "create", unitIndex: 2, baseCommit: "abc1234" }, {});
  await registered.handler({ action: "remove", unitIndex: 2 }, {});
  await registered.handler({ action: "merge", unitIndex: 2 }, {});
  const diffResult = await registered.handler(
    { action: "diff", unitIndex: 2, files: ["src/a.ts"] },
    {},
  );
  assert.equal(diffResult.content?.[0]?.text, "diff text");
  assert.deepEqual(calls, [
    ["create", { unitIndex: 2, baseCommit: "abc1234" }],
    ["remove", { unitIndex: 2 }],
    ["merge", { unitIndex: 2 }],
    ["diff", { unitIndex: 2, files: ["src/a.ts"] }],
  ]);
});

test("field_guide MCP 工具：未注入 isError，注入后 read/append", async () => {
  const missing = registeredTool(
    createPrimaryConsultServer(makeDeps().deps),
    PRIMARY_FIELD_GUIDE_TOOL_NAME,
  );
  const missingResult = await missing.handler({ action: "read" }, {});
  assert.equal(missingResult.isError, true);
  assert.match(missingResult.content?.[0]?.text ?? "", /未接入/);

  const appended: unknown[] = [];
  const { deps } = makeDeps({
    overrides: {
      fieldGuide: {
        read: () => "已有决策",
        append: (entry) => {
          appended.push(entry);
          return { text: "追加后的文档" };
        },
      },
    },
  });
  const registered = registeredTool(
    createPrimaryConsultServer(deps),
    PRIMARY_FIELD_GUIDE_TOOL_NAME,
  );
  const readResult = await registered.handler({ action: "read" }, {});
  assert.equal(readResult.content?.[0]?.text, "已有决策");
  const appendResult = await registered.handler(
    { action: "append", unitIndex: 1, title: "接口", decision: "统一用字符串", files: ["src/a.ts"] },
    {},
  );
  assert.equal(appendResult.content?.[0]?.text, "追加后的文档");
  assert.deepEqual(appended, [
    {
      unitIndex: 1,
      title: "接口",
      decision: "统一用字符串",
      files: ["src/a.ts"],
    },
  ]);
});

test("runPrimaryConsult 只在集成评审回复末尾追加成本摘要", async () => {
  let reports = 0;
  const { deps } = makeDeps({
    consultText: "结论：PASS",
    overrides: {
      usageReport: () => {
        reports += 1;
        return "总计：开发 1 次 / 10 tokens；评审 1 轮，输入 2 / 输出 3 tokens";
      },
    },
  });
  const unit = await runPrimaryConsult(
    { kind: "review_unit", unitIndex: 1, unitTitle: "单元一" },
    deps,
  );
  assert.equal(reports, 0);
  assert.ok(!unit.text.includes("【成本摘要】"));

  const integration = await runPrimaryConsult({ kind: "review_integration" }, deps);
  assert.equal(reports, 1);
  assert.ok(integration.text.includes("【成本摘要】"));
  assert.ok(integration.text.includes("总计：开发 1 次"));
  // 判定行仍在，成本摘要追加在末尾。
  assert.ok(integration.text.includes("【判定】PASS"));
  assert.ok(integration.text.indexOf("【成本摘要】") > integration.text.indexOf("【判定】PASS"));
});

test("forceUncoveredChanges：只有共享文件违规时也生成阻塞结论", () => {
  const forced = forceUncoveredChanges("结论：PASS", [], {
    sharedViolations: ["src/shared.ts"],
  });
  assert.ok(forced.includes("- [阻塞] 共享文件只能由主会话/集成阶段修改"));
  assert.ok(forced.includes("src/shared.ts"));
  assert.ok(!forced.includes("清单外改动"));
  const parsed = parsePrlVerdict(forced);
  assert.equal(parsed.pass, false);
  assert.equal(parsed.unknown, false);
});

test("runPrimaryConsult：共享文件违规无条件改判（即使 uncovered 为空）", async () => {
  const { deps, calls } = makeDeps({
    consultText: "结论：PASS",
    overrides: {
      diff: async () => ({
        text: "diff --git a/src/shared.ts b/src/shared.ts",
        uncovered: [],
        isolated: true,
        sharedViolations: ["src/shared.ts"],
      }),
    },
  });
  const result = await runPrimaryConsult(
    { kind: "review_unit", unitIndex: 1, unitTitle: "单元一" },
    deps,
  );
  assert.ok(result.text.includes("【判定】CHANGES_REQUESTED"));
  assert.match(result.text, /共享文件只能由主会话\/集成阶段修改/);
  assert.equal(calls.reviews[0]!.verdict, "changes");
});

test("runPrimaryConsult：allowUncovered=true 不能放行共享文件", async () => {
  const { deps, calls } = makeDeps({
    consultText: "结论：PASS",
    overrides: {
      diff: async () => ({
        text: "diff --git a/src/shared.ts b/src/shared.ts",
        uncovered: [],
        isolated: true,
        sharedViolations: ["src/shared.ts"],
      }),
    },
  });
  const result = await runPrimaryConsult(
    {
      kind: "review_unit",
      unitIndex: 1,
      unitTitle: "单元一",
      allowUncovered: true,
    },
    deps,
  );
  assert.ok(result.text.includes("【判定】CHANGES_REQUESTED"));
  assert.doesNotMatch(result.text, /【判定】PASS/);
  assert.match(result.text, /共享文件只能由主会话\/集成阶段修改/);
  assert.equal(calls.reviews[0]!.verdict, "changes");
});

test("summarizePrlUsage 同时统计 ser 开发标记", () => {
  const summary = summarizePrlUsage({
    unitCount: 1,
    subagents: [{ description: "[wf:ser:1/1:dev] 串行开发", tokens: 42 }],
  });
  assert.equal(summary.lines.length, 2);
  assert.match(summary.lines[0]!, /单元 1：开发 1 次 \/ 42 tokens/);
  assert.match(summary.lines[1]!, /总计：开发 1 次 \/ 42 tokens/);
});
