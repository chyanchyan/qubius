import { query } from "@anthropic-ai/claude-agent-sdk";
import { callAgyText, type AgyTextDeps } from "./agy.js";
import { callCliText, type CliAgentDeps } from "./cli-agent.js";
import { callCursorText, type CursorTextDeps } from "./cursor.js";
import { createSdkDiscussant, discussantText, discussantUsage } from "./discussion.js";
import type { Effort, ProviderCliConfig, ProviderKind, TokenUsage } from "./types.js";

/**
 * 普通对话里的「主模型规划」。
 *
 * 普通对话可以由主模型（会话选定的接口/模型，可以是纯文本接口）先思考并给出
 * 执行计划，再交给执行模型运行 SDK 工具循环。主模型只做一次纯文本调用：
 * agy / cursor 接口走严格纯文本的 CLI，其他接口走一次无工具的 SDK 调用。
 * 主模型看不到工作区，所以调用方要把对话上下文和用户请求一起交给它。
 */

/** 主模型单次规划的最长等待时间；高 effort 模型可能跑几分钟。 */
export const PLANNER_TIMEOUT_MS = 600_000;

/** 发给主模型的系统提示：强调只做规划，不假装能读文件或执行。 */
export const PLANNER_SYSTEM_PROMPT = [
  "你是本次对话的主模型，负责思考并制定执行计划。",
  "- 你不能调用任何工具，也看不到用户的工作区；执行模型会按你的计划实际操作。",
  "- 结合对话上下文理解用户真正要达成的结果，给出清晰、可执行的计划：要检查或修改什么、按什么顺序、如何验证。",
  "- 需要用户确认的取舍要明确写出来；信息不足时指出执行模型应先调查什么。",
  "- 不要寒暄，不要假装已经执行；只输出计划本身。",
].join("\n");

/** 注入执行模型系统提示的说明；只在会话配置了执行模型时追加。 */
export const EXECUTOR_PROMPT_HINT = [
  "本次对话由执行模型运行：主模型负责思考并给出计划，你负责实际调用工具、修改文件和执行命令。",
  "每条普通用户消息会附上【主模型执行计划】，请按计划执行；如果计划与实际不符，可以调整，但要在最终回复里说明原因。",
  "如果本轮是主模型协作（消息里有【prl 主模型协作】/【ser 主模型协作】/【plan 主模型协作】之一的说明），以该说明为准：不会附执行计划，按执行模型的探索→consult_primary 流程操作。",
  "最终回复要说明实际完成了什么、验证结果和遗留问题。",
].join("\n");

/** 一次主模型规划调用：system prompt 和正文由 server 拼好，交给具体接口执行。 */
export interface PlannerConsultInput {
  systemPrompt: string;
  prompt: string;
  signal: AbortSignal;
}

/** 规划结果；纯文本 CLI 可能带回真实 usage（agy / cursor），没有时省略。 */
export interface PlannerConsultResult {
  text: string;
  usage?: TokenUsage;
}

export type PlannerConsult = (input: PlannerConsultInput) => Promise<PlannerConsultResult>;

export interface PlannerConsultOptions {
  providerId: string;
  providerName: string;
  model: string;
  effort: Effort;
  cwd: string;
  providerKindOf?: (providerId: string) => ProviderKind;
  credential: (providerId: string) => { apiKey: string; baseUrl: string };
  /** Cursor 接口的 API key；空串/缺省表示继承服务环境的 CURSOR_API_KEY。 */
  apiKey?: string;
  /** 便于测试注入假 runner/findAgy；agy 接口使用。 */
  agy?: AgyTextDeps;
  /** 便于测试注入假 runner/findCursor；cursor 接口使用。 */
  cursor?: CursorTextDeps;
  /** 通用 CLI 接口的执行配置和可注入 runner；cli 接口使用。 */
  cliConfig?: (providerId: string) => ProviderCliConfig | undefined;
  cli?: CliAgentDeps;
  /** 便于测试注入假 query；普通接口使用。 */
  queryFn?: typeof query;
}

/**
 * 按接口类型创建主模型规划调用：agy / cursor 走严格纯文本 CLI，其他接口走一次
 * 无工具的 SDK 调用（和讨论发言相同的只读实现）。
 */
export function createPlannerConsult(options: PlannerConsultOptions): PlannerConsult {
  if (options.providerKindOf?.(options.providerId) === "agy") {
    return async (input) => {
      const result = await callAgyText(options.agy ?? {}, {
        model: options.model,
        systemPrompt: input.systemPrompt,
        prompt: input.prompt,
        timeoutMs: PLANNER_TIMEOUT_MS,
        signal: input.signal,
      });
      return { text: result.text, ...(result.usage ? { usage: result.usage } : {}) };
    };
  }
  if (options.providerKindOf?.(options.providerId) === "cursor") {
    return async (input) => {
      const result = await callCursorText(options.cursor ?? {}, {
        model: options.model,
        systemPrompt: input.systemPrompt,
        prompt: input.prompt,
        timeoutMs: PLANNER_TIMEOUT_MS,
        signal: input.signal,
        ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {}),
      });
      return { text: result.text, ...(result.usage ? { usage: result.usage } : {}) };
    };
  }
  if (options.providerKindOf?.(options.providerId) === "cli") {
    const config = options.cliConfig?.(options.providerId);
    if (!config) throw new Error("CLI 接口缺少执行配置，请到设置页填写可执行文件和参数");
    return async (input) => {
      const result = await callCliText(options.cli ?? {}, {
        config,
        model: options.model,
        systemPrompt: input.systemPrompt,
        prompt: input.prompt,
        timeoutMs: PLANNER_TIMEOUT_MS,
        signal: input.signal,
      });
      return { text: result.text, ...(result.usage ? { usage: result.usage } : {}) };
    };
  }
  const discussant = createSdkDiscussant({
    credential: options.credential,
    ...(options.queryFn ? { queryFn: options.queryFn } : {}),
    timeoutMs: PLANNER_TIMEOUT_MS,
  });
  return async (input) => {
    const result = await discussant({
      participant: {
        name: options.providerName,
        providerId: options.providerId,
        providerName: options.providerName,
        model: options.model,
        effort: options.effort,
      },
      kind: "answer",
      round: 1,
      systemPrompt: input.systemPrompt,
      prompt: input.prompt,
      cwd: options.cwd,
      signal: input.signal,
    });
    // 普通 SDK 接口的规划同样要把用量带回给运行时记账。
    const usage = discussantUsage(result);
    return { text: discussantText(result), ...(usage ? { usage } : {}) };
  };
}

/** 把对话上下文和当前请求拼成主模型的输入。 */
export function plannerPrompt(request: string, context?: string): string {
  const background = context?.trim();
  const body = request.trim() || "（用户只发送了图片，没有文字说明）";
  if (!background) return `当前用户请求：\n${body}\n\n请给出执行计划。`;
  return [
    "以下是此前的对话记录（可能省略了更早的部分）：",
    background,
    `当前用户请求：\n${body}`,
    "请给出执行计划。",
  ].join("\n\n");
}

/** 把规划错误格式化成给用户和执行模型看的文本；redact 用于脱敏接口密钥。 */
export function plannerErrorMessage(
  error: unknown,
  redact?: (text: string) => string,
): string {
  const detail = error instanceof Error ? error.message : String(error);
  return `主模型规划失败：${redact ? redact(detail) : detail}`;
}

/**
 * 拼在 SDK 用户消息正文前面的执行说明。它不是用户消息本身，前端记录里只保留
 * 用户原文；执行模型会把它和原始请求一起读到。
 */
export function executorPlanInstruction(
  plan: string,
  planner: { providerName: string; model: string },
): string {
  return [
    `【主模型执行计划（${planner.providerName} / ${planner.model}）】`,
    plan.trim(),
    "【执行要求】",
    "你是执行模型。请按上述计划使用工具完成用户请求；计划与实际不符时可以调整，但要在最终回复里说明原因。",
  ].join("\n");
}

/** 规划失败时仍然让执行模型继续干活的说明。 */
export function executorPlanFailureInstruction(detail: string): string {
  return [
    "【主模型规划失败】",
    detail.trim(),
    "执行模型请直接按用户请求自行判断和执行，并在最终回复里说明没有拿到主模型计划。",
  ].join("\n");
}
