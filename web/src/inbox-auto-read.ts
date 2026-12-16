import type { Phase } from "./api";
import { markInboxRead } from "./api-inbox";
import { notifyInboxChanged } from "./inbox-attention";

/**
 * 会话在当前窗口里结束时自动标已读。
 *
 * 用户正盯着这条会话（详情页就开在这个窗口），运行结束的一瞬间把未读
 * 标出来只会打扰：内容已经看过了。这里只标记当前会话，不影响其他会话。
 */

/** 一轮运行真正落定；queued/running/needs_input/setup 都还会继续推进。 */
export const TERMINAL_PHASES: ReadonlySet<Phase> = new Set<Phase>([
  "completed",
  "failed",
  "stopped",
]);

/**
 * 是否需要自动标已读：从非终态进入终态才算“在窗口里结束”。
 * - previous 未知（页面刚到、还没有任何快照）时返回 false：直接打开一个
 *   早已结束的会话不应该改变它的未读状态。
 * - 终态之间的抖动（例如 completed 后又补一次 failed）不重复触发。
 */
export function shouldAutoReadInbox(
  previous: Phase | null | undefined,
  next: Phase,
): boolean {
  if (!previous || TERMINAL_PHASES.has(previous)) return false;
  return TERMINAL_PHASES.has(next);
}

/** 服务端未读条目的稳定 id，与 server/src/inbox.ts 的 sessionItemId 一致。 */
export function sessionInboxId(sessionId: string): string {
  return `session:${sessionId}`;
}

/**
 * 把会话条目标为已读并通知其他页面刷新未读状态；失败静默。
 * 自动已读只是顺手清理提醒，失败时未读胶囊仍会照常显示。
 */
export async function autoReadSessionInbox(sessionId: string): Promise<void> {
  if (!sessionId) return;
  try {
    await markInboxRead([sessionInboxId(sessionId)]);
    notifyInboxChanged();
  } catch {
    // 网络抖动或服务端暂时不可用时忽略；下一次打开会话或刷新仍可看到该条目。
  }
}
