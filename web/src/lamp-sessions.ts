import type { Session } from "./api";
import { isActivePhase } from "./project-activity";

/**
 * 项目列表灯的会话数据更新。项目灯只关心会话所属项目、分支、阶段和本轮
 * 开始时间；流式输出会让 updatedAt / summary 等字段持续变化，但灯不需要
 * 跟着每条流式事件重渲染或重新探测 git。
 */

/** 影响项目灯的会话字段签名。 */
function lampSignature(session: Pick<Session, "projectId" | "branch" | "phase" | "runStartedAt">): string {
  return [
    session.projectId,
    session.branch ?? "",
    session.phase,
    session.runStartedAt ?? "",
  ].join("\0");
}

export interface LampSessionEventResult {
  sessions: Session[];
  /** 会话数组是否发生变化（引用变化）。 */
  changed: boolean;
  /** 是否需要重新拉取项目的合入/未提交改动状态。 */
  probe: boolean;
  /** 是否应立即探测（新会话、删除、活跃状态切换），否则可以防抖。 */
  urgent: boolean;
}

/**
 * 把一条实时会话事件应用到项目灯会话表。只在与灯相关的字段变化时替换
 * 数组；删除、新会话、活跃/非活跃切换要求立即重新探测分支状态。
 */
export function applyLampSessionEvent(
  sessions: readonly Session[],
  event: Session,
): LampSessionEventResult {
  const index = sessions.findIndex((item) => item.id === event.id);
  if (event.removed) {
    if (index < 0) return { sessions: sessions as Session[], changed: false, probe: false, urgent: false };
    return {
      sessions: sessions.filter((item) => item.id !== event.id),
      changed: true,
      probe: true,
      urgent: true,
    };
  }
  if (index < 0) {
    return {
      sessions: [...sessions, event],
      changed: true,
      probe: true,
      urgent: true,
    };
  }
  const previous = sessions[index];
  if (!previous) return { sessions: sessions as Session[], changed: false, probe: false, urgent: false };
  if (lampSignature(previous) === lampSignature(event)) {
    return { sessions: sessions as Session[], changed: false, probe: false, urgent: false };
  }
  const next = sessions.slice();
  next[index] = event;
  const activeChanged = isActivePhase(previous.phase) !== isActivePhase(event.phase);
  return {
    sessions: next,
    changed: true,
    probe: true,
    urgent: activeChanged
      || previous.branch !== event.branch
      || previous.projectId !== event.projectId,
  };
}

/**
 * 整表快照到达时，把请求期间收到的 SSE 事件重放上去；较旧的事件不覆盖
 * 快照里更新的会话，removed 事件删除对应会话。
 */
export function mergeLampSessionSnapshot(
  snapshot: readonly Session[],
  events: Iterable<Session>,
): Session[] {
  const byId = new Map<string, Session>();
  for (const session of snapshot) byId.set(session.id, session);
  for (const event of events) {
    if (event.removed) {
      byId.delete(event.id);
      continue;
    }
    const previous = byId.get(event.id);
    if (previous && event.updatedAt <= previous.updatedAt) continue;
    byId.set(event.id, event);
  }
  return [...byId.values()];
}
