import type { PlannerState, Session, Subagent, WorkflowSkill } from "./api";
import { SWARM_MAX_UNITS_MAX } from "./project-swarm";

/**
 * prl / ser 底部进度条的纯逻辑。
 *
 * 子任务描述由 skill 约定成 `[wf:prl:1/4:dev] 登录接口` 的形式，这里解析标签、
 * 按单元聚合子任务并推导阶段，不依赖 React/DOM，方便单独测试。
 */

export type { WorkflowSkill } from "./api";
export type WorkflowRole = "dev" | "review" | "agent";
export type WorkflowState = "queued" | "running" | "wait" | "done" | "failed" | "stopped";
export type WorkflowUnitState =
  | "pending"
  | "dev-running"
  | "waiting-review"
  | "review-running"
  /** 主模型已 CHANGES_REQUESTED，同一个 dev 子任务还没重新跑起来的间隙。 */
  | "fix-pending"
  | "fixing"
  | "done"
  | "failed"
  | "stopped";

export interface ParsedAgentTag {
  skill: WorkflowSkill;
  unit: number | "final";
  total: number;
  role: "dev" | "review";
  title: string;
}

export interface WorkflowAgent {
  taskId: string;
  title: string;
  role: WorkflowRole;
  unit: number | "final" | "extra";
  status: Subagent["status"];
  summary?: string;
  lastToolName?: string;
  runs: number;
  startedAt?: string;
  endedAt?: string;
}

export interface WorkflowUnit {
  unit: number | "final";
  title: string;
  dev?: WorkflowAgent;
  review?: WorkflowAgent;
  /** 没有标签时，一个子任务就是一个单元。 */
  agent?: WorkflowAgent;
  state: WorkflowUnitState;
  runs: number;
  /** 开发和评审各自的累计运行次数，用来还原阶段历史。 */
  devRuns: number;
  reviewRuns: number;
  /** 虚拟的集成评审行：没有开发/评审子任务，状态由主模型集成评审决定。 */
  integration?: boolean;
  /** 单元从最早开始到最近结束（运行中取当前时间）的用时。 */
  durationMs?: number;
}

export interface WorkflowView {
  skill: WorkflowSkill;
  state: WorkflowState;
  /**
   * 本轮是否走主模型 consult 协作（prl / ser 配置了执行模型时评审由主模型完成）。
   * 展开视图据此复用按阶段胶囊/每单元一格的 consult 布局。
   */
  consult: boolean;
  /** 仍在推进（running / wait），组件据此决定是否每秒刷新用时。 */
  active: boolean;
  hasFailures: boolean;
  stage: string;
  detail: string;
  /** 当前在跑的子任务，例如 `u3 评审中 · Read`。 */
  current: string;
  units: WorkflowUnit[];
  /** 工作流里的无标签子任务，不计入进度，只展示。 */
  extras: WorkflowAgent[];
  unitTotal: number;
  doneUnits: number;
  failedUnits: number;
  stepsDone: number;
  stepsTotal: number;
  percent: number;
  elapsedMs: number;
  /** 0 分析 / 1 开发 / 2 评审 / 3 修复 / 4 集成 / 5 完成 */
  stageIndex: number;
  /** ser 的“当前单元”；没有未完成单元时是最后一个。 */
  focusUnit?: WorkflowUnit;
  /**
   * plan 工作流的「计划」步状态。plan 由执行模型起只读评审子 agent，没有 dev
   * 子任务，不能沿用 dev 的状态；主模型已产出计划或评审已启动为 done，主模型
   * 正在制定/修订时为 running。其它 skill 为 undefined。
   */
  planStep?: UnitStageState;
}

export interface DeriveWorkflowOptions {
  /**
   * 执行模型是否支持 consult_primary。agy / cursor / 通用 CLI 执行模型没有这个工具，会退回原
   * skill 流程起 review 子 agent；此时不能按 consult 协作轮展示。缺省按支持处理，
   * 兼容旧调用方。
   */
  consultCapable?: boolean;
}

const TAG_RE = /^\[wf:(prl|ser|plan|swarm):(?:(\d{1,3})\/(\d{1,3})|final):(dev|review)\]\s*([\s\S]*)$/;

/** 解析 skill 写入子任务 description 的进度标签；格式不对时返回 null。 */
export function parseAgentTag(description: string): ParsedAgentTag | null {
  const match = TAG_RE.exec(description);
  if (!match) return null;
  const skill = match[1] as WorkflowSkill;
  const role = match[4] as "dev" | "review";
  const title = (match[5] ?? "").trim();
  if (match[2] === undefined) {
    return { skill, unit: "final", total: 0, role, title };
  }
  const unit = Number(match[2]);
  const total = Number(match[3]);
  // swarm 的单元上限是 1..256，prl/ser/plan 沿用原来的 50；标签的合计值超过
  // 上限时整条丢弃，避免异常标签把进度撑出几千个空单元。
  const totalCap = skill === "swarm" ? SWARM_MAX_UNITS_MAX : 50;
  if (!Number.isInteger(unit) || !Number.isInteger(total) || unit < 1 || total < 1 || unit > total || total > totalCap) return null;
  return { skill, unit, total, role, title };
}

/** 去掉标签后的展示名；没有标签或标签非法时原样返回。 */
export function stripAgentTag(description: string): string {
  const parsed = parseAgentTag(description);
  if (!parsed) return description;
  if (parsed.title) return parsed.title;
  return parsed.unit === "final" ? "集成评审" : "子任务";
}

/** 毫秒转 `mm:ss`，超过一小时转 `h:mm:ss`。 */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (value: number) => String(value).padStart(2, "0");
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;
}

/**
 * 会话当前的全部主模型等待：并行 consult 时服务端下发 plannings 列表；
 * 旧服务端只有单个 planning，回退成只含它的列表。
 */
function planningsOf(session: Session): PlannerState[] {
  if (session.plannings && session.plannings.length > 0) return session.plannings;
  return session.planning ? [session.planning] : [];
}

/**
 * 正在评审的不同单元数。同一单元被并发 review 多次时只算一个单元，
 * 避免并行文案把同单元的重复等待数当成单元数。
 */
function distinctReviewUnitCount(plannings: PlannerState[]): number {
  const indices = new Set<number>();
  for (const item of plannings) {
    if (item.stage === "review_unit" && item.unitIndex !== undefined) indices.add(item.unitIndex);
  }
  return indices.size;
}

/**
 * plan 本轮是否已经产出过有效计划。
 *
 * 主模型失败时也会写一条 kind "plan" 的提示（「（主模型计划失败：…）」/
 * 「（主模型未能给出计划：…）」），它表示没有产出计划，不能把「计划」步标成完成。
 */
function planProducedInRound(session: Session, startedAt: string): boolean {
  const startedMs = parseTime(startedAt);
  return (session.messages ?? []).some((message) => {
    if (message.kind !== "plan") return false;
    if (
      message.text.startsWith("（主模型计划失败：")
      || message.text.startsWith("（主模型未能给出计划：")
    ) {
      return false;
    }
    const atMs = parseTime(message.at);
    if (atMs === undefined) return false;
    return startedMs === undefined || atMs >= startedMs;
  });
}

/** plan 旧流程的 dev 子任务状态 → 「计划」步状态；没有 dev 子任务时为 pending。 */
function planDevStage(units: WorkflowUnit[]): UnitStageState {
  const dev = units.find((unit) => unit.dev)?.dev;
  if (!dev) return "pending";
  if (dev.status === "completed") return "done";
  if (dev.status === "running") return "running";
  if (dev.status === "failed") return "failed";
  return "stopped";
}

/** 由会话当前状态推导进度条视图；没有工作流时返回 null。 */
export function deriveWorkflow(
  session: Session,
  now: number,
  options: DeriveWorkflowOptions = {},
): WorkflowView | null {
  const workflow = session.workflow;
  if (!workflow) return null;
  // 多模型讨论（包括并行讨论）和 prl-role 都有自己的进度面板，不走 prl/ser/plan 的轨道。
  if (workflow.skill === "discuss" || workflow.skill === "dis-prl" || workflow.skill === "prl-role") return null;
  // swarm 有专用的阶段/单元面板（swarm-progress），也不走通用轨道。
  if (workflow.skill === "swarm") return null;

  const scoped = session.subagents.filter((agent) => agent.workflowAt === workflow.startedAt);
  const tagged: Array<{ agent: Subagent; tag: ParsedAgentTag }> = [];
  const untagged: Subagent[] = [];
  for (const agent of scoped) {
    const tag = parseAgentTag(agent.description);
    if (tag && tag.skill === workflow.skill) tagged.push({ agent, tag });
    else untagged.push(agent);
  }

  const units: WorkflowUnit[] = [];
  let extras: WorkflowAgent[] = [];
  let unitTotal = 0;

  if (tagged.length > 0) {
    const groups = new Map<number | "final", { dev: Subagent[]; review: Subagent[]; title: string; total: number }>();
    for (const { agent, tag } of tagged) {
      let group = groups.get(tag.unit);
      if (!group) {
        group = { dev: [], review: [], title: "", total: 0 };
        groups.set(tag.unit, group);
      }
      if (tag.role === "dev") group.dev.push(agent);
      else group.review.push(agent);
      if (!group.title && tag.title) group.title = tag.title;
      if (tag.unit !== "final") group.total = Math.max(group.total, tag.total);
    }
    if (workflow.skill === "prl") {
      // prl 的单元在同一条消息里并行启动，标签里的总数只是声明值：
      // 只按真正出现的子任务建单元，避免标签总数偏大时多出没有工作的
      // “单元 N”占位行，和子任务列表里的实际数量对不上。
      const started = [...groups.keys()]
        .filter((unit): unit is number => unit !== "final")
        .sort((a, b) => a - b);
      unitTotal = started.length;
      for (const unit of started) units.push(makeUnit(unit, groups.get(unit), unit, now));
    } else {
      // ser / plan 是串行队列，还没轮到的单元保留占位行，展示整体排队进度。
      for (const group of groups.values()) unitTotal = Math.max(unitTotal, group.total);
      for (let index = 1; index <= unitTotal; index += 1) {
        units.push(makeUnit(index, groups.get(index), index, now));
      }
    }
    const final = groups.get("final");
    if (final) units.push(makeUnit("final", final, unitTotal + 1, now));
    extras = untagged.map((agent) => toAgent(agent, "agent", "extra"));
  } else {
    for (const [index, agent] of scoped.entries()) {
      const item = toAgent(agent, "agent", index + 1);
      units.push({
        unit: index + 1,
        title: item.title,
        agent: item,
        state: agent.status === "completed"
          ? "done"
          : agent.status === "running"
            ? "dev-running"
            : agent.status,
        runs: item.runs,
        devRuns: 0,
        reviewRuns: 0,
        durationMs: unitTiming([item], now).durationMs,
      });
    }
    unitTotal = units.length;
  }

  // prl / ser 主模型协作时单元评审由 consult_primary 完成，不再有 review 子任务。
  // plan 不做单元评审（计划评审仍由执行模型启动 review 子 agent），保持旧逻辑。
  // 除了当前配置了执行模型，本轮已出现带 verdict 的单元评审也说明是协作轮次：
  // 会话跑完后用户关闭执行模型，历史进度仍要按 done 收敛。
  // agy / cursor / 通用 CLI 执行模型没有 consult_primary，会退回原 skill 流程；后端按 executionKind
  // 排除它，这里必须用同一个口径，否则 ser / prl 会误判成 consult 布局。
  const consultReviews = workflow.skill === "prl" || workflow.skill === "ser"
    ? collectConsultReviews(session, workflow.startedAt)
    : undefined;
  const consultMode = consultReviews !== undefined
    && ((Boolean(session.executor) && options.consultCapable !== false)
      || consultReviews.units.size > 0
      || consultReviews.integration !== undefined);
  // 提前算会话状态：本轮已完成时，本地消息窗口可能缺少早期 PASS 评审，
  // 需要按终态强制收敛单元。
  const state = workflowState(session);
  const plannings = planningsOf(session);
  // plan 工作流由主模型制定/修订计划期间，阶段轨道停在「制定」而不是分析/整理。
  const planPlanning = workflow.skill === "plan"
    && plannings.some((item) => item.stage === "plan");
  // plan 由执行模型起只读评审子 agent，没有 dev 子任务。只要本轮主模型已经产出
  // 过计划（kind "plan" 消息）或评审子 agent 已经启动，「计划」步就算完成；
  // 主模型正在制定/修订时显示进行中；旧流程的 dev 子任务作为兜底。
  const planProduced = workflow.skill === "plan"
    && planProducedInRound(session, workflow.startedAt);
  const planReviewStarted = workflow.skill === "plan"
    && units.some((unit) => unit.unit !== "final" && unit.review !== undefined);
  const planDone = planProduced || planReviewStarted;
  const planStep: UnitStageState | undefined = workflow.skill === "plan"
    ? planPlanning
      ? "running"
      : planDone
        ? "done"
        : planDevStage(units)
    : undefined;
  if (consultMode && consultReviews) {
    applyConsultReviews(units, consultReviews.units, plannings, state === "done", now);
    // 主模型集成评审没有对应的子任务：planning 或评审消息出现时补一条虚拟 final 行。
    applyConsultIntegration(units, consultReviews.integration, plannings, state);
  }

  const numericUnits = units.filter((unit) => unit.unit !== "final");
  const doneUnits = numericUnits.filter((unit) => unit.state === "done").length;
  const failedUnits = numericUnits.filter((unit) => unit.state === "failed").length;
  const hasFailures = scoped.some((agent) => agent.status === "failed")
    || units.some((unit) => unit.unit === "final" && unit.state === "failed");

  let stepsTotal = 0;
  let stepsDone = 0;
  if (tagged.length > 0) {
    for (const unit of units) {
      if (unit.unit === "final") {
        if (unit.dev || unit.review || unit.integration) {
          stepsTotal += 1;
          if (unit.state === "done") stepsDone += 1;
        }
        continue;
      }
      stepsTotal += 2;
      if (workflow.skill === "plan") {
        // plan 没有 dev 子任务：「计划」步按主模型是否已产出计划 / 评审是否
        // 启动计算，评审步按 review 子任务状态计算。
        if (planDone || unit.dev?.status === "completed") stepsDone += 1;
        if (unit.review?.status === "completed") stepsDone += 1;
      } else if (consultMode) {
        // consult 模式没有 review 子任务：steps 直接跟单元最终状态对齐，
        // 避免评审消息被裁剪后 stepsDone 和 doneUnits 打架。
        if (unit.state === "done") stepsDone += 2;
        else if (unit.dev?.status === "completed") stepsDone += 1;
      } else {
        if (unit.dev?.status === "completed") stepsDone += 1;
        if (unit.review?.status === "completed") stepsDone += 1;
      }
    }
  } else {
    // 无标签时一个子任务算一步；虚拟集成行单独算一步。
    for (const unit of units) {
      stepsTotal += 1;
      if (unit.integration) {
        if (unit.state === "done") stepsDone += 1;
      } else if (unit.agent?.status === "completed") {
        stepsDone += 1;
      }
    }
  }

  const percent = state === "done"
    ? 100
    : stepsTotal === 0
      ? 0
      : Math.min(99, Math.round((stepsDone / stepsTotal) * 100));

  const fixing = units.find((unit) => unit.state === "fixing" || unit.state === "fix-pending");
  const devRunning = numericUnits.some((unit) => unit.state === "dev-running" || unit.state === "fixing");
  // 主模型协作时评审由 consult_primary 完成，不再有 review 子任务：
  // 以 planning 下发的阶段为准，单元状态里的 review-running 作为补充。
  // 并行 consult 会同时下发多个 review_unit，任一命中就视为评审中。
  // 并行文案按不同单元计数：同一单元的重复等待不算多个单元。
  const reviewUnitPlannings = plannings.filter((item) => item.stage === "review_unit");
  const integrationPlannings = plannings.filter((item) => item.stage === "review_integration");
  const reviewUnitCount = distinctReviewUnitCount(plannings);
  const parallelReview = reviewUnitCount > 1;
  // planning 是否带了阶段；没有阶段时（普通规划 / 旧服务端）沿用旧判据。
  const hasPlanningStage = plannings.some((item) => item.stage !== undefined);
  // 普通对话的动作评审（执行后一次）；只看栈顶的 planning，与 prl 的单元/集成评审分开处理。
  const actionReviewRunning = session.planning?.stage === "review";
  const reviewRunning = numericUnits.some((unit) => unit.state === "review-running")
    || reviewUnitPlannings.length > 0
    // 没有 planning 阶段下发时（旧服务端 / 两次 consult 之间的间隙）沿用旧判据：
    // dev 已完成、还在等评审的单元视为评审中。有阶段时完全以它为准。
    || (!hasPlanningStage
      && consultMode
      && numericUnits.some((unit) => unit.dev?.status === "completed" && unit.state === "waiting-review"));
  const integrationRunning = integrationPlannings.length > 0;
  const focusUnit = numericUnits.find((unit) => unit.state !== "done")
    ?? units[units.length - 1];
  const focusIndex = typeof focusUnit?.unit === "number" ? focusUnit.unit : undefined;

  let stage: string;
  let detail: string;
  if (state === "queued") {
    stage = "排队中";
    detail = "";
  } else if (state === "wait") {
    stage = "等待确认";
    detail = session.pending?.toolName ?? "";
  } else if (state === "done") {
    if (units.some((unit) => unit.unit === "final" && unit.state === "failed")) {
      stage = "集成未通过";
      detail = "需人工确认";
    } else {
      stage = workflow.skill === "plan" ? "计划完成" : "完成";
      detail = unitTotal > 0 ? `${doneUnits}/${unitTotal} 单元` : "";
    }
  } else if (state === "failed") {
    stage = "本轮失败";
    detail = failedUnits > 0 ? `${failedUnits} 个单元失败` : "";
  } else if (state === "stopped") {
    stage = "已停止";
    detail = unitTotal > 0 ? `${doneUnits}/${unitTotal} 单元` : "";
  } else if (actionReviewRunning) {
    stage = "主模型评审中";
    detail = unitTotal > 0 ? `${doneUnits}/${unitTotal} 单元` : "";
  } else if (planPlanning) {
    // plan 在主模型制定/修订计划期间没有子任务：要排在「units 为空」和
    // 「全部单元 done 进入整理结论」之前，避免显示成分析需求或整理结论。
    // 已经有评审子 agent 时说明这不是首稿，而是评审退回后的修订轮。
    stage = planReviewStarted ? "主模型修订计划中" : "主模型制定计划中";
    detail = unitTotal > 0 ? `${doneUnits}/${unitTotal} 单元` : "";
  } else if (units.length === 0) {
    if (reviewUnitPlannings.length > 0) {
      // 主模型已经在评审，但子任务还没落到本地列表：阶段和 current 保持一致。
      stage = parallelReview
        ? "并行评审"
        : workflow.skill === "prl" ? "并行评审" : workflow.skill === "ser" ? "评审单元" : "评审计划";
    } else if (integrationRunning) {
      stage = "集成评审中";
    } else {
      stage = workflow.skill === "prl" ? "分析拆解中" : workflow.skill === "ser" ? "串行分析中" : "分析需求";
    }
    detail = "";
  } else if (fixing) {
    stage = workflow.skill === "plan"
      ? (fixing.runs > 1 ? `修改计划 · 第 ${fixing.runs} 轮` : "修改计划")
      : (fixing.runs > 1 ? `修复复审 · 第 ${fixing.runs} 轮` : "修复复审");
    detail = workflow.skill === "ser" && focusIndex !== undefined
      ? `${focusIndex}/${unitTotal} 单元`
      : `${doneUnits}/${unitTotal} 单元`;
  } else if (integrationRunning) {
    stage = "集成评审中";
    detail = `${doneUnits}/${unitTotal} 单元`;
  } else if (reviewRunning) {
    // 多个单元并行评审时统一显示「并行评审」，与 current 的并行文案一致。
    stage = parallelReview
      ? "并行评审"
      : workflow.skill === "prl" ? "并行评审" : workflow.skill === "ser" ? "评审单元" : "评审计划";
    detail = workflow.skill === "ser" && focusIndex !== undefined
      ? `${focusIndex}/${unitTotal} 单元`
      : `${doneUnits}/${unitTotal} 单元`;
  } else if (devRunning) {
    stage = workflow.skill === "prl" ? "并行开发" : workflow.skill === "ser" ? "开发单元" : "制定计划";
    detail = workflow.skill === "ser" && focusIndex !== undefined
      ? `${focusIndex}/${unitTotal} 单元`
      : `${doneUnits}/${unitTotal} 单元`;
  } else if (unitTotal > 0 && doneUnits === unitTotal) {
    // 主模型集成评审 PASS 后 planning 会清空，但会话可能还在收尾：不要退回“集成验证中”。
    const integrationDone = units.some((unit) => unit.unit === "final" && unit.state === "done");
    stage = workflow.skill === "plan"
      ? "整理结论"
      : integrationDone ? "集成完成" : "集成验证中";
    detail = `${unitTotal}/${unitTotal} 单元`;
  } else {
    stage = workflow.skill === "prl" ? "并行推进" : workflow.skill === "ser" ? "串行推进" : "计划推进";
    detail = unitTotal > 0 ? `${doneUnits}/${unitTotal} 单元` : "";
  }
  if (failedUnits > 0 && state === "running") {
    detail = `${detail}${detail ? " · " : ""}${failedUnits} 个失败`;
  }

  const startedAt = Date.parse(workflow.startedAt);
  const endedAt = workflow.endedAt ? Date.parse(workflow.endedAt) : now;
  const elapsedMs = Number.isFinite(startedAt) && Number.isFinite(endedAt)
    ? Math.max(0, endedAt - startedAt)
    : 0;

  return {
    skill: workflow.skill,
    state,
    consult: consultMode,
    active: state === "running" || state === "wait",
    hasFailures,
    stage,
    detail,
    current: currentText(units, scoped, session),
    units,
    extras,
    unitTotal,
    doneUnits,
    failedUnits,
    stepsDone,
    stepsTotal,
    percent,
    elapsedMs,
    stageIndex: stageIndex(state, {
      units,
      doneUnits,
      unitTotal,
      fixing,
      devRunning,
      reviewRunning,
      integrationRunning,
      actionReviewRunning,
      planPlanning,
      planReviewStarted,
    }),
    focusUnit,
    planStep,
  };
}

/** 顶部阶段轨道的格子状态；active 在 UI 里显示为黄色。 */
export type WorkflowTrackState = "done" | "active" | "failed" | "stopped" | "pending";

/**
 * prl 顶部轨道：分析、每个子任务、集成各占一格。
 *
 * 分析还没拆分出子任务时先给 3 格占位（分析 + 子任务 + 集成），
 * 拿到子任务数量后变成 子任务数 + 2 格，每格对应一个流程阶段。
 */
export function prlTrackCells(view: WorkflowView): WorkflowTrackState[] {
  if (view.units.length === 0) {
    if (view.state === "done") return ["done", "done"];
    const analysis: WorkflowTrackState = view.state === "failed"
      ? "failed"
      : view.state === "stopped"
        ? "stopped"
        : view.state === "queued"
          ? "pending"
          : "active";
    return [analysis, "pending", "pending"];
  }

  const numeric = view.units.filter((unit) => typeof unit.unit === "number");
  const cells: WorkflowTrackState[] = ["done"];
  for (const unit of numeric) cells.push(unitTrackState(unit.state));
  const final = view.units.find((unit) => unit.unit === "final");
  if (final) {
    cells.push(unitTrackState(final.state));
  } else if (view.state === "done") {
    cells.push("done");
  } else if (view.unitTotal > 0 && view.doneUnits === view.unitTotal) {
    // 所有子任务都过了，主会话正在做（或已结束）集成验证。
    cells.push(view.state === "failed" ? "failed" : view.state === "stopped" ? "stopped" : "active");
  } else {
    // 还有子任务没过时，失败/停止发生在单元里，集成阶段尚未开始。
    cells.push("pending");
  }
  return cells;
}

function unitTrackState(state: WorkflowUnitState): WorkflowTrackState {
  switch (state) {
    case "pending": return "pending";
    case "done": return "done";
    case "failed": return "failed";
    case "stopped": return "stopped";
    default: return "active";
  }
}

/** 子任务阶段胶囊的状态；running 在 UI 里显示为黄色。 */
export type UnitStageState = "done" | "running" | "failed" | "stopped" | "pending";

export interface UnitStage {
  label: string;
  state: UnitStageState;
}

/**
 * 还原一个子任务经历过的阶段：开发 → 第1轮评审 → 第1轮修复 → 第2轮评审 → 通过。
 *
 * 只依据 devRuns / reviewRuns 和当前状态推导；运行中的最后一步用 running，
 * 失败/停止落在实际失败的那个角色上。
 */
export function unitStages(unit: WorkflowUnit, skill: WorkflowSkill): UnitStage[] {
  const devLabel = skill === "plan" ? "计划" : "开发";
  const fixLabel = skill === "plan" ? "修改" : "修复";
  const seeds: Array<{ label: string; role: "dev" | "review" | "agent" | "pass" }> = [];

  if (unit.agent) {
    seeds.push({ label: skill === "plan" ? "计划" : "执行", role: "agent" });
  } else {
    const rounds = Math.max(unit.devRuns, unit.reviewRuns);
    for (let round = 1; round <= rounds; round += 1) {
      if (round <= unit.devRuns) {
        seeds.push({
          label: round === 1 ? devLabel : `第${round - 1}轮${fixLabel}`,
          role: "dev",
        });
      }
      if (round <= unit.reviewRuns) {
        seeds.push({ label: `第${round}轮评审`, role: "review" });
      }
    }
    if (unit.state === "done") seeds.push({ label: "通过", role: "pass" });
  }

  const stages: UnitStage[] = seeds.map(({ label }) => ({ label, state: "done" }));
  const markLast = (role: "dev" | "review" | "agent", state: UnitStageState) => {
    for (let index = seeds.length - 1; index >= 0; index -= 1) {
      if (seeds[index]?.role === role) {
        stages[index]!.state = state;
        return;
      }
    }
  };

  if (unit.agent) {
    const state = stageFromAgent(unit.agent.status);
    if (state !== "done") markLast("agent", state);
    return stages;
  }

  // consult 模式没有 review 子任务，主模型评审 / 等待评审 / 等待修复不会出现在
  // devRuns / reviewRuns 的种子阶段里，按当前状态补一个胶囊（已有同标签则改状态）。
  const pushStage = (stage: UnitStage) => {
    const existing = stages.find((item) => item.label === stage.label);
    if (existing) existing.state = stage.state;
    else stages.push(stage);
  };
  if (unit.state === "review-running") {
    if (unit.integration) {
      // reviewRuns 已包含 planning 的当前轮：当前轮标进行中，不要显示成已完成。
      markLast("review", "running");
      pushStage({ label: "集成评审中", state: "running" });
    } else if (unit.unit === "final") {
      // 真实 final 行也可能由主模型做集成评审：当前轮同样标进行中。
      markLast("review", "running");
    } else if (!unit.review) {
      // reviewRuns 已含当前评审轮次（planning.round 会提升它）。
      pushStage({ label: `第${Math.max(1, unit.reviewRuns)}轮评审`, state: "running" });
    }
  } else if (unit.state === "waiting-review" && !unit.review) {
    pushStage({ label: "待评审", state: "pending" });
  } else if (unit.state === "fix-pending") {
    pushStage({ label: "待修复", state: "pending" });
  }

  if (unit.state === "dev-running" || unit.state === "fixing") {
    markLast("dev", "running");
  } else if (unit.state === "review-running" && unit.review?.status === "running") {
    // 有 review 子任务且仍在跑：标记最后一轮评审为进行中。
    markLast("review", "running");
  } else if (unit.state === "failed" || unit.state === "stopped") {
    if (unit.review && (unit.review.status === "failed" || unit.review.status === "stopped")) {
      markLast("review", unit.state);
    } else if (unit.dev && (unit.dev.status === "failed" || unit.dev.status === "stopped")) {
      markLast("dev", unit.state);
    } else if (stages.length > 0) {
      stages[stages.length - 1]!.state = unit.state;
    }
  }
  return stages;
}

function stageFromAgent(status: Subagent["status"]): UnitStageState {
  if (status === "completed") return "done";
  if (status === "running") return "running";
  if (status === "failed") return "failed";
  return "stopped";
}

function workflowState(session: Session): WorkflowState {
  if (session.phase === "needs_input") return "wait";
  if (session.phase === "completed") return "done";
  if (session.phase === "failed") return "failed";
  if (session.phase === "stopped") return "stopped";
  if (session.phase === "queued") return "queued";
  return "running";
}

function toAgent(agent: Subagent, role: WorkflowRole, unit: number | "final" | "extra"): WorkflowAgent {
  return {
    taskId: agent.taskId,
    title: stripAgentTag(agent.description),
    role,
    unit,
    status: agent.status,
    summary: agent.summary,
    lastToolName: agent.lastToolName,
    runs: agent.runs && agent.runs > 0 ? agent.runs : 1,
    startedAt: agent.startedAt,
    endedAt: agent.endedAt,
  };
}

/** 最早开始到最近结束的用时；有 agent 还在跑就用 now。 */
function unitTiming(
  agents: Array<{ status: Subagent["status"]; startedAt?: string; endedAt?: string }>,
  now: number,
): { durationMs?: number } {
  let start: number | undefined;
  let end: number | undefined;
  let open = false;
  for (const agent of agents) {
    const started = parseTime(agent.startedAt);
    if (started !== undefined) start = start === undefined ? started : Math.min(start, started);
    const ended = parseTime(agent.endedAt);
    if (ended !== undefined) end = end === undefined ? ended : Math.max(end, ended);
    if (agent.status === "running") open = true;
  }
  if (start === undefined) return {};
  const stop = open ? now : end;
  return stop === undefined ? {} : { durationMs: Math.max(0, stop - start) };
}

function parseTime(value?: string): number | undefined {
  if (!value) return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : undefined;
}

/** 本轮 prl 主模型协作的一条评审消息。 */
interface ConsultReview {
  atMs: number;
  round?: number;
  verdict: "pass" | "changes" | "unknown";
}

/** 本轮收集到的评审：单元评审按单元序号索引，集成评审单独一条。 */
interface ConsultReviews {
  units: Map<number, ConsultReview>;
  integration?: ConsultReview;
}

/**
 * 收集本轮 prl 主模型协作的评审：单元序号 → 该单元最新一条评审，
 * 以及最新一条带 verdict 的集成评审。
 *
 * 单元评审只认带了 verdict 且带 unit 的 review；集成评审认 integration === true。
 * 按最新时间覆盖，同一时间再比轮次，不依赖 messages 数组顺序。
 * startedAt 无法解析时不做时间过滤，避免整轮评审被丢弃。
 *
 * 注意：入参是本地 messages，窗口化后可能缺少早期的单元评审。本轮已完成时
 * 由 applyConsultReviews 的 finished 分支按终态收敛（不会把 PASS 过的单元
 * 显示成失败）；运行中没法从窗口外恢复 PASS，进度只是暂时少计，等本轮结束、
 * 或用户展开更早历史后自然补齐。
 */
function collectConsultReviews(session: Session, startedAt: string): ConsultReviews {
  const units = new Map<number, ConsultReview>();
  let integration: ConsultReview | undefined;
  const startedMs = parseTime(startedAt);
  for (const message of session.messages ?? []) {
    const meta = message.review;
    if (message.kind !== "review" || !meta || meta.verdict === undefined) continue;
    const atMs = parseTime(message.at);
    if (atMs === undefined) continue;
    if (startedMs !== undefined && atMs < startedMs) continue;
    const review: ConsultReview = { atMs, round: meta.round, verdict: meta.verdict };
    if (meta.unit) {
      if (isNewerReview(review, units.get(meta.unit.index))) units.set(meta.unit.index, review);
    } else if (meta.integration === true) {
      if (isNewerReview(review, integration)) integration = review;
    }
  }
  return { units, integration };
}

/** 同一目标的两条评审按时间取最新，时间相同再取较大轮次。 */
function isNewerReview(review: ConsultReview, previous: ConsultReview | undefined): boolean {
  if (!previous) return true;
  return review.atMs > previous.atMs
    || (review.atMs === previous.atMs && (review.round ?? 1) >= (previous.round ?? 1));
}

/** 把最新评审应用到数字单元：补齐轮次、推进 done / 修复、本轮完成时收敛。 */
function applyConsultReviews(
  units: WorkflowUnit[],
  byUnit: Map<number, ConsultReview>,
  plannings: PlannerState[],
  finished: boolean,
  now: number,
): void {
  // 并行 consult 时列表里可能同时有多个单元的 review_unit；每个单元各自
  // 匹配自己的等待，轮次取命中项里最大的 round。
  const focuses = plannings.filter(
    (item): item is PlannerState & { unitIndex: number } =>
      item.stage === "review_unit" && item.unitIndex !== undefined,
  );
  for (const unit of units) {
    if (typeof unit.unit !== "number") continue;
    const review = byUnit.get(unit.unit);
    // 主模型正在评审这个单元；planning 只在本轮运行期间下发。
    const matches = focuses.filter((item) => item.unitIndex === unit.unit);
    const reviewFocus = matches.length > 0;
    const focusRound = matches.reduce((max, item) => Math.max(max, item.round ?? 1), 0);
    const dev = unit.dev;
    if (review) {
      unit.reviewRuns = Math.max(unit.reviewRuns, review.round ?? 1);
      unit.runs = Math.max(unit.runs, unit.reviewRuns);
    }
    if (dev?.status === "completed" && reviewFocus) {
      // 正在评审就以 planning 为准：即使已有的评审结论已经陈旧（dev 之后重跑过），
      // 或者还没有评审消息，都算评审中；轮次由 planning.round 提升。
      unit.state = "review-running";
      unit.reviewRuns = Math.max(unit.reviewRuns, focusRound);
      unit.runs = Math.max(unit.runs, unit.reviewRuns);
    } else if (review) {
      if (dev?.status === "completed") {
        if (review.verdict === "pass" && reviewIsFresh(dev.endedAt, review.atMs)) {
          unit.state = "done";
        } else if (review.verdict !== "pass" && reviewIsFresh(dev.endedAt, review.atMs)) {
          // 评审结束后到 dev 重新跑起来之间是“待修复”，等执行模型把意见发回同一个 dev。
          unit.state = "fix-pending";
        }
      } else if (
        dev?.status === "running"
        && ((review.round ?? 1) > 1 || unit.runs > 1 || review.verdict !== "pass")
      ) {
        // 评审退回后开发重新跑起来：round / 累计 runs / 非 PASS 结论任一都能说明在返工。
        unit.state = "fixing";
      }
    }
    // 主模型评审也算单元用时：从 dev 开始算到最新评审，评审中则算到当前。
    if (dev?.startedAt) {
      const startMs = parseTime(dev.startedAt);
      const endMs = reviewFocus ? now : review?.atMs;
      if (startMs !== undefined && endMs !== undefined) {
        unit.durationMs = Math.max(unit.durationMs ?? 0, endMs - startMs);
      }
    }
    // 本轮已经完成：消息窗口可能缺少早期的 PASS 评审，非失败单元按终态收敛为 done。
    if (finished && unit.state !== "failed" && unit.state !== "stopped") {
      unit.state = "done";
    }
  }
}

/**
 * 生成或更新集成评审行。
 *
 * - 等待列表里出现集成评审时立刻建行并标为 review-running，轮次取
 *   `max(最新集成评审轮次, planning.round)`（列表里没有时回退单个 planning）；
 * - planning 清空后按最新集成评审结论回落：PASS → done，CHANGES → 待修复/失败；
 * - 标签里已有真实 final 行时不新增虚拟行，而是把集成结论回填到该行。
 */
function applyConsultIntegration(
  units: WorkflowUnit[],
  review: ConsultReview | undefined,
  plannings: PlannerState[],
  state: WorkflowState,
): void {
  const integrationPlanning = plannings.find((item) => item.stage === "review_integration");
  // 没有集成评审信息时不动已有 final 行，也不新建。
  if (!review && !integrationPlanning) return;
  // 已有真实 final 行时把集成结论回填进去，不新增第二行。
  const existing = units.find((unit) => unit.unit === "final");
  const unit: WorkflowUnit = existing ?? {
    unit: "final",
    title: "集成评审",
    integration: true,
    state: "review-running",
    runs: 0,
    devRuns: 0,
    reviewRuns: 0,
  };
  if (!existing) units.push(unit);

  unit.reviewRuns = Math.max(
    unit.reviewRuns,
    review?.round ?? 0,
    integrationPlanning ? integrationPlanning.round ?? 1 : 0,
    1,
  );
  unit.runs = Math.max(unit.runs, unit.reviewRuns);

  const terminal = state === "done" || state === "failed" || state === "stopped";
  if (terminal) {
    unit.state = review ? (review.verdict === "pass" ? "done" : "failed") : "pending";
  } else if (integrationPlanning) {
    unit.state = "review-running";
  } else if (review) {
    // 运行中：执行模型正在安排回修。
    unit.state = review.verdict === "pass" ? "done" : "fix-pending";
  }
}

/**
 * 评审时间不早于 dev 的结束时间。
 *
 * endedAt 缺失时视为新鲜（子任务还没走过能裁剪消息的结束流程）；
 * endedAt 存在但无法解析时按不新鲜处理，避免把日期异常当成通过依据。
 */
function reviewIsFresh(devEndedAt: string | undefined, reviewAtMs: number): boolean {
  if (!devEndedAt) return true;
  const endedMs = parseTime(devEndedAt);
  if (endedMs === undefined) return false;
  return reviewAtMs >= endedMs;
}

function makeUnit(
  unit: number | "final",
  group: { dev: Subagent[]; review: Subagent[]; title: string; total: number } | undefined,
  fallbackIndex: number,
  now: number,
): WorkflowUnit {
  const devAgent = group?.dev[group.dev.length - 1];
  const reviewAgent = group?.review[group.review.length - 1];
  const dev = devAgent ? toAgent(devAgent, "dev", unit) : undefined;
  const review = reviewAgent ? toAgent(reviewAgent, "review", unit) : undefined;
  const devRuns = group?.dev.reduce((sum, item) => sum + (item.runs && item.runs > 0 ? item.runs : 1), 0) ?? 0;
  const reviewRuns = group?.review.reduce((sum, item) => sum + (item.runs && item.runs > 0 ? item.runs : 1), 0) ?? 0;
  const title = group?.title || (unit === "final" ? "集成验证" : `单元 ${fallbackIndex}`);
  return {
    unit,
    title,
    dev,
    review,
    state: unitState(devAgent, reviewAgent),
    runs: Math.max(devRuns, reviewRuns),
    devRuns,
    reviewRuns,
    ...unitTiming([...(group?.dev ?? []), ...(group?.review ?? [])], now),
  };
}

function unitState(dev: Subagent | undefined, review: Subagent | undefined): WorkflowUnitState {
  if (dev?.status === "failed" || review?.status === "failed") return "failed";
  if (dev?.status === "stopped" || review?.status === "stopped") return "stopped";
  if (dev?.status === "running") {
    // 评审已经跑过一次后又回到开发，就是修复轮。
    return review && review.status !== "running" ? "fixing" : "dev-running";
  }
  if (!dev) {
    if (review?.status === "running") return "review-running";
    if (review?.status === "completed") return "done";
    return "pending";
  }
  if (dev.status !== "completed") return "pending";
  if (!review) return "waiting-review";
  if (review.status === "running") return "review-running";
  if (review.status === "completed") return "done";
  return "pending";
}

function stageIndex(
  state: WorkflowState,
  view: {
    units: WorkflowUnit[];
    doneUnits: number;
    unitTotal: number;
    fixing?: WorkflowUnit;
    devRunning: boolean;
    reviewRunning: boolean;
    integrationRunning: boolean;
    actionReviewRunning: boolean;
    /** plan 工作流：主模型正在制定/修订开发计划。 */
    planPlanning: boolean;
    /** plan 工作流：评审子 agent 已经启动，说明当前是修订轮而不是首稿。 */
    planReviewStarted: boolean;
  },
): number {
  if (state === "done") return 5;
  // plan 制定/修订计划时按 PLAN_STAGES 推进：首稿停在「制定」，已经有评审
  // 子 agent 的修订停在「修改」，不要退回到「制定」；
  // 非 plan 工作流和 plan 的评审子任务阶段不受影响。
  if (view.planPlanning) return view.planReviewStarted ? 3 : 1;
  if (view.actionReviewRunning) return 2;
  if (view.units.length === 0) return 0;
  if (view.fixing) return 3;
  if (view.integrationRunning) return 4;
  if (view.devRunning) return 1;
  if (view.reviewRunning) return 2;
  // 全部数字单元都评审完成、且没有 agent 在跑，才是集成/整理阶段。
  // 这个判断必须排在 doneUnits > 0 之前，否则永远到不了第 4 阶段。
  if (view.unitTotal > 0 && view.doneUnits === view.unitTotal) return 4;
  if (view.doneUnits > 0) return 2;
  return 0;
}

function currentText(units: WorkflowUnit[], scoped: Subagent[], session: Session): string {
  // 终态不再展示“当前子任务”，避免显示一个已经结束的工具名。
  if (session.phase === "completed" || session.phase === "failed" || session.phase === "stopped") return "";
  // 主模型规划阶段优先于子任务工具名：consult_primary 期间没有新消息，但 planning 会实时下发。
  const plannings = planningsOf(session);
  if (session.phase === "running") {
    // 多个单元同时 consult_primary 评审：不逐一列单元，统一显示并行数量。
    // 同一单元被并发评审时只算一个单元。
    const unitCount = distinctReviewUnitCount(plannings);
    if (unitCount > 1) {
      return `主模型并行评审中 · ${unitCount} 个单元`;
    }
  }
  const planning = session.planning ?? plannings[plannings.length - 1];
  if (session.phase === "running" && planning?.stage) {
    if (planning.stage === "decompose") return "主模型拆解中";
    // plan 的 stage 已经显示「主模型制定计划中」，current 补充完整等待语义，
    // 避免 WorkflowDock 宽屏里出现悬空的「已等待」或重复文案。
    if (planning.stage === "plan") return "等待主模型返回";
    // 普通对话的动作评审：只在执行后做一次；stage 已显示「主模型评审中」，
    // current 补充完整等待语义，避免 WorkflowDock 拼出重复的「主模型评审中」。
    if (planning.stage === "review") return "等待主模型返回";
    if (planning.stage === "review_unit") {
      let text = "主模型评审中";
      if (planning.unitIndex !== undefined) {
        text += ` · 单元 ${planning.unitIndex}`;
        if (planning.unitTitle) text += ` · ${planning.unitTitle}`;
      }
      if ((planning.round ?? 1) > 1) text += ` · 第 ${planning.round} 轮`;
      return text;
    }
    if (planning.stage === "review_integration") {
      const round = (planning.round ?? 1) > 1 ? ` · 第 ${planning.round} 轮` : "";
      return `主模型集成评审中${round}`;
    }
  }
  const running = units.find((unit) =>
    unit.dev?.status === "running" || unit.review?.status === "running" || unit.agent?.status === "running");
  const agent = running?.dev?.status === "running"
    ? running.dev
    : running?.review?.status === "running"
      ? running.review
      : running?.agent?.status === "running"
        ? running.agent
        : undefined;
  if (agent) {
    if (agent.role === "agent") return `${agent.title} · 进行中`;
    const skill = session.workflow?.skill;
    const unitLabel = skill === "plan"
      ? "计划"
      : agent.unit === "final"
        ? "集成"
        : skill === "prl"
          ? `子任务${agent.unit}`
          : `u${agent.unit}`;
    const verb = agent.role === "review"
      ? "评审中"
      : running?.state === "fixing"
        ? (skill === "plan" ? "修改中" : "修复中")
        : (skill === "plan" ? "制定中" : "开发中");
    const tool = agent.lastToolName ? ` · ${agent.lastToolName}` : "";
    const round = agent.runs > 1 ? ` · 第 ${agent.runs} 轮` : "";
    return `${unitLabel} ${verb}${tool}${round}`;
  }
  if (session.pending) return `等待确认 · ${session.pending.toolName}`;
  if (scoped.some((item) => item.status === "running")) return "等待结果";
  const tool = lastMainTool(session);
  // consult_primary 是内部 MCP 工具名，直接展示太生硬。
  if (tool?.includes("consult_primary")) return "主模型协作中";
  return tool ? `主会话 · ${tool}` : session.phase === "running" ? "等待结果" : "";
}

/** 最近一条主对话工具名；遇到用户消息就停，避免读到上一轮。 */
function lastMainTool(session: Session): string | undefined {
  const messages = session.messages ?? [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const item = messages[index];
    if (item.role === "tool" && item.toolName) return item.toolName;
    if (item.role === "user") break;
  }
  return undefined;
}
