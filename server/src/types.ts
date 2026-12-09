import type { LimitsConfig } from "./config.js";
import type { PermissionLevel } from "./permissions.js";

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

export type Effort = (typeof EFFORTS)[number];

/**
 * 接口配置的协议类型：anthropic 是兼容 Anthropic Messages 的地址，
 * local 是本机/局域网的模型服务（llama.cpp 的 /v1/messages 等），同样按
 * Anthropic Messages 调用但允许私网地址、API key 可选；local-pool 是一组
 * local 接口的自动调度池，由本机回环代理按对话前缀粘性分配到具体实例；
 * gemini 走服务内置的 Gemini 适配层，agy 走本机 Antigravity CLI 的无头模式，
 * cursor 走本机 Cursor CLI 的无头模式，cli 走用户配置的任意本机 CLI agent
 * （内置 Codex 预设）。agy 只能做纯文本调用（prl-role 只读角色、多模型讨论、
 * 普通对话主模型规划）；cursor / cli 既能在这些只读场景做纯文本调用，也能作为
 * 普通模型在会话工作区里以 agent 模式读写文件和执行命令。老设置文件没有这个
 * 字段，按 anthropic 处理。
 */
export const PROVIDER_KINDS = ["anthropic", "local", "local-pool", "gemini", "agy", "cursor", "cli"] as const;

export type ProviderKind = (typeof PROVIDER_KINDS)[number];

export function isProviderKind(value: unknown): value is ProviderKind {
  return typeof value === "string" && (PROVIDER_KINDS as readonly string[]).includes(value);
}

/** 只能做纯文本问答的接口类型（agy），不能当执行模型。 */
export function isTextOnlyProviderKind(kind: ProviderKind | undefined): boolean {
  return kind === "agy";
}

/**
 * 走本机 CLI、不需要地址（可选 API key）的接口类型（agy / cursor / cli）。
 * 用于设置页的地址/密钥校验，和执行能力无关。
 */
export function isLocalCliProviderKind(kind: ProviderKind | undefined): boolean {
  return kind === "agy" || kind === "cursor" || kind === "cli";
}

/**
 * 本地模型服务（llama.cpp / vLLM 等）：地址必填，但允许回环/局域网，
 * 且 API key 可选；调用协议与 anthropic 相同（Anthropic Messages）。
 */
export function isLocalModelProviderKind(kind: ProviderKind | undefined): boolean {
  return kind === "local";
}

/**
 * 本地模型池：不对应单个地址，由回环代理在池内的 local 接口之间按对话做
 * 粘性调度；API key 可选，不需要地址。
 */
export function isLocalPoolProviderKind(kind: ProviderKind | undefined): boolean {
  return kind === "local-pool";
}

/** local 或 local-pool：本地模型来源，地址/密钥校验按本地接口处理。 */
export function isLocalProviderKind(kind: ProviderKind | undefined): boolean {
  return isLocalModelProviderKind(kind) || isLocalPoolProviderKind(kind);
}

/**
 * 自己维护工具循环的本机 CLI 接口（cursor / cli）。这类接口没有 Claude Agent
 * SDK 的 MCP 工具、咨询通道和 SDK transcript，运行时需要走单独的 run 分支。
 */
export function isAgentCliProviderKind(kind: ProviderKind | undefined): boolean {
  return kind === "cursor" || kind === "cli";
}

/** 通用 CLI agent 的输出格式。 */
export const CLI_OUTPUT_FORMATS = ["jsonl", "text"] as const;
export type CliOutputFormat = (typeof CLI_OUTPUT_FORMATS)[number];

export function isCliOutputFormat(value: unknown): value is CliOutputFormat {
  return typeof value === "string" && (CLI_OUTPUT_FORMATS as readonly string[]).includes(value);
}

/** 内置预设：codex 会补齐 Codex CLI 的 exec --json 参数和沙箱开关。 */
export const CLI_PRESETS = ["codex", "generic"] as const;
export type CliPreset = (typeof CLI_PRESETS)[number];

export function isCliPreset(value: unknown): value is CliPreset {
  return typeof value === "string" && (CLI_PRESETS as readonly string[]).includes(value);
}

/**
 * 通用 CLI agent 配置。参数模板支持 {model}、{prompt}、{cwd} 占位符；
 * 没有 {prompt} 时把提示词追加到参数末尾。
 */
export interface ProviderCliConfig {
  /** 可执行文件：绝对路径，或 PATH 里的命令名。 */
  command: string;
  args: string[];
  /** 可选工作目录：绝对路径，或相对会话工作区的路径；缺省用会话工作区。 */
  cwd?: string;
  /** 追加到子进程环境里的变量（例如 OPENAI_API_KEY）。 */
  env?: Record<string, string>;
  outputFormat: CliOutputFormat;
  preset: CliPreset;
}

/** setup：多模型讨论已经创建，正在等用户配置参与模型。 */
export type Phase = "queued" | "running" | "completed" | "failed" | "needs_input" | "stopped" | "setup";

export type SubagentStatus = "running" | "completed" | "failed" | "stopped";

export type BackgroundTaskStatus = SubagentStatus;

/**
 * SDK 的后台 shell 任务（Bash 的 run_in_background / Ctrl+B 转到后台）。
 * 与子 agent 分开存：它们是命令而不是 agent，不参与工作流和并发计数。
 */
export interface BackgroundTask {
  taskId: string;
  runId?: string;
  /** 触发任务的 tool_use id，用于把“转到后台”关联回工具行。 */
  toolUseId?: string;
  /** SDK 的 task_type；当前只跟踪 local_bash。 */
  taskType: string;
  /** 命令或任务描述，查看进度时直接展示。 */
  description: string;
  status: BackgroundTaskStatus;
  /** 是否已经转入后台；前台注册、尚未转后台时为 false。 */
  isBackgrounded: boolean;
  startedAt: string;
  endedAt?: string;
  /** 结束时 SDK 给出的摘要。 */
  summary?: string;
}

/**
 * 看板帧里的后台任务计数。
 *
 * 后台任务可能在一个长会话里累计到几百条，完整数组只在下方的详情帧
 * （TaskRail）使用；看板广播每次状态变化都会重发摘要，必须只带计数，
 * 否则常驻的后台标签页会被历史任务把流量撑爆。
 */
export interface BackgroundTaskCounts {
  running: number;
  completed: number;
  failed: number;
  stopped: number;
  total: number;
}

export type TranscriptRole = "user" | "assistant" | "tool";

/** 工具结果状态：结果返回后才有值。 */
export type ToolStatus = "ok" | "error";

export type ImageMediaType = "image/jpeg" | "image/png" | "image/gif" | "image/webp";

/** 图片保存在 dataDir 下，对话记录里只留引用。 */
export interface ImageRef {
  id: string;
  mediaType: ImageMediaType;
  name?: string;
}

/** 一次模型调用的 token 用量。 */
export interface TokenUsage {
  /** 非缓存输入 token（API 的 input_tokens）。 */
  input: number;
  /** 输出 token。 */
  output: number;
  /** cache_read_input_tokens。 */
  cacheRead: number;
  /** cache_creation_input_tokens。 */
  cacheWrite: number;
}

/** 一条已经提交、尚未被 agent 取走的排队消息。 */
export interface QueueEntry {
  id: string;
  text: string;
  images: number;
  createdAt: string;
  /** 已经点过「现在发送」：正在插入当前轮，等 agent 取走；不再占用排队顺序。 */
  interjecting?: boolean;
}

/** 汇总的 token 用量。 */
export interface UsageTotals {
  calls: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** 主模型在执行过程中评审动作的级别：关闭 / 仅关键动作 / 每条动作。 */
export const REVIEW_LEVELS = ["off", "key", "all"] as const;

export type ReviewLevel = (typeof REVIEW_LEVELS)[number];

export function isReviewLevel(value: unknown): value is ReviewLevel {
  return typeof value === "string" && (REVIEW_LEVELS as readonly string[]).includes(value);
}

/**
 * 主模型评审的时机。历史记录可能为 before（旧版本执行前也评审）；
 * 新评审恒为 after。
 */
export type ReviewPhase = "before" | "after";

export interface ReviewMeta {
  phase: ReviewPhase;
  /** 被评审的工具名。 */
  toolName?: string;
  /** 动作失败时为 true；只用于执行后评审。 */
  failed?: boolean;
  /** prl 主模型协作的单元评审：单元序号和标题。 */
  unit?: { index: number; title: string };
  /** prl 主模型协作的集成评审。 */
  integration?: boolean;
  /** prl 主模型协作的审核轮次，从 1 开始。 */
  round?: number;
  /** prl 主模型协作的审核结论；缺省表示普通动作评审。 */
  verdict?: "pass" | "changes" | "unknown";
}

export interface TranscriptItem {
  id: string;
  role: TranscriptRole;
  text: string;
  toolName?: string;
  toolUseId?: string;
  /** 工具结果状态（成功/失败）；只对 tool 条目、结果已返回时存在。 */
  toolStatus?: ToolStatus;
  /** 工具调用到结果返回、或思考块从开始到结束的耗时（毫秒）。 */
  durationMs?: number;
  /** 工具结果正文（可能截断）；只对 tool 条目、结果已返回时存在。 */
  result?: string;
  images?: ImageRef[];
  /** 这一条还在增长，完整消息到达后会被替换。 */
  partial?: boolean;
  /** 服务端内部标记：由流式增量创建、尚未被完整消息接管；不发给前端。 */
  streaming?: boolean;
  kind?: "thinking" | "plan" | "review";
  /** 这条内容产生的时间，ISO 8601 字符串。 */
  at?: string;
  /** 产生这条 assistant 正文的那次模型调用消耗的 token。 */
  usage?: TokenUsage;
  /**
   * 产生这条内容的那次模型调用实际使用的模型。普通对话里思考/回答通常是执行
   * 模型，主模型计划是主模型；切换到哪个模型只影响之后的调用，所以必须按条
   * 记录，不能读取当前会话配置。旧消息没有。
   */
  model?: string;
  /**
   * 产生这条内容的那次调用实际使用的思考强度。只在真正会把 effort 传给模型
   * 的路径上记录（本机 CLI 接口不使用 effort）；旧消息和
   * 旧版本没有。
   */
  effort?: Effort;
  /**
   * 产生这条内容的那次调用实际使用的接口；用于跨接口会话按接口统计用量。
   * 旧消息没有，此时回退到 roleRun 或会话的默认接口。
   */
  providerId?: string;
  providerName?: string;
  /** 主模型评审的阶段和工具；普通回答/计划没有。 */
  review?: ReviewMeta;
  /** 发送这条用户消息时随 SDKUserMessage 发出的 uuid；旧消息没有。 */
  sdkUuid?: string;
  /**
   * 服务端内部标记：这条用户消息还在排队、没被 agent 取走。排队期间它固定
   * 排在记录末尾，当前轮后续的输出插到它前面，避免消息卡在发送位置；
   * agent 取走时清除。不发给前端。
   */
  queued?: boolean;
  /**
   * 回滚/分叉用的截断点：这条消息被 agent 取走前，SDK transcript 最后一条
   * 主线程 chain 条目 uuid；没有更早上下文时是 ROOT_FORK_POINT。旧消息没有。
   */
  forkPoint?: string;
  /**
   * 服务端内部标记：这条用户消息不经过 SDK 队列（讨论/角色团队的触发消息），
   * 不会进 SDK transcript，因此也没有文件检查点。不发给前端。
   */
  local?: boolean;
  /** 只下发前端：这条用户消息是否支持回滚/分叉（服务端 strip() 计算）。 */
  rewindable?: boolean;
  /** 多模型讨论里的发言者显示名；普通对话没有。 */
  speaker?: string;
  /** 多模型讨论发言的阶段和轮次；普通对话没有。 */
  discussion?: DiscussionMessageMeta;
  /** prl-role 发言的角色、轮次和单元；普通对话没有。 */
  roleRun?: RoleMessageMeta;
}

export type WorkflowSkill = "prl" | "ser" | "plan" | "discuss" | "dis-prl" | "prl-role" | "swarm";

export type DiscussionKind = "decompose" | "answer" | "review" | "rebuttal" | "final";

export interface DiscussionMessageMeta {
  /** 从 1 开始；同一轮里所有模型共享一个轮次号。 */
  round: number;
  kind: DiscussionKind;
  /** 并行讨论里的子任务；集成讨论和拆分阶段没有。 */
  subtask?: { index: number; title: string };
  /** 这是所有子讨论结束后的集成讨论。 */
  integration?: boolean;
}

/** 参与讨论的一个模型。可以重复选同一个模型，靠 name 区分身份。 */
export interface DiscussionParticipant {
  /** 展示名；用户可编辑，默认取模型名。 */
  name: string;
  providerId: string;
  providerName: string;
  model: string;
  effort: Effort;
}

export type DiscussionPhase = "setup" | "running" | "completed" | "failed" | "stopped";

/** 讨论的组织方式：flat 是原流程，parallel 是拆分后子讨论并行、最后集成。 */
export type DiscussionStrategy = "flat" | "parallel";

/** 并行讨论里的一个子任务；每个子任务各自跑一遍原讨论流程。 */
export interface DiscussionSubtaskState {
  /** 从 1 开始，和消息里的 subtask.index 对应。 */
  index: number;
  title: string;
  phase: "running" | "completed" | "failed" | "stopped";
  /** 这个子任务自己的轮次（从 1 开始）。 */
  round: number;
  /** 这个子任务里正在等待回复的参与者下标。 */
  activeIndex?: number;
  activeKind?: DiscussionKind;
  /** 子讨论结束时是否所有审阅者都表示一致。 */
  agreed?: boolean;
  /** 子讨论失败时的原因。 */
  error?: string;
}

/** 当前会话的多模型讨论状态；普通对话没有这个字段。 */
export interface DiscussionState {
  phase: DiscussionPhase;
  participants: DiscussionParticipant[];
  /** 当前轮次（从 1 开始）；还没开始或已完成时保留最后一轮。 */
  round: number;
  /** 讨论的组织方式；旧数据或普通 discuss 缺省为 flat。 */
  strategy?: DiscussionStrategy;
  /**
   * 讨论主题对应的用户消息 id：进入讨论模式后发送的第一条消息。
   * 缺少时（旧数据）退回「最后一条用户消息」。
   */
  topicMessageId?: string;
  /** 本轮允许的最大讨论轮数；缺少时用默认值 3。 */
  maxRounds?: number;
  /** 并行讨论拆分出的子任务；拆分完成前缺省。 */
  subtasks?: DiscussionSubtaskState[];
  /** 子讨论结束后正在做集成讨论。 */
  integrating?: boolean;
  /** 正在等待回复的参与者下标；不在发言时缺省。 */
  activeIndex?: number;
  /** 正在等待回复的阶段，用来显示“审阅中/答辩中”。 */
  activeKind?: DiscussionKind;
  /** 最后一轮结束后所有审阅者是否都表示一致。 */
  agreed?: boolean;
  /** 失败或停止的原因。 */
  error?: string;
  startedAt?: string;
  endedAt?: string;
}

/**
 * prl-role 角色团队的四个角色。
 *
 * 编排模型负责拆分，执行模型负责每个单元的开发，子审核模型负责每个单元的
 * 评审，集成审核模型负责全部单元结束后的整体审核。
 */
export type RoleKind =
  | "orchestrator"
  | "executor"
  | "sub-reviewer"
  | "integration-reviewer";

/** 一个角色选用的接口、模型和思考强度。 */
export interface RoleBinding {
  providerId: string;
  /** 保存时的接口名，接口被删除后仍能显示；启动时会重新校验。 */
  providerName: string;
  model: string;
  effort: Effort;
}

/** prl-role 的四角色团队；四个角色都必须有值。 */
export interface RoleTeam {
  orchestrator: RoleBinding;
  executor: RoleBinding;
  subReviewer: RoleBinding;
  integrationReviewer: RoleBinding;
}

export type RoleRunPhase = "setup" | "running" | "completed" | "failed" | "stopped";

export type RoleUnitPhase = "pending" | "running" | "passed" | "needs_attention" | "stopped";

/** 一个工作单元的开发-评审进度。 */
export interface RoleUnitState {
  /** 从 1 开始。 */
  index: number;
  title: string;
  phase: RoleUnitPhase;
  /** 当前轮次（从 1 开始）。 */
  round: number;
  /** 最近一次评审结论；还没评审时缺省。 */
  verdict?: "pass" | "changes" | "unknown";
  /** 最近一次评审原文（截断），修复轮会交给执行模型。 */
  issues?: string;
  /** 执行者最近一轮的自述摘要（截断）。 */
  executorSummary?: string;
  /** 本单元负责的文件；子审核按它过滤 diff。旧数据没有。 */
  files?: string[];
  /** 接口契约或关键行为约束。旧数据没有。 */
  contract?: string;
  /** 验收标准。旧数据没有。 */
  acceptance?: string;
  /** 本单元不要碰的文件或不要引入的改动。旧数据没有。 */
  avoid?: string;
}

/** 当前会话的 prl-role 运行状态；普通对话没有这个字段。 */
export interface RoleRunState {
  phase: RoleRunPhase;
  /** 开始运行后保存的团队配置；setup 阶段可能缺省。 */
  team?: RoleTeam;
  units: RoleUnitState[];
  /** 当前单元轮次（从 1 开始）；还没开始时为 0。 */
  round: number;
  maxRounds: number;
  /** 正在调用的角色；阶段之间缺省。 */
  activeRole?: RoleKind;
  /** 正在处理的单元下标（从 1 开始）。 */
  activeUnit?: number;
  /** 正在执行的角色最近调用的工具名。 */
  activeTool?: string;
  /** 纯文本角色（agy / cursor）的进行中说明，例如「调用 agy 中」；没有工具名时展示。 */
  activeMessage?: string;
  /** 编排前正在由执行模型只读探索代码。 */
  exploring?: boolean;
  /** 所有单元结束后正在做集成审核。 */
  integrating?: boolean;
  /** 集成审核是否通过。 */
  agreed?: boolean;
  error?: string;
  startedAt?: string;
  endedAt?: string;
}

/** 一条 prl-role 发言的归属：角色、轮次、单元或集成阶段。 */
export interface RoleMessageMeta {
  kind: RoleKind;
  round: number;
  unit?: { index: number; title: string };
  /** 编排前执行模型产出的只读探索简报。 */
  exploring?: boolean;
  integrating?: boolean;
  /** 本次调用实际使用的接口，用于用量统计按真实角色归账；旧数据缺省时回退会话接口。 */
  providerId?: string;
  providerName?: string;
  model?: string;
}

/**
 * prl / ser / plan 主模型协作跨重启保留的状态。正常工作流结束时只写 endedAt，
 * 这些字段会保留到同一会话下一次新建 workflow；切换工作流或开启新一轮时整体
 * 替换。旧会话没有这个字段。
 */
export interface PrlWorkflowState {
  /** 拆解得到的单元文件清单：unitIndex（从 1 开始）→ 文件路径。 */
  units?: Record<string, string[]>;
  /** 服务端记录的真实评审调用次数：`review_unit:<unitIndex>` / `review_integration`。 */
  rounds?: Record<string, number>;
  /**
   * 本轮工作流内 decompose / plan 已调用主模型的次数。plan 的修订轮次只靠
   * 提示词约束，这里做服务端硬上限兜底；计数在调用前提交，失败/中止也计入。
   */
  planCalls?: number;
  /** 是否已完成需求拆解；未拆解时服务端拒绝单元/集成评审。 */
  decomposed?: boolean;
  /** 拆解出的工作单元数量；集成评审要求 1..unitCount 全部通过。 */
  unitCount?: number;
  /** 每个单元最近一次审核结论，键为单元下标的字符串形式。 */
  verdicts?: Record<string, "pass" | "changes" | "unknown">;
  /** 集成评审退回后需要重新 review_unit 的单元下标（字符串化）。 */
  stale?: string[];
  /**
   * 集成退回后给单元追加的评审轮次预算，按 rounds 的键存放。
   * 单元先用满 5 轮再被集成退回时，不能再和初始上限冲突导致死锁。
   */
  allowance?: Record<string, number>;
  /** 单元 → 前置单元编号（拆解里的 dependsOn）；键为 1..unitCount。 */
  unitDeps?: Record<string, number[]>;
  /** 单元 → tier/model/effort 建议的简短描述（最多 120 字）。 */
  unitTiers?: Record<string, string>;
  /** 拆解声明的共享文件路径；只存经 normalizeReviewPaths 净化后的路径。 */
  sharedFiles?: string[];
  /** 共享决策文档（field guide），最多 FIELD_GUIDE_MAX_CHARS 个字符。 */
  fieldGuide?: string;
  /** prl 单元独立工作区；键为单元编号，值为创建时的句柄信息。 */
  unitWorkspaces?: Record<
    string,
    {
      id: string;
      cwd: string;
      branch: string;
      baseCommit: string;
      startedAt: string;
      dataDir?: string;
    }
  >;
  /**
   * 已合并回会话工作区的单元编号（字符串）。有独立工作区的单元必须全部在这里
   * 才能做集成评审；重新评审单元时会清掉它的标记，要求改完后重新合并。
   */
  mergedUnits?: string[];
  /**
   * 本轮协作工作流（prl / ser / plan）的触发消息和同轮插话补充；随对应
   * skill 的 workflow 字段保存，工作流结束或开启新一轮时重置。
   */
  request?: { text: string; extra?: Array<{ id: string; text: string }> };
}

/**
 * swarm 工作流的跨重启状态：动态拆解、独立 worktree 并行开发、按依赖合并和
 * 集成评审的进度。全部字段可选，旧会话/旧数据没有这个对象也不会崩；工作流结束
 * 只写 endedAt，这些字段保留到同一会话下一次新建 workflow。
 */
export interface SwarmWorkflowState {
  /** 当前阶段；decompose 之后进入 develop/review，全部合并后是 merge。 */
  phase?: "decompose" | "develop" | "review" | "merge" | "integrate" | "done" | "failed" | "stopped";
  /** 主模型是否已完成拆解。 */
  decomposed?: boolean;
  /** 拆解出的单元数量。 */
  unitCount?: number;
  /** 单元编号 → 该单元负责的文件清单（相对仓库根）。 */
  units?: Record<string, string[]>;
  /** 单元编号 → 依赖的前置单元编号。 */
  dependsOn?: Record<string, number[]>;
  /** 单元编号 → 标题/依赖/共享约定/分层等展示信息。 */
  unitsMeta?: Record<
    string,
    {
      title?: string;
      dependsOn?: number[];
      shared?: string;
      tier?: string;
      /** 拆解给出的接口契约；评审时作为权威依据。 */
      contract?: string;
      /** 拆解给出的验收标准。 */
      acceptance?: string;
      /** 拆解给出的禁止触碰范围。 */
      avoid?: string;
    }
  >;
  /** 单元编号 → 最近一次单元评审结论。 */
  verdicts?: Record<string, "pass" | "changes" | "unknown">;
  /** 服务端记录的真实评审轮次：`review_unit:<i>` / `review_integration`。 */
  rounds?: Record<string, number>;
  /** 已合入目标工作区的单元编号（字符串形式）。 */
  merged?: string[];
  /** 实际合并顺序，用于展示和审计。 */
  mergeOrder?: string[];
  /** 最近一次合并失败的原因；非空时禁止继续合并。 */
  mergeFailed?: string;
  /** 合并冲突文件清单。 */
  mergeConflicts?: string[];
  /** 所有单元都已合并。 */
  mergeComplete?: boolean;
  /** 最近一次集成评审结论。 */
  integrationVerdict?: "pass" | "changes" | "unknown";
  /** 合并后又被改动、需要重新评审的单元。 */
  stale?: string[];
  /** 集成退回后给单元追加的评审轮次预算，按 rounds 的键存放。 */
  allowance?: Record<string, number>;
  /** 本轮工作流内调用主模型做拆解的累计次数。 */
  planCalls?: number;
  /** 共享决策文档（field guide），最多 FIELD_GUIDE_MAX_CHARS 个字符。 */
  fieldGuide?: string;
  /** 本轮触发消息和同轮插话补充；新工作流/切换工作流时重置。 */
  request?: { text: string; extra?: Array<{ id: string; text: string }> };
  /** 本轮结束原因。 */
  endedReason?: string;
}

/** 一轮 prl/ser/plan/discuss 工作流；由发送区选择或消息末尾 token 触发。 */
export interface WorkflowRun {
  skill: WorkflowSkill;
  startedAt: string;
  /** 本轮落定（成功/失败/停止）的时间；仍在跑时缺省。 */
  endedAt?: string;
  /**
   * 本轮工作流起点的 HEAD。prl / ser / prl-role 的评审 diff 以它为基线，
   * 避免执行者在流程中途 git commit 后评审看不到改动。旧会话没有。
   */
  baseCommit?: string;
  /** prl 主模型协作的跨重启状态；其它工作流没有。 */
  prl?: PrlWorkflowState;
  /**
   * ser 主模型协作的拆解/单元评审状态，与 prl 同构；其它工作流没有。
   * 状态随本轮 workflow 保存，工作流结束只写 endedAt，新一轮/切换工作流时整体替换。
   */
  ser?: PrlWorkflowState;
  /**
   * plan 主模型协作状态；目前只用 request 快照，结构与 prl 相同，便于复用
   * 恢复逻辑。状态随本轮 workflow 保存，工作流结束只写 endedAt，新一轮/切换
   * 工作流时整体替换。
   */
  plan?: PrlWorkflowState;
  /** swarm 工作流的拆解/评审/合并/集成进度；其它工作流没有。 */
  swarm?: SwarmWorkflowState;
}

export interface Subagent {
  taskId: string;
  runId?: string;
  /** 派生这个子任务的工具调用 id；子 agent 的消息靠它回填实际模型。 */
  toolUseId?: string;
  description: string;
  status: SubagentStatus;
  summary?: string;
  lastToolName?: string;
  /** 最近一次活动所属的工作流（用 startedAt 标识）。 */
  workflowAt?: string;
  /** 累计执行次数：首次为 1，每次新 run_id 再 +1。 */
  runs?: number;
  /** 首次开始运行的时间；续跑不会重置，用来算单元总用时。 */
  startedAt?: string;
  /** 最近一轮开始运行的时间；每次续跑重置，用来给行内计时。 */
  runStartedAt?: string;
  /** 最近一次结束的时间；再次续跑时清空。 */
  endedAt?: string;
  /** SDK 报告的累计 token 用量；旧会话或还没收到进度时缺失。 */
  tokens?: number;
  /** SDK 报告的累计工具调用次数。 */
  toolUses?: number;
  /** SDK 报告的执行时长（毫秒，不含暂停）；运行中会随时间继续增长。 */
  durationMs?: number;
  /** 最近一次用量报告的到达时间；运行中据此把 durationMs 续到当前时刻。 */
  usageAt?: string;
  /** 子 agent 实际使用的模型；从它的 assistant 消息回填，旧会话没有。 */
  model?: string;
  /** 子 agent 使用的思考强度（继承主会话）；本机 CLI 接口不使用 effort 时省略。 */
  effort?: Effort;
}

export interface QuestionOption {
  label: string;
  description?: string;
}

export interface PendingQuestion {
  question: string;
  header?: string;
  options: QuestionOption[];
  multiSelect: boolean;
}

export interface PendingRequest {
  requestId: string;
  kind: "permission" | "question";
  toolName: string;
  /** 单行摘要（空白折叠、最多 2000 字符），供列表和紧凑展示。 */
  inputPreview: string;
  /** 完整输入文本：Bash 为 command 原文，其它工具为格式化 JSON。 */
  inputText: string;
  /** inputText 是否因过大被截断。 */
  inputTruncated: boolean;
  /** 是否必须展开完整输入后才能允许（含换行、超长或被截断）。 */
  requiresExpand: boolean;
  blockedPath?: string;
  questions?: PendingQuestion[];
  /** 服务端自动拒绝这次确认的时间；不自动拒绝或旧会话没有这个字段。 */
  expiresAt?: string;
}

/**
 * 普通对话里的「执行模型」：主模型负责思考并给出计划，执行模型运行工具
 * 循环、调用工具、修改文件和执行命令。必须是能调用工具的接口；
 * agy 等纯文本接口只能当主模型，不能当执行模型。cursor 走本机
 * cursor-agent 的 agent 模式，可以正常执行。
 */
export interface Executor {
  providerId: string;
  providerName: string;
  model: string;
}

/**
 * 一轮模型调用的来源：接口和思考强度。模型由调用方另行传入（同一次运行里
 * 子 agent 可能用不同模型）。本机 CLI 接口不使用 effort，此时 effort 缺省。
 */
export interface RunOrigin {
  providerId: string;
  providerName: string;
  effort?: Effort;
}

/**
 * 主模型正在为当前消息做规划。纯运行时状态，不跨重启保留：进程重启后
 * 规划调用已经不存在，recover 会清掉它。
 */
export interface PlannerState {
  /** 规划开始时间，ISO 8601；前端据此显示已等待时长。 */
  startedAt: string;
  providerId: string;
  providerName: string;
  model: string;
  /**
   * prl 主模型协作的节点；普通规划没有这个字段。前端据此把「主模型规划中」
   * 换成拆解 / 单元评审 / 集成评审等更具体的等待提示。
   */
  stage?: PlannerStage;
  /** review_unit：工作单元序号。 */
  unitIndex?: number;
  /** review_unit：工作单元标题。 */
  unitTitle?: string;
  /** 评审轮次，从 1 开始；decompose 没有轮次。 */
  round?: number;
}

/**
 * 主模型正在进行的节点：prl/ser/plan 的 consult 节点（拆解 / 单元评审 /
 * 集成评审 / plan），以及普通对话里动作执行后的主模型评审。
 */
export type PlannerStage = "decompose" | "review_unit" | "review_integration" | "plan" | "review";

export interface SessionCore {
  id: string;
  projectId: string;
  projectPath: string;
  title: string;
  /**
   * 标题还是占位词，等首个成功轮次结束后由 agent 总结替换。
   * 用户手动改名或生成完成后清除；旧会话没有这个字段，保持原标题。
   */
  titlePending?: boolean;
  providerId: string;
  providerName: string;
  model: string;
  effort: Effort;
  /**
   * 可选的执行模型；设置后由它运行工具循环，主模型只负责规划。
   * 主模型是纯文本接口（agy）时必填。执行模型可以是 Anthropic 兼容 /
   * Gemini 接口，也可以是本机 cursor-agent。
   */
  executor?: Executor;
  /** 主模型正在规划当前消息；规划结束后清除。 */
  planning?: PlannerState;
  /**
   * 并行 consult 时全部活跃等待，按进入顺序排列；planning 是其中最后一项
   * （最近开始的等待）。纯运行时状态，不跨重启保留。
   */
  plannings?: PlannerState[];
  /** 主模型评审动作的级别；缺省关闭，只有配置了执行模型时生效。 */
  reviewLevel?: ReviewLevel;
  /** 创建会话时选用的 agent 档案；档案之后被删除时只是不再注入指令，字段保留。 */
  agentId?: string;
  /** 创建时 agent 的名称快照，档案被删除或改名后列表仍有可读标签。 */
  agentName?: string;
  cwd: string;
  branch?: string;
  git: boolean;
  claudeSessionId?: string;
  summary: string;
  lastResult?: "success" | "error" | "stopped";
  lastError?: string;
  phase: Phase;
  turnActive: boolean;
  /**
   * SDK 的 session_state_changed 状态。进程级信号，不跨重启保留：
   * idle/running/requires_action，缺少表示 SDK 还没上报或已失联。
   */
  agentState?: "idle" | "running" | "requires_action";
  queued: boolean;
  subagents: Subagent[];
  /** SDK 后台 shell 任务；旧会话/旧数据没有这个字段。 */
  backgroundTasks?: BackgroundTask[];
  /** 当前这一轮的 prl/ser/plan/discuss 工作流；普通对话为 undefined。 */
  workflow?: WorkflowRun;
  /** 多模型讨论的参与者和进度；普通对话为 undefined。 */
  discussion?: DiscussionState;
  /** prl-role 角色团队的运行状态；普通对话为 undefined。 */
  roleRun?: RoleRunState;
  messages: TranscriptItem[];
  pending: PendingRequest | null;
  seen: string[];
  /** 用户置顶的会话排在列表最前面；旧会话没有这个字段。 */
  pinned?: boolean;
  /** 最近一轮开始运行的时间（beginTurn）；从未运行过则缺失。 */
  runStartedAt?: string;
  /** 最近一轮结束运行的时间（会话落定为完成/失败/停止）；运行中或从未运行则缺失。 */
  runEndedAt?: string;
  /** 主线程最后一条 chain 条目 uuid（user/assistant/compact_boundary）。 */
  lastSdkUuid?: string;
  /** 下一次运行必须新建 SDK 会话（回滚到最开始），用 claudeSessionId 作为新 id，不 resume。 */
  newSdkSession?: boolean;
  /** 由回滚/分叉产生、需要一并清理/归档的额外 SDK session id。 */
  forkedSdkIds?: string[];
  createdAt: string;
  updatedAt: string;
}

export interface ProjectInfo {
  id: string;
  name: string;
  path: string;
  git: boolean;
  available: boolean;
  permission: PermissionLevel;
  /** 服务端内置项目（普通对话），不需要写进 config.yaml。 */
  builtin: boolean;
  /** 非 git 项目里每个对话使用独立子目录。 */
  isolated: boolean;
  /** 是否可以在设置页从项目文件里删除（内置或 config.yaml 项目为 false）。 */
  removable: boolean;
  /**
   * swarm 工作流的单元数上限；项目未配置或配置非法时为默认 8。
   * 只影响 swarm 拆解，prl / ser / plan 不读取。
   */
  swarmMaxUnits?: number;
}

export interface PublicProvider {
  id: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  /** 服务端不再下发密钥，恒为空串；是否已配置请看 hasApiKey。 */
  apiKey: string;
  hasApiKey: boolean;
  models: string[];
  /** 仅 cli：可执行文件、参数模板、工作目录、环境变量和输出格式。 */
  cli?: ProviderCliConfig;
}

export interface PublicSettings {
  providers: PublicProvider[];
  effort: Effort;
  /**
   * 同时进行的对话数上限；超出的对话排队，修改后立即生效。
   * 顶栏「运行中 / 上限」也用这个值作为 agent 上限。
   */
  maxConcurrent: number;
  /** 等待确认（提问/授权）超时，单位分钟；0 表示不自动拒绝。 */
  approvalTimeoutMinutes: number;
  /** 会话裁剪与请求体/历史分页上限。 */
  limits: LimitsConfig;
  /** 归档根目录；空串表示不归档。保存后立即生效。 */
  archiveDir: string;
  /** 会话在本机保留多少天后归档；只有配置了归档目录时生效。 */
  archiveRetentionDays: number;
  /** 浏览器命令行页开关；保存后立即生效。 */
  terminal: boolean;
  /**
   * 允许运行期新增项目/仓库的根目录；没有设置时沿用 config.yaml、
   * QUBIUS_PROJECT_ROOTS 或默认目录。
   */
  projectRoots?: string[];
  /** 「普通对话」可以检索全局未归档会话的记忆；默认关闭。 */
  sessionMemory: boolean;
  /** 设置页保存的 prl-role 默认四角色团队；没有配置时缺省。 */
  roleTeam?: RoleTeam;
}

export interface SessionSummary {
  id: string;
  projectId: string;
  title: string;
  providerId: string;
  providerName: string;
  model: string;
  effort: Effort;
  /** 可选的执行模型；旧会话没有这个字段。 */
  executor?: Executor;
  /** 主模型正在规划当前消息；运行中才可能出现。 */
  planning?: PlannerState;
  /**
   * 并行 consult 时全部活跃等待；旧版前端忽略这个字段，只看 planning
   * （最近一次等待）。运行中才可能出现。
   */
  plannings?: PlannerState[];
  /** 主模型评审动作的级别；缺省视为 off。旧会话没有这个字段。 */
  reviewLevel?: ReviewLevel;
  /** 选用的 agent 档案 id 与名称；普通会话没有这两个字段。 */
  agentId?: string;
  agentName?: string;
  phase: Phase;
  summary: string;
  lastError?: string;
  branch?: string;
  git: boolean;
  cwd: string;
  /** 这个对话用的是项目下的独立目录（删除对话时一并清理）。 */
  isolated: boolean;
  subagentDone: number;
  subagentTotal: number;
  subagents: Subagent[];
  /**
   * 看板帧的后台任务计数。与 backgroundTasks 二选一：列表/board 只发这个，
   * 详情帧才发完整数组，避免累计任务让每帧体积无限增长。
   */
  backgroundTaskCounts?: BackgroundTaskCounts;
  /** SDK 后台 shell 任务；只有详情帧下发完整数组。 */
  backgroundTasks?: BackgroundTask[];
  /**
   * 主 agent 是否正在运行。等待确认、排队时不计数；只有后台子 agent 在跑、
   * 主 agent 已空闲时也不计数。顶栏的全局 agent 计数用它加上运行中的子 agent。
   */
  mainAgentRunning: boolean;
  /** 当前这一轮的 prl/ser/plan/discuss 工作流；普通对话为 undefined。 */
  workflow?: WorkflowRun;
  /** 多模型讨论的参与者和进度；普通对话为 undefined。 */
  discussion?: DiscussionState;
  /** prl-role 角色团队的运行状态；普通对话为 undefined。 */
  roleRun?: RoleRunState;
  pending: PendingRequest | null;
  /** 已提交但还没被 agent 取走的消息；由 HTTP/SSE 层按运行时队列补齐。 */
  queue?: QueueEntry[];
  pinned?: boolean;
  /**
   * 当前输出速度（tokens/s，按流式增量估算，取最近 2 秒的平均值）。
   * 所有 agent 的增量都计入；没有输出时省略。顶栏用它显示全局实时速度。
   */
  tokensPerSecond?: number;
  /** 最近一轮开始运行的时间；旧会话或从未运行过则缺失。 */
  runStartedAt?: string;
  /** 最近一轮结束运行的时间；运行中或从未运行则缺失。 */
  runEndedAt?: string;
  createdAt: string;
  updatedAt: string;
  /**
   * 最近一条用户消息的发送时间；列表按它倒序，让刚发过消息的会话浮到最前面。
   * 旧数据没有用户消息的 at 时回退为 createdAt。
   */
  lastUserMessageAt: string;
  messages?: TranscriptItem[];
  /** 详情 SSE：当前完整 transcript 的条数；只有详情连接会带。 */
  messageCount?: number;
  /** 本帧 messages 的起始下标；只有本帧带 messages 时才出现。 */
  messagesFrom?: number;
  /** 当前是否有可用的文件检查点（由 HTTP 层填充；这里只加类型）。 */
  canRewindFiles?: boolean;
}

export function isEffort(value: unknown): value is Effort {
  return typeof value === "string" && (EFFORTS as readonly string[]).includes(value);
}
