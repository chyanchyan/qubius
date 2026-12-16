import type { Transcript } from "./api";
import { summarizeTool } from "./tool-summary";

/**
 * 每个工具步骤的说明：从现有 transcript 在渲染时推导，不改写持久化格式。
 *
 * 优先级：伴随的 assistant 正文 > 紧邻在前的 thinking 摘要 > 工具输入摘要。
 * 连续的工具调用共享同一条正文/thinking 说明；碰到用户消息、评审或新的
 * 正文/thinking 时重新配对，不会跨边界乱配。
 */
export type StepCaptionSource = "text" | "thinking" | "tool";

export interface StepCaption {
  source: StepCaptionSource;
  /** 一行可展示的说明；正文来源保留原正文，thinking 摘要已折叠截断。 */
  text: string;
}

/** thinking 摘要默认长度上限（含省略号）。 */
export const THINKING_CAPTION_MAX = 120;

/** 把 thinking 压成一行：取首个非空行，折叠空白，超长截断并加省略号。 */
export function thinkingCaption(text: string, max = THINKING_CAPTION_MAX): string {
  if (typeof text !== "string") return "";
  const firstLine = text
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .find(Boolean);
  if (!firstLine) return "";
  return truncateCaption(firstLine, max);
}

function truncateCaption(text: string, max: number): string {
  if (!Number.isFinite(max) || max < 1) return "";
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  if (max === 1) return "…";
  return `${chars.slice(0, max - 1).join("")}…`;
}

/** 连续可见条目的回调状态：当前正文/思考待配对的说明，以及当前工具 run 的说明。 */
function isVisible(item: Transcript): boolean {
  if (item.role === "user" || item.role === "tool") return true;
  return Boolean(item.text);
}

/**
 * 为 transcript 里每个工具条目推导步骤说明，返回按条目 id 索引的 Map。
 * 只读 transcript，不依赖服务端新增字段；旧会话数据同样适用。
 */
export function deriveStepCaptions(
  items: Transcript[],
  cwd?: string,
): Map<string, StepCaption> {
  const captions = new Map<string, StepCaption>();
  /** 紧邻在工具/思考前、可供后续工具使用的说明。 */
  let pending: StepCaption | null = null;
  /** 当前连续工具 run 共享的说明；没有时为 null（各工具用自己的输入摘要）。 */
  let runCaption: StepCaption | null = null;
  let inToolRun = false;

  for (const item of items) {
    if (!isVisible(item)) continue;
    if (item.role === "user") {
      pending = null;
      runCaption = null;
      inToolRun = false;
      continue;
    }
    if (item.role === "tool") {
      if (!inToolRun) {
        runCaption = pending;
        inToolRun = true;
      }
      const caption = runCaption ?? toolCaption(item, cwd);
      captions.set(item.id, caption);
      continue;
    }
    if (item.kind === "thinking") {
      const summary = thinkingCaption(item.text);
      pending = summary ? { source: "thinking", text: summary } : null;
      runCaption = null;
      inToolRun = false;
      continue;
    }
    if (item.kind === "review") {
      pending = null;
      runCaption = null;
      inToolRun = false;
      continue;
    }
    // assistant 正文（含计划等非思考/评审的 assistant 条目）。
    const body = item.text.trim();
    pending = body ? { source: "text", text: body } : null;
    runCaption = null;
    inToolRun = false;
  }
  return captions;
}

function toolCaption(item: Transcript, cwd?: string): StepCaption {
  const summary = summarizeTool(item.toolName || "工具", item.text || "", cwd);
  return { source: "tool", text: summary };
}

/**
 * 工具行上需要额外渲染的说明文案：正文来源已经由紧邻的 AssistantRow 展示，
 * 工具摘要来源已经在工具行的摘要（tool-extra）里展示，都不重复渲染；
 * 只有 thinking 摘要需要补到工具行上。
 */
export function toolRowCaption(caption: StepCaption | undefined): string {
  if (!caption) return "";
  return caption.source === "thinking" ? caption.text : "";
}

/**
 * 折叠摘要行上显示当前/最近一步的说明：正文来源由上方正文行体现，不重复；
 * thinking 摘要和工具摘要都显示出来。
 */
export function summaryCaption(caption: StepCaption | undefined): string {
  if (!caption) return "";
  return caption.source === "text" ? "" : caption.text;
}
