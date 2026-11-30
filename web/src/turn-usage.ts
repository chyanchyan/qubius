import type { DiscussionState, TokenUsage, Transcript } from "./api";
import {
  formatCompactTokens,
  hasTokenUsage,
  inputTokenTotal,
  safeTokenCount,
} from "./format";
import { estimateTokens } from "./thinking";

/**
 * 精简档运行指示里的实时 token 计数。
 *
 * 统计范围是「本轮」：最后一条用户消息之后的所有条目。
 * - 已完成的模型调用用服务端回传的真实 usage；
 * - 还没有 usage 的条目（流式中的思考/正文、工具输入）按字符估算输出。
 *
 * 估算只保留在最后一条 usage 之后：一次调用的 usage 已经包含同段里思考与
 * 工具输入产生的输出，把前面的估算继续留着会重复计算。代价是只有工具、没有
 * 文字输出的调用（服务端不落 usage）会被下一次调用覆盖掉，这里宁可少算也不
 * 重复算。
 */
export function currentTurnUsage(messages: readonly Transcript[]): TokenUsage | undefined {
  const start = turnStart(messages);
  const usage: TokenUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let estimated = 0;
  for (let index = start; index < messages.length; index += 1) {
    const item = messages[index];
    if (item.role === "assistant" && hasTokenUsage(item.usage)) {
      usage.input += safeTokenCount(item.usage.input);
      usage.output += safeTokenCount(item.usage.output);
      usage.cacheRead += safeTokenCount(item.usage.cacheRead);
      usage.cacheWrite += safeTokenCount(item.usage.cacheWrite);
      // 这次调用的真实用量已经覆盖同一段里尚未落定的估算。
      estimated = 0;
      continue;
    }
    if (item.role === "user") continue;
    estimated += estimateTokens(item.text);
  }
  usage.output += estimated;
  if (usage.input === 0 && usage.output === 0 && usage.cacheRead === 0 && usage.cacheWrite === 0) {
    return undefined;
  }
  return usage;
}

/** 本轮起点：最后一条用户消息之后；没有用户消息（旧数据/自动触发）从第一条算起。 */
function turnStart(messages: readonly Transcript[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === "user") return index + 1;
  }
  return 0;
}

/**
 * 本轮正在使用的模型：最后一条带 model 的本轮 assistant 条目。
 *
 * 切换模型从下一轮生效，所以轮次进行中 `session.model` 可能已经是下一轮的配置；
 * 运行指示要显示这一轮实际在跑的模型。还没有任何带 model 的条目时返回
 * undefined，由调用方回退到 `session.model`。
 */
export function currentTurnModel(messages: readonly Transcript[]): string | undefined {
  const start = turnStart(messages);
  for (let index = messages.length - 1; index >= start; index -= 1) {
    const item = messages[index];
    // 计划和评审由主模型产出，不代表当前正在执行工具循环的模型：
    // 有执行模型时，运行指示要显示执行模型。
    if (item.role === "assistant" && item.model && item.kind !== "plan" && item.kind !== "review") {
      return item.model;
    }
  }
  return undefined;
}

/**
 * 主模型规划已等待的时长：60 秒内显示秒，更长时显示分秒。
 * startedAt 非法（旧服务端/手改数据）时返回 undefined。
 */
export function formatPlanningElapsed(startedAt: string, now = Date.now()): string | undefined {
  const start = Date.parse(startedAt);
  if (!Number.isFinite(start)) return undefined;
  const seconds = Math.max(0, Math.floor((now - start) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
}

/**
 * 讨论运行中当前发言者使用的模型。讨论允许每个参与者配不同模型，运行指示
 * 不能沿用会话自身的 model（那是主对话的配置）；没有正在发言的参与者时返回
 * undefined，由调用方继续回退。
 */
export function activeDiscussionModel(
  discussion: Pick<DiscussionState, "phase" | "participants" | "activeIndex"> | undefined,
): string | undefined {
  if (!discussion || discussion.phase !== "running") return undefined;
  if (discussion.activeIndex === undefined) return undefined;
  return discussion.participants[discussion.activeIndex]?.model;
}

/**
 * 运行指示里的用量标签：还没有真实调用时输入为 0，只显示已经产生的输出，
 * 避免出现「↑0」。一旦有调用完成，就和消息元信息一样显示 ↑输入 ↓输出。
 */
export function formatTurnUsageLabel(usage: TokenUsage): string {
  const input = inputTokenTotal(usage);
  const output = safeTokenCount(usage.output);
  if (input > 0) return `↑${formatCompactTokens(input)} ↓${formatCompactTokens(output)}`;
  return `↓${formatCompactTokens(output)}`;
}
