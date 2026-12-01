import type { Session, Subagent, SwarmWorkflowState } from "./api";
import { parseAgentTag } from "./workflow-progress";

/**
 * swarm 集群底部进度条的纯逻辑。
 *
 * 服务端在 `session.workflow.swarm` 里逐项下发拆解、评审、合并和集成进度；
 * 开发子任务沿用 `[wf:swarm:i/n:dev]` 标签，通过 `session.subagents` 收集。
 * 这里只做派生，不依赖 React/DOM，方便单独测试。
 */

export type SwarmPhase =
  | "explore"
  | "decompose"
  | "develop"
  | "review"
  | "merge"
  | "integrate"
  | "done"
  | "failed"
  | "stopped"
  | "paused";

export interface SwarmUnitProgress {
  index: number;
  title: string;
  dev: "pending" | "running" | "done" | "failed";
  review: "pending" | "waiting" | "running" | "changes" | "passed" | "failed";
  merge: "pending" | "merged" | "conflict" | "failed";
  rounds: number;
}

export interface SwarmProgress {
  phase: SwarmPhase;
  phaseLabel: string;
  detail: string;
  units: SwarmUnitProgress[];
  unitTotal: number;
  doneUnits: number;
  mergedUnits: number;
  integrationVerdict?: "pass" | "changes" | "unknown";
  elapsedMs: number;
  active: boolean;
  paused: boolean;
  failed: boolean;
  stopped: boolean;
  message?: string;
}

const PHASE_LABELS: Record<SwarmPhase, string> = {
  explore: "探索代码",
  decompose: "拆解任务",
  develop: "并行开发",
  review: "并行评审",
  merge: "按依赖合并",
  integrate: "集成评审",
  done: "完成",
  failed: "失败",
  stopped: "已停止",
  paused: "等待确认",
};

const INTEGRATION_LABELS: Record<"pass" | "changes" | "unknown", string> = {
  pass: "集成通过",
  changes: "集成需修改",
  unknown: "集成结论未知",
};

function parseTime(value?: string): number | undefined {
  if (!value) return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function verdictOf(
  swarm: SwarmWorkflowState | undefined,
  index: number,
): "pass" | "changes" | "unknown" | undefined {
  const value = swarm?.verdicts?.[String(index)];
  return value === "pass" || value === "changes" || value === "unknown" ? value : undefined;
}

function roundsOf(swarm: SwarmWorkflowState | undefined, index: number): number {
  const value = swarm?.rounds?.[`review_unit:${index}`];
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : 0;
}

function isMerged(swarm: SwarmWorkflowState | undefined, index: number): boolean {
  if (!Array.isArray(swarm?.merged)) return false;
  return swarm.merged.some((item) => String(item) === String(index));
}

/**
 * mergeFailed 是否指向这个单元。服务端可能只给单元下标，也可能给一段说明，
 * 这里同时接受 `2`、`单元 2`、`unit 2`、`#2` 和说明里独立出现的数字。
 */
function mergeFailedFor(swarm: SwarmWorkflowState | undefined, index: number): boolean {
  const text = swarm?.mergeFailed;
  if (typeof text !== "string" || !text.trim()) return false;
  if (text.trim() === String(index)) return true;
  return new RegExp(`(?:^|[^0-9])${index}(?![0-9])`).test(text);
}

/** 本轮 swarm 的开发子任务；按 `workflowAt` 归属到当前工作流。 */
function devAgentsOf(session: Session, startedAt: string | undefined): Subagent[] {
  const agents = Array.isArray(session.subagents) ? session.subagents : [];
  return agents.filter((agent) => {
    if (agent.workflowAt !== startedAt) return false;
    const tag = parseAgentTag(agent.description);
    return tag !== null && tag.skill === "swarm" && tag.role === "dev" && tag.unit !== "final";
  });
}

function devAgentsFor(agents: Subagent[], index: number): Subagent[] {
  return agents.filter((agent) => {
    const tag = parseAgentTag(agent.description);
    return tag !== null && tag.unit === index;
  });
}

/** 从拆解状态和开发标签里推断单元总数；缺失或非法时为 0，绝不抛出。 */
function deriveUnitTotal(
  swarm: SwarmWorkflowState | undefined,
  agents: Subagent[],
): number {
  let total = 0;
  if (typeof swarm?.unitCount === "number" && Number.isInteger(swarm.unitCount) && swarm.unitCount > 0) {
    total = swarm.unitCount;
  }
  const bump = (value: number) => {
    if (Number.isInteger(value) && value > 0) total = Math.max(total, value);
  };
  if (isRecord(swarm?.units)) {
    for (const key of Object.keys(swarm.units)) bump(Number(key));
  }
  if (isRecord(swarm?.verdicts)) {
    for (const key of Object.keys(swarm.verdicts)) bump(Number(key));
  }
  if (isRecord(swarm?.rounds)) {
    for (const key of Object.keys(swarm.rounds)) {
      const match = /^review_unit:(\d+)$/.exec(key);
      if (match) bump(Number(match[1]));
    }
  }
  if (Array.isArray(swarm?.merged)) {
    for (const item of swarm.merged) bump(Number(item));
  }
  for (const agent of agents) {
    const tag = parseAgentTag(agent.description);
    if (!tag || tag.skill !== "swarm" || tag.unit === "final") continue;
    bump(tag.unit);
    bump(tag.total);
  }
  return total;
}

/** 开发子任务状态；取最后一次运行，停止也按失败处理（没有单独的 stopped 状态）。 */
function devStatusFor(agents: Subagent[], index: number): SwarmUnitProgress["dev"] {
  const matches = devAgentsFor(agents, index);
  const agent = matches[matches.length - 1];
  if (!agent) return "pending";
  if (agent.status === "completed") return "done";
  if (agent.status === "running") return "running";
  return "failed";
}

/**
 * 本轮是否已有该单元的评审消息。只看当前 workflow.startedAt 之后的消息，
 * 避免上一轮 swarm/prl 的评审让新一轮的单元提前显示「待评审」。
 */
function hasUnitReviewMessage(session: Session, index: number, startedAt: string): boolean {
  const messages = Array.isArray(session.messages) ? session.messages : [];
  const startedMs = parseTime(startedAt);
  return messages.some((message) => {
    if (message.kind !== "review" || message.review?.unit?.index !== index) return false;
    const atMs = parseTime(message.at);
    if (atMs === undefined) return false;
    return startedMs === undefined || atMs >= startedMs;
  });
}

function reviewStatusFor(
  session: Session,
  swarm: SwarmWorkflowState | undefined,
  index: number,
  startedAt: string,
): SwarmUnitProgress["review"] {
  const verdict = verdictOf(swarm, index);
  if (verdict === "pass") return "passed";
  if (verdict === "changes") return "changes";
  const planning = session.planning;
  if (planning?.stage === "review_unit" && planning.unitIndex === index) return "running";
  if (verdict === "unknown") return "waiting";
  if (hasUnitReviewMessage(session, index, startedAt)) return "waiting";
  return "pending";
}

/** 下一个应合并的单元：未合并、依赖都已合并，按编号升序取第一个。 */
function pendingMergeIndex(
  swarm: SwarmWorkflowState | undefined,
  unitTotal: number,
): number | undefined {
  if (!swarm?.decomposed || unitTotal <= 0) return undefined;
  const merged = new Set((swarm.merged ?? []).map(String));
  const depsFor = (index: number): number[] => {
    const fromState = swarm.dependsOn?.[String(index)];
    if (Array.isArray(fromState)) return fromState;
    return swarm.unitsMeta?.[String(index)]?.dependsOn ?? [];
  };
  for (let index = 1; index <= unitTotal; index += 1) {
    if (merged.has(String(index))) continue;
    if (depsFor(index).every((dep) => merged.has(String(dep)))) return index;
  }
  return undefined;
}

/** 自动合并失败后 mergeConflicts 已回滚，但还没标记 mergeFailed：该单元显示冲突。 */
function hasPendingConflict(
  swarm: SwarmWorkflowState | undefined,
  index: number,
  nextIndex: number | undefined,
): boolean {
  const conflicts = Array.isArray(swarm?.mergeConflicts) ? swarm.mergeConflicts : [];
  return conflicts.length > 0
    && nextIndex === index
    && !isMerged(swarm, index)
    && !(typeof swarm?.mergeFailed === "string" && swarm.mergeFailed.trim());
}

function mergeStatusFor(
  swarm: SwarmWorkflowState | undefined,
  index: number,
  nextIndex: number | undefined,
): SwarmUnitProgress["merge"] {
  if (mergeFailedFor(swarm, index)) {
    const conflicts = Array.isArray(swarm?.mergeConflicts) ? swarm.mergeConflicts : [];
    return conflicts.length > 0 ? "conflict" : "failed";
  }
  if (isMerged(swarm, index)) return "merged";
  if (hasPendingConflict(swarm, index, nextIndex)) return "conflict";
  return "pending";
}

function titleFor(agents: Subagent[], index: number): string {
  const matches = devAgentsFor(agents, index);
  for (const agent of matches) {
    const tag = parseAgentTag(agent.description);
    if (tag?.title) return tag.title;
  }
  return "";
}

function failureMessage(session: Session, swarm: SwarmWorkflowState | undefined): string {
  if (typeof swarm?.mergeFailed === "string" && swarm.mergeFailed.trim()) {
    const parts = [`合并失败：${swarm.mergeFailed}`];
    const conflicts = Array.isArray(swarm.mergeConflicts) ? swarm.mergeConflicts : [];
    if (conflicts.length > 0) parts.push(`冲突文件：${conflicts.join("、")}`);
    return parts.join("；");
  }
  if (session.lastError) return `本轮失败：${session.lastError}`;
  return "本轮失败";
}

function pauseMessage(session: Session): string {
  const tool = session.pending?.toolName;
  return tool ? `等待确认 · ${tool}` : "等待确认";
}

/** 仅有状态、没有拆解单元时，判断本轮是否已经进入拆解阶段。 */
function sawPlanMessage(session: Session, startedAt: string): boolean {
  const messages = Array.isArray(session.messages) ? session.messages : [];
  const startedMs = parseTime(startedAt);
  return messages.some((message) => {
    if (message.kind !== "plan") return false;
    const atMs = parseTime(message.at);
    if (atMs === undefined) return false;
    return startedMs === undefined || atMs >= startedMs;
  });
}

function detailOf(phase: SwarmPhase, doneUnits: number, mergedUnits: number, unitTotal: number): string {
  if (unitTotal === 0) return "";
  if (phase === "merge") return `${mergedUnits}/${unitTotal} 已合并`;
  if (phase === "done") return `${unitTotal}/${unitTotal} 单元`;
  return `${doneUnits}/${unitTotal} 单元`;
}

/**
 * 由会话状态推导 swarm 集群进度；不是 swarm 工作流时返回 null。
 * 所有可选字段都做了缺省处理，旧会话、字段缺失和非法时间都不会抛错。
 */
export function deriveSwarmProgress(session: Session, now: number): SwarmProgress | null {
  const workflow = session?.workflow;
  if (!workflow || workflow.skill !== "swarm") return null;

  const swarm = workflow.swarm;
  const agents = devAgentsOf(session, workflow.startedAt);
  const unitTotal = deriveUnitTotal(swarm, agents);
  const nextMergeIndex = pendingMergeIndex(swarm, unitTotal);

  const units: SwarmUnitProgress[] = [];
  for (let index = 1; index <= unitTotal; index += 1) {
    units.push({
      index,
      title: titleFor(agents, index),
      dev: devStatusFor(agents, index),
      review: reviewStatusFor(session, swarm, index, workflow.startedAt),
      merge: mergeStatusFor(swarm, index, nextMergeIndex),
      rounds: roundsOf(swarm, index),
    });
  }

  // 「完成」按评审通过计数；合并进度单独统计，合并前所有单元都已通过评审。
  const doneUnits = units.filter((unit) => unit.review === "passed").length;
  const mergedUnits = units.filter((unit) => unit.merge === "merged").length;
  const integrationVerdict = swarm?.integrationVerdict;
  const mergeFailed = typeof swarm?.mergeFailed === "string" && swarm.mergeFailed.trim().length > 0;

  let phase: SwarmPhase;
  if (session.phase === "failed") {
    phase = "failed";
  } else if (session.phase === "stopped") {
    phase = "stopped";
  } else if (mergeFailed) {
    phase = "failed";
  } else if (session.phase === "needs_input") {
    phase = "paused";
  } else if (unitTotal === 0) {
    if (session.phase === "completed") {
      phase = "done";
    } else if (session.planning?.stage === "decompose" || sawPlanMessage(session, workflow.startedAt)) {
      phase = "decompose";
    } else {
      phase = "explore";
    }
  } else {
    const allPassed = units.every((unit) => unit.review === "passed");
    const devRunning = units.some((unit) => unit.dev === "running");
    // 还没有评审结论、开发也没完成：仍在并行开发。
    const verdictUnsetNotDone = units.some(
      (unit) => unit.dev !== "done" && verdictOf(swarm, unit.index) === undefined,
    );
    const reviewSignaled = session.planning?.stage === "review_unit"
      || units.some((unit) => unit.dev === "done" && unit.review !== "passed")
      || units.some((unit) => unit.review === "changes");

    if (allPassed) {
      if (integrationVerdict === "pass") phase = "done";
      else if (swarm?.mergeComplete) phase = "integrate";
      else if (mergedUnits < unitTotal) phase = "merge";
      else phase = "integrate";
    } else if (devRunning || verdictUnsetNotDone) {
      phase = "develop";
    } else if (reviewSignaled) {
      phase = "review";
    } else {
      phase = "develop";
    }
    // 会话已经落定为完成时按终态收敛，避免旧字段缺失时停在中间阶段。
    if (session.phase === "completed" && allPassed && integrationVerdict !== "changes") {
      phase = "done";
    }
  }

  const paused = phase === "paused";
  const failed = phase === "failed";
  const stopped = phase === "stopped";
  const active = session.phase === "running" && !paused && !failed && !stopped;

  let message: string | undefined;
  const conflictFiles = Array.isArray(swarm?.mergeConflicts) ? swarm.mergeConflicts : [];
  const pendingConflict = !mergeFailed && conflictFiles.length > 0 && !swarm?.mergeComplete;
  if (failed) message = failureMessage(session, swarm);
  else if (stopped) message = "本轮已停止";
  else if (pendingConflict) {
    message = `合并冲突：${conflictFiles.join("、")}（已自动回滚，解决后 confirm 或标记失败）`;
  } else if (paused) message = pauseMessage(session);

  const startedMs = parseTime(workflow.startedAt);
  const endFallback = Number.isFinite(now) ? now : (startedMs ?? 0);
  const endedMs = parseTime(workflow.endedAt) ?? endFallback;
  const elapsedMs = startedMs !== undefined && Number.isFinite(endedMs)
    ? Math.max(0, endedMs - startedMs)
    : 0;

  const detail = detailOf(phase, doneUnits, mergedUnits, unitTotal);
  const integrationText = integrationVerdict ? INTEGRATION_LABELS[integrationVerdict] : "";

  return {
    phase,
    phaseLabel: PHASE_LABELS[phase],
    detail: integrationText && phase === "integrate" ? `${detail}${detail ? " · " : ""}${integrationText}` : detail,
    units,
    unitTotal,
    doneUnits,
    mergedUnits,
    integrationVerdict,
    elapsedMs,
    active,
    paused,
    failed,
    stopped,
    message,
  };
}
