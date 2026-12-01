import type { Phase, Session } from "./api";

/**
 * 项目活动灯的逻辑。只关心「哪些会话仍在推进」「哪些会话正在运行」以及每个项目
 * 有几个这样的会话，不依赖 React/DOM，方便单独测试。
 */

/**
 * 活跃会话 id → 所属项目 id；项目 id → 活跃会话数（只保留 > 0）；
 * running 是其中真正在运行（phase 为 running）的会话，用于项目列表灯的呼吸效果。
 */
export interface ProjectActivity {
  readonly sessions: ReadonlyMap<string, string>;
  readonly counts: ReadonlyMap<string, number>;
  readonly running: ReadonlyMap<string, string>;
}

/** queued / running / needs_input 视为仍在推进。 */
export function isActivePhase(phase: Phase): boolean {
  return phase === "queued" || phase === "running" || phase === "needs_input";
}

/** 只有 running 表示 agent 正在干活；排队或等待确认时灯保持常亮。 */
export function isRunningPhase(phase: Phase): boolean {
  return phase === "running";
}

export function emptyActivity(): ProjectActivity {
  return { sessions: new Map(), counts: new Map(), running: new Map() };
}

/**
 * 对一条会话事件做增量更新。removed 或 phase 不再活跃时移除该会话；
 * 活跃时按当前项目计数（id 换项目要先从旧项目减掉）。
 * 状态没有变化时返回原对象（引用相等），方便调用方跳过重渲染。
 */
export function applyActivity(
  state: ProjectActivity,
  event: Pick<Session, "id" | "projectId" | "phase" | "updatedAt" | "removed">,
): ProjectActivity {
  const previous = state.sessions.get(event.id);
  const wasRunning = state.running.has(event.id);
  const active = !event.removed && isActivePhase(event.phase);
  const running = !event.removed && isRunningPhase(event.phase);

  if (!active) {
    if (previous === undefined) return state;
    const sessions = new Map(state.sessions);
    sessions.delete(event.id);
    const counts = new Map(state.counts);
    const left = (counts.get(previous) ?? 1) - 1;
    if (left > 0) counts.set(previous, left);
    else counts.delete(previous);
    // running 是 sessions 的子集，会话不再活跃时一定也要移出 running。
    let runningNext: ReadonlyMap<string, string> = state.running;
    if (wasRunning) {
      const next = new Map(state.running);
      next.delete(event.id);
      runningNext = next;
    }
    return { sessions, counts, running: runningNext };
  }

  // 仍在同一项目且运行状态没变，灯不需要更新。
  if (previous === event.projectId && wasRunning === running) return state;

  const sessions = new Map(state.sessions);
  const counts = new Map(state.counts);
  if (previous !== undefined) {
    const left = (counts.get(previous) ?? 1) - 1;
    if (left > 0) counts.set(previous, left);
    else counts.delete(previous);
  }
  sessions.set(event.id, event.projectId);
  counts.set(event.projectId, (counts.get(event.projectId) ?? 0) + 1);

  let runningNext: ReadonlyMap<string, string> = state.running;
  // 运行状态变化，或运行中的会话换了项目，都要更新 running 里的项目归属。
  if (running !== wasRunning || (running && state.running.get(event.id) !== event.projectId)) {
    const next = new Map(state.running);
    if (running) next.set(event.id, event.projectId);
    else next.delete(event.id);
    runningNext = next;
  }
  return { sessions, counts, running: runningNext };
}

/**
 * 用整表快照重建状态，再重放请求期间收到的 SSE 事件。
 * 事件可能比快照旧（HTTP 响应与 SSE 通道到达顺序不保证）：
 * - removed 事件一律应用；
 * - 非 removed 事件只在该 id 不在快照里、或 event.updatedAt 严格大于快照里的 updatedAt 时应用，
 *   避免旧事件把较新的快照状态改回去。
 */
export function mergeActivity(
  snapshot: Iterable<Pick<Session, "id" | "projectId" | "phase" | "updatedAt">>,
  events: Iterable<Pick<Session, "id" | "projectId" | "phase" | "updatedAt" | "removed">>,
): ProjectActivity {
  // 快照可能是一次性迭代器，先物化一份并记录 updatedAt 供事件比对。
  const known = new Map<string, Pick<Session, "id" | "projectId" | "phase" | "updatedAt">>();
  const sessions = new Map<string, string>();
  const counts = new Map<string, number>();
  const running = new Map<string, string>();
  for (const item of snapshot) {
    if (known.has(item.id)) continue;
    known.set(item.id, item);
    if (!isActivePhase(item.phase)) continue;
    sessions.set(item.id, item.projectId);
    counts.set(item.projectId, (counts.get(item.projectId) ?? 0) + 1);
    if (isRunningPhase(item.phase)) running.set(item.id, item.projectId);
  }

  let state: ProjectActivity = { sessions, counts, running };
  for (const event of events) {
    const previous = known.get(event.id);
    // ISO 8601 时间串按字典序比较与时间先后一致。
    if (!event.removed && previous && event.updatedAt <= previous.updatedAt) continue;
    state = applyActivity(state, event);
  }
  return state;
}

/** 当前有活跃会话的项目 id 集合。 */
export function activeProjectIds(state: ProjectActivity): Set<string> {
  return new Set(state.counts.keys());
}

/** 当前有会话正在运行的项目 id 集合，用于项目列表灯的呼吸效果。 */
export function runningProjectIds(state: ProjectActivity): Set<string> {
  return new Set(state.running.values());
}
