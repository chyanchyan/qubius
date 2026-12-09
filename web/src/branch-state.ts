import type { Phase } from "./api";
import { isActivePhase } from "./project-activity";

/**
 * 会话分支灯的状态。分支标签用底色区分会话走到哪一步：
 *
 * - starting：本轮还在进行，且这一轮还没有产出提交（灰）。
 * - dirty：有改动但还没有提交（橙）。
 * - unmerged：分支有提交，但还没合入基准分支（黄）。
 * - merged：分支已经合入基准分支（绿）。
 * - untouched：已经做过一轮答复，且没有任何代码改动（青绿）。
 *
 * 归档安全性和灯序无关：橙灯最需要提醒，归档会连同未提交的改动一起删掉。
 */
export type BranchLamp = "starting" | "dirty" | "unmerged" | "merged" | "untouched";

export interface BranchLampInput {
  /** 分支是否已合入基准分支；合入状态还没加载时为 undefined。 */
  merged?: boolean;
  /** 分支创建后从未提交过代码（tip 仍是创建时的提交）。 */
  untouched?: boolean;
  /** 分支所在的 worktree 里有未提交改动。 */
  dirty?: boolean;
  /** 当前这一轮还在进行（queued / running / needs_input）。 */
  active?: boolean;
  /** 当前这一轮开始的时间（ISO）。和分支 tip 的提交时间比较。 */
  runStartedAt?: string;
  /** 分支 tip 的提交时间（ISO）；旧服务端不返回时为 undefined。 */
  tipAt?: string;
}

/**
 * 这一轮是否已经产出过提交：分支 tip 的提交时间晚于本轮开始时间。
 * 缺少任何一侧时间时无法判断，按「还没有产出」处理（保持原来的灰灯）。
 */
function committedThisRound(input: BranchLampInput): boolean {
  if (!input.tipAt || !input.runStartedAt) return false;
  const tip = Date.parse(input.tipAt);
  const started = Date.parse(input.runStartedAt);
  if (!Number.isFinite(tip) || !Number.isFinite(started)) return false;
  return tip > started;
}

export function branchLampState(input: BranchLampInput): BranchLamp | undefined {
  // 未提交的改动会随归档一起删除，优先级高于其它状态。
  if (input.dirty) return "dirty";
  // 这一轮还在推进、但还没有产出提交：先显示灰灯，表明 agent 正在处理，
  // 避免刚发消息就闪黄灯。一旦本轮已经提交，就继续往下按合入状态着色，
  // 不能再用灰灯盖住「已提交 / 已合入」这种真正有信息量的状态。
  if (input.active && !committedThisRound(input)) return "starting";
  if (input.untouched) return "untouched";
  // 合入状态还没加载时不着色。
  if (input.merged === undefined) return undefined;
  return input.merged ? "merged" : "unmerged";
}

/** 项目列表里各灯色的优先级：橙 > 黄 > 青绿 > 绿 > 灰。 */
const PROJECT_LAMP_ORDER: readonly BranchLamp[] = [
  "dirty",
  "unmerged",
  "untouched",
  "merged",
  "starting",
];

/** 项目里一个会话的灯相关信息；只关心分支、当前 phase 和本轮开始时间。 */
export interface ProjectLampSession {
  branch?: string;
  phase: Phase;
  runStartedAt?: string;
}

/** 项目分支状态；找不到基准分支时 mergedKnown 为 false。 */
export interface ProjectBranchStatus {
  mergedKnown: boolean;
  merged: ReadonlySet<string>;
  untouched: ReadonlySet<string>;
  dirty: ReadonlySet<string>;
  /** 会话分支 tip 的提交时间（ISO），按分支名索引；旧服务端不返回。 */
  tipTimes?: Readonly<Record<string, string>>;
}

/**
 * 项目列表的灯：先算出项目里每个会话分支的灯色，再按 橙 > 黄 > 青绿 > 绿 > 灰
 * 取第一个存在的状态。项目没有任何分支（包括还没有会话）时返回 undefined，
 * 界面显示空心灯。
 */
export function projectLampState(
  sessions: readonly ProjectLampSession[],
  status: ProjectBranchStatus,
): BranchLamp | undefined {
  const present = new Set<BranchLamp>();
  for (const session of sessions) {
    if (!session.branch) continue;
    const state = branchLampState({
      merged: status.mergedKnown ? status.merged.has(session.branch) : undefined,
      untouched: status.untouched.has(session.branch),
      dirty: status.dirty.has(session.branch),
      active: isActivePhase(session.phase),
      runStartedAt: session.runStartedAt,
      tipAt: status.tipTimes?.[session.branch],
    });
    if (state) present.add(state);
  }
  return PROJECT_LAMP_ORDER.find((state) => present.has(state));
}
