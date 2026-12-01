import assert from "node:assert/strict";
import test from "node:test";
import {
  affectedRoleUnits,
  MAX_ROLE_UNITS,
  parseRoleUnits,
  parseRoleVerdict,
  roleDecomposePrompt,
  roleDevelopPrompt,
  roleIntegrationPrompt,
  roleReviewPrompt,
} from "./prl-role.js";

/** 只比较裁定；issues 会保留原文换行，这里单独断言非空。 */
function verdict(text: string): { pass: boolean; unknown: boolean } {
  const parsed = parseRoleVerdict(text);
  assert.ok(parsed.issues.length > 0, "审核原文不能为空");
  return { pass: parsed.pass, unknown: parsed.unknown };
}

test("parseRoleVerdict 识别最后一行裁定，兼容 Markdown 包裹", () => {
  assert.deepEqual(verdict("结论：PASS"), { pass: true, unknown: false });
  assert.deepEqual(verdict("结论：通过"), { pass: true, unknown: false });
  assert.deepEqual(verdict("结论：CHANGES_REQUESTED"), { pass: false, unknown: false });
  assert.deepEqual(verdict("**结论：PASS**"), { pass: true, unknown: false });
  assert.deepEqual(verdict("**结论：PASS**。"), { pass: true, unknown: false });
  assert.deepEqual(verdict("结论：**PASS**"), { pass: true, unknown: false });
  assert.deepEqual(verdict("结论：PASS。"), { pass: true, unknown: false });
  // 结论行后补了闭合围栏/分隔线时，继续向前找有效行。
  assert.deepEqual(verdict("结论：PASS\n```"), { pass: true, unknown: false });
  assert.deepEqual(verdict("\n 结论：需要修改 \n\n"), { pass: false, unknown: false });
});

test("parseRoleVerdict 不把正文里引用的旧结论当成最终裁定", () => {
  // 上一轮结论写在正文里，最后一行的新结论才有效。
  const quoted = verdict([
    "上一轮审核记录：",
    "结论：PASS",
    "本轮发现新问题。",
    "结论：CHANGES",
  ].join("\n"));
  assert.deepEqual(quoted, { pass: false, unknown: false });

  // 最后一条有效行不是裁定（只是正文）时按未知处理，不能回退到更早的 PASS。
  assert.deepEqual(verdict("结论：PASS\n以上是上一轮的记录。"), {
    pass: false,
    unknown: true,
  });

  // 正文中行内引用也不匹配，避免误判。
  assert.deepEqual(verdict("审核员引用了「结论：PASS」但本轮没有给出裁定。"), {
    pass: false,
    unknown: true,
  });
});

test("parseRoleVerdict 保留多行审核意见，方便执行者逐条处理", () => {
  const parsed = parseRoleVerdict([
    "- [阻塞] a.ts:10 需要校验空值",
    "- [阻塞] b.ts:20 补上边界测试",
    "- [建议] 命名可以更清晰",
    "结论：CHANGES",
  ].join("\n"));
  assert.equal(parsed.pass, false);
  assert.equal(parsed.unknown, false);
  // 列表逐行保留，不再压成一行。
  assert.match(parsed.issues, /^- \[阻塞\] a\.ts:10/m);
  assert.match(parsed.issues, /^\- \[阻塞\] b\.ts:20/m);
  assert.match(parsed.issues, /^- \[建议\]/m);
  assert.equal(parsed.issues.split("\n").length, 4);
});

test("parseRoleUnits 解析结构化对象数组，规范文件路径并保留附加字段", () => {
  const text = [
    "```json",
    JSON.stringify([
      {
        title: "修改 a.ts 的校验",
        files: ["./src/a.ts", "src\\b.ts", "src/a.ts", "/etc/passwd", "../secret.ts"],
        contract: "空值返回 400",
        acceptance: "新增空值用例通过",
        avoid: "不要改 b.ts",
      },
    ]),
    "```",
  ].join("\n");
  assert.deepEqual(parseRoleUnits(text), [{
    title: "修改 a.ts 的校验",
    files: ["src/a.ts", "src/b.ts"],
    contract: "空值返回 400",
    acceptance: "新增空值用例通过",
    avoid: "不要改 b.ts",
  }]);
});

test("parseRoleUnits 兼容旧字符串数组和正文里的 JSON 片段", () => {
  assert.deepEqual(parseRoleUnits('["单元一","单元二"]'), [
    { title: "单元一" },
    { title: "单元二" },
  ]);
  assert.deepEqual(
    parseRoleUnits('拆分结果如下：\n[{"title":"只改 a.ts","files":"src/a.ts,src/c.ts"}]\n请确认。'),
    [{ title: "只改 a.ts", files: ["src/a.ts", "src/c.ts"] }],
  );
});

test("parseRoleUnits 不把 JSON 后面说明里的方括号当成数组结尾", () => {
  assert.deepEqual(
    parseRoleUnits('[{"title":"只改 a.ts","files":["src/a.ts"]}]\n涉及 [src/x.ts] 的调用方。'),
    [{ title: "只改 a.ts", files: ["src/a.ts"] }],
  );
  // 字符串字面量里的方括号不能打乱配对。
  assert.deepEqual(
    parseRoleUnits('说明：\n[{"title":"处理 [特殊] 路径"}]\n尾部 [x]'),
    [{ title: "处理 [特殊] 路径" }],
  );
});

test("parseRoleUnits JSON 不合法时按 Markdown 列表兜底", () => {
  const list = [
    "可以拆成三个单元：",
    "- 单元一",
    "1. 单元二",
    "2) 单元三",
  ].join("\n");
  assert.deepEqual(parseRoleUnits(list), [
    { title: "单元一" },
    { title: "单元二" },
    { title: "单元三" },
  ]);
});

test("parseRoleUnits 丢弃没有标题的对象，并限制单元数量", () => {
  const many = Array.from({ length: MAX_ROLE_UNITS + 2 }, (_, index) => `单元${index + 1}`);
  assert.equal(parseRoleUnits(JSON.stringify(many)).length, MAX_ROLE_UNITS);
  assert.deepEqual(
    parseRoleUnits('[{"files":["a.ts"]},{"title":"  "},{"title":"保留"}]'),
    [{ title: "保留" }],
  );
  assert.deepEqual(parseRoleUnits("没有可用的拆分结果"), []);
});

test("roleDecomposePrompt 要求结构化 JSON，并容忍旧的字符串数组", () => {
  const prompt = roleDecomposePrompt({ topic: "实现功能" });
  assert.match(prompt, /"title"/);
  assert.match(prompt, /"files"/);
  assert.match(prompt, /"contract"/);
  assert.match(prompt, /"acceptance"/);
  assert.match(prompt, /"avoid"/);
  assert.match(prompt, /字符串数组/);
});

test("开发和审核提示词带上对话上下文、探索简报和单元字段", () => {
  const unit = {
    index: 2,
    title: "修改校验",
    files: ["src/a.ts"],
    contract: "空值返回 400",
    acceptance: "空值用例通过",
    avoid: "不要动 src/b.ts",
  };
  const develop = roleDevelopPrompt({
    topic: "整体请求",
    unit,
    round: 2,
    issues: "- [阻塞] a.ts:10 缺少空值判断",
    context: "此前的讨论：先改校验",
    brief: "代码简报：a.ts 是校验入口",
  });
  assert.match(develop, /此前的讨论：先改校验/);
  assert.match(develop, /代码简报：a\.ts 是校验入口/);
  assert.match(develop, /src\/a\.ts/);
  assert.match(develop, /空值返回 400/);
  assert.match(develop, /空值用例通过/);
  assert.match(develop, /不要动 src\/b\.ts/);
  assert.match(develop, /a\.ts:10/);

  const review = roleReviewPrompt({
    topic: "整体请求",
    unit,
    round: 1,
    diff: "diff 内容",
    issues: "- [阻塞] a.ts:10 缺少空值判断",
    executorSummary: "执行者自述：改了 a.ts",
    context: "此前的讨论：先改校验",
    brief: "代码简报：a.ts 是校验入口",
    textOnly: true,
  });
  assert.match(review, /此前的讨论：先改校验/);
  assert.match(review, /代码简报：a\.ts 是校验入口/);
  assert.match(review, /已按本单元文件清单过滤/);
  assert.match(review, /空值返回 400/);
  assert.match(review, /执行者自述：改了 a\.ts/);
  assert.match(review, /不得据此降低评审标准/);
});

test("集成审核提示词也带上对话上下文和探索简报", () => {
  const prompt = roleIntegrationPrompt({
    topic: "整体请求",
    units: [{ index: 1, title: "单元一", phase: "passed", verdict: "pass" }],
    diff: "整体 diff",
    context: "此前的讨论",
    brief: "代码简报",
  });
  assert.match(prompt, /此前的讨论/);
  assert.match(prompt, /代码简报/);
  assert.match(prompt, /整体 diff/);
});

test("集成审核提示词显示轮次和上一轮问题，裁定指令仍在最后", () => {
  const prompt = roleIntegrationPrompt({
    topic: "整体请求",
    units: [{ index: 1, title: "单元一", phase: "passed", verdict: "pass" }],
    diff: "整体 diff",
    round: 2,
    issues: "- [阻塞] src/a.ts:1 还要改",
  });
  assert.match(prompt, /这是第 2 轮集成审核/);
  assert.match(prompt, /上一轮集成审核提出的问题（请逐条核验是否已修复）/);
  assert.match(prompt, /src\/a\.ts:1/);
  // 问题块在裁定指令之前，末行仍是结论说明。
  const issuesAt = prompt.indexOf("上一轮集成审核提出的问题");
  const conclusionAt = prompt.indexOf("最后一行必须单独输出");
  assert.ok(issuesAt >= 0 && issuesAt < conclusionAt);
  assert.match(prompt, /结论：PASS/);
  assert.match(prompt, /结论：CHANGES/);
});

test("集成审核提示词在非 git 工作区带上各单元执行者自述", () => {
  const prompt = roleIntegrationPrompt({
    topic: "整体请求",
    units: [{ index: 1, title: "单元一", phase: "passed", verdict: "pass" }],
    diff: "（没有改动）",
    executorSummaries: [
      { index: 1, title: "单元一", summary: "改了 src/a.ts，测试通过" },
    ],
    textOnly: true,
  });
  assert.match(prompt, /执行者自述的改动说明/);
  assert.match(prompt, /单元 1 · 单元一：改了 src\/a\.ts，测试通过/);
  assert.match(prompt, /不得据此降低评审标准/);
});

test("affectedRoleUnits 按阻塞意见的文件路径定位受影响单元", () => {
  const units = [
    { index: 1, title: "单元一", files: ["src/a.ts"] },
    { index: 2, title: "单元二", files: ["src/components"] },
    { index: 3, title: "单元三", files: ["src/b.ts"] },
  ];
  // 精确匹配
  assert.deepEqual(
    affectedRoleUnits("- [阻塞] src/a.ts:10 缺少校验\n结论：CHANGES", units),
    [1],
  );
  // 目录前缀匹配
  assert.deepEqual(
    affectedRoleUnits("- [阻塞] src/components/Button.tsx:3 边界问题\n结论：CHANGES", units),
    [2],
  );
  // 多单元
  assert.deepEqual(
    affectedRoleUnits([
      "- [阻塞] src/a.ts:1 问题一",
      "- [阻塞] src/b.ts:2 问题二",
      "结论：CHANGES",
    ].join("\n"), units),
    [1, 3],
  );
  // 行内反引号包裹的路径（只在阻塞行内识别）
  assert.deepEqual(
    affectedRoleUnits("- [阻塞] 问题在 `src/b.ts` 的校验。\n结论：CHANGES", units),
    [3],
  );
  // 建议项不触发回修，只保留阻塞项
  assert.deepEqual(
    affectedRoleUnits([
      "- [阻塞] src/a.ts:1 必须修",
      "- [建议] src/b.ts:2 可以更好",
      "结论：CHANGES",
    ].join("\n"), units),
    [1],
  );
  // 路径解析到了但没有单元匹配：保守回退全部
  assert.deepEqual(
    affectedRoleUnits("- [阻塞] other/x.ts:1 问题\n结论：CHANGES", units),
    [1, 2, 3],
  );
  // 完全没有路径：保守回退全部
  assert.deepEqual(
    affectedRoleUnits("- [阻塞] 还有问题\n结论：CHANGES", units),
    [1, 2, 3],
  );
  // 只有建议项也算没有可定位路径，回退全部
  assert.deepEqual(
    affectedRoleUnits("- [建议] src/a.ts:1 可以更好\n结论：CHANGES", units),
    [1, 2, 3],
  );
});

test("affectedRoleUnits 兼容多级行号和 GitHub 行号后缀", () => {
  const units = [
    { index: 1, title: "单元一", files: ["src/a.ts"] },
    { index: 2, title: "单元二", files: ["src/b.ts"] },
  ];
  // path:line:col
  assert.deepEqual(
    affectedRoleUnits("- [阻塞] src/a.ts:10:5 列级问题\n结论：CHANGES", units),
    [1],
  );
  // path#L10 / path#L10-L20
  assert.deepEqual(
    affectedRoleUnits("- [阻塞] src/b.ts#L10 缺少判断\n结论：CHANGES", units),
    [2],
  );
  assert.deepEqual(
    affectedRoleUnits("- [阻塞] src/a.ts#L10-L20 区间问题\n结论：CHANGES", units),
    [1],
  );
  // 多个阻塞行中，一条带 :line:col 也能正确命中对应单元，不影响另一条。
  assert.deepEqual(
    affectedRoleUnits([
      "- [阻塞] src/a.ts:10:5 列级问题",
      "- [阻塞] src/b.ts:3 行级问题",
      "结论：CHANGES",
    ].join("\n"), units),
    [1, 2],
  );
});

test("affectedRoleUnits 不把 URL、版本号和正文反引号当成单元路径", () => {
  const units = [
    { index: 1, title: "单元一", files: ["src/a.ts"] },
    { index: 2, title: "单元二", files: ["src/b.ts"] },
  ];
  // 版本号不是路径：解析不到可用路径，保守回退全部，而不是误选某个单元。
  assert.deepEqual(
    affectedRoleUnits("- [阻塞] 升级到 1.2.3 后仍有问题\n结论：CHANGES", units),
    [1, 2],
  );
  // URL 不是工作区相对路径。
  assert.deepEqual(
    affectedRoleUnits("- [阻塞] 参考 https://example.com/x.ts:1 仍不对\n结论：CHANGES", units),
    [1, 2],
  );
  // 正文里的反引号（非阻塞行）不参与定位。
  assert.deepEqual(
    affectedRoleUnits("问题在 `src/a.ts` 里。\n结论：CHANGES", units),
    [1, 2],
  );
  // 某条阻塞行解析不出路径时，即使其它阻塞行能定位，也保守回退全部。
  assert.deepEqual(
    affectedRoleUnits([
      "- [阻塞] src/a.ts:1 明确问题",
      "- [阻塞] 还有一处说不清",
      "结论：CHANGES",
    ].join("\n"), units),
    [1, 2],
  );
});

test("parseRoleUnits 遍历全部围栏，跳过前面的示例代码块", () => {
  const text = [
    "先看一个示例：",
    "```ts",
    'const example = ["示例一", "示例二"];',
    "```",
    "```json",
    '{"note":"这不是单元数组"}',
    "```",
    "实际拆分：",
    "```json",
    JSON.stringify([{ title: "真正的单元", files: ["src/a.ts"] }]),
    "```",
  ].join("\n");
  assert.deepEqual(parseRoleUnits(text), [{ title: "真正的单元", files: ["src/a.ts"] }]);
});

test("parseRoleUnits 列表兜底过滤拒绝说明，只接受像单元的列表", () => {
  // 整体是拒绝说明：不能拆成「信息不足」「请求矛盾」两个假单元。
  assert.deepEqual(
    parseRoleUnits("无法拆分，原因如下：\n1. 信息不足\n2. 请求矛盾"),
    [],
  );
  // 只有一个列表项且不像工作单元时丢弃。
  assert.deepEqual(parseRoleUnits("- 先看看情况"), []);
  // 单个列表项带单元关键词或文件路径时保留。
  assert.deepEqual(parseRoleUnits("- 修改 src/a.ts 的校验"), [{ title: "修改 src/a.ts 的校验" }]);
  // 多个列表项按单元接受。
  assert.deepEqual(parseRoleUnits("- 甲\n- 乙"), [{ title: "甲" }, { title: "乙" }]);
});

test("parseRoleUnits 支持空白/分号分隔的文件清单，并限制标题与文件规模", () => {
  assert.deepEqual(
    parseRoleUnits(JSON.stringify([{
      title: "x",
      files: "src/a.ts src/b.ts;src/c.ts；src/d.ts",
    }])),
    [{ title: "x", files: ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"] }],
  );

  const longTitle = "长".repeat(300);
  const manyFiles = Array.from({ length: 60 }, (_, index) => `src/f${index}.ts`);
  const [unit] = parseRoleUnits(JSON.stringify([{
    title: longTitle,
    files: [...manyFiles, `${"a".repeat(500)}.ts`],
  }]));
  assert.equal(unit?.title.length, 200);
  assert.equal(unit?.files?.length, 50);
  // 超长路径被丢弃，合法路径保留。
  assert.ok(unit?.files?.every((file) => file.length <= 400));
  assert.equal(unit?.files?.[0], "src/f0.ts");
});
