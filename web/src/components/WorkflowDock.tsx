import { useEffect, useId, useState } from "react";
import { SUBAGENT_LABEL, type Session, type Subagent } from "../api";
import {
  deriveWorkflow,
  formatElapsed,
  prlTrackCells,
  unitStages,
  type WorkflowAgent,
  type WorkflowSkill,
  type WorkflowTrackState,
  type WorkflowUnit,
  type WorkflowUnitState,
  type WorkflowView,
  type UnitStageState,
} from "../workflow-progress";
import {
  deriveSwarmProgress,
  type SwarmPhase,
  type SwarmProgress,
  type SwarmUnitProgress,
} from "../swarm-progress";
import "./WorkflowDock.css";

/* prl / plan 的展开阶段条；ser 用单元队列代替。 */
const PRL_STAGES = ["分析", "开发", "评审", "修复", "集成"];
const PLAN_STAGES = ["分析", "制定", "评审", "修改", "整理"];

/** 角色 pill 沿用 agent 原始状态命名。 */
type PillState = "done" | "running" | "failed" | "stopped" | "pending";

function trackFromAgent(status?: Subagent["status"]): WorkflowTrackState {
  if (status === "completed") return "done";
  if (status === "running") return "active";
  if (status === "failed") return "failed";
  if (status === "stopped") return "stopped";
  return "pending";
}

function trackFromUnit(state: WorkflowUnitState): WorkflowTrackState {
  switch (state) {
    case "done":
      return "done";
    case "failed":
      return "failed";
    case "stopped":
      return "stopped";
    case "dev-running":
    case "review-running":
    case "fix-pending":
    case "fixing":
      return "active";
    default:
      return "pending";
  }
}

/** plan 的「计划」步状态（来自主模型是否已产出计划）→ 轨道格状态。 */
function trackFromStep(state: UnitStageState): WorkflowTrackState {
  if (state === "done") return "done";
  if (state === "failed") return "failed";
  if (state === "stopped") return "stopped";
  if (state === "running") return "active";
  return "pending";
}

function pillFromAgent(agent?: WorkflowAgent): PillState {
  if (!agent) return "pending";
  if (agent.status === "completed") return "done";
  if (agent.status === "running") return "running";
  if (agent.status === "failed") return "failed";
  if (agent.status === "stopped") return "stopped";
  return "pending";
}

function unitStateLabel(state: WorkflowUnitState, skill: WorkflowSkill): string {
  switch (state) {
    case "pending":
      return "等待";
    case "dev-running":
      return skill === "plan" ? "制定中" : "开发中";
    case "waiting-review":
      return "待评审";
    case "review-running":
      return "评审中";
    case "fix-pending":
      // prl 的单元状态由阶段胶囊展示「待修复」；这里保留文案，避免 switch 遗漏状态。
      return "待修复";
    case "fixing":
      return skill === "plan" ? "修改中" : "修复中";
    case "done":
      return "通过";
    case "failed":
      return "失败";
    case "stopped":
      return "已停止";
  }
}

/** 当前正在跑的角色 agent；用于显示工具名。 */
function runningAgent(unit: WorkflowUnit): WorkflowAgent | undefined {
  if (unit.dev?.status === "running") return unit.dev;
  if (unit.review?.status === "running") return unit.review;
  if (unit.agent?.status === "running") return unit.agent;
  return undefined;
}

function unitLabel(unit: WorkflowUnit, skill: WorkflowSkill): string {
  if (unit.unit === "final") return "集成";
  return skill === "prl" ? `子任务${unit.unit}` : `u${unit.unit}`;
}

function trackValueText(view: WorkflowView): string {
  const steps = `已完成 ${view.stepsDone}/${view.stepsTotal} 步`;
  return view.unitTotal > 0 ? `${steps}，${view.doneUnits}/${view.unitTotal} 个单元` : steps;
}

/** ser / plan 沿用原来的轨道：有标签按开发+评审两格，无标签一单元一格。 */
function legacyTrackCells(view: WorkflowView, labeled: boolean): WorkflowTrackState[] {
  const cells: WorkflowTrackState[] = [];
  if (labeled) {
    for (const unit of view.units) {
      if (unit.unit === "final") {
        cells.push(trackFromUnit(unit.state));
      } else if (view.skill === "plan") {
        // plan 的「计划」步没有 dev 子任务，状态由主模型是否已产出计划决定。
        cells.push(view.planStep ? trackFromStep(view.planStep) : trackFromAgent(unit.dev?.status));
        cells.push(trackFromAgent(unit.review?.status));
      } else {
        cells.push(trackFromAgent(unit.dev?.status));
        cells.push(trackFromAgent(unit.review?.status));
      }
    }
  } else {
    for (const unit of view.units) cells.push(trackFromUnit(unit.state));
  }
  return cells;
}

/* swarm 的七个阶段；与 swarm-progress 的 phaseLabel 对应。 */
const SWARM_STAGES = ["探索", "拆解", "并行开发", "并行评审", "合并", "集成评审", "完成"];
const SWARM_STAGE_INDEX: Record<Exclude<SwarmPhase, "failed" | "stopped" | "paused">, number> = {
  explore: 0,
  decompose: 1,
  develop: 2,
  review: 3,
  merge: 4,
  integrate: 5,
  done: 6,
};

function swarmDotState(progress: SwarmProgress): "running" | "wait" | "done" | "failed" | "stopped" {
  if (progress.phase === "failed") return "failed";
  if (progress.phase === "stopped") return "stopped";
  if (progress.phase === "done") return "done";
  if (progress.phase === "paused") return "wait";
  return "running";
}

/** 失败/停止/暂停时没有明确阶段，按已完成进度回退到最近一个阶段。 */
function swarmStageIndex(progress: SwarmProgress): number {
  if (progress.phase === "failed" || progress.phase === "stopped" || progress.phase === "paused") {
    if (progress.unitTotal === 0) return 1;
    if (progress.mergedUnits >= progress.unitTotal) return 5;
    if (progress.doneUnits >= progress.unitTotal) return 4;
    if (progress.units.some((unit) => unit.review === "running"
      || unit.review === "waiting"
      || unit.review === "changes")) return 3;
    return 2;
  }
  return SWARM_STAGE_INDEX[progress.phase];
}

function swarmTrackCells(progress: SwarmProgress): WorkflowTrackState[] {
  if (progress.phase === "done") return SWARM_STAGES.map(() => "done");
  const current = swarmStageIndex(progress);
  return SWARM_STAGES.map((_, index) => {
    if (index < current) return "done";
    if (index > current) return "pending";
    if (progress.phase === "failed") return "failed";
    if (progress.phase === "stopped") return "stopped";
    return "active";
  });
}

function swarmDevPill(state: SwarmUnitProgress["dev"]): PillState {
  if (state === "done") return "done";
  if (state === "running") return "running";
  if (state === "failed") return "failed";
  return "pending";
}

function swarmDevLabel(state: SwarmUnitProgress["dev"]): string {
  switch (state) {
    case "running": return "开发中";
    case "done": return "开发完成";
    case "failed": return "开发失败";
    default: return "待开发";
  }
}

function swarmReviewPill(state: SwarmUnitProgress["review"]): PillState {
  if (state === "passed") return "done";
  if (state === "running") return "running";
  if (state === "changes" || state === "failed") return "failed";
  return "pending";
}

function swarmReviewLabel(state: SwarmUnitProgress["review"]): string {
  switch (state) {
    case "running": return "评审中";
    case "changes": return "待修改";
    case "passed": return "评审通过";
    case "failed": return "评审失败";
    case "waiting": return "待评审";
    default: return "待评审";
  }
}

function swarmMergePill(state: SwarmUnitProgress["merge"]): PillState {
  if (state === "merged") return "done";
  if (state === "conflict" || state === "failed") return "failed";
  return "pending";
}

function swarmMergeLabel(state: SwarmUnitProgress["merge"]): string {
  switch (state) {
    case "merged": return "已合并";
    case "conflict": return "合并冲突";
    case "failed": return "合并失败";
    default: return "待合并";
  }
}

function swarmUnitState(unit: SwarmUnitProgress): "done" | "active" | "failed" | "pending" {
  if (unit.dev === "failed" || unit.review === "failed"
    || unit.merge === "failed" || unit.merge === "conflict") return "failed";
  if (unit.review === "passed" || unit.merge === "merged") return "done";
  if (unit.dev === "running" || unit.review === "running") return "active";
  return "pending";
}

function swarmIntegrationText(progress: SwarmProgress): string {
  switch (progress.integrationVerdict) {
    case "pass": return "集成通过";
    case "changes": return "集成需修改";
    case "unknown": return "集成结论未知";
    default: return "";
  }
}

/** swarm 专用紧凑面板：七个阶段 + 单元开发/评审/合并状态常显。 */
function SwarmDock({ progress }: { progress: SwarmProgress }) {
  const dot = swarmDotState(progress);
  const cells = swarmTrackCells(progress);
  const integrationText = swarmIntegrationText(progress);
  const doneCells = cells.filter((state) => state === "done").length;

  return (
    <div className="wf-dock" data-state={dot} data-failures={progress.failed ? "true" : undefined}>
      <div className="wf-head">
        <div className="wf-summary">
          <span className="wf-dot" data-state={dot} aria-hidden="true" />
          <span className="wf-skill" data-skill="swarm">swarm</span>
          <span className="wf-stage">{progress.phaseLabel}</span>
          {progress.detail && <span className="wf-detail">{progress.detail}</span>}
          {progress.message && <span className="wf-current">{progress.message}</span>}
          <span className="wf-elapsed">{formatElapsed(progress.elapsedMs)}</span>
        </div>
        <div
          className="wf-track"
          role="progressbar"
          aria-label="swarm 进度"
          aria-valuemin={0}
          aria-valuemax={cells.length}
          aria-valuenow={doneCells}
          aria-valuetext={`${progress.phaseLabel}，已完成 ${progress.doneUnits}/${progress.unitTotal} 个单元`}
        >
          {cells.map((state, index) => (
            <span key={index} className="wf-track-cell" data-state={state} />
          ))}
        </div>
      </div>
      <div className="wf-panel">
        <div className="wf-stages" aria-label="swarm 阶段">
          {SWARM_STAGES.map((label, index) => (
            <span key={label} className="wf-stage-chip" data-stage={cells[index]}>
              {label}
            </span>
          ))}
        </div>
        {progress.unitTotal > 0 ? (
          <p className="wf-focus">
            已完成 {progress.doneUnits}/{progress.unitTotal} 单元
            {" · "}
            已合并 {progress.mergedUnits}/{progress.unitTotal}
            {integrationText ? ` · ${integrationText}` : ""}
          </p>
        ) : (
          <p className="wf-empty">等待拆解</p>
        )}
        {progress.units.length > 0 && (
          <div className="wf-units">
            {progress.units.map((unit) => (
              <div className="wf-unit" data-state={swarmUnitState(unit)} key={unit.index}>
                <span className="wf-unit-id">单元 {unit.index}</span>
                {unit.title && (
                  <span className="wf-unit-title" title={unit.title}>{unit.title}</span>
                )}
                <span className="wf-pill" data-state={swarmDevPill(unit.dev)}>{swarmDevLabel(unit.dev)}</span>
                <span className="wf-pill" data-state={swarmReviewPill(unit.review)}>{swarmReviewLabel(unit.review)}</span>
                <span className="wf-pill" data-state={swarmMergePill(unit.merge)}>{swarmMergeLabel(unit.merge)}</span>
                {unit.rounds > 0 && <span className="wf-unit-runs">×{unit.rounds}</span>}
              </div>
            ))}
          </div>
        )}
        {progress.message && <p className="wf-empty">{progress.message}</p>}
      </div>
    </div>
  );
}

/**
 * 对话详情页输入框上方的常驻工作流进度条。
 *
 * 折叠时一行显示状态、阶段和用时，展开后按 skill 展示阶段条/单元队列和
 * 每个单元的开发、评审状态。只有派生视图处于推进中时才每秒刷新用时。
 */
export function WorkflowDock({
  session,
  consultCapable,
}: {
  session: Session;
  /** 执行模型是否支持 consult_primary；cursor 不支持，按普通流程展示。 */
  consultCapable?: boolean;
}) {
  const [now, setNow] = useState(() => Date.now());
  const [expanded, setExpanded] = useState(false);
  const panelId = useId();
  const view = deriveWorkflow(session, now, { consultCapable });
  const swarm = deriveSwarmProgress(session, now);
  const active = swarm ? swarm.active : view?.active ?? false;

  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);

  if (swarm) return <SwarmDock progress={swarm} />;
  if (!view) return null;

  const prl = view.skill === "prl";
  /* prl 以及 ser consult 协作轮都按阶段胶囊 + 每单元一格展示；ser 非协作轮
     仍走开发/评审两格的旧布局，plan 不使用该分支。 */
  const consultLayout = prl || view.consult;
  const stageDefs = view.skill === "plan" ? PLAN_STAGES : consultLayout ? PRL_STAGES : null;
  const numericUnits = view.units.filter((unit) => typeof unit.unit === "number");
  /* 还没有子任务落地的占位单元（例如 ser 队列里还没轮到的单元）只在轨道和
     单元队列里体现规划，不在明细列表里显示成没有工作的“子任务 N”。 */
  const listedUnits = view.units.filter((unit) => unit.dev || unit.review || unit.agent || unit.integration);
  /* 有 `[wf:...]` 标签时单元按开发/评审两格展示；无标签回退成一个子任务一格。 */
  const labeled = view.units.some((unit) => unit.agent === undefined);
  const trackCells: WorkflowTrackState[] = consultLayout
    ? prlTrackCells(view)
    : legacyTrackCells(view, labeled);
  const trackDone = consultLayout
    ? trackCells.filter((state) => state === "done").length
    : view.stepsDone;
  const trackTotal = consultLayout ? trackCells.length : view.stepsTotal;
  const trackText = consultLayout
    ? `已完成 ${trackDone}/${trackTotal} 个阶段`
    : trackValueText(view);

  return (
    <div
      className="wf-dock"
      data-state={view.state}
      data-failures={view.hasFailures ? "true" : undefined}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !expanded) return;
        event.stopPropagation();
        setExpanded(false);
      }}
    >
      <div className="wf-head">
        <button
          type="button"
          className="wf-summary"
          aria-expanded={expanded}
          aria-controls={expanded ? panelId : undefined}
          onClick={() => setExpanded((value) => !value)}
        >
          <span className="wf-dot" data-state={view.state} aria-hidden="true" />
          <span className="wf-skill" data-skill={view.skill}>{view.skill}</span>
          <span className="wf-stage">{view.stage}</span>
          {view.detail && <span className="wf-detail">{view.detail}</span>}
          {view.current && <span className="wf-current">{view.current}</span>}
          <span className="wf-elapsed">{formatElapsed(view.elapsedMs)}</span>
          <svg
            className="wf-chevron"
            data-open={expanded ? "true" : undefined}
            viewBox="0 0 16 16"
            width="14"
            height="14"
            aria-hidden="true"
          >
            <path
              d="M4 6l4 4 4-4"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>
        {trackCells.length > 0 && (
          <div
            className="wf-track"
            role="progressbar"
            aria-label="工作流进度"
            aria-valuemin={0}
            aria-valuemax={trackTotal}
            aria-valuenow={trackDone}
            aria-valuetext={trackText}
          >
            {trackCells.map((state, index) => (
              <span key={index} className="wf-track-cell" data-state={state} />
            ))}
          </div>
        )}
      </div>
      {expanded && (
        <div className="wf-panel" id={panelId}>
          {stageDefs && (
            <div className="wf-stages" aria-label="工作流阶段">
              {stageDefs.map((label, index) => (
                <span
                  key={label}
                  className="wf-stage-chip"
                  data-stage={view.stageIndex > index ? "done" : view.stageIndex === index ? "active" : "pending"}
                >
                  {label}
                </span>
              ))}
            </div>
          )}
          {view.skill === "ser" && numericUnits.length > 0 && (
            <div className="wf-queue" aria-label="单元队列">
              {numericUnits.map((unit) => (
                <span
                  key={String(unit.unit)}
                  className="wf-queue-dot"
                  data-state={trackFromUnit(unit.state)}
                  data-focus={view.focusUnit?.unit === unit.unit ? "true" : undefined}
                >
                  u{unit.unit}
                </span>
              ))}
            </div>
          )}
          {view.skill === "ser" && view.focusUnit && typeof view.focusUnit.unit === "number" && (
            <p className="wf-focus">当前单元 {view.focusUnit.unit}/{view.unitTotal} · {view.focusUnit.title}</p>
          )}
          {listedUnits.length > 0 && (
            <div className="wf-units">
              {listedUnits.map((unit) => {
                const agent = runningAgent(unit);
                const devLabel = view.skill === "plan" ? "计划" : "开发";
                const stages = consultLayout ? unitStages(unit, view.skill) : [];
                const shownStages = stages.slice(-3);
                return (
                  <div className={consultLayout ? "wf-unit wf-unit-prl" : "wf-unit"} data-state={unit.state} key={String(unit.unit)}>
                    <span className="wf-unit-id">{unitLabel(unit, view.skill)}</span>
                    <span className="wf-unit-title" title={unit.title}>{unit.title}</span>
                    {consultLayout ? (
                      <>
                        <span className="wf-unit-stages" title={stages.map((stage) => stage.label).join(" → ")}>
                          {stages.length > shownStages.length && (
                            <span className="wf-stage-more" aria-hidden="true">…</span>
                          )}
                          {shownStages.map((stage, index) => (
                            <span className="wf-pill" data-state={stage.state} key={`${index}-${stage.label}`}>
                              {stage.label}
                            </span>
                          ))}
                        </span>
                        {unit.durationMs !== undefined && (
                          <span className="wf-unit-elapsed">{formatElapsed(unit.durationMs)}</span>
                        )}
                      </>
                    ) : (
                      <>
                        {labeled ? (
                          <>
                            <span
                              className="wf-pill"
                              data-state={
                                view.skill === "plan" && view.planStep
                                  ? view.planStep
                                  : pillFromAgent(unit.dev)
                              }
                            >
                              {devLabel}
                            </span>
                            <span className="wf-pill" data-state={pillFromAgent(unit.review)}>评审</span>
                          </>
                        ) : (
                          <span className="wf-pill" data-state={pillFromAgent(unit.agent)}>子任务</span>
                        )}
                        <span className="wf-unit-state">{unitStateLabel(unit.state, view.skill)}</span>
                        {agent?.lastToolName && <span className="wf-unit-tool">{agent.lastToolName}</span>}
                        {unit.runs > 1 && <span className="wf-unit-runs">×{unit.runs}</span>}
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          )}
          {listedUnits.length === 0 && view.extras.length === 0 && (
            <p className="wf-empty">等待子任务</p>
          )}
          {view.extras.length > 0 && (
            <div className="wf-extras">
              <span className="wf-section-label">其他子任务</span>
              {view.extras.map((extra) => (
                <div className="wf-extra" key={extra.taskId}>
                  <span className="wf-extra-title">{extra.title}</span>
                  <span className="wf-extra-state">{SUBAGENT_LABEL[extra.status]}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
