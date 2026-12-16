import { isActivePhase } from "./project-activity";

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
/** setup：多模型讨论已创建，等用户配置参与模型。 */
export type Phase = "queued" | "running" | "completed" | "failed" | "stopped" | "needs_input" | "setup";

export const PERMISSIONS = ["default", "acceptEdits", "plan", "auto", "bypassPermissions"] as const;
export type PermissionLevel = (typeof PERMISSIONS)[number];

export const PERMISSION_LABEL: Record<PermissionLevel, string> = {
  default: "需要确认",
  acceptEdits: "接受编辑",
  plan: "只规划",
  auto: "自动判断",
  bypassPermissions: "全部允许",
};

export interface Project {
  id: string;
  name: string;
  path: string;
  git: boolean;
  available: boolean;
  permission: PermissionLevel;
  /** 服务端内置项目（普通对话），不需要在 config.yaml 里配置。 */
  builtin: boolean;
  /** 非 git 项目里每个对话使用独立子目录。 */
  isolated: boolean;
  /** 是否可以在「管理项目」里删除（内置项目或 config.yaml 项目为 false）。 */
  removable: boolean;
  /** swarm 工作流的单元数上限；未配置时为默认 8，只影响 swarm 拆解。 */
  swarmMaxUnits?: number;
}

export type WorkflowSkill = "prl" | "ser" | "plan" | "discuss" | "dis-prl" | "prl-role" | "swarm";

/**
 * swarm 集群的进度状态；全部字段可选，旧会话没有这个对象。
 *
 * 服务端按需逐项下发：拆解、单元依赖、评审结论、合并顺序和集成结论都只在
 * 发生后才出现，前端必须容忍缺省。
 */
export interface SwarmWorkflowState {
  /** 主模型已经完成拆解。 */
  decomposed?: boolean;
  /** 拆解出的单元数量。 */
  unitCount?: number;
  /** 单元下标 → 该单元负责的文件清单。 */
  units?: Record<string, string[]>;
  /** 单元依赖：单元下标 → 依赖的单元下标列表。 */
  dependsOn?: Record<string, number[]>;
  /** 单元展示信息：标题、依赖、共享约定和分层。 */
  unitsMeta?: Record<
    string,
    { title?: string; dependsOn?: number[]; shared?: string; tier?: string }
  >;
  /** 单元评审结论。 */
  verdicts?: Record<string, "pass" | "changes" | "unknown">;
  /** 评审轮次："review_unit:1" / "review_integration"。 */
  rounds?: Record<string, number>;
  /** 已合并的单元下标。 */
  merged?: string[];
  /** 实际合并顺序。 */
  mergeOrder?: string[];
  /** 冲突失败的单元或说明。 */
  mergeFailed?: string;
  /** 冲突文件清单。 */
  mergeConflicts?: string[];
  /** 所有单元都已合并。 */
  mergeComplete?: boolean;
  /** 集成评审结论。 */
  integrationVerdict?: "pass" | "changes" | "unknown";
  /** 依赖变化后需要重做的单元。 */
  stale?: string[];
  /** 主模型拆解调用次数。 */
  planCalls?: number;
  /** 原始用户请求；extra 是附加的补充要求。 */
  request?: { text: string; extra?: Array<{ id: string; text: string }> };
  /** 本轮结束原因。 */
  endedReason?: string;
}

/** 一轮 prl/ser/plan/discuss/dis-prl/swarm 工作流；由发送区选择或消息末尾 token 触发。 */
export interface WorkflowRun {
  skill: WorkflowSkill;
  startedAt: string;
  /** 本轮落定（成功/失败/停止）的时间；仍在跑时缺省。 */
  endedAt?: string;
  /** swarm 集群的拆解、评审和合并进度；其它工作流缺省。 */
  swarm?: SwarmWorkflowState;
}

export type DiscussionKind = "decompose" | "answer" | "review" | "rebuttal" | "final";

export interface DiscussionMessageMeta {
  /** 从 1 开始。 */
  round: number;
  kind: DiscussionKind;
  /** 并行讨论里的子任务；集成讨论和拆分阶段没有。 */
  subtask?: { index: number; title: string };
  /** 这是所有子讨论结束后的集成讨论。 */
  integration?: boolean;
}

/** 参与讨论的一个模型；界面把 name 固定成所选模型名，服务端仍接受自定义名称。 */
export interface DiscussionParticipant {
  name: string;
  providerId: string;
  providerName: string;
  model: string;
  effort: Effort;
}

export type DiscussionPhase = "setup" | "running" | "completed" | "failed" | "stopped";

/** 讨论的组织方式：flat 是原流程，parallel 是拆分后子讨论并行、最后集成。 */
export type DiscussionStrategy = "flat" | "parallel";

/** 并行讨论里的一个子任务。 */
export interface DiscussionSubtaskState {
  index: number;
  title: string;
  phase: "running" | "completed" | "failed" | "stopped";
  round: number;
  activeIndex?: number;
  activeKind?: DiscussionKind;
  agreed?: boolean;
  error?: string;
}

/** 当前会话的多模型讨论状态。 */
export interface DiscussionState {
  phase: DiscussionPhase;
  participants: DiscussionParticipant[];
  round: number;
  strategy?: DiscussionStrategy;
  /** 讨论主题对应的用户消息 id（进入讨论模式后发送的第一条消息）。 */
  topicMessageId?: string;
  /** 本轮允许的最大讨论轮数；缺少时用默认值 3。 */
  maxRounds?: number;
  subtasks?: DiscussionSubtaskState[];
  /** 子讨论结束后正在做集成讨论。 */
  integrating?: boolean;
  /** 正在等待回复的参与者下标。 */
  activeIndex?: number;
  activeKind?: DiscussionKind;
  /** 最后一轮是否所有审阅者都表示一致。 */
  agreed?: boolean;
  error?: string;
  startedAt?: string;
  endedAt?: string;
}

/** prl-role 的四个角色。 */
export type RoleKind =
  | "orchestrator"
  | "executor"
  | "sub-reviewer"
  | "integration-reviewer";

export interface RoleBinding {
  providerId: string;
  providerName: string;
  model: string;
  effort: Effort;
}

/** prl-role 的四角色团队。 */
export interface RoleTeam {
  orchestrator: RoleBinding;
  executor: RoleBinding;
  subReviewer: RoleBinding;
  integrationReviewer: RoleBinding;
}

export type RoleRunPhase = "setup" | "running" | "completed" | "failed" | "stopped";

export type RoleUnitPhase = "pending" | "running" | "passed" | "needs_attention" | "stopped";

export interface RoleUnitState {
  index: number;
  title: string;
  phase: RoleUnitPhase;
  round: number;
  verdict?: "pass" | "changes" | "unknown";
  issues?: string;
  executorSummary?: string;
}

/** 当前会话的 prl-role 运行状态。 */
export interface RoleRunState {
  phase: RoleRunPhase;
  team?: RoleTeam;
  units: RoleUnitState[];
  round: number;
  maxRounds: number;
  activeRole?: RoleKind;
  activeUnit?: number;
  activeTool?: string;
  /** 只读纯文本角色（agy / cursor）的进行中说明；没有工具名时展示。 */
  activeMessage?: string;
  /** 编排前正在由执行模型只读探索代码。 */
  exploring?: boolean;
  integrating?: boolean;
  agreed?: boolean;
  error?: string;
  startedAt?: string;
  endedAt?: string;
}

/** 一条 prl-role 发言的归属。 */
export interface RoleMessageMeta {
  kind: RoleKind;
  round: number;
  unit?: { index: number; title: string };
  exploring?: boolean;
  integrating?: boolean;
  providerId?: string;
  providerName?: string;
  model?: string;
}

export interface Subagent {
  taskId: string;
  description: string;
  status: "running" | "completed" | "failed" | "stopped";
  summary?: string;
  lastToolName?: string;
  /** 最近一次活动所属的工作流（用 startedAt 标识）。 */
  workflowAt?: string;
  /** 累计执行次数：首次为 1，每次新 run_id 再 +1。 */
  runs?: number;
  /** 首次开始运行的时间；续跑不会重置。 */
  startedAt?: string;
  /** 最近一轮开始运行的时间；每次续跑重置，用来给行内计时。 */
  runStartedAt?: string;
  /** 最近一次结束的时间；再次续跑时清空。 */
  endedAt?: string;
  /** SDK 报告的累计 token 用量；旧会话或还没收到进度时缺失。 */
  tokens?: number;
  /** SDK 报告的累计工具调用次数。 */
  toolUses?: number;
  /** SDK 报告的执行时长（毫秒，不含暂停）；运行中由客户端续算到当前时刻。 */
  durationMs?: number;
  /** 最近一次用量报告的到达时间；运行中据此续算时长。 */
  usageAt?: string;
  /** 子 agent 实际使用的模型；旧会话没有。 */
  model?: string;
  /** 子 agent 实际使用的思考强度；本机 CLI 接口不使用 effort 时没有。 */
  effort?: Effort;
}

/** SDK 后台 shell 任务（Bash 的 run_in_background / 转到后台）。 */
export interface BackgroundTask {
  taskId: string;
  runId?: string;
  /** 触发任务的 tool_use id；用于把“转到后台”关联回工具行。 */
  toolUseId?: string;
  /** SDK 的 task_type；当前只跟踪 local_bash。 */
  taskType: string;
  /** 命令或任务描述。 */
  description: string;
  status: "running" | "completed" | "failed" | "stopped";
  /** 是否已经转入后台；前台注册、尚未转后台时为 false。 */
  isBackgrounded: boolean;
  startedAt: string;
  endedAt?: string;
  summary?: string;
}

/** 后台任务汇总计数；看板帧只带这个，不带完整任务数组。 */
export interface BackgroundTaskCounts {
  running: number;
  completed: number;
  failed: number;
  stopped: number;
  total: number;
}

/** 后台任务输出的尾部（服务端最多返回最后 8 KiB）。 */
export interface TaskOutput {
  output: string;
  totalBytes: number;
  /** output 是否只是更长输出的结尾片段。 */
  truncated: boolean;
}

/** 子任务详情里的一条记录：提示、正文、思考或工具调用。 */
export interface SubagentTranscriptEntry {
  id: string;
  kind: "prompt" | "text" | "thinking" | "tool";
  text: string;
  toolName?: string;
  result?: string;
  toolStatus?: "ok" | "error";
}

/** 子任务的 sidechain transcript（服务端只返回尾部最近一部分）。 */
export interface SubagentTranscript {
  entries: SubagentTranscriptEntry[];
  truncated: boolean;
}

export interface PendingQuestion {
  question: string;
  header?: string;
  options: Array<{ label: string; description?: string }>;
  multiSelect: boolean;
}

export interface Pending {
  requestId: string;
  kind: "permission" | "question";
  toolName: string;
  /** 单行摘要（空白折叠、最多 2000 字符），供列表和紧凑展示。 */
  inputPreview: string;
  /** 完整输入文本；旧服务端没有这个字段时回退到 inputPreview。 */
  inputText?: string;
  /** inputText 是否被截断。 */
  inputTruncated?: boolean;
  /** 是否必须展开完整输入后才能允许。 */
  requiresExpand?: boolean;
  blockedPath?: string;
  questions?: PendingQuestion[];
  /** 服务端自动拒绝这次确认的时间；不自动拒绝或旧服务端/旧会话没有这个字段。 */
  expiresAt?: string;
}

/**
 * 可以「本对话记住」的工具（与服务端 runtime.canRemember 保持一致）：
 * 只收窄到文件写入类，命令和子 agent 每次都要确认。
 */
export const REMEMBERABLE_TOOLS: ReadonlySet<string> = new Set([
  "Write",
  "Edit",
  "MultiEdit",
  "NotebookEdit",
]);

export function canRememberTool(toolName: string): boolean {
  return REMEMBERABLE_TOOLS.has(toolName);
}

export type ImageMediaType = "image/jpeg" | "image/png" | "image/gif" | "image/webp";

export interface ImageRef {
  id: string;
  mediaType: ImageMediaType;
  name?: string;
}

/** 发送时客户端先压缩，data 是不带前缀的 base64。 */
export interface OutgoingImage {
  mediaType: ImageMediaType;
  data: string;
  name?: string;
}

/** 一次模型调用消耗的 token 明细。 */
export interface TokenUsage {
  /** 非缓存输入 token。 */
  input: number;
  /** 输出 token。 */
  output: number;
  /** 缓存读取 token。 */
  cacheRead: number;
  /** 缓存写入 token。 */
  cacheWrite: number;
}

export interface Transcript {
  id: string;
  role: "user" | "assistant" | "tool";
  text: string;
  toolName?: string;
  /** SDK 的 tool_use id；“转到后台”需要用它定位正在跑的前台命令。 */
  toolUseId?: string;
  /** 工具结果状态（成功/失败）；只对 tool 条目、结果已返回时存在。 */
  toolStatus?: "ok" | "error";
  /** 工具调用到结果返回的耗时（毫秒）。 */
  durationMs?: number;
  /** 工具结果正文（可能截断）；只对 tool 条目、结果已返回时存在。 */
  result?: string;
  images?: ImageRef[];
  /**
   * 这条用户消息是否支持回滚/编辑重发/分叉（服务端按进程存活和检查点计算）；
   * 旧服务端没有该字段，视为不支持。
   */
  rewindable?: boolean;
  /**
   * 只在本端乐观渲染时出现：消息已经先画进记录、还没有收到服务端确认。
   * 发送中显示「发送中…」；服务端返回真实条目（带正式 id）后该字段消失。
   */
  status?: "sending";
  /** 只在本端乐观渲染时出现：尚未上传的图片，直接用 data URL 预览。 */
  pendingImages?: OutgoingImage[];
  partial?: boolean;
  kind?: "thinking" | "plan" | "review";
  /** 多模型讨论里的发言者显示名；普通对话省略。 */
  speaker?: string;
  /** 多模型讨论发言的阶段和轮次；普通对话省略。 */
  discussion?: DiscussionMessageMeta;
  /** prl-role 发言的角色、轮次和单元；普通对话省略。 */
  roleRun?: RoleMessageMeta;
  /** 这条内容产生的时间，ISO 8601 字符串。 */
  at?: string;
  /** 产生这条 assistant 正文的那次模型调用消耗的 token。 */
  usage?: TokenUsage;
  /** 产生这条 assistant 正文的那一轮实际使用的模型；旧消息没有。 */
  model?: string;
  /** 产生这条内容的那次调用实际使用的思考强度；旧消息和本机 CLI 接口没有。 */
  effort?: Effort;
  /** 产生这条内容的那次调用实际使用的接口；旧消息没有。 */
  providerId?: string;
  providerName?: string;
  /** 主模型评审的阶段和工具；普通回答/计划没有。 */
  review?: {
    phase: "before" | "after";
    toolName?: string;
    failed?: boolean;
    /** prl 主模型协作的单元评审：单元序号和标题。 */
    unit?: { index: number; title: string };
    /** prl 主模型协作的集成评审。 */
    integration?: boolean;
    /** 审核轮次，从 1 开始。 */
    round?: number;
    /** 审核结论；缺省表示普通动作评审。 */
    verdict?: "pass" | "changes" | "unknown";
  };
}

/** 一条已经提交、尚未被 agent 取走的排队消息。 */
export interface QueueEntry {
  id: string;
  text: string;
  images: number;
  createdAt: string;
  /** 已经点过「现在发送」：正在插入当前轮，等 agent 取走。 */
  interjecting?: boolean;
}

/** 普通对话的执行模型；必须是能调用工具的接口。旧版服务端没有这个字段。 */
export interface Executor {
  providerId: string;
  providerName: string;
  model: string;
}

/** 主模型正在规划当前消息；服务端只在本轮运行期间下发。 */
export interface PlannerState {
  /** 规划开始时间，ISO 8601。 */
  startedAt: string;
  providerId: string;
  providerName: string;
  model: string;
  /**
   * 主模型正在进行的节点；普通规划没有这个字段。前端据此显示拆解 / 制定计划 /
   * 单元评审 / 集成评审 / 动作评审等更具体的等待提示。
   * plan 工作流在制定或修订开发计划时下发 "plan"。
   */
  stage?: "decompose" | "plan" | "review_unit" | "review_integration" | "review";
  /** review_unit：工作单元序号。 */
  unitIndex?: number;
  /** review_unit：工作单元标题。 */
  unitTitle?: string;
  /** 评审轮次，从 1 开始；decompose 没有轮次。 */
  round?: number;
}

/** 主模型在执行过程中评审动作的级别。 */
export type ReviewLevel = "off" | "key" | "all";

export interface Session {
  id: string;
  projectId: string;
  title: string;
  providerId: string;
  providerName: string;
  model: string;
  effort: Effort;
  /** 可选的执行模型；不设置时由主模型自己执行。 */
  executor?: Executor;
  /** 主模型正在规划当前消息；规划结束后省略。 */
  planning?: PlannerState;
  /**
   * 并行 consult 时全部活跃等待，按进入顺序排列；planning 是其中最后一项。
   * 旧服务端没有这个字段，只下发 planning。
   */
  plannings?: PlannerState[];
  /** 主模型评审动作的级别；缺省视为 off。 */
  reviewLevel?: ReviewLevel;
  /** 创建会话时选用的 agent 档案；普通会话没有这两个字段。 */
  agentId?: string;
  agentName?: string;
  phase: Phase;
  summary: string;
  lastError?: string;
  branch?: string;
  git: boolean;
  cwd: string;
  /** 这个对话用的是项目下的独立目录（删除时一并清理）。 */
  isolated: boolean;
  subagentDone: number;
  subagentTotal: number;
  subagents: Subagent[];
  /** 看板帧的后台任务计数；详情帧才下发完整 backgroundTasks。 */
  backgroundTaskCounts?: BackgroundTaskCounts;
  /** SDK 后台 shell 任务；只有详情帧/详情请求会带完整数组。 */
  backgroundTasks?: BackgroundTask[];
  /** 主 agent 是否正在运行（等待确认、只有后台子 agent 在跑时为空闲）；旧版服务端没有该字段。 */
  mainAgentRunning?: boolean;
  /**
   * 当前输出速度（tokens/s，按流式增量估算的最近 2 秒平均值）；
   * 没有输出时省略。旧版服务端没有该字段。
   */
  tokensPerSecond?: number;
  /** 当前这一轮的 prl/ser/plan/discuss 工作流；普通对话为 undefined。 */
  workflow?: WorkflowRun;
  /** 多模型讨论的参与者和进度；普通对话为 undefined。 */
  discussion?: DiscussionState;
  /** prl-role 角色团队的运行状态；普通对话为 undefined。 */
  roleRun?: RoleRunState;
  /**
   * 当前是否能同时回滚代码改动（服务端按存活进程和检查点计算）；
   * 旧服务端/假运行没有该字段，视为不能。
   */
  canRewindFiles?: boolean;
  pending: Pending | null;
  /** 已提交但还没被 agent 取走的消息。 */
  queue?: QueueEntry[];
  pinned?: boolean;
  /** 最近一轮开始运行的时间；旧会话或从未运行过则缺失。 */
  runStartedAt?: string;
  /** 最近一轮结束运行的时间；运行中或从未运行则缺失。 */
  runEndedAt?: string;
  createdAt: string;
  updatedAt: string;
  /**
   * 最近一条用户消息的发送时间；列表按它倒序。旧版服务端没有该字段，
   * 排序时回退到 createdAt。
   */
  lastUserMessageAt?: string;
  messages?: Transcript[];
  /**
   * 当前完整记录的消息总数（不含 messages）。详情 SSE 帧总会带；HTTP 快照
   * 经 windowSessionSnapshot 窗口化后也会补上，供 Thread 计算隐藏条数、
   * 导出判断本地是否只有一页。Board 的 summary 帧不带。
   */
  messageCount?: number;
  /** SSE 帧里的 messages 在完整记录中的起始下标；缺省按 0（全量）处理。 */
  messagesFrom?: number;
  /** 首帧 / 截断或下标不可对齐时服务端带 reset，客户端应整段替换本地消息。 */
  reset?: boolean;
  /**
   * 本地 messages[0] 在完整记录里的下标；分页加载和 HTTP 快照窗口化时设置。
   * 有值时 Thread 按“已加载片段 + 隐藏条数”渲染，展开向服务端翻页。
   */
  historyStart?: number;
  removed?: boolean;
}

/** 历史消息一页的条数：首屏只挂最近一页，更早的消息按页往前展开。 */
export const HISTORY_PAGE = 200;

/**
 * 把一份 HTTP 会话快照（GET / POST 响应的 `summary(id, true)`）统一窗口化。
 *
 * 这些响应带完整 messages，但没有 `historyStart` / `messageCount`。直接放进
 * state 时 Thread 会先按本地 200 条窗口渲染，而下一帧增量按
 * `historyStart ?? 0` 合并，起点被重置成 0，整段历史会重新挂回页面：长会话
 * 发一条消息后要渲染、解析几千条 Markdown，后续每个 token 的分组也变成 O(n)。
 *
 * 这里只保留尾部一页并补上计数和起点，Thread 因此保持 remote 窗口，
 * “显示更早”仍按 historyStart 向服务端翻页。快照已经带 historyStart 时原样
 * 返回；messages 缺省（只有元数据）时也保持原样。
 */
export function windowSessionSnapshot(session: Session, page = HISTORY_PAGE): Session {
  if (!session.messages || session.historyStart !== undefined) return session;
  const loaded = session.messages.length;
  // 快照通常是完整记录；若服务端已经只给一页，仍按总数推算起点。
  const total = Math.max(session.messageCount ?? 0, loaded);
  const keep = Math.min(page, loaded);
  const hidden = loaded - keep;
  return {
    ...session,
    messages: hidden > 0 ? session.messages.slice(hidden) : session.messages,
    historyStart: total - keep,
    messageCount: total,
  };
}

/**
 * 本地 messages 是否不足以代表完整记录，需要按 id 再拉一次详情。
 *
 * HTTP 快照窗口化后 messages 非空但不完整；分页加载（historyStart > 0）同理。
 * 重试要找回可能在窗口外的最后一条用户消息，导出要包含全部历史，都不能只看
 * messages 是否存在。列表摘要/元数据帧甚至没有 messages，同样需要详情。
 */
export function needsFullHistory(
  session: Pick<Session, "messages" | "messageCount" | "historyStart">,
): boolean {
  const loaded = session.messages?.length ?? 0;
  if (session.messageCount !== undefined) return session.messageCount > loaded;
  // 旧服务端/旧数据只有 historyStart：起点不是 0 就说明前面还有没加载的历史。
  if ((session.historyStart ?? 0) > 0) return true;
  // 没有 messageCount 的旧数据：messages 存在时按完整记录处理（summary(id,true)
  // 本来就不带 messageCount）；messages 缺失说明只是列表摘要/元数据帧。
  return session.messages === undefined;
}

/**
 * 取完整会话：本地只是一页（或根本没有 messages）时先 getSession。
 * 重试和导出共用同一判定；loadFull 可注入，测试不必真的走网络。
 */
export async function resolveFullSession(
  session: Session,
  loadFull: (id: string) => Promise<{ session: Session }> = getSession,
): Promise<Session> {
  if (!needsFullHistory(session)) return session;
  const data = await loadFull(session.id);
  return data.session;
}

/**
 * 解析 `/api/events` 的 `event.data`。代理错误页或中断可能送来半截 JSON；
 * 解析失败、不是对象或没有会话 id 时返回 null，调用方跳过这一帧即可，
 * 不能让 handler 抛错丢掉后续事件。
 */
export function parseSessionEvent(data: string): Session | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const id = (parsed as { id?: unknown }).id;
  return typeof id === "string" && id ? (parsed as Session) : null;
}

/**
 * 把一帧 `/api/events?session=` 数据合并进本地会话。
 *
 * - `reset: true`：帧里的 messages 是从 `messagesFrom` 起的一页，整段替换本地
 *   消息；`historyStart` 记录这一页的起点（首帧即最近一页）。
 * - 帧里有 messages（增量）：`from = messagesFrom ?? 0`。帧内容是从 `from`
 *   到末尾的完整尾部。`from >= historyStart` 时按 `from - historyStart` 保留
 *   本地前段再追加；`from < historyStart` 时切掉帧里已在本地的前缀，用剩余
 *   尾部替换本地消息（变化点在未加载历史里，但尾部更新不能丢）。
 * - 帧里没有 messages：只更新元数据，本地消息保持不变。
 * - `removed: true` 返回 null，由调用方负责跳转/移除。
 *
 * 服务端保证每帧的元数据都是最新的；prev 为 null 时直接用帧内容建立会话。
 */
export function mergeSessionFrame(prev: Session | null, frame: Session): Session | null {
  if (frame.removed) return null;
  const { removed: _removed, messages, messagesFrom, reset, ...meta } = frame;
  const merged = { ...(prev ?? {}), ...meta } as Session;
  // 服务端用“没有 workflow（或为 undefined）”表示普通对话。可选字段在展开
  // 合并时会保留本地旧值，必须显式删掉，否则普通回合会继续显示上一轮工作流。
  if (!frame.workflow) delete merged.workflow;
  // 关闭执行模型后服务端不再下发该字段；显式删掉，否则本地会一直显示旧执行模型。
  if (!frame.executor) delete merged.executor;
  // 评审级别缺省表示关闭；服务端省略时不能保留本地旧级别。
  if (!frame.reviewLevel) delete merged.reviewLevel;
  // 规划结束/取消时服务端直接删掉 planning；展开合并会保留本地旧值，
  // 不显式删除会让“主模型规划中”一直挂到下一轮，并且每秒重渲染。
  if (!frame.planning) delete merged.planning;
  // 并行 consult 的等待列表在全部结束时也会被服务端省略；显式删除，
  // 避免旧列表残留导致单元一直显示「评审中」。
  if (!frame.plannings) delete merged.plannings;
  // 新一轮开始或成功结束时服务端把 lastError 置空，JSON 里没有这个字段。
  // 保留旧值会让上一轮的失败提示和「重试」停在界面上。
  if (!frame.lastError) delete merged.lastError;
  const historyStart = prev?.historyStart ?? 0;
  if (messages) {
    if (reset) {
      merged.messages = [...messages];
      merged.historyStart = messagesFrom ?? 0;
      return merged;
    }
    const from = messagesFrom ?? 0;
    if (from >= historyStart) {
      const offset = from - historyStart;
      const local = prev?.messages ?? [];
      if (offset > local.length) {
        // 不变量下不可达（帧起点落在本地末端之后会留空档）：接受帧内容并重置起点。
        merged.messages = [...messages];
        merged.historyStart = from;
      } else {
        const head = offset > 0 ? local.slice(0, offset) : [];
        merged.messages = [...head, ...messages];
        merged.historyStart = historyStart;
      }
    } else {
      // 变化落在未加载的历史里。帧仍是 [from, 末尾) 的完整尾部：
      // 去掉本地已有的前缀后，用它替换本地窗口，避免“计数新、内容旧”。
      const offset = historyStart - from;
      if (offset < messages.length) {
        merged.messages = messages.slice(offset);
        merged.historyStart = historyStart;
      } else {
        // 极端截断：帧尾部比本地窗口还短，只能接受帧内容并重置起点。
        merged.messages = [...messages];
        merged.historyStart = from;
      }
    }
  } else {
    if (prev?.messages) merged.messages = prev.messages;
    if (prev?.historyStart !== undefined) merged.historyStart = prev.historyStart;
  }
  return merged;
}

export interface ArchivedSession {
  id: string;
  projectId: string;
  title: string;
  summary: string;
  providerName: string;
  model: string;
  createdAt: string;
  updatedAt: string;
  archivedAt: string;
  messageCount: number;
  /** 冷备已完成、本机副本还没清理掉；面板显示为「待清理」并允许重试。 */
  pendingDelete?: boolean;
  /** 本机是否还有同名会话（归档列表接口返回）。 */
  local?: boolean;
}

export interface ArchiveStatus {
  enabled: boolean;
  /** 以下字段只在 enabled 时有意义。 */
  dir?: string;
  instance?: string;
  retentionDays?: number;
  writable?: boolean;
  archived?: number;
  sweeping?: boolean;
  lastSweepAt?: string;
  lastSweepError?: string;
}

/**
 * anthropic：兼容 Anthropic Messages 的地址；local：本机/局域网的模型服务
 * （llama.cpp 等），同样走 Anthropic Messages，但允许私网且 API key 可选；
 * local-pool：一组 local 接口的自动调度池，由服务端回环代理按对话前缀
 * 粘性分配；gemini：走服务端内置适配层；agy：本机 Antigravity CLI 无头模式；
 * cursor：本机 Cursor CLI 无头模式；cli：用户配置的通用本机 CLI agent
 * （内置 Codex 预设）。agy / cursor / cli 可以作为普通模型在会话里执行任务，
 * 也可以做只读角色、讨论发言、规划和标题总结。
 */
export type ProviderKind = "anthropic" | "local" | "local-pool" | "gemini" | "agy" | "cursor" | "cli";

/** 本地模型服务：地址必填，允许回环/局域网，API key 可选。 */
export function isLocalModelProviderKind(kind: ProviderKind | undefined): boolean {
  return kind === "local";
}

/** 本地模型池：没有固定地址，由服务端在池内 local 接口之间自动调度。 */
export function isLocalPoolProviderKind(kind: ProviderKind | undefined): boolean {
  return kind === "local-pool";
}

/** local 或 local-pool：本地模型来源，地址/密钥按本地接口处理。 */
export function isLocalProviderKind(kind: ProviderKind | undefined): boolean {
  return isLocalModelProviderKind(kind) || isLocalPoolProviderKind(kind);
}

/** 走本机 CLI、不需要地址的接口类型（agy / cursor / cli）。 */
export function isLocalCliProviderKind(kind: ProviderKind | undefined): boolean {
  return kind === "agy" || kind === "cursor" || kind === "cli";
}

/** 自己维护工具循环的本机 CLI 接口（agy / cursor / cli），没有 consult_primary 等 MCP 工具。 */
export function isAgentCliProviderKind(kind: ProviderKind | undefined): boolean {
  return kind === "agy" || kind === "cursor" || kind === "cli";
}

/** 可以参与 prl-role 角色团队的接口：通用 CLI 暂不接。 */
export function isRoleTeamProviderKind(kind: ProviderKind | undefined): boolean {
  return kind !== "cli";
}

export type CliOutputFormat = "jsonl" | "text";
export type CliPreset = "codex" | "generic";

/** 通用 CLI agent 配置；参数模板支持 {model}、{prompt}、{cwd}。 */
export interface ProviderCliConfig {
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  outputFormat: CliOutputFormat;
  preset: CliPreset;
}

export interface Provider {
  id: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  /** 已保存的密钥明文；设置页默认以首尾 4 位密文展示，眼睛按钮切换明文。旧服务端可能不返回。 */
  apiKey?: string;
  hasApiKey: boolean;
  models: string[];
  /** 仅 cli：通用 CLI agent 的执行配置。 */
  cli?: ProviderCliConfig;
}

/** 会话裁剪与请求体/历史分页上限；与服务端 LimitsConfig 保持一致。 */
export interface Limits {
  transcriptBytes: number;
  transcriptMessages: number;
  messageText: number;
  requestBodyBytes: number;
  historyPage: number;
}

/** PostgreSQL 分析后端的运行状态；disabled 表示未配置/未启用。 */
export type AnalyticsState = "disabled" | "connecting" | "ok" | "degraded" | "error";

/** GET /api/analytics/status 的响应；旧服务端没有这个接口时前端按 error 展示。 */
export interface AnalyticsStatusView {
  state: AnalyticsState;
  /** 是否已经保存了连接串。 */
  configured: boolean;
  /** 脱敏后的目标（host:port/db）。 */
  target?: string;
  /** 待写入队列长度。 */
  queued: number;
  /** 因队列/错误丢弃的条数。 */
  dropped: number;
  /** 已写入的条数。 */
  written: number;
  lastWriteAt?: string;
  lastProbeAt?: string;
  lastError?: string;
}

/** POST /api/settings/postgres/test 的响应。 */
export interface PostgresTestResultView {
  ok: boolean;
  detail: string;
  target?: string;
  serverVersion?: string;
  tableExists?: boolean;
  canCreate?: boolean;
}

export interface Settings {
  providers: Provider[];
  effort: Effort;
  /**
   * 同时进行的对话数上限；超出的对话排队，修改后立即生效。
   * 顶栏「运行中 / 上限」也用这个值作为 agent 上限。
   */
  maxConcurrent: number;
  /** 等待确认（提问/授权）超时，单位分钟；0 表示不自动拒绝。 */
  approvalTimeoutMinutes: number;
  /** 会话裁剪与请求体/历史分页上限。 */
  limits: Limits;
  /** 归档根目录；空串表示不归档。保存后立即生效，不需要重新部署。 */
  archiveDir?: string;
  /** 会话在本机保留多少天后归档；只有配置了归档目录时生效。 */
  archiveRetentionDays: number;
  /** 浏览器命令行页开关；保存后立即生效。 */
  terminal?: boolean;
  /**
   * 允许运行期新增项目/仓库的根目录；没有设置时沿用 config.yaml、
   * QUBIUS_PROJECT_ROOTS 或默认目录。旧服务端没有这个字段。
   */
  projectRoots?: string[];
  /** 当前归档位置与旧数据情况；旧服务端没有这个字段。 */
  archive?: {
    dir: string;
    instance: string;
    root: string;
    hasData: boolean;
  };
  /** 「普通对话」可以检索全局未归档会话的记忆；默认关闭。 */
  sessionMemory: boolean;
  /** 设置页保存的 prl-role 默认四角色团队；没有配置时缺省。 */
  roleTeam?: RoleTeam;
  /** PostgreSQL 分析的脱敏配置；旧服务端没有这个字段。 */
  analytics?: {
    configured: boolean;
    maskedUrl: string;
    /** 当前生效的机器标识（只读，来自启动配置）；旧服务端没有。 */
    machineId?: string;
    /** 机器标识的覆盖来源；旧服务端没有。 */
    machineIdSource?: "config" | "env" | "hostname";
  };
}

/** 与服务端 settings.ts 的 MAX_CONCURRENT_MIN / MAX_CONCURRENT_MAX / DEFAULT_MAX_CONCURRENT 保持一致。 */
export const MAX_CONCURRENT_MIN = 1;
export const MAX_CONCURRENT_MAX = 256;
export const DEFAULT_MAX_CONCURRENT = 4;

/** 与服务端 settings.ts / config.ts 的校验区间保持一致。 */
export const APPROVAL_TIMEOUT_MIN = 0;
export const APPROVAL_TIMEOUT_MAX = 1440;
export const DEFAULT_APPROVAL_TIMEOUT_MINUTES = 0;

export const ARCHIVE_RETENTION_MIN = 1;
export const ARCHIVE_RETENTION_MAX = 3650;
export const DEFAULT_ARCHIVE_RETENTION_DAYS = 30;

export const DEFAULT_LIMITS: Limits = {
  transcriptBytes: 8 * 1024 * 1024,
  transcriptMessages: 5_000,
  messageText: 200_000,
  requestBodyBytes: 28_000_000,
  historyPage: 200,
};

/** 各上限的合法区间；与 config.ts 的 LIMIT_RULES 保持一致。 */
export const LIMIT_RANGES: Array<{ key: keyof Limits; min: number; max: number }> = [
  { key: "transcriptBytes", min: 64 * 1024, max: 64 * 1024 * 1024 },
  { key: "transcriptMessages", min: 50, max: 20_000 },
  { key: "messageText", min: 1024, max: 1024 * 1024 },
  { key: "requestBodyBytes", min: 1024 * 1024, max: 64 * 1024 * 1024 },
  { key: "historyPage", min: 50, max: 2_000 },
];

/** 设置页保存成功后广播；顶栏据此立即更新并发 / agent 上限，不必重新请求。 */
export const SETTINGS_SAVED_EVENT = "qubius:settings-saved";

/**
 * 顶栏等外部入口请求切到设置页的某个标签（detail: { tab }）。
 * 仅改 query 不会让同 pathname 的 SettingsPage 重新挂载，所以用事件通知已挂载的页面。
 */
export const SETTINGS_TAB_EVENT = "qubius:settings-tab";

/** 部署成功等入口配置变化后广播；顶栏据此重新读取已启用的访问入口。 */
export const INSTANCE_REFRESH_EVENT = "qubius:instance-refresh";

/** 把任意输入夹到并发上限的合法范围；非数字退回默认值。 */
export function clampMaxConcurrent(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_MAX_CONCURRENT;
  return Math.min(MAX_CONCURRENT_MAX, Math.max(MAX_CONCURRENT_MIN, Math.round(value)));
}

/**
 * 解析顶栏输入框里的并发上限：只接受 1..256 的十进制整数。
 * 空串、小数、正负号和超出范围的数字都返回 null，交给调用方提示。
 */
export function parseMaxConcurrentInput(value: string): number | null {
  const text = value.trim();
  if (!/^\d+$/.test(text)) return null;
  const limit = Number(text);
  return limit >= MAX_CONCURRENT_MIN && limit <= MAX_CONCURRENT_MAX ? limit : null;
}

export type SecondaryState = "idle" | "running" | "success" | "failed";
export type PrimaryRelation = "up-to-date" | "behind" | "diverged" | "unknown";

/** 副实例相对主实例同步分支的位置；旧服务端不会返回。 */
export interface PrimaryComparison {
  ref: string;
  head?: string;
  relation: PrimaryRelation;
  behind?: number;
  ahead?: number;
  subject?: string;
  committedAt?: string;
  files?: number;
  insertions?: number;
  deletions?: number;
  depsChanged?: boolean;
  /** 主实例有已跟踪文件的未提交改动；这些内容不会被同步。 */
  dirty?: boolean;
  /** 待同步的提交，最新在前（最多 5 个）。 */
  commits?: { sha: string; subject: string }[];
  reason?: string;
}

export interface SecondaryStatus {
  state: SecondaryState;
  action?: "sync" | "rollback";
  jobId?: string;
  currentHead?: string;
  previousHead?: string | null;
  from?: string | null;
  to?: string | null;
  message?: string;
  pid?: number | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  logTail?: string;
  primary?: PrimaryComparison;
  /** 副实例当前分支；同步要求 main。 */
  branch?: string;
  /** 副实例工作区有未提交改动（含未跟踪文件），同步会失败。 */
  dirty?: boolean;
  /** 正在运行的服务所用构建的提交（短 sha）。 */
  runningHead?: string;
  /** 回滚目标的提交标题。 */
  previousSubject?: string;
}

export interface InstanceInfo {
  role: "primary" | "secondary";
  secondary: SecondaryStatus | null;
  /** 命令行页是否开启；旧服务端没有这个字段，按开启处理。 */
  terminal?: boolean;
  /** 进行中（排队/运行/等确认）的会话数；重启服务会中断它们。 */
  activeSessions?: number;
  /** 除本机外实例还启用了哪些入口；旧服务端没有这个字段。 */
  access?: { lan: boolean; public: boolean };
  /** 运行中构建的版本号（根 package.json 的 version）；旧服务端没有。 */
  version?: string;
}

export interface ProviderDraft {
  id?: string;
  name: string;
  kind?: ProviderKind;
  baseUrl: string;
  apiKey?: string;
  /** 仅 cursor：显式清空已保存的 API key（留空密钥默认表示沿用旧值）。 */
  clearApiKey?: boolean;
  models: string[];
  /** 仅 cli：通用 CLI agent 的执行配置。 */
  cli?: ProviderCliConfig;
}

export const EFFORTS: Effort[] = ["low", "medium", "high", "xhigh", "max"];

export const PHASE_LABEL: Record<Phase, string> = {
  queued: "排队",
  running: "进行中",
  completed: "本轮完成",
  failed: "失败",
  stopped: "已停止",
  needs_input: "等待确认",
  setup: "待配置",
};

export const SUBAGENT_LABEL: Record<Subagent["status"], string> = {
  running: "进行中",
  completed: "完成",
  failed: "失败",
  stopped: "已停止",
};

/** 任一请求收到 401 时在 window 上广播，供非路由代码做统一提示。 */
export const UNAUTHORIZED_EVENT = "qubius:unauthorized";

/** lan-proxy 提供的表单登录页；API 返回 401 时跳到这里重新登录。 */
export const LAN_LOGIN_PATH = "/__lan_login";
/** 同一目标在短时间内只跳一次，避免并发 401 反复导航形成循环。 */
const LAN_LOGIN_REDIRECT_COOLDOWN_MS = 15_000;
let lastLanLoginRedirect = { target: "", at: 0 };

/** 用当前页面路径和查询串生成登录跳转地址，登录成功后回到原位置。 */
export function lanLoginRedirectUrl(location: { pathname?: string; search?: string }): string {
  const next = `${location.pathname ?? ""}${location.search ?? ""}` || "/";
  return `${LAN_LOGIN_PATH}?${new URLSearchParams({ next }).toString()}`;
}

/** 401 后是否还要跳转：已在登录页、同一页面刚跳过、或没有 window 时返回 false。 */
export function shouldRedirectToLanLogin(location: { pathname?: string; search?: string } | undefined): boolean {
  if (!location || typeof location.pathname !== "string") return false;
  if (location.pathname === LAN_LOGIN_PATH) return false;
  const target = lanLoginRedirectUrl(location);
  const now = Date.now();
  if (target === lastLanLoginRedirect.target && now - lastLanLoginRedirect.at < LAN_LOGIN_REDIRECT_COOLDOWN_MS) {
    return false;
  }
  lastLanLoginRedirect = { target, at: now };
  return true;
}

/**
 * API 返回 401 时跳到 lan-proxy 登录页。服务端应用层已经没有访问令牌，
 * 需要重新走局域网登录；同一页面短时间内的重复 401 只跳一次。
 */
export function redirectToLanLogin(): void {
  if (typeof window === "undefined") return;
  const location = window.location;
  if (!shouldRedirectToLanLogin(location)) return;
  const target = lanLoginRedirectUrl(location);
  try {
    if (typeof location.assign === "function") location.assign(target);
    else location.href = target;
  } catch {
    // jsdom 等环境未实现导航时会抛错；请求仍按原逻辑失败，交给调用方处理。
  }
}

/** 重置跳转防抖状态；测试里连续验证 401 跳转时使用。 */
export function resetLanLoginRedirectGuard(): void {
  lastLanLoginRedirect = { target: "", at: 0 };
}

const REQUEST_TIMEOUT_MS = 15_000;
/** agy 登录要等浏览器授权和 token 交换，给服务端的 30s/60s 超时留出余量。 */
const AGY_START_TIMEOUT_MS = 40_000;
const AGY_COMPLETE_TIMEOUT_MS = 70_000;
const CURSOR_LOGIN_START_TIMEOUT_MS = 40_000;
// 大仓库的 diff、等待 agent 退出的 stop/delete 需要更长时间。
const LONG_TIMEOUT_MS = 90_000;
// 最多 4 张图片（base64 后约 27MB），慢网络上传需要更久。
const UPLOAD_TIMEOUT_MS = 180_000;

interface TimedSignal {
  signal: AbortSignal;
  didTimeout: () => boolean;
  dispose: () => void;
}

/**
 * 把调用方的 signal 和请求超时合并成一个 signal。优先使用
 * AbortSignal.timeout / AbortSignal.any，环境不支持时退回
 * AbortController + setTimeout。
 */
function timedSignal(ms: number, caller?: AbortSignal): TimedSignal {
  const hasTimeout = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function";
  if (hasTimeout) {
    const timeout = AbortSignal.timeout(ms);
    if (!caller) {
      return { signal: timeout, didTimeout: () => timeout.aborted, dispose: () => {} };
    }
    if (typeof AbortSignal.any === "function") {
      return {
        signal: AbortSignal.any([caller, timeout]),
        didTimeout: () => timeout.aborted,
        dispose: () => {},
      };
    }
    const controller = new AbortController();
    const onCaller = () => controller.abort(caller.reason);
    const onTimeout = () => controller.abort(timeout.reason);
    if (caller.aborted) controller.abort(caller.reason);
    else caller.addEventListener("abort", onCaller, { once: true });
    if (timeout.aborted) controller.abort(timeout.reason);
    else timeout.addEventListener("abort", onTimeout, { once: true });
    return {
      signal: controller.signal,
      didTimeout: () => timeout.aborted,
      dispose: () => {
        caller.removeEventListener("abort", onCaller);
        timeout.removeEventListener("abort", onTimeout);
      },
    };
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new DOMException("Timeout", "TimeoutError"));
  }, ms);
  const onCaller = () => controller.abort(caller?.reason);
  if (caller) {
    if (caller.aborted) controller.abort(caller.reason);
    else caller.addEventListener("abort", onCaller, { once: true });
  }
  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    dispose: () => {
      clearTimeout(timer);
      caller?.removeEventListener("abort", onCaller);
    },
  };
}

function failureMessage(response: Response, data: unknown): string {
  if (data && typeof data === "object" && "error" in data && typeof data.error === "string" && data.error) {
    return data.error;
  }
  return `请求失败（${response.status}）`;
}

/**
 * request 抛出的错误：保留原有 message 语义，同时附带响应里的结构化字段，
 * 调用方可以按 code 分流（例如 409 busy / stale / residual）。
 * remainingPids / jobId 是 residual 错误里的残留进程和任务标识，供前端展示或精确回收。
 */
export interface RequestError extends Error {
  status?: number;
  code?: string;
  kind?: string;
  jobId?: string;
  remainingPids?: number[];
  currentDataDir?: string;
  targetDataDir?: string;
  sessions?: number;
  /** 技能安装冲突时的建议目录名和候选子目录。 */
  suggestedName?: string;
  existingDir?: string;
  candidates?: string[];
  /** 项目根目录拒绝时的目标路径和建议加入白名单的父目录。 */
  path?: string;
  suggestedRoot?: string;
}

function requestError(message: string, response?: Response, data?: unknown): RequestError {
  const error = new Error(message) as RequestError;
  if (response) error.status = response.status;
  if (data && typeof data === "object") {
    const record = data as {
      code?: unknown;
      kind?: unknown;
      jobId?: unknown;
      remainingPids?: unknown;
      currentDataDir?: unknown;
      targetDataDir?: unknown;
      sessions?: unknown;
      suggestedName?: unknown;
      existingDir?: unknown;
      candidates?: unknown;
      path?: unknown;
      suggestedRoot?: unknown;
    };
    if (typeof record.code === "string" && record.code) error.code = record.code;
    if (typeof record.path === "string" && record.path) error.path = record.path;
    if (typeof record.suggestedRoot === "string" && record.suggestedRoot) {
      error.suggestedRoot = record.suggestedRoot;
    }
    if (typeof record.suggestedName === "string") error.suggestedName = record.suggestedName;
    if (typeof record.existingDir === "string") error.existingDir = record.existingDir;
    if (Array.isArray(record.candidates)) {
      error.candidates = record.candidates.filter((item): item is string => typeof item === "string");
    }
    if (typeof record.kind === "string" && record.kind) error.kind = record.kind;
    if (typeof record.jobId === "string" && record.jobId) error.jobId = record.jobId;
    if (typeof record.currentDataDir === "string") error.currentDataDir = record.currentDataDir;
    if (typeof record.targetDataDir === "string") error.targetDataDir = record.targetDataDir;
    if (typeof record.sessions === "number" && Number.isInteger(record.sessions)) {
      error.sessions = record.sessions;
    }
    if (Array.isArray(record.remainingPids)) {
      const pids = record.remainingPids.filter(
        (pid): pid is number => typeof pid === "number" && Number.isInteger(pid),
      );
      if (pids.length > 0) error.remainingPids = pids;
    }
  }
  return error;
}

/**
 * 从「项目根目录不允许」的错误里取出目标路径和建议加入白名单的父目录。
 * 其它错误返回 null，调用方按普通失败处理即可。
 */
export function projectRootSuggestion(
  reason: unknown,
): { path: string; root: string } | null {
  if (!(reason instanceof Error)) return null;
  const error = reason as RequestError;
  if (error.code !== "project-root-denied") return null;
  const root = error.suggestedRoot?.trim();
  if (!root) return null;
  return { path: error.path?.trim() || root, root };
}

export async function request<T>(
  url: string,
  init?: RequestInit,
  signal?: AbortSignal,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<T> {
  const caller = signal ?? init?.signal ?? undefined;
  const timed = timedSignal(timeoutMs, caller);
  try {
    const headers = new Headers(init?.headers);
    if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    const response = await fetch(url, { ...init, headers, signal: timed.signal });
    // 局域网登录失效：跳到 lan-proxy 登录页重新登录（同一页面短时间内只跳一次）。
    if (response.status === 401) {
      if (typeof window !== "undefined") {
        window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
      }
      redirectToLanLogin();
    }
    const text = await response.text();
    let data = {} as T & { error?: string };

    if (text) {
      const contentType = (response.headers.get("content-type") || "").toLowerCase();
      const jsonLike = contentType === "" || contentType.includes("json");
      if (jsonLike) {
        try {
          data = JSON.parse(text) as T & { error?: string };
        } catch {
          // 502/代理错误页之类不是 JSON：用状态码兜底，避免抛 JSON.parse 的原始文案。
          if (!response.ok) throw requestError(failureMessage(response, data), response);
          throw requestError("服务器返回了无法解析的响应", response);
        }
      } else if (response.ok) {
        throw requestError("服务器返回了无法解析的响应", response);
      }
    }

    if (!response.ok) throw requestError(failureMessage(response, data), response, data);
    return data;
  } catch (reason) {
    // 调用方主动取消优先于超时；两者都发生时不要把取消误报成超时。
    if (caller?.aborted) throw caller.reason ?? reason;
    if (timed.didTimeout()) {
      const method = (init?.method ?? "GET").toUpperCase();
      const hint = method === "GET" ? "" : "，服务端可能仍在处理，请刷新确认";
      const error = new Error(`请求超时（${Math.round(timeoutMs / 1000)} 秒）${hint}`);
      error.name = "TimeoutError";
      throw error;
    }
    throw reason;
  } finally {
    timed.dispose();
  }
}

export function getProjects(signal?: AbortSignal): Promise<{ projects: Project[] }> {
  return request("/api/projects", undefined, signal);
}

/** 目录选择器里的快捷入口（项目根目录、主目录、盘符等）；不存在时不可点。 */
export interface ProjectBrowseShortcut {
  path: string;
  name: string;
  exists: boolean;
}

/** 目录选择器里的子目录；git 表示目录下已有 .git。 */
export interface ProjectBrowseEntry {
  name: string;
  path: string;
  git: boolean;
}

export interface ProjectBrowseListing {
  path: string | null;
  parent: string | null;
  shortcuts: ProjectBrowseShortcut[];
  entries: ProjectBrowseEntry[];
  truncated: boolean;
}

/**
 * 列出目录下的子目录，供添加项目/新建仓库时弹窗选择。可以浏览整个文件系统，
 * 不传 path 时从主目录开始；是否允许新增项目仍由添加接口校验。
 */
export function browseProjectDirs(
  path?: string,
  signal?: AbortSignal,
): Promise<ProjectBrowseListing> {
  const query = path ? `?path=${encodeURIComponent(path)}` : "";
  return request(`/api/projects/browse${query}`, undefined, signal);
}

export function saveProjectPermission(id: string, permission: PermissionLevel, signal?: AbortSignal): Promise<{ project: Project }> {
  return request(`/api/projects/${id}`, { method: "PUT", body: JSON.stringify({ permission }) }, signal);
}

/**
 * 运行期添加本机的 git 仓库；目录不存在时服务端会自动创建并初始化 git 仓库，
 * 写入额外项目文件后立即生效。不传 name 时取 git 仓库名，不传 id 时自动生成。
 */
export function addProject(body: {
  path: string;
  name?: string;
  id?: string;
  permission?: PermissionLevel;
}, signal?: AbortSignal): Promise<{ project: Project }> {
  return request("/api/projects", { method: "POST", body: JSON.stringify(body) }, signal);
}

/**
 * 把目录追加到允许新增项目的根目录白名单（只追加，不替换当前生效列表）。
 * 「管理项目」遇到 project-root-denied 时，用户确认后调用并重试原操作。
 */
export function addProjectRoot(root: string, signal?: AbortSignal): Promise<{
  ok: boolean;
  added: boolean;
  projectRoots: string[];
}> {
  return request(
    "/api/settings/project-roots",
    { method: "POST", body: JSON.stringify({ root }) },
    signal,
  );
}

/** 在机器上新建 git 仓库并加入项目列表；服务端会创建目录、git init 并提交初始版本。 */
export function createRepo(body: {
  name: string;
  /** 母目录，不含仓库名；仓库建在 `<母目录>/<name>`。 */
  parent: string;
  permission?: PermissionLevel;
}, signal?: AbortSignal): Promise<{ project: Project }> {
  return request("/api/projects/new", { method: "POST", body: JSON.stringify(body) }, signal);
}

/**
 * 保存项目的 swarm 单元数上限（1–256）；只影响 swarm 拆解，
 * 不改全局并发上限，也不影响 prl / ser / plan。
 */
export function saveProjectSwarmMaxUnits(
  id: string,
  swarmMaxUnits: number,
  signal?: AbortSignal,
): Promise<{ project: Project }> {
  return request(
    `/api/projects/${id}/swarm-limits`,
    { method: "PUT", body: JSON.stringify({ swarmMaxUnits }) },
    signal,
  );
}

/** 从额外项目文件删除运行期添加的仓库；config.yaml 项目和内置项目会返回 400。 */
export function deleteProject(id: string, signal?: AbortSignal): Promise<{ ok: boolean }> {
  return request(`/api/projects/${id}`, { method: "DELETE" }, signal);
}

/**
 * 保存项目顺序（完整的项目 id 列表）；内置项目固定在最前，
 * 未列出的项目由服务端追加在末尾。返回按新顺序排列的项目列表。
 */
export function saveProjectOrder(
  order: string[],
  signal?: AbortSignal,
): Promise<{ projects: Project[] }> {
  return request("/api/projects/order", { method: "PUT", body: JSON.stringify({ order }) }, signal);
}

export function getSettings(signal?: AbortSignal): Promise<Settings> {
  return request("/api/settings", undefined, signal);
}

export function saveSettings(body: {
  providers: ProviderDraft[];
  effort: Effort;
  maxConcurrent?: number;
  approvalTimeoutMinutes?: number;
  limits?: Limits;
  /** 归档根目录；空串表示关闭归档。保存后立即生效。 */
  archiveDir?: string;
  archiveRetentionDays?: number;
  /**
   * 归档目录变更时如何处理旧数据：move=迁移，keep=保留，delete=删除。
   * 旧目录已有归档时必填。
   */
  archiveAction?: "move" | "keep" | "delete";
  /** 浏览器命令行页开关；保存后立即生效。 */
  terminal?: boolean;
  /**
   * 允许运行期新增项目/仓库的根目录；null 表示清除设置、回退到
   * config.yaml / QUBIUS_PROJECT_ROOTS / 默认目录，数组表示只允许这些目录。
   */
  projectRoots?: string[] | null;
  /** 「普通对话」的全局未归档会话记忆；默认关闭。 */
  sessionMemory?: boolean;
  /** null 表示清除默认团队，弹窗退回会话当前模型。 */
  roleTeam?: RoleTeam | null;
  /**
   * PostgreSQL 分析连接串：不传=保留，null/空串=清除，非空=保存。
   * 未改动分析字段时整项省略，避免覆盖其它标签页刚保存的值。
   */
  analytics?: { postgresUrl?: string | null };
}, signal?: AbortSignal): Promise<Settings> {
  return request("/api/settings", { method: "PUT", body: JSON.stringify(body) }, signal);
}

/** 读取 PostgreSQL 分析的运行状态；顶栏状态图标轮询这个接口。 */
export function getAnalyticsStatus(signal?: AbortSignal): Promise<AnalyticsStatusView> {
  return request("/api/analytics/status", undefined, signal);
}

/**
 * 测试 PostgreSQL 连接：传当前输入的连接串，空/省略时测试服务端已保存的配置。
 * 成功/失败都走 HTTP 200 由 ok 字段表达；服务端明确报错才抛出。
 */
export function testAnalyticsPostgres(
  postgresUrl?: string,
  signal?: AbortSignal,
): Promise<PostgresTestResultView> {
  const body = postgresUrl && postgresUrl.trim() ? { postgresUrl: postgresUrl.trim() } : {};
  return request("/api/settings/postgres/test", {
    method: "POST",
    body: JSON.stringify(body),
  }, signal);
}

/**
 * 只改并发上限；服务端按补丁合并，接口配置和 effort 保持不变。
 * 顶栏的 agent 计数点开后直接走这里，不必先读整份设置再原样写回。
 */
export function saveMaxConcurrent(maxConcurrent: number, signal?: AbortSignal): Promise<Settings> {
  return request("/api/settings", { method: "PUT", body: JSON.stringify({ maxConcurrent }) }, signal);
}

export interface AgyLoginStart {
  id: string;
  url: string;
}

export interface AgyLoginResult {
  ok: boolean;
  detail: string;
}

/** 起一次 agy 登录，返回需要在浏览器里打开的 Google OAuth 授权 URL。 */
export function startAgyLogin(signal?: AbortSignal): Promise<AgyLoginStart> {
  return request("/api/settings/agy-login", { method: "POST" }, signal, AGY_START_TIMEOUT_MS);
}

/** 把浏览器跳转回来的授权码（或完整 URL）交给服务端，完成 agy 登录。 */
export function completeAgyLogin(id: string, code: string, signal?: AbortSignal): Promise<AgyLoginResult> {
  return request(
    "/api/settings/agy-login/complete",
    { method: "POST", body: JSON.stringify({ id, code }) },
    signal,
    AGY_COMPLETE_TIMEOUT_MS,
  );
}

export function cancelAgyLogin(id: string, signal?: AbortSignal): Promise<{ ok: boolean }> {
  return request("/api/settings/agy-login/cancel", { method: "POST", body: JSON.stringify({ id }) }, signal);
}

export interface CursorLoginStart {
  id: string;
  url: string;
}

export type CursorLoginState = "pending" | "success" | "error" | "cancelled" | "expired";

export interface CursorLoginStatus {
  status: CursorLoginState;
  detail?: string;
}

/** 起一次 cursor-agent 登录，返回需要在浏览器里打开的 Cursor 授权 URL。 */
export function startCursorLogin(signal?: AbortSignal): Promise<CursorLoginStart> {
  return request("/api/settings/cursor-login", { method: "POST" }, signal, CURSOR_LOGIN_START_TIMEOUT_MS);
}

/** 查询登录进度；浏览器里完成授权后服务端会返回 success。 */
export function getCursorLoginStatus(id: string, signal?: AbortSignal): Promise<CursorLoginStatus> {
  return request(`/api/settings/cursor-login/status?id=${encodeURIComponent(id)}`, undefined, signal);
}

export function cancelCursorLogin(id: string, signal?: AbortSignal): Promise<{ ok: boolean }> {
  return request("/api/settings/cursor-login/cancel", { method: "POST", body: JSON.stringify({ id }) }, signal);
}

export function getSessions(projectId: string, signal?: AbortSignal): Promise<{ sessions: Session[] }> {
  return request(`/api/projects/${projectId}/sessions`, undefined, signal);
}

export function createSession(projectId: string, body: {
  prompt: string;
  providerId: string;
  model: string;
  effort?: Effort;
  images?: OutgoingImage[];
  /** 这一轮使用的工作流；缺省或空串表示普通对话。 */
  workflow?: WorkflowSkill;
  /** 显式标题；多模型对比等批量创建时用来区分同一批会话。 */
  title?: string;
  /** 首轮就启用的执行模型；可选，providerName 由服务端补全。 */
  executor?: { providerId: string; model: string };
  /** 首轮的主模型评审级别；缺省关闭。 */
  reviewLevel?: ReviewLevel;
  /** 选用的 agent 档案；服务端把它的指令注入系统提示，并在请求没给时用它的默认配置。 */
  agentId?: string;
}, signal?: AbortSignal): Promise<{ session: Session }> {
  return request(`/api/projects/${projectId}/sessions`, { method: "POST", body: JSON.stringify(body) }, signal, UPLOAD_TIMEOUT_MS);
}

/**
 * 新建会话和 worktree，把粘贴的 diff 应用到工作区；服务端随后在会话里
 * 发送「应用diff成功」和修改文件概要。
 *
 * diff 较大、且要等 worktree 建立并应用补丁，沿用上传级超时。
 */
export function applyProjectDiff(projectId: string, body: {
  diff: string;
  providerId: string;
  model: string;
  effort?: Effort;
}, signal?: AbortSignal): Promise<{ session: Session }> {
  return request(
    `/api/projects/${projectId}/apply-diff`,
    { method: "POST", body: JSON.stringify(body) },
    signal,
    UPLOAD_TIMEOUT_MS,
  );
}

export function getSession(id: string, signal?: AbortSignal): Promise<{ session: Session }> {
  return request(`/api/sessions/${id}`, undefined, signal);
}

/** 一页更早的历史消息；start 是 messages[0] 在完整记录里的下标。 */
export interface SessionMessagesPage {
  start: number;
  messageCount: number;
  messages: Transcript[];
}

/** 按 before（排他上界）向前取一页历史，limit 由服务端默认/夹取。 */
export function getSessionMessages(
  id: string,
  before: number,
  limit?: number,
  signal?: AbortSignal,
): Promise<SessionMessagesPage> {
  const params = new URLSearchParams({ before: String(before) });
  if (limit !== undefined) params.set("limit", String(limit));
  return request(`/api/sessions/${id}/messages?${params}`, undefined, signal);
}

/**
 * 把一页更早的历史接到本地消息前面，并把 historyStart 前移。
 * 调用方需要先确认本地 historyStart 仍等于请求时的 before，避免与 reset 帧错位。
 */
export function prependHistoryPage(session: Session, page: SessionMessagesPage): Session {
  return {
    ...session,
    messages: [...page.messages, ...(session.messages ?? [])],
    historyStart: page.start,
    // 请求期间可能又追加了消息；页码里的总数只作为下限，避免计数回退。
    messageCount: Math.max(page.messageCount ?? 0, session.messageCount ?? 0),
  };
}

/**
 * 批量归档每次 deleteSession 前按最新列表复查目标。
 *
 * 确认弹窗到真正删除之间可能隔着几十秒（逐个删除）；这段时间会话可能已经
 * 在别的标签页或手机上重新运行。服务端 deleteSession 没有 phase 保护，会
 * 直接停掉当前轮并删掉 worktree/分支，未提交的改动一起丢失。这里返回仍可
 * 删除的目标（换成最新对象，标题等以最新为准）和必须跳过的运行中目标；
 * 最新列表里已经不存在的目标也跳过，避免重复删除别的端已归档的会话。
 */
export function recheckArchiveTargets(
  targets: readonly Session[],
  latest: readonly Session[],
): { ready: Session[]; running: Session[] } {
  const byId = new Map(latest.map((item) => [item.id, item]));
  const ready: Session[] = [];
  const running: Session[] = [];
  for (const target of targets) {
    const current = byId.get(target.id);
    if (!current) continue;
    if (isActivePhase(current.phase)) running.push(current);
    else ready.push(current);
  }
  return { ready, running };
}

export function sendMessage(
  id: string,
  prompt: string,
  images?: OutgoingImage[],
  signal?: AbortSignal,
  workflow?: WorkflowSkill,
  /**
   * true = 插话：立即交给正在跑的 agent（Ctrl+Enter）；
   * 缺省 = 排队：当前轮结束后再执行。
   */
  interject?: boolean,
): Promise<{ session: Session }> {
  const body: { prompt: string; images?: OutgoingImage[]; workflow?: WorkflowSkill; interject?: boolean } = { prompt };
  if (images && images.length > 0) body.images = images;
  if (workflow) body.workflow = workflow;
  if (interject) body.interject = true;
  return request(`/api/sessions/${id}/messages`, {
    method: "POST",
    body: JSON.stringify(body),
  }, signal, UPLOAD_TIMEOUT_MS);
}

/** prl-role：提交四角色团队并开始运行。 */
export function startRoleRun(
  id: string,
  team: RoleTeam,
  signal?: AbortSignal,
): Promise<{ session: Session }> {
  return request(`/api/sessions/${id}/role-run/start`, {
    method: "POST",
    body: JSON.stringify({ team }),
  }, signal);
}

export function imageUrl(sessionId: string, image: ImageRef): string {
  return `/api/sessions/${sessionId}/images/${image.id}`;
}

export function answerSession(id: string, body: {
  requestId: string;
  behavior: "allow" | "deny";
  answers?: Record<string, string>;
  /** 本对话内记住这类工具，后续同类确认不再询问。 */
  remember?: boolean;
  /** 用户已展开完整输入后再允许；只有需要展开的确认才携带。 */
  approvedFull?: boolean;
}, signal?: AbortSignal): Promise<{ session: Session }> {
  return request(`/api/sessions/${id}/answer`, { method: "POST", body: JSON.stringify(body) }, signal);
}

export function stopSession(
  id: string,
  signal?: AbortSignal,
  options: { requireEmptyQueue?: boolean } = {},
): Promise<{ session: Session }> {
  /* 消息操作前停止当前轮时要求队列为空：排队消息来自不经过 store 的入口
     （例如 PR 自动跟进）时，前端快照可能还没显示它，服务端要兜底拒绝。 */
  const query = options.requireEmptyQueue ? "?requireEmptyQueue=1" : "";
  return request(`/api/sessions/${id}/stop${query}`, { method: "POST", body: "{}" }, signal, LONG_TIMEOUT_MS);
}

export function deleteSession(id: string, signal?: AbortSignal): Promise<{ ok: boolean }> {
  return request(`/api/sessions/${id}`, { method: "DELETE" }, signal, LONG_TIMEOUT_MS);
}

/** 读取后台任务输出的尾部；服务端会截断到最近 8 KiB。 */
export function getTaskOutput(
  sessionId: string,
  taskId: string,
  signal?: AbortSignal,
): Promise<TaskOutput> {
  return request(
    `/api/sessions/${encodeURIComponent(sessionId)}/tasks/${encodeURIComponent(taskId)}/output`,
    undefined,
    signal,
  );
}

/** 读取子任务的 sidechain transcript；不能读到记录时返回 404。 */
export function getSubagentTranscript(
  sessionId: string,
  taskId: string,
  signal?: AbortSignal,
): Promise<SubagentTranscript> {
  return request(
    `/api/sessions/${encodeURIComponent(sessionId)}/subagents/${encodeURIComponent(taskId)}`,
    undefined,
    signal,
  );
}

/** 把正在前台运行的命令转到后台；toolUseId 来自工具条目。 */
export function backgroundTask(
  sessionId: string,
  toolUseId: string,
  signal?: AbortSignal,
): Promise<{ ok: true; backgrounded: boolean }> {
  return request(`/api/sessions/${encodeURIComponent(sessionId)}/tasks/background`, {
    method: "POST",
    body: JSON.stringify({ toolUseId }),
  }, signal);
}

/** 停止一个后台任务。 */
export function stopBackgroundTask(
  sessionId: string,
  taskId: string,
  signal?: AbortSignal,
): Promise<{ ok: true }> {
  return request(
    `/api/sessions/${encodeURIComponent(sessionId)}/tasks/${encodeURIComponent(taskId)}/stop`,
    { method: "POST", body: "{}" },
    signal,
  );
}

export function getDiff(id: string, signal?: AbortSignal): Promise<{ stat: string; patch: string }> {
  return request(`/api/sessions/${id}/diff`, undefined, signal, LONG_TIMEOUT_MS);
}

export function getArchivedSessions(projectId: string, signal?: AbortSignal): Promise<{
  enabled: boolean;
  sessions: ArchivedSession[];
}> {
  return request(`/api/archive/sessions?projectId=${encodeURIComponent(projectId)}`, undefined, signal);
}

export function getArchivedSession(id: string, signal?: AbortSignal): Promise<{
  session: Session;
  archivedAt: string;
}> {
  return request(`/api/archive/sessions/${id}`, undefined, signal);
}

export function getArchiveStatus(signal?: AbortSignal): Promise<{ archive: ArchiveStatus }> {
  return request("/api/archive/status", undefined, signal);
}

export function restoreArchivedSession(id: string, signal?: AbortSignal): Promise<{ session: Session }> {
  return request(`/api/archive/sessions/${id}/restore`, { method: "POST", body: "{}" }, signal, LONG_TIMEOUT_MS);
}

export function deleteArchivedSession(id: string, signal?: AbortSignal): Promise<{ ok: boolean }> {
  return request(`/api/archive/sessions/${id}`, { method: "DELETE" }, signal, LONG_TIMEOUT_MS);
}

export function startArchiveSweep(signal?: AbortSignal): Promise<{ ok: boolean }> {
  return request("/api/archive/sweep", { method: "POST", body: "{}" }, signal);
}

/** 服务端批量归档任务的进度；页面刷新后仍可通过 GET 恢复。 */
export type ArchiveBatchStatus = "running" | "cancelling" | "done" | "cancelled";

export interface ArchiveBatchActive {
  id: string;
  title: string;
}

export interface ArchiveBatchState {
  id: string;
  projectId: string;
  archiveEnabled: boolean;
  status: ArchiveBatchStatus;
  total: number;
  processed: number;
  archived: number;
  failed: string[];
  skippedRunning: string[];
  missing: number;
  active: ArchiveBatchActive[];
  startedAt: string;
  finishedAt?: string;
}

export function getArchiveBatch(signal?: AbortSignal): Promise<{ batch: ArchiveBatchState | null }> {
  return request("/api/archive/batch", undefined, signal);
}

export function startArchiveBatch(
  body: { projectId: string; ids: string[] },
  signal?: AbortSignal,
): Promise<{ batch: ArchiveBatchState }> {
  return request("/api/archive/batch", {
    method: "POST",
    body: JSON.stringify(body),
  }, signal);
}

export function cancelArchiveBatch(signal?: AbortSignal): Promise<{ batch: ArchiveBatchState }> {
  return request("/api/archive/batch/cancel", { method: "POST", body: "{}" }, signal);
}

export function dismissArchiveBatch(signal?: AbortSignal): Promise<{ ok: boolean }> {
  return request("/api/archive/batch", { method: "DELETE" }, signal);
}

export function getInstance(signal?: AbortSignal): Promise<InstanceInfo> {
  return request("/api/instance", undefined, signal);
}

export function startSecondarySync(signal?: AbortSignal): Promise<{ ok: boolean }> {
  return request("/api/secondary/sync", { method: "POST", body: "{}" }, signal);
}

export function startSecondaryRollback(signal?: AbortSignal): Promise<{ ok: boolean }> {
  return request("/api/secondary/rollback", { method: "POST", body: "{}" }, signal);
}

/** 服务端保存的 Web Push 状态。 */
export interface PushStatus {
  /** VAPID 公钥（base64url），pushManager.subscribe 用。 */
  publicKey: string;
  /** 已保存的订阅数量。 */
  count: number;
}

/** 浏览器 PushSubscription 序列化后的最小字段。 */
export interface PushSubscriptionPayload {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
}

export function getPushStatus(signal?: AbortSignal): Promise<PushStatus> {
  return request("/api/push", undefined, signal);
}

export function subscribePush(body: PushSubscriptionPayload, signal?: AbortSignal): Promise<{ ok: true; count: number }> {
  return request("/api/push/subscriptions", { method: "POST", body: JSON.stringify(body) }, signal);
}

export function unsubscribePush(endpoint: string, signal?: AbortSignal): Promise<{ ok: true; count: number }> {
  return request("/api/push/subscriptions", { method: "DELETE", body: JSON.stringify({ endpoint }) }, signal);
}

export function sendTestPush(signal?: AbortSignal): Promise<{ ok: true; sent: number; failed: number }> {
  return request("/api/push/test", { method: "POST", body: "{}" }, signal);
}
