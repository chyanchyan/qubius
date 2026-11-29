import type { Session, Transcript } from "./api";

/** 「继续上次」实际要重跑的东西。 */
export type ContinueKind = "discussion" | "role" | "message";

/**
 * 选择「继续上次」的目标：
 * - 有参与者的讨论会话直接重跑讨论，不发「继续」正文；
 * - 当前工作流仍是 prl-role 且保留了团队时重跑整支团队；
 * - 其余情况发普通「继续」消息（沿用 workflow.skill）。
 *
 * 必须同时看 workflow.skill：角色团队跑完后用户切到普通/plan/ser，
 * roleRun 可能还留着上一轮的团队，点继续不能误触发改代码的角色运行。
 */
export function continueKind(session: Session): ContinueKind {
  if (session.discussion && session.discussion.participants.length > 0) return "discussion";
  if (session.workflow?.skill === "prl-role" && session.roleRun?.team) return "role";
  return "message";
}

/**
 * 失败是不是调用超时：超时后应「重试」同一轮请求，而不是补一条「继续」文案。
 * 包括服务端换过的中文提示（超过 N 秒没有响应 / 调用超时），以及超时中止 SDK
 * 子进程时它抛出的原始消息——用户手动停止会记成 stopped，不会走到这里。
 */
export function shouldRetryFailure(message: string | undefined): boolean {
  if (!message) return false;
  return /超过\s*\d+\s*秒没有响应|超时|timed?\s*out|aborted by user/i.test(message);
}

/**
 * 「重试」要重新发送的消息：记录里最后一条用户消息，并且服务端认为它可以回滚
 * （有 SDK 检查点）。不支持回滚时返回 undefined，调用方退回「继续上次」。
 */
export function findRetryMessage(messages: readonly Transcript[]): Transcript | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const item = messages[index];
    if (!item || item.role !== "user") continue;
    return item.rewindable === true ? item : undefined;
  }
  return undefined;
}
