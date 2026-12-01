import { capMessageText } from "./status.js";
import type { RoleBinding, RoleKind, RoleTeam } from "./types.js";
import { normalizeReviewPaths } from "./worktree.js";

/**
 * prl-role 角色团队的纯逻辑：角色标签、各阶段提示词、审核裁定解析。
 *
 * 与 discussion.ts 的讨论流程不同，prl-role 的「执行者」拥有完整工具权限，
 * 会真正修改工作区；编排者、子审核和集成审核都只读。这里只放不依赖 SDK
 * 和文件系统的部分，方便单独测试。
 */

/** 最多拆几个工作单元；同时限制串行开发的长度。 */
export const MAX_ROLE_UNITS = 4;
/** 每个单元最多几轮「执行 → 审核」；达到上限仍有问题时标为需要关注。 */
export const MAX_ROLE_ROUNDS = 3;

/** 拼进编排提示词的对话上下文和探索简报上限，控制单次调用成本。 */
const CONTEXT_MAX = 24_000;
const BRIEF_MAX = 12_000;
/** 单个单元的契约/验收/避免项上限，避免模型把整份文档抄进字段。 */
const UNIT_FIELD_MAX = 8_000;
/** 单元标题、文件清单条数和单条路径长度上限，防止模型输出撑爆状态和 pathspec。 */
const UNIT_TITLE_MAX = 200;
const UNIT_FILE_COUNT_MAX = 50;
const UNIT_FILE_LENGTH_MAX = 400;

/**
 * 编排模型拆分出的结构化工作单元。旧格式只有标题（字符串），新格式额外
 * 带上文件清单、接口契约、验收标准和需要避免的改动，供开发和审核阶段使用。
 */
export interface RoleUnitSpec {
  title: string;
  /** 本单元负责的文件，规范成相对工作区根目录的路径；子审核只按它过滤 diff。 */
  files?: string[];
  /** 接口契约或关键行为约束。 */
  contract?: string;
  /** 验收标准；审核时逐条核对。 */
  acceptance?: string;
  /** 本单元不要碰的文件或不要引入的改动。 */
  avoid?: string;
}

/** 把模型给的文件清单规范成去重后的相对路径数组。 */
function normalizeUnitFiles(value: unknown): string[] | undefined {
  // 分隔符兼容逗号、分号、换行和空白：模型经常写成「src/a.ts src/b.ts」。
  const raw = typeof value === "string"
    ? value.split(/[,，;；\n]+|\s+/)
    : Array.isArray(value)
      ? value.filter((item): item is string => typeof item === "string")
      : [];
  const files = normalizeReviewPaths(raw)
    .filter((file) => file.length <= UNIT_FILE_LENGTH_MAX)
    .slice(0, UNIT_FILE_COUNT_MAX);
  return files.length > 0 ? files : undefined;
}

/** 单元标题只保留开头一段，避免长段落进入进度面板和提示词。 */
function normalizeUnitTitle(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const title = value.trim();
  return title ? title.slice(0, UNIT_TITLE_MAX) : undefined;
}

function unitTextField(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text ? capMessageText(text, UNIT_FIELD_MAX) : undefined;
}

/** 把一条 JSON/列表项规范成 RoleUnitSpec；对象缺少标题时丢弃。 */
function normalizeUnitEntry(value: unknown): RoleUnitSpec | undefined {
  if (typeof value === "string") {
    const title = normalizeUnitTitle(value);
    return title ? { title } : undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const title = normalizeUnitTitle(record.title);
  if (!title) return undefined;
  const files = normalizeUnitFiles(record.files);
  const contract = unitTextField(record.contract);
  const acceptance = unitTextField(record.acceptance);
  const avoid = unitTextField(record.avoid);
  return {
    title,
    ...(files ? { files } : {}),
    ...(contract ? { contract } : {}),
    ...(acceptance ? { acceptance } : {}),
    ...(avoid ? { avoid } : {}),
  };
}

/** 候选数组片段上限：不可信模型输出里最多尝试这么多个括号配对。 */
const MAX_UNIT_ARRAY_CANDIDATES = 50;

/**
 * 从文本里提取所有「以对象开头」的方括号数组片段。
 *
 * 单遍括号配对，跳过字符串字面量里的括号；不再用「第一个 `[` + 最后一个 `]`」，
 * 否则 JSON 后面的说明里再出现 `[src/x.ts]` 时会把合法拆解切片切坏。
 */
function bracketedUnitArrays(text: string): string[] {
  const spans: string[] = [];
  const stack: number[] = [];
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    // 只在括号候选内部跟踪字符串：正文里不成对的引号不能吞掉后面的数组。
    if (ch === '"' && stack.length > 0) {
      inString = true;
      continue;
    }
    if (ch === "[") {
      stack.push(index);
      continue;
    }
    if (ch !== "]") continue;
    const start = stack.pop();
    if (start === undefined) continue;
    let next = start + 1;
    while (next < text.length && /\s/.test(text[next]!)) next += 1;
    if (text[next] !== "{") continue;
    spans.push(text.slice(start, index + 1));
    if (spans.length >= MAX_UNIT_ARRAY_CANDIDATES) break;
  }
  return spans;
}

function normalizeUnitList(values: unknown): RoleUnitSpec[] {
  if (!Array.isArray(values)) return [];
  const units: RoleUnitSpec[] = [];
  for (const value of values) {
    const unit = normalizeUnitEntry(value);
    if (unit) units.push(unit);
    if (units.length >= MAX_ROLE_UNITS) break;
  }
  return units;
}

/** 列表项像工作单元：带单元/动作关键词或文件路径。 */
function looksLikeUnitItem(item: string): boolean {
  if (/[\\/]/.test(item)) return true;
  const pathLike = /[\w.-]+\.(?:[cm]?[jt]sx?|json|md|py|go|rs|java|kt|css|s[ac]ss|html|ya?ml|toml|sh|sql)\b/i;
  if (pathLike.test(item)) return true;
  return /单元|任务|模块|功能|接口|页面|组件|配置|校验|测试|文档|实现|新增|修改|修复|补充|重构|调整|删除|重命名|迁移|优化/.test(item);
}

/** 列表项只是拒绝/原因说明（信息不足、需求矛盾等），不能当作工作单元。 */
function looksLikeRejectionItem(item: string): boolean {
  return /^(?:信息不足|需求|请求|原因|说明|缺少|无法|不能|不明确|请补充|需要更多)/.test(item.trim());
}

/**
 * 从 JSON 解析失败后的列表兜底。拒绝说明（例如「无法拆分，原因如下：
 * 1. 信息不足 2. 请求矛盾」）整体丢弃；只接受多个列表项，或单个但明显是
 * 工作单元的项，避免把一段分析说明拆成假单元。
 */
function unitsFromList(text: string): RoleUnitSpec[] {
  if (/(?:无法|不能|没法|难以)(?:拆分|完成|确定|判断)|信息不足|需求(?:矛盾|冲突|不明确)|请求(?:矛盾|冲突|不明确)|原因如下|请补充|需要更多信息/.test(text)) {
    return [];
  }
  const items: string[] = [];
  for (const line of text.split("\n")) {
    const item = line.match(/^\s*(?:[-*]|\d+[.、)])\s+(.+)$/)?.[1]?.trim();
    if (item && !looksLikeRejectionItem(item)) items.push(item);
  }
  if (items.length === 0) return [];
  if (items.length === 1 && !looksLikeUnitItem(items[0]!)) return [];
  return normalizeUnitList(items);
}

/**
 * 解析编排模型的拆分结果。优先读 JSON：遍历全部 ```json 围栏（前面可能有
 * 示例代码块），再试全文和正文里的数组片段；元素可以是旧格式字符串或新格式
 * 对象。JSON 不合法时按 Markdown 列表兜底。对象必须有非空 title，files
 * 规范成相对路径，最多 MAX_ROLE_UNITS 个。
 */
export function parseRoleUnits(text: string): RoleUnitSpec[] {
  // 只读 json 或无语言标记的围栏；前面若插了其它语言的示例代码块，直接跳过。
  const fenced = [...text.matchAll(/```([^\n`]*)\r?\n([\s\S]*?)```/g)]
    .filter((match) => {
      const tag = match[1]!.trim().toLowerCase();
      return tag === "" || tag === "json";
    })
    .map((match) => match[2]!.trim())
    .filter(Boolean);
  const candidates = [...fenced, text.trim()];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const parsed = normalizeUnitList(JSON.parse(candidate));
      if (parsed.length > 0) return parsed;
    } catch {
      // 不是完整 JSON，继续尝试截取数组片段。
    }
    for (const span of bracketedUnitArrays(candidate)) {
      try {
        const parsed = normalizeUnitList(JSON.parse(span));
        if (parsed.length > 0) return parsed;
      } catch {
        // 片段不是合法 JSON，继续尝试下一个候选，最后退回列表解析。
      }
    }
  }
  return unitsFromList(text);
}

/** 在提示词里渲染一个单元的文件清单和附加约束。 */
function unitDetailLines(unit: {
  files?: string[];
  contract?: string;
  acceptance?: string;
  avoid?: string;
}): string[] {
  const lines: string[] = [];
  if (unit.files && unit.files.length > 0) {
    lines.push(`涉及文件（相对工作区根目录）：${unit.files.join("、")}`);
  }
  if (unit.contract) lines.push("接口契约：", unit.contract);
  if (unit.acceptance) lines.push("验收标准：", unit.acceptance);
  if (unit.avoid) lines.push("需要避免：", unit.avoid);
  return lines;
}

/** 角色短名，用于进度条和发言者标签。 */
export const ROLE_LABELS: Record<RoleKind, string> = {
  orchestrator: "编排",
  executor: "执行",
  "sub-reviewer": "子审核",
  "integration-reviewer": "集成审核",
};

/** 角色全名，用于设置页和配置弹窗。 */
export const ROLE_TITLES: Record<RoleKind, string> = {
  orchestrator: "编排模型",
  executor: "执行模型",
  "sub-reviewer": "子审核模型",
  "integration-reviewer": "集成审核模型",
};

/** 角色到 RoleTeam 字段的映射。 */
export const ROLE_TEAM_KEY: Record<RoleKind, keyof RoleTeam> = {
  orchestrator: "orchestrator",
  executor: "executor",
  "sub-reviewer": "subReviewer",
  "integration-reviewer": "integrationReviewer",
};

/** 角色团队里所有角色，按运行顺序排列。 */
export const ROLE_KINDS: RoleKind[] = [
  "orchestrator",
  "executor",
  "sub-reviewer",
  "integration-reviewer",
];

export function roleBindingFor(team: RoleTeam, kind: RoleKind): RoleBinding {
  return team[ROLE_TEAM_KEY[kind]];
}

/** 发言者显示名，例如「执行 · claude-sonnet-5-5」。 */
export function roleSpeaker(team: RoleTeam, kind: RoleKind): string {
  return `${ROLE_LABELS[kind]} · ${roleBindingFor(team, kind).model}`;
}

/** 各角色的 system prompt；执行者会追加在 SDK 的 claude_code 预设之后。 */
export function roleSystemPrompt(kind: RoleKind): string {
  if (kind === "orchestrator") {
    return [
      "你是 prl-role 团队里的编排者，只负责拆分工作，不写代码、不修改文件。",
      "你会收到用户请求、此前的对话上下文，以及执行模型只读探索得到的代码现状简报（探索失败时可能缺省）；只依据这些信息拆分，不要假设简报里没有的文件或接口。",
      "拆分要互不重叠，尽量让每个单元能独立完成和评审。",
    ].join("\n");
  }
  if (kind === "executor") {
    return [
      "你是 prl-role 团队里的执行者，只负责分配给你的那个工作单元。",
      "不要在其它单元负责的文件上做无关改动；完成后用一段话说明改了哪些文件、做了哪些验证。",
    ].join("\n");
  }
  if (kind === "sub-reviewer") {
    return [
      "你是 prl-role 团队里的子审核者，只审查分配给你的工作单元。",
      "检查正确性、边界条件、回归风险和验收标准；不修改代码。",
    ].join("\n");
  }
  return [
    "你是 prl-role 团队里的集成审核者，审查所有单元合并后的整体改动。",
    "重点看跨单元冲突、遗漏、重复改动和整体验收标准；不修改代码。",
  ].join("\n");
}

/**
 * 编排前的只读探索：编排模型看不到工作区和对话记录，先由执行模型跑一次
 * 只读探索，把真实代码现状和已有计划整理成简报，避免凭空拆分。
 */
export function roleExploreSystemPrompt(): string {
  return [
    "你是 prl-role 团队里的执行模型，现在先做只读探索，为编排模型准备代码现状简报。",
    "这一阶段不要修改任何文件，也不要运行会改变工作区的命令；只读取代码、文档和测试。",
  ].join("\n");
}

/** 探索阶段的输入：用户请求和此前的对话上下文（可能包含已确定的开发计划）。 */
export function roleExplorePrompt(input: { topic: string; context?: string }): string {
  const lines = [
    "用户请求：",
    input.topic.trim(),
  ];
  const context = input.context?.trim();
  if (context) {
    lines.push(
      "",
      "此前的对话上下文（可能省略了更早的部分）：",
      capMessageText(context, CONTEXT_MAX),
    );
  }
  lines.push(
    "",
    "请先只读探索工作区，输出一份「代码现状简报」，供编排模型拆分工作单元。",
    "简报要包含：",
    "- 仓库结构、技术栈，以及与本请求相关的关键文件和符号；",
    "- 已有测试、验证方式，以及 CLAUDE.md、README、docs 里的相关约束；",
    "- 如果对话上下文或文档里已经有明确的开发计划（计划文档、ADR、待办等），摘要出计划要点和涉及的路径；",
    "- 信息不足或工作区不是 git 仓库时如实说明，不要假设不存在的文件或接口。",
    "直接输出简报正文；不要修改文件，不要写代码，也不要自行拆分工作单元。",
  );
  return lines.join("\n");
}

/** 第一阶段：让编排模型结合对话上下文和探索简报，把请求拆成结构化 JSON 数组。 */
export function roleDecomposePrompt(input: {
  topic: string;
  context?: string;
  brief?: string;
}): string {
  const lines = [
    "用户请求：",
    input.topic.trim(),
  ];
  const context = input.context?.trim();
  if (context) {
    lines.push(
      "",
      "此前的对话上下文（可能省略了更早的部分）：",
      capMessageText(context, CONTEXT_MAX),
    );
  }
  const brief = input.brief?.trim();
  if (brief) {
    lines.push(
      "",
      "执行模型只读探索得到的代码现状简报：",
      capMessageText(brief, BRIEF_MAX),
    );
  }
  lines.push(
    "",
    "请把请求拆成互相独立、可以分别开发和评审的工作单元。",
    "只依据上面的请求、对话上下文和代码现状简报判断；不要假设不存在的文件或接口，简报没覆盖到的部分要在单元描述里写明需要先确认。",
    `单元数量 1-${MAX_ROLE_UNITS} 个；如果本身就是一个单一改动，只输出 1 个。`,
    "输出 JSON 数组，每个元素是一个对象，字段如下：",
    "- title（必填）：一句话说明这个单元要做什么；",
    "- files（可选）：本单元负责的文件，用相对工作区根目录的路径数组；尽量填准，子审核只按这个清单过滤 diff；",
    "- contract（可选）：接口契约或关键行为约束；",
    "- acceptance（可选）：验收标准，审核时逐条核对；",
    "- avoid（可选）：本单元不要碰的文件或不要引入的改动。",
    '例如 [{"title":"修改 a.ts 的校验","files":["src/a.ts"],"contract":"空值返回 400","acceptance":"新增空值用例通过","avoid":"不要改 b.ts"}]。',
    '兼容旧格式：只给标题时也可以输出字符串数组，例如 ["单元一"]。',
    "只输出 JSON，不要输出解释、编号或代码块标记。",
  );
  return lines.join("\n");
}

/** 把此前的对话上下文和探索简报追加到提示词里（两段都可能缺省）。 */
function appendBackground(
  lines: string[],
  input: { context?: string; brief?: string },
): void {
  const context = input.context?.trim();
  if (context) {
    lines.push(
      "",
      "此前的对话上下文（可能省略了更早的部分）：",
      capMessageText(context, CONTEXT_MAX),
    );
  }
  const brief = input.brief?.trim();
  if (brief) {
    lines.push(
      "",
      "执行模型只读探索得到的代码现状简报：",
      capMessageText(brief, BRIEF_MAX),
    );
  }
}

/** 执行阶段：按单元、轮次和上一轮审核意见开发。 */
export function roleDevelopPrompt(input: {
  topic: string;
  unit: RoleUnitSpec & { index: number };
  round: number;
  issues?: string;
  previousSummary?: string;
  context?: string;
  brief?: string;
}): string {
  const lines = [
    "用户请求（整体背景）：",
    input.topic.trim(),
  ];
  appendBackground(lines, input);
  lines.push("", `你负责的工作单元（第 ${input.unit.index} 个）：${input.unit.title}`);
  const details = unitDetailLines(input.unit);
  if (details.length > 0) lines.push(...details);
  if (input.round > 1) {
    lines.push(
      "",
      `这是第 ${input.round} 轮修复。上一轮审核提出了以下问题，请逐条处理：`,
      input.issues?.trim() || "（没有收到具体问题，请重新检查并改进实现）",
    );
  }
  if (input.previousSummary) {
    lines.push("", "上一轮你的自述：", input.previousSummary.trim());
  }
  lines.push(
    "",
    "要求：",
    "- 先读相关代码，再做最小必要的修改；不要动其它单元负责的内容。",
    input.unit.avoid?.trim()
      ? `- 尤其注意：${input.unit.avoid.trim()}`
      : "- 不要改本单元文件清单之外的文件；确有必要时在总结里说明原因。",
    "- 修改后尽可能运行相关测试或类型检查，确认没有引入回归。",
    "- 完成后用一段话总结：改了哪些文件、关键改动、验证结果。",
  );
  return lines.join("\n");
}

/** 子审核阶段：只读检查单元改动，输出固定裁定。 */
export function roleReviewPrompt(input: {
  topic: string;
  unit: RoleUnitSpec & { index: number };
  round: number;
  diff: string;
  issues?: string;
  /** 非 git 工作区或读不到 diff 时，执行者自述的改动，仅作参考。 */
  executorSummary?: string;
  context?: string;
  brief?: string;
  /** agy / cursor 等纯文本实现没有 Read/Grep/Glob，diff 已在 prompt 里，不承诺工具。 */
  textOnly?: boolean;
}): string {
  const lines = [
    "用户请求（整体背景）：",
    input.topic.trim(),
  ];
  appendBackground(lines, input);
  lines.push("", `当前工作单元（第 ${input.unit.index} 个）：${input.unit.title}`);
  const details = unitDetailLines(input.unit);
  if (details.length > 0) lines.push(...details);
  lines.push(`这是第 ${input.round} 轮审核。`);
  if (input.issues) {
    lines.push("", "上一轮提出的问题（请逐条核验是否已修复，以及是否引入回归）：", input.issues.trim());
  }
  lines.push(
    "",
    input.unit.files && input.unit.files.length > 0
      ? "当前工作单元的改动（已按本单元文件清单过滤）："
      : "当前工作区的改动（可能包含前面单元的结果）：",
    input.diff.trim() || "（没有读到改动）",
    "",
  );
  const summary = input.executorSummary?.trim();
  if (summary) {
    lines.push(
      "非 git 工作区或没有读到 diff，以下为执行者自述的改动说明，仅作参考，不得据此降低评审标准：",
      capMessageText(summary, 4_000),
      "",
    );
  }
  lines.push(input.textOnly
    ? "只审查这个单元相关的改动，不要扩大范围。"
    : "你可以使用 Read/Grep/Glob 查看周边代码。只审查这个单元相关的改动，不要扩大范围。");
  lines.push(
    "最后一行必须单独输出以下两种之一：",
    "结论：PASS",
    "结论：CHANGES",
    "输出 CHANGES 时，在上面用 `- [阻塞] 文件:行 问题、期望行为` 逐条列出必须修改的问题；不阻塞的建议用 `- [建议]`。",
  );
  return lines.join("\n");
}

/** 集成审核阶段：审查全部单元合并后的整体改动。 */
export function roleIntegrationPrompt(input: {
  topic: string;
  units: Array<{ index: number; title: string; phase: string; verdict?: string }>;
  diff: string;
  /** 第几轮集成审核（从 1 开始）；缺省不显示轮次。 */
  round?: number;
  /** 上一轮集成审核提出的问题原文；有值时要求逐条核验是否已修复。 */
  issues?: string;
  /**
   * 非 git 工作区或读不到 diff 时，各单元执行者自述的改动，仅作参考。
   * 与子审核的 executorSummary 同一口径：不得据此降低评审标准。
   */
  executorSummaries?: Array<{ index: number; title: string; summary: string }>;
  context?: string;
  brief?: string;
  /** agy / cursor 等纯文本实现没有 Read/Grep/Glob，diff 已在 prompt 里，不承诺工具。 */
  textOnly?: boolean;
}): string {
  const summary = input.units
    .map((unit) => `- 单元 ${unit.index}：${unit.title}（${unit.phase}${unit.verdict ? `，最近判定 ${unit.verdict}` : ""}）`)
    .join("\n");
  const lines = [
    "用户请求：",
    input.topic.trim(),
  ];
  appendBackground(lines, input);
  lines.push(
    "",
    "各工作单元的完成情况：",
    summary || "（没有单元）",
  );
  if (input.round !== undefined) {
    lines.push("", `这是第 ${input.round} 轮集成审核。`);
  }
  lines.push(
    "",
    "全部单元结束后的整体改动：",
    input.diff.trim() || "（没有读到改动）",
    "",
    "请做整体审核：检查跨单元冲突、遗漏、重复改动、整体验收标准和回归风险。",
  );
  const issues = input.issues?.trim();
  if (issues) {
    lines.push(
      "",
      "上一轮集成审核提出的问题（请逐条核验是否已修复）：",
      issues,
    );
  }
  const summaries = (input.executorSummaries ?? [])
    .map((item) => ({ ...item, summary: item.summary.trim() }))
    .filter((item) => item.summary);
  if (summaries.length > 0) {
    lines.push(
      "",
      "非 git 工作区或没有读到 diff，以下为各单元执行者自述的改动说明，仅作参考，不得据此降低评审标准：",
    );
    for (const item of summaries) {
      lines.push(
        `- 单元 ${item.index} · ${item.title}：${capMessageText(item.summary, 2_000)}`,
      );
    }
  }
  if (!input.textOnly) lines.push("你可以使用 Read/Grep/Glob 查看代码。");
  lines.push(
    "最后一行必须单独输出以下两种之一：",
    "结论：PASS",
    "结论：CHANGES",
    "输出 CHANGES 时，在上面用 `- [阻塞] 文件:行 问题、期望行为` 逐条列出必须修改的问题；不阻塞的建议用 `- [建议]`。",
  );
  return lines.join("\n");
}

const ISSUE_SUGGESTION_LINE = /^\s*[-*]\s*\[建议\]/;
const ISSUE_BLOCKING_LINE = /^\s*[-*]\s*\[阻塞\]/;
/** 行号后缀：`path:10`、`path:10:5`、`path:10-20`、`path#L10`、`path#L10-L20`。 */
const ISSUE_LINE_SUFFIX = /(?:#L?\d+(?:-L?\d+)?|(?::\d+)+(?:-\d+(?::\d+)*)?)$/;
/** 纯版本号（如 `1.2.3` / `v1.2.3`）不是文件路径，避免误判。 */
const ISSUE_VERSION_TOKEN = /^v?\d+(?:\.\d+)+$/i;

/**
 * 把一个审核意见 token 规范成相对路径。
 *
 * 去掉反引号、包裹标点、URL 和行号后缀（支持 `:line`、`:line:col`、
 * `:line-col`、`#L10`）；既不是带行号的路径、也不像文件路径（没有目录
 * 分隔符和扩展名）的 token 丢弃，避免把普通中文句子或版本号当成文件。
 */
function cleanIssuePathToken(raw: string): string[] {
  let token = raw.trim()
    .replace(/^[\s`"'（(【\[]+/, "")
    .replace(/[\s`"'）)】\],，。;；]+$/, "");
  if (!token) return [];
  // URL 不是工作区相对路径；整条丢弃。
  if (token.includes("://")) return [];
  const lineMarked = ISSUE_LINE_SUFFIX.test(token);
  if (lineMarked) token = token.replace(ISSUE_LINE_SUFFIX, "");
  if (!token || ISSUE_VERSION_TOKEN.test(token)) return [];
  if (!lineMarked && !token.includes("/") && !/\.[A-Za-z0-9]+$/.test(token)) return [];
  return normalizeReviewPaths([token]);
}

/**
 * 从一行阻塞审核意见里取路径：解析整行 token，也接受行内反引号包裹的路径。
 */
function issueLinePaths(line: string): string[] {
  const segments: string[] = [];
  for (const match of line.matchAll(/`([^`]+)`/g)) segments.push(match[1]!);
  segments.push(line.replace(ISSUE_BLOCKING_LINE, " "));
  const paths: string[] = [];
  for (const segment of segments) {
    for (const token of segment.split(/[\s，。；、"'（）()\[\]【】`]+/)) {
      paths.push(...cleanIssuePathToken(token));
    }
  }
  return paths;
}

/** 路径与单元文件精确匹配，或双向按目录前缀匹配。 */
function pathMatchesUnitFile(path: string, file: string): boolean {
  return path === file || path.startsWith(`${file}/`) || file.startsWith(`${path}/`);
}

/**
 * 根据集成审核意见定位需要回修的工作单元。
 *
 * 只处理 `- [阻塞] path:line ...` 行（行内反引号包裹的路径也算），`- [建议]`
 * 和其它正文行忽略。路径规范化后与单元的 `files` 精确匹配或按目录前缀匹配。
 * 没有阻塞行、某条阻塞行解析不出路径、或解析到路径但没有任何单元匹配时，
 * 返回全部单元（保守回退，避免漏修）。
 */
export function affectedRoleUnits(
  issues: string,
  units: Array<{ index: number; title: string; files?: string[] }>,
): number[] {
  const all = units.map((unit) => unit.index);
  if (all.length === 0) return [];
  const paths = new Set<string>();
  let sawBlocking = false;
  let blockingWithoutPath = false;
  for (const line of issues.split(/\r?\n/)) {
    if (ISSUE_SUGGESTION_LINE.test(line)) continue;
    if (!ISSUE_BLOCKING_LINE.test(line)) continue;
    sawBlocking = true;
    const linePaths = issueLinePaths(line);
    if (linePaths.length === 0) {
      // 某条阻塞行定位不到文件：不能只修其余能定位的单元，保守回退全部。
      blockingWithoutPath = true;
      continue;
    }
    for (const path of linePaths) paths.add(path);
  }
  if (!sawBlocking || blockingWithoutPath || paths.size === 0) return all;
  const pathList = [...paths];
  const affected: number[] = [];
  for (const unit of units) {
    const files = normalizeReviewPaths(unit.files);
    if (files.some((file) => pathList.some((path) => pathMatchesUnitFile(path, file)))) {
      affected.push(unit.index);
    }
  }
  // 解析到路径但没有任何单元匹配：同样保守回退到全部单元。
  return affected.length > 0 ? affected : all;
}

export interface RoleVerdict {
  pass: boolean;
  /** 没有找到裁定行：按未通过处理，宁可多修一轮。 */
  unknown: boolean;
  /** 审核原文（截断），修复轮交给执行者。 */
  issues: string;
}

/**
 * 解析审核回复最后一条有效行的裁定；没有找到裁定行时按未通过处理（宁可多修一轮）。
 *
 * 只锚定最后一行，避免把正文/diff 里引用的旧「结论：PASS」当成最终结论；
 * 跳过空行和只有代码围栏/分隔线的尾行，兼容模型在结论后补闭合围栏。
 * 与 prl-consult.ts 的 parsePrlVerdict 保持同样的末行锚定策略。
 */
export function parseRoleVerdict(text: string): RoleVerdict {
  const fenceOrRule = /^(?:`{3,}|~{3,}|-{3,}|\*{3,}|_{3,})$/;
  let lastLine = "";
  const lines = text.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const trimmed = lines[index]!.trim();
    if (!trimmed) continue;
    // 模型偶尔会用 **结论：PASS**。 这类 Markdown 包裹和句末标点；迭代剥离。
    const unwrapped = stripVerdictWrappers(trimmed);
    if (fenceOrRule.test(trimmed) || fenceOrRule.test(unwrapped)) continue;
    lastLine = unwrapped;
    break;
  }
  // 保留换行，修复轮的执行者才能逐条阅读 `- [阻塞] ...` 列表。
  const issues = capMessageText(text.trim(), 8_000);
  const match = /^结论\s*[：:]\s*[*_`\s]*(PASS|CHANGES_REQUESTED|CHANGES|通过|需要修改|需要改动)[*_`\s]*$/i.exec(
    lastLine,
  );
  if (!match) return { pass: false, unknown: true, issues };
  const value = match[1]!.toLowerCase();
  return { pass: value === "pass" || value === "通过", unknown: false, issues };
}

/** 去掉结论行的 Markdown 包裹与句末标点，反复到稳定。 */
function stripVerdictWrappers(line: string): string {
  let text = line.trim();
  for (;;) {
    const before = text;
    text = text
      .replace(/^[\s*_`~]+/, "")
      .replace(/[\s*_`~]+$/, "")
      .replace(/[。．.!！?？,，;；:：)）\]】」』"'”’]+$/, "");
    if (text === before) return text;
  }
}

/** 把 diffSummary 的结果拼成审核输入；没有改动时也明确说明。 */
export function formatRoleDiff(diff: { stat: string; patch: string }): string {
  if (!diff.patch.trim()) {
    return diff.stat.trim() || "（没有改动）";
  }
  return [diff.stat.trim(), diff.patch.trim()].filter(Boolean).join("\n\n");
}
