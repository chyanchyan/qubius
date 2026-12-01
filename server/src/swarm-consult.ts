import {
  createSdkMcpServer,
  tool,
  type McpSdkServerConfigWithInstance,
} from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { capMessageText } from "./status.js";
import {
  affectedSwarmUnits,
  canIntegrationReview,
  canUnitMerge,
  canUnitReview,
  DEFAULT_SWARM_MAX_UNITS,
  DEFAULT_SWARM_UNITS,
  MAX_SWARM_REVIEW_ROUNDS,
  nextMergeUnit,
  parseSwarmUnits,
  parseSwarmVerdict,
  SWARM_DECOMPOSE_SYSTEM_PROMPT,
  SWARM_INTEGRATION_SYSTEM_PROMPT,
  SWARM_REVIEW_SYSTEM_PROMPT,
  swarmUnitLimit,
  type SwarmUnitSpec,
} from "./swarm-role.js";
import { injectFieldGuide } from "./field-guide.js";
import type { SwarmWorkflowState, TokenUsage } from "./types.js";
import type { UnitWorkspace } from "./unit-workspace.js";
import { normalizeReviewPaths } from "./worktree.js";

/**
 * swarm 工作流的编排工具：执行模型通过 in-process MCP server 完成拆解、建立
 * 单元 worktree、单元评审、依赖顺序合并、集成评审和结束报告。
 *
 * 与 prl-consult 一样，这里只放不依赖运行时的纯编排逻辑和工具定义；会话状态、
 * 真实 git diff、主模型调用和记录写入都由运行时通过 SwarmConsultDeps 注入，
 * 方便单测直接调用 runSwarmTool。
 *
 * 所有门禁都是「先拒绝、后读 diff / 调模型」：未拆解、越界、依赖未通过、
 * 合并顺序不对等调用不会消耗评审轮次，也不会产生主模型费用。
 */

/** in-process MCP server 的名字。 */
export const SWARM_CONSULT_SERVER_NAME = "qubius-swarm";
/** 必须大于 planner 的 600s，避免 MCP 先超时。 */
export const SWARM_CONSULT_TIMEOUT_MS = 630_000;
/** 同一轮工作流内调用主模型做拆解的服务端硬上限。 */
export const MAX_SWARM_PLAN_CALLS = 10;
/** 集成评审最多 5 轮；单元评审用 swarm-role 的 MAX_SWARM_REVIEW_ROUNDS。 */
export const MAX_SWARM_INTEGRATION_ROUNDS = 5;

/** 拼进主模型 prompt 的各段预算。 */
const REQUEST_MAX = 4_000;
const CONTEXT_MAX = 12_000;
const ISSUES_MAX = 8_000;
const DIFF_MAX = 90_000;
const FILES_TEXT_MAX = 2_000;

export type SwarmConsultKind = "decompose" | "review_unit" | "review_integration";
export type SwarmVerdict = "pass" | "changes" | "unknown";

/** 等待状态：只用已有的 PlannerStage 取值，避免改动 web 的 PlannerState 类型。 */
export interface SwarmWaitInput {
  stage: "decompose" | "review_unit" | "review_integration";
  unitIndex?: number;
  unitTitle?: string;
  round?: number;
}

/** beginWait 返回的等待令牌；带 startedAt，并行等待恢复时界面时长不会重置。 */
export interface SwarmWait extends SwarmWaitInput {
  startedAt: string;
}

/**
 * swarm 编排工具的运行时依赖。真实实现见 runtime.ts 的 swarmConsultDeps；
 * 单测用假实现即可覆盖门禁、轮次、合并和晚到结果。
 */
export interface SwarmConsultDeps {
  /** 只有 swarm 工作流正在运行时才允许调用。 */
  active: () => boolean;
  /**
   * 当前项目手动配置的 swarm 单元数上限；未配置/非法时由运行时回退到默认 8。
   * 每次拆解时读取当前值，项目列表修改后下一次拆解立即生效。
   */
  getSwarmUnitLimit: () => number;
  /** 本轮触发消息（含同轮插话补充）；没有快照时由运行时回退最近一条用户请求。 */
  request: () => string | undefined;
  signal: AbortSignal;
  /** 错误信息脱敏。 */
  redact?: (text: string) => string;
  /** 当前 swarm 状态快照；未拆解/已结束时返回 undefined。 */
  state: () => SwarmWorkflowState | undefined;
  /** 合并状态：浅合并进当前 workflow.swarm；运行时校验 startedAt/skill/未结束。 */
  patchState: (patch: SwarmWorkflowState) => void;
  /** decompose 发起令牌；运行时用它丢弃晚到或重叠的拆解。 */
  beginPlan: (kind: "decompose") => string | undefined;
  releasePlanToken: (token: string) => void;
  /** 拆解调用次数：调用主模型前提交，失败也计入。 */
  nextPlanCall: () => { count: number; limit: number };
  /**
   * 预留一轮评审：返回真实轮次和在途令牌。`limit` 是含 allowance 后的上限。
   * 越界时仍返回 round/limit，但不生成令牌。
   */
  nextReviewRound: (input: {
    kind: "review_unit" | "review_integration";
    unitIndex?: number;
  }) => number | { round: number; token?: string; limit?: number };
  releaseToken: (token: string) => void;
  beginWait: (input: SwarmWaitInput) => SwarmWait;
  endWait: (wait: SwarmWait) => void;
  /** 首次拆解时确保并返回工作流基线；非 git 仓库返回 undefined。 */
  baseCommit: () => Promise<string | undefined>;
  createWorkspace: (unitIndex: number) => Promise<UnitWorkspace>;
  removeWorkspace: (unitIndex: number) => Promise<void> | void;
  workspace: (unitIndex: number) => UnitWorkspace | undefined;
  readUnitDiff: (
    unitIndex: number,
    options?: { files?: string[]; maxChars?: number },
  ) => Promise<{ text: string; uncovered?: string[]; isolated?: boolean }>;
  /** 把单元分支合入会话工作区（target 由运行时固定）。 */
  mergeUnit: (
    unitIndex: number,
  ) => Promise<{ ok: boolean; conflicts: string[]; reason?: string }>;
  /** 会话工作区相对 baseCommit 的全量 diff。 */
  readFullDiff: () => Promise<{ text: string; uncovered?: string[] }>;
  fieldGuideRead: () => Promise<string>;
  fieldGuideAppend: (text: string) => Promise<{ ok: boolean; text: string; truncated?: boolean }>;
  consult: (input: {
    kind: SwarmConsultKind;
    systemPrompt: string;
    prompt: string;
    signal: AbortSignal;
    unitIndex?: number;
    unitTitle?: string;
    round?: number;
  }) => Promise<{ text: string; usage?: TokenUsage }>;
  /** 记录拆解计划并提交 plan 令牌；返回 false 表示结果已失效（晚到/已停止）。 */
  recordPlan: (input: { text: string; usage?: TokenUsage; token?: string }) => boolean | void;
  /**
   * 记录单元/集成评审并提交轮次与结论；返回 false 表示结果已失效。
   * 只有提交成功，调用方才会继续写合并/集成派生状态。
   */
  recordReview: (input: {
    text: string;
    toolName: string;
    unit?: { index: number; title: string };
    integration?: boolean;
    round?: number;
    verdict: SwarmVerdict;
    token?: string;
    usage?: TokenUsage;
  }) => boolean | void;
  recordFailure: (input: {
    kind: SwarmConsultKind;
    text: string;
    unit?: { index: number; title: string };
    round?: number;
    token?: string;
  }) => void;
  noteOutput: (text: string, startedAt: number) => void;
  /**
   * 用一次拆解结果重置后续状态：units/unitsMeta/dependsOn 重新写入，
   * verdicts/rounds/merged/mergeOrder/stale/allowance/mergeComplete/
   * mergeFailed/integrationVerdict 清空，phase="decompose"；planCalls 和
   * request 保留累计。
   */
  resetPlan: (input: { units: SwarmUnitSpec[] }) => void;
}

export interface SwarmToolResult {
  /** SDK 的 tool 结果允许透传额外字段，这里补索引签名满足其类型。 */
  [key: string]: unknown;
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

function textResult(text: string, isError = false): SwarmToolResult {
  return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
}

/** 把显式请求的单元数收敛到 [1, 项目 swarm 上限]；缺省用项目上限。 */
function clampMaxUnits(value: unknown, limit: number): number {
  const max = swarmUnitLimit(limit);
  const num = typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : max;
  return Math.min(max, Math.max(1, num));
}

/** 单元编号必须是 1..unitCount 内的整数；返回错误文本或 undefined。 */
function unitIndexError(index: unknown, unitCount: number | undefined): string | undefined {
  if (typeof index !== "number" || !Number.isInteger(index) || index < 1) {
    return "unitIndex 必须是从 1 开始的整数工作单元序号。";
  }
  if (typeof unitCount === "number" && unitCount > 0 && index > unitCount) {
    return `单元 ${index} 超出拆解范围（共 ${unitCount} 个单元）。`;
  }
  return undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function hasNonZeroUsage(usage: TokenUsage | undefined): usage is TokenUsage {
  return usage !== undefined && Object.values(usage).some((value) => value > 0);
}

function failureDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const ABORTED_TEXT = "主模型调用已停止。";

/** 把拆解结果格式化成便于执行模型阅读的 Markdown。 */
export function formatSwarmDecomposition(units: SwarmUnitSpec[]): string {
  return units
    .map((unit) => {
      const lines = [`工作单元 ${unit.index}：${unit.title}`];
      if (unit.files && unit.files.length > 0) lines.push(`- 文件：${unit.files.join("、")}`);
      if (unit.contract) lines.push(`- 契约：${unit.contract}`);
      if (unit.acceptance) lines.push(`- 验收：${unit.acceptance}`);
      if (unit.avoid) lines.push(`- 避免：${unit.avoid}`);
      if (unit.dependsOn && unit.dependsOn.length > 0) {
        lines.push(`- 依赖：${unit.dependsOn.join("、")}`);
      }
      if (unit.shared) lines.push(`- 共享约定：${unit.shared}`);
      if (unit.tier) lines.push(`- 分层：${unit.tier}`);
      return lines.join("\n");
    })
    .join("\n\n");
}

/** field guide 注入段；空文档返回空串，避免在提示词里留下空小节。 */
function guideSection(guide: string): string {
  return injectFieldGuide("", guide).trim();
}

/** 拆解提示：原始需求 + 探索简报 + field guide + 硬约束。 */
function buildDecomposePrompt(
  request: string,
  context: string,
  fieldGuide: string,
  maxUnits: number,
): string {
  const sections = [
    `【原始需求】\n${capMessageText(request, REQUEST_MAX)}`,
    `【代码探索简报】\n${capMessageText(context, CONTEXT_MAX)}`,
  ];
  const guide = guideSection(fieldGuide);
  if (guide) sections.push(guide);
  sections.push(
    [
      "【拆解要求】",
      `- 输出 1-${maxUnits} 个互不重叠的工作单元；没有特别理由时输出 ${Math.min(DEFAULT_SWARM_UNITS, maxUnits)} 个。`,
      "- 每个单元写清文件清单、接口契约、验收标准、禁止触碰范围。",
      "- dependsOn 只引用 1..n 内的编号；被依赖的单元会先合并。",
      "- 只输出 JSON 数组，不要解释，不要 Markdown 代码块标记。",
    ].join("\n"),
  );
  return sections.join("\n\n");
}

function filesText(files: string[]): string {
  const normalized = normalizeReviewPaths(files);
  if (normalized.length === 0) return "（未提供文件清单）";
  return capMessageText(normalized.join("\n"), FILES_TEXT_MAX);
}

/** 单元评审提示：需求 + 单元 + 文件 + 契约/验收/避免 + 轮次 + 上轮阻塞 + field guide + diff。 */
function buildUnitReviewPrompt(input: {
  request: string;
  index: number;
  title: string;
  contract?: string;
  acceptance?: string;
  avoid?: string;
  files: string[];
  round: number;
  issues?: string;
  fieldGuide: string;
  diff: string;
  uncovered?: string[];
}): string {
  const unitLines = [`第 ${input.index} 个工作单元：${input.title}`];
  if (input.contract?.trim()) {
    unitLines.push(`接口契约：\n${capMessageText(input.contract.trim(), CONTEXT_MAX)}`);
  }
  if (input.acceptance?.trim()) {
    unitLines.push(`验收标准：\n${capMessageText(input.acceptance.trim(), CONTEXT_MAX)}`);
  }
  if (input.avoid?.trim()) {
    unitLines.push(`禁止触碰范围：\n${capMessageText(input.avoid.trim(), CONTEXT_MAX)}`);
  }
  const sections = [
    `【原始需求】\n${capMessageText(input.request, REQUEST_MAX)}`,
    `【工作单元】\n${unitLines.join("\n")}`,
    `【本单元文件】\n${filesText(input.files)}`,
    `【审核轮次】\n第 ${input.round} 轮`,
  ];
  if (input.issues?.trim()) {
    sections.push(`【上一轮阻塞问题】\n${capMessageText(input.issues.trim(), ISSUES_MAX)}`);
  }
  const guide = guideSection(input.fieldGuide);
  if (guide) sections.push(guide);
  if (input.uncovered && input.uncovered.length > 0) {
    sections.push(
      `【未列入本单元但有改动的文件（仅路径）】\n${capMessageText(input.uncovered.join("\n"), FILES_TEXT_MAX)}`,
    );
  }
  sections.push(
    `【当前改动 diff】\n${input.diff.trim() ? capMessageText(input.diff, DIFF_MAX) : "（没有读到改动）"}`,
  );
  sections.push("请根据以上信息输出你的结论。");
  return sections.join("\n\n");
}

/** 集成评审提示：需求 + 各单元结论 + 轮次 + 上轮问题 + field guide + 全量 diff。 */
function buildIntegrationPrompt(input: {
  request: string;
  units: SwarmUnitSpec[];
  verdicts: Record<string, SwarmVerdict> | undefined;
  round: number;
  issues?: string;
  fieldGuide: string;
  diff: string;
}): string {
  const verdictLabel: Record<SwarmVerdict, string> = {
    pass: "PASS",
    changes: "CHANGES_REQUESTED",
    unknown: "UNKNOWN",
  };
  const unitLines = input.units.map((unit) => {
    const verdict = input.verdicts?.[String(unit.index)] ?? "unknown";
    const depends = unit.dependsOn && unit.dependsOn.length > 0
      ? `（依赖 ${unit.dependsOn.join("、")}）`
      : "";
    return `- 单元 ${unit.index}：${unit.title} → ${verdictLabel[verdict]}${depends}`;
  });
  const sections = [
    `【原始需求】\n${capMessageText(input.request, REQUEST_MAX)}`,
    `【单元评审结论】\n${unitLines.join("\n") || "（没有单元）"}`,
    `【审核轮次】\n第 ${input.round} 轮`,
  ];
  if (input.issues?.trim()) {
    sections.push(`【上一轮阻塞问题】\n${capMessageText(input.issues.trim(), ISSUES_MAX)}`);
  }
  // 集成评审以各单元契约为依据；契约存在 workflow.swarm.unitsMeta 里，重载后仍在。
  const contracts = input.units
    .map((unit) => (
      unit.contract?.trim()
        ? `单元 ${unit.index}：${capMessageText(unit.contract.trim(), CONTEXT_MAX)}`
        : ""
    ))
    .filter(Boolean);
  if (contracts.length > 0) {
    sections.push(`【单元契约】\n${capMessageText(contracts.join("\n\n"), CONTEXT_MAX * 2)}`);
  }
  const guide = guideSection(input.fieldGuide);
  if (guide) sections.push(guide);
  sections.push(
    `【合并后全量 diff】\n${input.diff.trim() ? capMessageText(input.diff, DIFF_MAX) : "（没有读到改动）"}`,
  );
  sections.push("请根据以上信息输出你的结论。");
  return sections.join("\n\n");
}

/** 把 parseSwarmVerdict 的结论收敛成状态里的 verdict。 */
function verdictOf(text: string): { verdict: SwarmVerdict; blocks: string[] } {
  const parsed = parseSwarmVerdict(text);
  return {
    verdict: parsed.conclusion === "PASS" ? "pass" : "changes",
    blocks: parsed.blocks,
  };
}

function verdictLine(verdict: SwarmVerdict): string {
  if (verdict === "pass") return "【判定】PASS";
  if (verdict === "changes") return "【判定】CHANGES_REQUESTED";
  return "【判定】UNKNOWN（按 CHANGES_REQUESTED 处理）";
}

function unitsFromState(state: SwarmWorkflowState): SwarmUnitSpec[] {
  const count = state.unitCount ?? 0;
  const units: SwarmUnitSpec[] = [];
  for (let index = 1; index <= count; index += 1) {
    const meta = state.unitsMeta?.[String(index)];
    units.push({
      index,
      title: meta?.title ?? "",
      ...(state.units?.[String(index)] ? { files: state.units[String(index)] } : {}),
      ...(state.dependsOn?.[String(index)] ? { dependsOn: state.dependsOn[String(index)] } : {}),
      ...(meta?.shared ? { shared: meta.shared } : {}),
      ...(meta?.tier ? { tier: meta.tier } : {}),
      ...(meta?.contract ? { contract: meta.contract } : {}),
      ...(meta?.acceptance ? { acceptance: meta.acceptance } : {}),
      ...(meta?.avoid ? { avoid: meta.avoid } : {}),
    });
  }
  return units;
}

/** 反向依赖闭包：affected 本身 + 所有（直接或间接）依赖它们的单元。 */
function withTransitiveDependents(affected: number[], units: SwarmUnitSpec[]): Set<number> {
  const result = new Set<number>(affected);
  let changed = true;
  while (changed) {
    changed = false;
    for (const unit of units) {
      if (result.has(unit.index)) continue;
      if ((unit.dependsOn ?? []).some((dep) => result.has(dep))) {
        result.add(unit.index);
        changed = true;
      }
    }
  }
  return result;
}

/* ------------------------------------------------------------------ *
 * 工具实现
 * ------------------------------------------------------------------ */

async function runDecompose(args: Record<string, unknown>, deps: SwarmConsultDeps): Promise<SwarmToolResult> {
  if (!deps.active()) {
    return textResult("swarm 工具只在 swarm 工作流运行期间可用。", true);
  }
  const context = asString(args.context)?.trim() ?? "";
  if (!context) {
    return textResult("swarm_decompose 参数错误：必须提供代码探索简报（context）。", true);
  }
  const maxUnits = clampMaxUnits(args.maxUnits, deps.getSwarmUnitLimit());
  // 非 git 工作区无法创建单元 worktree：在消耗拆解预算和主模型调用之前拒绝。
  const base = await deps.baseCommit().catch(() => undefined);
  if (!base) {
    return textResult(
      "当前工作区不是 git 仓库或没有可用的 HEAD，swarm 无法创建单元 worktree；请改用普通对话或 prl。",
      true,
    );
  }
  // 上限检查在调用主模型之前：超限直接拒绝，不产生费用。
  const call = deps.nextPlanCall();
  if (call.count > call.limit) {
    return textResult(
      `swarm_decompose：本轮工作流最多调用 ${call.limit} 次主模型做拆解（服务端已记录本次是第 ${call.count} 次）。请停止继续调用，在最终报告里说明当前拆解或未能完成的部分。`,
      true,
    );
  }
  const token = deps.beginPlan("decompose");
  const request = deps.request()?.trim() || "（没有读到用户请求）";
  const wait = deps.beginWait({ stage: "decompose" });
  try {
    const fieldGuide = await deps.fieldGuideRead().catch(() => "");
    const startedAt = Date.now();
    const result = await deps.consult({
      kind: "decompose",
      systemPrompt: SWARM_DECOMPOSE_SYSTEM_PROMPT,
      prompt: buildDecomposePrompt(request, context, fieldGuide, maxUnits),
      signal: deps.signal,
    });
    const text = result.text ?? "";
    if (!text.trim()) {
      const detail = deps.signal.aborted ? ABORTED_TEXT : "主模型返回了空内容";
      if (!deps.signal.aborted) {
        deps.recordFailure({ kind: "decompose", text: detail, ...(token !== undefined ? { token } : {}) });
      }
      return textResult(`主模型拆解失败：${detail}`, true);
    }
    deps.noteOutput(text, startedAt);
    const parsed = parseSwarmUnits(text, {
      maxUnits,
      defaultUnitCount: Math.min(DEFAULT_SWARM_UNITS, maxUnits),
    });
    if (parsed.units.length === 0 || parsed.error) {
      const detail = parsed.error ?? "拆解结果里没有可识别的工作单元";
      deps.recordFailure({ kind: "decompose", text: detail, ...(token !== undefined ? { token } : {}) });
      return textResult(
        `主模型拆解失败：${detail}。请补充更具体的需求/探索简报后重新调用 swarm_decompose。`,
        true,
      );
    }
    const usage = hasNonZeroUsage(result.usage) ? result.usage : undefined;
    const planText = formatSwarmDecomposition(parsed.units);
    const committed = deps.recordPlan({
      text: planText,
      ...(usage ? { usage } : {}),
      ...(token !== undefined ? { token } : {}),
    });
    if (committed === false) {
      return textResult("本次拆解结果已失效（工作流已切换或停止），已丢弃。", true);
    }
    // 重新拆解作废旧结论与待合并状态；planCalls / request 由运行时保留累计。
    deps.resetPlan({ units: parsed.units });
    const lines = [
      "【主模型协作 · swarm 需求拆解】",
      planText,
      "",
      `共 ${parsed.units.length} 个工作单元。下一步：对每个单元调用 swarm_create_workspace 建立独立 worktree，再并行开发。`,
    ];
    return textResult(lines.join("\n"));
  } catch (error) {
    if (deps.signal.aborted) {
      return textResult(ABORTED_TEXT, true);
    }
    const detail = (deps.redact ?? ((value: string) => value))(failureDetail(error));
    deps.recordFailure({ kind: "decompose", text: detail, ...(token !== undefined ? { token } : {}) });
    return textResult(`主模型拆解失败：${detail}`, true);
  } finally {
    deps.endWait(wait);
    // 成功路径的 recordPlan 已消费令牌；失败/中止在这里兜底释放。
    if (token !== undefined) deps.releasePlanToken(token);
  }
}

async function runCreateWorkspace(
  args: Record<string, unknown>,
  deps: SwarmConsultDeps,
): Promise<SwarmToolResult> {
  if (!deps.active()) return textResult("swarm 工具只在 swarm 工作流运行期间可用。", true);
  const state = deps.state();
  if (!state?.decomposed || !state.unitCount) {
    return textResult("请先调用 swarm_decompose 完成拆解，再创建单元工作区。", true);
  }
  const index = typeof args.unitIndex === "number" ? Math.trunc(args.unitIndex) : Number.NaN;
  const indexError = unitIndexError(index, state.unitCount);
  if (indexError) return textResult(indexError, true);
  const base = await deps.baseCommit().catch(() => undefined);
  if (!base) {
    return textResult(
      "无法确定工作流基线（baseCommit）：当前工作区不是 git 仓库或没有可用 HEAD，swarm 无法创建独立 worktree。请停止并说明该限制。",
      true,
    );
  }
  const existing = deps.workspace(index);
  if (existing) {
    return textResult(
      [
        `单元 ${index} 的工作区已存在：`,
        `- cwd：${existing.cwd}`,
        `- 分支：${existing.branch}`,
        `- 基线：${existing.baseCommit}`,
        "开发子 agent 必须只在这个 cwd 内修改文件；不要回到会话主工作区改同一个单元。",
      ].join("\n"),
    );
  }
  try {
    const workspace = await deps.createWorkspace(index);
    return textResult(
      [
        `已创建单元 ${index} 的工作区：`,
        `- cwd：${workspace.cwd}`,
        `- 分支：${workspace.branch}`,
        `- 基线：${workspace.baseCommit}`,
        "开发子 agent 必须只在这个 cwd 内修改文件；不要回到会话主工作区改同一个单元。",
      ].join("\n"),
    );
  } catch (error) {
    return textResult(`创建单元 ${index} 工作区失败：${failureDetail(error)}`, true);
  }
}

async function runRemoveWorkspace(
  args: Record<string, unknown>,
  deps: SwarmConsultDeps,
): Promise<SwarmToolResult> {
  if (!deps.active()) return textResult("swarm 工具只在 swarm 工作流运行期间可用。", true);
  const index = typeof args.unitIndex === "number" ? Math.trunc(args.unitIndex) : Number.NaN;
  const indexError = unitIndexError(index, deps.state()?.unitCount);
  if (indexError) return textResult(indexError, true);
  try {
    await deps.removeWorkspace(index);
    return textResult(`已清理单元 ${index} 的工作区（不存在时视为成功）。`);
  } catch (error) {
    return textResult(`清理单元 ${index} 工作区失败：${failureDetail(error)}`, true);
  }
}

async function runReadUnitDiff(
  args: Record<string, unknown>,
  deps: SwarmConsultDeps,
): Promise<SwarmToolResult> {
  if (!deps.active()) return textResult("swarm 工具只在 swarm 工作流运行期间可用。", true);
  const state = deps.state();
  if (!state?.decomposed || !state.unitCount) {
    return textResult("请先调用 swarm_decompose 完成拆解，再读取单元 diff。", true);
  }
  const index = typeof args.unitIndex === "number" ? Math.trunc(args.unitIndex) : Number.NaN;
  const indexError = unitIndexError(index, state.unitCount);
  if (indexError) return textResult(indexError, true);
  const files = Array.isArray(args.files)
    ? (args.files.filter((item): item is string => typeof item === "string"))
    : state.units?.[String(index)];
  const maxChars = typeof args.maxChars === "number" ? args.maxChars : undefined;
  try {
    const diff = await deps.readUnitDiff(index, {
      ...(files && files.length > 0 ? { files } : {}),
      ...(maxChars !== undefined ? { maxChars } : {}),
    });
    if (diff.isolated === false) {
      return textResult(
        `单元 ${index} 的 worktree 不可用：${diff.text}。请重新调用 swarm_create_workspace 后再读取。`,
        true,
      );
    }
    const sections = [`【单元 ${index} 的 worktree diff】`, diff.text];
    if (diff.uncovered && diff.uncovered.length > 0) {
      sections.push(
        `【清单外但有改动的文件（仅路径）】\n${capMessageText(diff.uncovered.join("\n"), FILES_TEXT_MAX)}`,
      );
    }
    return textResult(sections.join("\n\n"));
  } catch (error) {
    return textResult(`读取单元 ${index} 的 diff 失败：${failureDetail(error)}`, true);
  }
}

/** 单元评审：门禁 → 预留轮次 → 读 worktree diff → 调主模型 → 记录。 */
async function runReviewUnit(
  args: Record<string, unknown>,
  deps: SwarmConsultDeps,
): Promise<SwarmToolResult> {
  if (!deps.active()) return textResult("swarm 工具只在 swarm 工作流运行期间可用。", true);
  const state = deps.state();
  if (!state) return textResult("swarm 工作流未在运行。", true);
  const index = typeof args.unitIndex === "number" ? Math.trunc(args.unitIndex) : Number.NaN;
  // 门禁：未拆解/越界/依赖未 PASS 直接拒绝，不读 diff、不调模型、不消耗轮次。
  const gate = canUnitReview(state, index);
  if (!gate.ok) return textResult(gate.reason ?? "当前不能评审该单元。", true);
  const title =
    asString(args.unitTitle)?.trim()
    || state.unitsMeta?.[String(index)]?.title
    || "";
  if (!title) {
    return textResult("swarm_review_unit 参数错误：必须提供工作单元标题（unitTitle）。", true);
  }
  const meta = state.unitsMeta?.[String(index)];
  const contract = asString(args.contract)?.trim() || meta?.contract?.trim() || undefined;
  const acceptance = asString(args.acceptance)?.trim() || meta?.acceptance?.trim() || undefined;
  const avoid = asString(args.avoid)?.trim() || meta?.avoid?.trim() || undefined;
  const issues = asString(args.issues)?.trim() || undefined;
  const files = Array.isArray(args.files)
    ? normalizeReviewPaths(args.files.filter((item): item is string => typeof item === "string"))
    : normalizeReviewPaths(state.units?.[String(index)]);
  // 门禁通过后才预留轮次；之后任何失败都通过 recordFailure/releaseToken 回退。
  const roundInfo = deps.nextReviewRound({ kind: "review_unit", unitIndex: index });
  const round = typeof roundInfo === "number" ? roundInfo : roundInfo.round;
  const token = typeof roundInfo === "object" ? roundInfo.token : undefined;
  const limit = (typeof roundInfo === "object" ? roundInfo.limit : undefined) ?? MAX_SWARM_REVIEW_ROUNDS;
  if (round > limit) {
    if (token !== undefined) deps.releaseToken(token);
    return textResult(
      `单元 ${index} 的评审最多 ${limit} 轮，服务端已记录本次是第 ${round} 轮。请停止复审，在最终报告里说明仍未解决的问题。`,
      true,
    );
  }
  const wait = deps.beginWait({ stage: "review_unit", unitIndex: index, unitTitle: title, round });
  try {
    let diff: { text: string; uncovered?: string[]; isolated?: boolean };
    try {
      diff = await deps.readUnitDiff(index, files.length > 0 ? { files } : {});
    } catch (error) {
      if (token !== undefined) deps.releaseToken(token);
      return textResult(
        `读取单元 ${index} 的 worktree diff 失败：${failureDetail(error)}。请先调用 swarm_create_workspace 并在该 cwd 内开发。`,
        true,
      );
    }
    // 工作区不可用时不能拿降级文本当 diff 评审，否则可能把没读到改动判成 PASS。
    if (diff.isolated === false) {
      if (token !== undefined) deps.releaseToken(token);
      return textResult(
        `单元 ${index} 的 worktree 不可用：${diff.text}。请重新调用 swarm_create_workspace 后再评审。`,
        true,
      );
    }
    const fieldGuide = await deps.fieldGuideRead().catch(() => "");
    const request = deps.request()?.trim() || "（没有读到用户请求）";
    const startedAt = Date.now();
    const result = await deps.consult({
      kind: "review_unit",
      systemPrompt: SWARM_REVIEW_SYSTEM_PROMPT,
      prompt: buildUnitReviewPrompt({
        request,
        index,
        title,
        ...(contract ? { contract } : {}),
        ...(acceptance ? { acceptance } : {}),
        ...(avoid ? { avoid } : {}),
        files,
        round,
        ...(issues ? { issues } : {}),
        fieldGuide,
        diff: diff.text,
        ...(diff.uncovered && diff.uncovered.length > 0 ? { uncovered: diff.uncovered } : {}),
      }),
      signal: deps.signal,
      unitIndex: index,
      unitTitle: title,
      round,
    });
    const text = result.text ?? "";
    if (!text.trim()) {
      if (deps.signal.aborted) {
        if (token !== undefined) deps.releaseToken(token);
        return textResult(ABORTED_TEXT, true);
      }
      const detail = "主模型返回了空内容";
      deps.recordFailure({
        kind: "review_unit",
        text: detail,
        unit: { index, title },
        round,
        ...(token !== undefined ? { token } : {}),
      });
      return textResult(`主模型单元评审失败：${detail}`, true);
    }
    deps.noteOutput(text, startedAt);
    const { verdict: parsedVerdict } = verdictOf(text);
    const uncovered = diff.uncovered ?? [];
    // 清单外仍有改动时不能直接 PASS：要么把路径补进 files，要么修掉越界改动。
    const verdict = parsedVerdict === "pass" && uncovered.length > 0 ? "changes" : parsedVerdict;
    const usage = hasNonZeroUsage(result.usage) ? result.usage : undefined;
    const committed = deps.recordReview({
      text,
      toolName: `单元 ${index} · ${title}`,
      unit: { index, title },
      round,
      verdict,
      ...(usage ? { usage } : {}),
      ...(token !== undefined ? { token } : {}),
    });
    if (committed === false) {
      return textResult("本次单元评审结果已失效（工作流已切换或停止），已丢弃。", true);
    }
    const sections = [
      `【主模型协作 · swarm 单元评审 · 单元 ${index} · ${title} · 第 ${round} 轮】`,
      text,
      verdictLine(verdict),
    ];
    if (diff.uncovered && diff.uncovered.length > 0) {
      sections.push(
        `【清单外但有改动的文件（仅路径，下一轮可补进 files）】\n${capMessageText(diff.uncovered.join("\n"), FILES_TEXT_MAX)}`,
      );
      if (parsedVerdict === "pass") {
        sections.push(
          "主模型给出了 PASS，但这些文件不在本单元清单里，服务端已把结论改为 CHANGES_REQUESTED；把路径补进 files 后复审，或修掉越界改动。",
        );
      }
    }
    if (verdict === "pass") {
      sections.push("该单元已 PASS。继续开发/评审其它单元；全部 PASS 后按依赖顺序调用 swarm_merge_unit。");
    } else {
      sections.push(
        "该单元需要修复：让同一个 dev 子 agent 在该单元 cwd 内按阻塞项修改，然后 round+1、issues=本次阻塞项，再调用 swarm_review_unit。",
      );
    }
    return textResult(sections.join("\n\n"));
  } catch (error) {
    if (deps.signal.aborted) {
      if (token !== undefined) deps.releaseToken(token);
      return textResult(ABORTED_TEXT, true);
    }
    const detail = (deps.redact ?? ((value: string) => value))(failureDetail(error));
    deps.recordFailure({
      kind: "review_unit",
      text: detail,
      unit: { index, title },
      round,
      ...(token !== undefined ? { token } : {}),
    });
    return textResult(`主模型单元评审失败：${detail}`, true);
  } finally {
    deps.endWait(wait);
  }
}

/** 合并成功后更新 merged/mergeOrder；最后一个单元合并后标记 mergeComplete。 */
function mergedPatch(
  state: SwarmWorkflowState,
  index: number,
): SwarmWorkflowState {
  const merged = new Set((state.merged ?? []).map(String));
  merged.add(String(index));
  const order = (state.mergeOrder ?? []).map(String).filter((entry) => entry !== String(index));
  order.push(String(index));
  const complete = typeof state.unitCount === "number"
    && state.unitCount > 0
    && merged.size >= state.unitCount;
  return {
    merged: [...merged],
    mergeOrder: order,
    mergeConflicts: [],
    ...(complete ? { mergeComplete: true, phase: "merge" as const } : {}),
  };
}

async function runMergeUnit(
  args: Record<string, unknown>,
  deps: SwarmConsultDeps,
): Promise<SwarmToolResult> {
  if (!deps.active()) return textResult("swarm 工具只在 swarm 工作流运行期间可用。", true);
  const state = deps.state();
  if (!state?.decomposed || !state.unitCount) {
    return textResult("请先调用 swarm_decompose 完成拆解，再进行合并。", true);
  }
  const index = typeof args.unitIndex === "number" ? Math.trunc(args.unitIndex) : Number.NaN;
  const indexError = unitIndexError(index, state.unitCount);
  if (indexError) return textResult(indexError, true);
  const mode = asString(args.mode) ?? "merge";

  if (mode === "fail") {
    const reason = asString(args.reason)?.trim() ?? "";
    if (!reason) {
      return textResult("swarm_merge_unit 参数错误：mode=\"fail\" 必须提供冲突说明（reason）。", true);
    }
    deps.patchState({
      mergeFailed: reason,
      mergeConflicts: state.mergeConflicts ?? [],
      phase: "failed",
    });
    return textResult(
      `已标记合并失败：${reason}\n不要假装合并完成；请在最终报告里说明冲突和未合并的单元。`,
    );
  }

  // merge 和 confirm 都要过同一套门禁：全部 PASS、依赖已合并、严格拓扑序。
  const gate = canUnitMerge(state, index);
  if (!gate.ok) return textResult(gate.reason ?? "当前不能合并该单元。", true);

  if (mode === "confirm") {
    // 执行模型已手动解决冲突并完成合并；只登记状态，不再调用 git。
    deps.patchState(mergedPatch(state, index));
    return textResult(confirmText(state, index));
  }

  let result: { ok: boolean; conflicts: string[]; reason?: string };
  try {
    result = await deps.mergeUnit(index);
  } catch (error) {
    return textResult(`合并单元 ${index} 失败：${failureDetail(error)}`, true);
  }
  if (!result.ok) {
    // 没有冲突路径说明不是合并冲突（工作区缺失、目标有未提交改动等）。
    if (result.conflicts.length === 0) {
      return textResult(
        `合并单元 ${index} 失败：${result.reason ?? "未提供原因"}。请处理后重试。`,
        true,
      );
    }
    const conflicts = result.conflicts;
    // 冲突时适配层已 abort，不标记 merged、不把冲突写进主工作区。
    deps.patchState({ mergeConflicts: conflicts });
    return textResult(
      [
        `单元 ${index} 合并冲突，尚未合并：`,
        ...conflicts.map((file) => `- ${file}`),
        "",
        "下一步：在会话主工作区手动解决冲突并完成合并，然后调用 swarm_merge_unit(mode=\"confirm\")；如果无法解决，调用 swarm_merge_unit(mode=\"fail\", reason=\"...\")。不要假称合并完成。",
      ].join("\n"),
      true,
    );
  }
  deps.patchState(mergedPatch(state, index));
  return textResult(confirmText(state, index));
}

function confirmText(state: SwarmWorkflowState, index: number): string {
  const merged = new Set((state.merged ?? []).map(String));
  merged.add(String(index));
  const count = state.unitCount ?? 0;
  if (count > 0 && merged.size >= count) {
    return `单元 ${index} 已合并。全部 ${count} 个单元都已合并，下一步：在会话主工作区跑完整测试/构建，然后调用 swarm_integration_review 做集成评审。`;
  }
  const next = nextMergeUnit({ ...state, merged: [...merged] });
  const hint = next.ok ? `下一个应合并单元 ${next.index}。` : "请按依赖顺序继续合并剩余单元。";
  return `单元 ${index} 已合并。${hint}`;
}

/** 集成评审：门禁 → 预留轮次 → 读全量 diff → 调主模型 → 记录 → 推进/回退状态。 */
async function runIntegrationReview(
  args: Record<string, unknown>,
  deps: SwarmConsultDeps,
): Promise<SwarmToolResult> {
  if (!deps.active()) return textResult("swarm 工具只在 swarm 工作流运行期间可用。", true);
  const state = deps.state();
  if (!state) return textResult("swarm 工作流未在运行。", true);
  // 门禁：未拆解、单元未全 PASS、合并未完成、有 stale/mergeFailed 都直接拒绝。
  const gate = canIntegrationReview(state);
  if (!gate.ok) return textResult(gate.reason ?? "当前不能做集成评审。", true);
  const issues = asString(args.issues)?.trim() || undefined;
  const roundInfo = deps.nextReviewRound({ kind: "review_integration" });
  const round = typeof roundInfo === "number" ? roundInfo : roundInfo.round;
  const token = typeof roundInfo === "object" ? roundInfo.token : undefined;
  const limit = (typeof roundInfo === "object" ? roundInfo.limit : undefined) ?? MAX_SWARM_INTEGRATION_ROUNDS;
  if (round > limit) {
    if (token !== undefined) deps.releaseToken(token);
    return textResult(
      `集成评审最多 ${limit} 轮，服务端已记录本次是第 ${round} 轮。请停止复审，在最终报告里说明仍未解决的问题。`,
      true,
    );
  }
  const wait = deps.beginWait({ stage: "review_integration", round });
  try {
    let diff: { text: string; uncovered?: string[] };
    try {
      diff = await deps.readFullDiff();
    } catch (error) {
      if (token !== undefined) deps.releaseToken(token);
      return textResult(`读取合并后全量 diff 失败：${failureDetail(error)}`, true);
    }
    const fieldGuide = await deps.fieldGuideRead().catch(() => "");
    const request = deps.request()?.trim() || "（没有读到用户请求）";
    const units = unitsFromState(state);
    const startedAt = Date.now();
    const result = await deps.consult({
      kind: "review_integration",
      systemPrompt: SWARM_INTEGRATION_SYSTEM_PROMPT,
      prompt: buildIntegrationPrompt({
        request,
        units,
        verdicts: state.verdicts,
        round,
        ...(issues ? { issues } : {}),
        fieldGuide,
        diff: diff.text,
      }),
      signal: deps.signal,
      round,
    });
    const text = result.text ?? "";
    if (!text.trim()) {
      if (deps.signal.aborted) {
        if (token !== undefined) deps.releaseToken(token);
        return textResult(ABORTED_TEXT, true);
      }
      const detail = "主模型返回了空内容";
      deps.recordFailure({
        kind: "review_integration",
        text: detail,
        round,
        ...(token !== undefined ? { token } : {}),
      });
      return textResult(`主模型集成评审失败：${detail}`, true);
    }
    deps.noteOutput(text, startedAt);
    const { verdict, blocks } = verdictOf(text);
    const usage = hasNonZeroUsage(result.usage) ? result.usage : undefined;
    const committed = deps.recordReview({
      text,
      toolName: "集成 diff",
      integration: true,
      round,
      verdict,
      ...(usage ? { usage } : {}),
      ...(token !== undefined ? { token } : {}),
    });
    if (committed === false) {
      return textResult("本次集成评审结果已失效（工作流已切换或停止），已丢弃。", true);
    }
    if (verdict === "pass") {
      deps.patchState({ integrationVerdict: "pass", phase: "done", stale: [] });
      return textResult(
        [
          `【主模型协作 · swarm 集成评审 · 第 ${round} 轮】`,
          text,
          verdictLine("pass"),
          "集成评审通过。可以在最终报告里汇总每个单元的结论、合并顺序、测试/构建结果和遗留问题。",
        ].join("\n\n"),
      );
    }
    // 集成退回：按阻塞项的文件路径定位受影响单元；保守时回退到全部单元。
    const affected = affectedSwarmUnits(blocks, units);
    const affectedSet = new Set(affected);
    const dependentSet = withTransitiveDependents(affected, units);
    const stale = affected.map(String);
    const allowance = { ...(state.allowance ?? {}) };
    for (const index of affected) {
      const key = `review_unit:${index}`;
      allowance[key] = (allowance[key] ?? 0) + MAX_SWARM_REVIEW_ROUNDS;
    }
    // 受影响单元及其传递依赖者需要重新评审并按顺序重新合并。
    const merged = (state.merged ?? []).map(String).filter((entry) => !dependentSet.has(Number(entry)));
    const mergeOrder = (state.mergeOrder ?? []).map(String).filter((entry) => !dependentSet.has(Number(entry)));
    deps.patchState({
      integrationVerdict: "changes",
      stale,
      allowance,
      merged,
      mergeOrder,
      mergeComplete: false,
      phase: "review",
    });
    const affectedLabel = affected.length > 0 ? affected.join("、") : "（全部）";
    return textResult(
      [
        `【主模型协作 · swarm 集成评审 · 第 ${round} 轮】`,
        text,
        verdictLine("changes"),
        `受影响单元：${affectedLabel}。它们的评审轮次预算已追加 ${MAX_SWARM_REVIEW_ROUNDS} 轮，并已从合并记录中移除（含传递依赖者 ${[...dependentSet].filter((n) => !affectedSet.has(n)).sort((a, b) => a - b).join("、") || "无"}）。`,
        "下一步：让对应的 dev 子 agent 修复，重新调用 swarm_review_unit（round+1）直到 PASS，再按依赖顺序重新合并，最后重跑完整测试/构建并再次调用 swarm_integration_review。",
      ].join("\n\n"),
    );
  } catch (error) {
    if (deps.signal.aborted) {
      if (token !== undefined) deps.releaseToken(token);
      return textResult(ABORTED_TEXT, true);
    }
    const detail = (deps.redact ?? ((value: string) => value))(failureDetail(error));
    deps.recordFailure({
      kind: "review_integration",
      text: detail,
      round,
      ...(token !== undefined ? { token } : {}),
    });
    return textResult(`主模型集成评审失败：${detail}`, true);
  } finally {
    deps.endWait(wait);
  }
}

async function runFieldGuide(
  args: Record<string, unknown>,
  deps: SwarmConsultDeps,
): Promise<SwarmToolResult> {
  if (!deps.active()) return textResult("swarm 工具只在 swarm 工作流运行期间可用。", true);
  const action = asString(args.action) ?? "read";
  if (action === "read") {
    const text = await deps.fieldGuideRead().catch(() => "");
    return textResult(text.trim() ? text : "（field guide 为空）");
  }
  if (action !== "append") {
    return textResult('swarm_field_guide 参数错误：action 只能是 "read" 或 "append"。', true);
  }
  const body = asString(args.text)?.trim() ?? "";
  if (!body) {
    return textResult('swarm_field_guide 参数错误：action="append" 必须提供 text。', true);
  }
  const result = await deps.fieldGuideAppend(body);
  if (!result.ok) {
    return textResult("写入 field guide 失败。", true);
  }
  return textResult(
    result.truncated
      ? "已追加到 field guide；内容超过大小上限，已保留最新部分（较早内容被截断）。"
      : "已追加到 field guide。",
  );
}

function runReportState(
  deps: SwarmConsultDeps,
): SwarmToolResult {
  if (!deps.active()) return textResult("swarm 工具只在 swarm 工作流运行期间可用。", true);
  const state = deps.state();
  if (!state) return textResult("swarm 工作流未在运行。", true);
  const count = state.unitCount ?? 0;
  const lines = ["【swarm 结束报告素材】"];
  if (state.decomposed) {
    lines.push(`- 单元数：${count}`);
  } else {
    lines.push("- 尚未完成拆解");
  }
  if (state.planCalls !== undefined) lines.push(`- 拆解调用次数：${state.planCalls}`);
  if (state.decomposed) {
    lines.push("- 单元结论：");
    for (let index = 1; index <= count; index += 1) {
      const meta = state.unitsMeta?.[String(index)];
      const title = meta?.title ? ` ${meta.title}` : "";
      const verdict = state.verdicts?.[String(index)] ?? "unknown";
      const rounds = state.rounds?.[`review_unit:${index}`];
      lines.push(
        `  - 单元 ${index}${title}：${verdict}${rounds !== undefined ? `（评审 ${rounds} 轮）` : ""}`,
      );
    }
  }
  if (state.mergeOrder && state.mergeOrder.length > 0) {
    lines.push(`- 合并顺序：${state.mergeOrder.join(" → ")}`);
  }
  if (state.merged && state.merged.length > 0) {
    lines.push(`- 已合并单元：${state.merged.join("、")}`);
  }
  lines.push(`- 合并完成：${state.mergeComplete ? "是" : "否"}`);
  if (state.mergeConflicts && state.mergeConflicts.length > 0) {
    lines.push(`- 合并冲突：${state.mergeConflicts.join("、")}`);
  }
  if (state.mergeFailed) lines.push(`- 合并失败：${state.mergeFailed}`);
  if (state.stale && state.stale.length > 0) {
    lines.push(`- 待重新评审（集成退回）：${state.stale.join("、")}`);
  }
  const integrationRounds = state.rounds?.review_integration;
  lines.push(
    `- 集成结论：${state.integrationVerdict ?? "未完成"}${integrationRounds !== undefined ? `（第 ${integrationRounds} 轮）` : ""}`,
  );
  lines.push("- 说明：以上只列已实际发生的步骤；未发生的评审/合并/验证不要补写。");
  return textResult(lines.join("\n"));
}

/** 工具名 → 实现。供 MCP 包装和单测共用。 */
export async function runSwarmTool(
  toolName: string,
  args: Record<string, unknown>,
  deps: SwarmConsultDeps,
): Promise<SwarmToolResult> {
  switch (toolName) {
    case "swarm_decompose":
      return runDecompose(args, deps);
    case "swarm_create_workspace":
      return runCreateWorkspace(args, deps);
    case "swarm_remove_workspace":
      return runRemoveWorkspace(args, deps);
    case "swarm_read_unit_diff":
      return runReadUnitDiff(args, deps);
    case "swarm_review_unit":
      return runReviewUnit(args, deps);
    case "swarm_merge_unit":
      return runMergeUnit(args, deps);
    case "swarm_integration_review":
      return runIntegrationReview(args, deps);
    case "swarm_field_guide":
      return runFieldGuide(args, deps);
    case "swarm_report_state":
      return runReportState(deps);
    default:
      return textResult(`未知的 swarm 工具：${toolName}`, true);
  }
}

const filesSchema = z
  .array(z.string().min(1))
  .max(100)
  .optional()
  .describe("该单元负责的文件（相对仓库根）；不传时用拆解阶段记住的清单");

/** 创建 in-process MCP server，暴露 swarm 编排工具。 */
export function createSwarmConsultServer(
  deps: SwarmConsultDeps,
): McpSdkServerConfigWithInstance {
  const instructions = [
    "这些工具只在 qubius 的 swarm 工作流运行期间可用。",
    "swarm 是动态拆解 + 独立 worktree 并行开发 + 依赖合并 + 集成评审的工作流。",
    `先只读探索代码，再调用 swarm_decompose（context=代码探索简报）；单元数不超过项目 swarm 上限（默认 ${DEFAULT_SWARM_MAX_UNITS}，可在项目列表按项目配置）。`,
    "按拆解结果为每个单元调用 swarm_create_workspace，在不同 cwd 里并行开发。",
    "单元完成后调用 swarm_review_unit；服务端读取该单元 worktree 的真实 git diff，不需要你传 diff。",
    "全部单元 PASS 后按依赖顺序调用 swarm_merge_unit；冲突时在会话工作区手动解决后 confirm，或 fail。",
    "合并完成并跑完验证后调用 swarm_integration_review；最后用 swarm_report_state 汇总。",
  ].join("\n");

  return createSdkMcpServer({
    name: SWARM_CONSULT_SERVER_NAME,
    version: "1",
    instructions,
    timeout: SWARM_CONSULT_TIMEOUT_MS,
    tools: [
      tool(
        "swarm_decompose",
        "请主模型把需求拆成带依赖关系的独立工作单元。",
        {
          context: z.string().min(1).describe("执行模型整理的代码探索简报"),
          maxUnits: z
            .number()
            .int()
            .min(1)
            .optional()
            .describe(
              `最多拆成几个单元；上限取项目手动配置的 swarm 单元上限（未配置时默认 ${DEFAULT_SWARM_MAX_UNITS}），默认拆 ${DEFAULT_SWARM_UNITS} 个（与上限取小），超出部分会被截断`,
            ),
        },
        async (toolArgs) => runSwarmTool("swarm_decompose", toolArgs as Record<string, unknown>, deps),
      ),
      tool(
        "swarm_create_workspace",
        "为某个工作单元创建独立的 git worktree；开发子 agent 只能在该 cwd 内改文件。",
        {
          unitIndex: z.number().int().min(1).describe("从 1 开始的工作单元序号"),
        },
        async (toolArgs) => runSwarmTool("swarm_create_workspace", toolArgs as Record<string, unknown>, deps),
      ),
      tool(
        "swarm_remove_workspace",
        "清理某个工作单元的 worktree（幂等）。",
        {
          unitIndex: z.number().int().min(1).describe("从 1 开始的工作单元序号"),
        },
        async (toolArgs) => runSwarmTool("swarm_remove_workspace", toolArgs as Record<string, unknown>, deps),
      ),
      tool(
        "swarm_read_unit_diff",
        "读取某个工作单元 worktree 的真实 diff，供执行模型参考。",
        {
          unitIndex: z.number().int().min(1).describe("从 1 开始的工作单元序号"),
          files: filesSchema,
          maxChars: z.number().int().min(1).optional().describe("diff 字符上限"),
        },
        async (toolArgs) => runSwarmTool("swarm_read_unit_diff", toolArgs as Record<string, unknown>, deps),
      ),
      tool(
        "swarm_review_unit",
        "由主模型评审单个工作单元；服务端读取该单元 worktree 的真实 diff。",
        {
          unitIndex: z.number().int().min(1).describe("从 1 开始的工作单元序号"),
          unitTitle: z.string().min(1).describe("工作单元标题"),
          contract: z.string().optional().describe("该单元的接口契约/验收标准；缺省读取拆解记录"),
          acceptance: z.string().optional().describe("该单元的验收标准；缺省读取拆解记录"),
          avoid: z.string().optional().describe("该单元禁止触碰的范围；缺省读取拆解记录"),
          files: filesSchema,
          round: z
            .number()
            .int()
            .min(1)
            .optional()
            .describe(`审核轮次，默认 1；真实轮次与上限由服务端记录（初始最多 ${MAX_SWARM_REVIEW_ROUNDS} 轮）`),
          issues: z.string().optional().describe("上一轮阻塞问题"),
        },
        async (toolArgs) => runSwarmTool("swarm_review_unit", toolArgs as Record<string, unknown>, deps),
      ),
      tool(
        "swarm_merge_unit",
        "按依赖顺序把单元分支合入会话工作区；冲突时可 confirm 或 fail。",
        {
          unitIndex: z.number().int().min(1).describe("从 1 开始的工作单元序号"),
          mode: z
            .enum(["merge", "confirm", "fail"])
            .optional()
            .describe("merge 默认合并；confirm 确认已手动解决冲突并完成合并；fail 标记合并失败"),
          reason: z.string().optional().describe('mode="fail" 时的冲突说明'),
        },
        async (toolArgs) => runSwarmTool("swarm_merge_unit", toolArgs as Record<string, unknown>, deps),
      ),
      tool(
        "swarm_integration_review",
        "审查全部单元合并后的整体改动。",
        {
          round: z.number().int().min(1).optional().describe("集成评审轮次，默认 1；真实轮次由服务端记录"),
          issues: z.string().optional().describe("上一轮集成评审的阻塞问题"),
        },
        async (toolArgs) => runSwarmTool("swarm_integration_review", toolArgs as Record<string, unknown>, deps),
      ),
      tool(
        "swarm_field_guide",
        "读取或追加跨单元共享的 field guide（共享决策文件）。",
        {
          action: z.enum(["read", "append"]).describe("read 读取；append 追加"),
          text: z.string().optional().describe('action="append" 时要追加的内容'),
        },
        async (toolArgs) => runSwarmTool("swarm_field_guide", toolArgs as Record<string, unknown>, deps),
      ),
      tool(
        "swarm_report_state",
        "返回结束报告素材：单元结论、合并顺序、集成结论和拆解次数。",
        {},
        async (toolArgs) => runSwarmTool("swarm_report_state", toolArgs as Record<string, unknown>, deps),
      ),
    ],
  });
}
