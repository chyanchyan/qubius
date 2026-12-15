import {
  Component,
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import {
  accessModeForHost,
  accessModeTooltip,
  otherEnabledEntries,
  type AccessEntries,
} from "./access-mode";
import { answerBody } from "./answers";
import { addPending, hasPending, removePending } from "./pending-actions";
import { compareSessionOrder } from "./overview-search";
import { willQueue } from "./queue-view";
import { archiveBulkDetail, archiveRestoreNote, archiveWording, deleteDetail } from "./archive-copy";
import { filterArchivedSessions, isPendingCleanup } from "./archive-search";
import {
  boardEntryMatches,
  filterBoardEntries,
  isBoardEntryAlwaysVisible,
  type BoardEntry,
} from "./board-filter";
import { instanceBrand } from "./brand";
import { writeClipboard } from "./clipboard";
import { useAttachments } from "./Attachments";
import {
  EFFORT_DESCRIPTION,
  effortOptionLabel,
  formatMessageFullTime,
} from "./format";
import { ApplyDiffPanel } from "./components/ApplyDiffPanel";
/* 组件本身保持无副作用，便于用 react-dom/server 静态渲染测试；样式在这里随应用加载。 */
import "./components/ApplyDiffPanel.css";
import { Approval } from "./components/Approval";
import { BatchWatchPanel } from "./components/BatchWatchPanel";
import { BranchBadge } from "./components/BranchBadge";
import { getAgents, type AgentProfile } from "./api-agents";
import { getUsage, type SessionUsage as SessionUsageInfo } from "./api-usage";
import { ChipSelect, type ChipSelectOption } from "./components/ChipSelect";
import { ComposerConfig } from "./components/ComposerConfig";
import { Composer } from "./components/Composer";
import { DiscussionPanel } from "./components/DiscussionPanel";
import { GitPanel } from "./components/GitPanel";
import { MultiModelRun } from "./components/MultiModelRun";
import { ProjectsPage } from "./components/ProjectsPage";
import { RoleTeamPanel } from "./components/RoleTeamPanel";
import { SchedulesPanel } from "./components/SchedulesPanel";
import { QueuePanel, SessionActionsMenu, sendContinue, sendRetry, useSessionActions } from "./components/SessionTools";
import { DiffDock, HISTORY_PAGE, Thread } from "./components/Thread";
import { UsagePanel } from "./components/UsagePanel";
import { WatchBoardRow } from "./components/WatchBoardRow";
import { WorkflowDock } from "./components/WorkflowDock";
import { DENSITY_OPTIONS, useDensity } from "./density";
import { detectWorkflowSkill, WORKFLOW_OPTIONS } from "./workflow-mode";
import { getDeployState } from "./api-deploy";
import { getBatchWatches, type BatchWatch } from "./api-batch-watch";
import { activeWatchCount, isWatchInBoard } from "./batch-watch";
import { startDiscussion } from "./api-discussion";
import { AccessModeIcon, AnalyticsBadge, FontSizeIcon, MoreIcon, RefreshIcon } from "./header-icons";
import { PullToRefresh } from "./components/PullToRefresh";
import { supportsPullToRefresh } from "./pull-to-refresh";
import {
  getMergeStatus,
  getProjectHeadStatus,
  getSessionLanding,
  type MergeStatus,
  type ProjectHeadStatus,
  type SessionLandingStatus,
} from "./api-git";
import {
  getCachedHeadStatus,
  getCachedMergeStatus,
  setCachedHeadStatus,
  setCachedMergeStatus,
} from "./merge-status-cache";
import { gitChangeSegments, gitHeadTitle } from "./git-head";
import { branchLampState, type BranchLamp } from "./branch-state";
import { isActivePhase } from "./project-activity";
import { patchSession } from "./api-sessions";
import { projectDraftKey, sessionDraftKey } from "./drafts";
import { useGlobalAttention } from "./global-attention";
import { autoReadSessionInbox, shouldAutoReadInbox } from "./inbox-auto-read";
import { useInboxAttention } from "./inbox-attention";
import { isTouchPointer } from "./pointer";
import { runMeta } from "./run-meta";
import type { RunSelection } from "./run-selection";
import { mergeTextAttachments } from "./text-attachments";
import {
  beginPendingSession,
  dropMatchedPending,
  type PendingSession,
} from "./pending-session";
import {
  appendOptimistic,
  beginOptimisticSend,
  dropOptimistic,
  reconcileOptimistic,
  type OptimisticSend,
} from "./optimistic";
import {
  canContinue,
  clearAllCandidates,
  pickArchiveTargets,
  pickSelected,
  pruneSelected,
  toggleSelected,
} from "./session-selection";
import {
  formatSessionUsage,
  sameSessionUsage,
  sessionUsageById,
  sessionUsageTitle,
} from "./session-usage";
import { shouldRetryFailure } from "./continue-target";
import {
  FONT_PERCENT_KEY,
  FONT_PERCENT_MAX,
  FONT_PERCENT_MIN,
  fontPercentToScale,
  readStoredFontPercent,
  stepFontPercent,
} from "./text-scale";
import { bulkArchive, type BulkArchiveResult, type BulkArchiveState } from "./bulk-archive";
import { isStaleChunkError } from "./chunk-error";
import { setAttentionCount, setBaseTitle } from "./title";
import { useDraftPersistence } from "./useDraftPersistence";
import { useEventStream } from "./useEventStream";
import { ConnectionBanner, ErrorState, InlineLoading, Menu, Notice, PageLoading, useDialogs, type MenuItem } from "./ui";
import { onVisibleViewportChange, useVisibleViewport } from "./viewport";
import {
  answerSession,
  clampMaxConcurrent,
  createSession,
  DEFAULT_MAX_CONCURRENT,
  deleteArchivedSession,
  deleteSession,
  EFFORTS,
  getArchivedSessions,
  getArchiveStatus,
  getDiff,
  getInstance,
  getProjects,
  getSession,
  getSessionMessages,
  getSessions,
  getSettings,
  INSTANCE_REFRESH_EVENT,
  MAX_CONCURRENT_MAX,
  MAX_CONCURRENT_MIN,
  mergeSessionFrame,
  parseMaxConcurrentInput,
  parseSessionEvent,
  PERMISSION_LABEL,
  prependHistoryPage,
  PERMISSIONS,
  PHASE_LABEL,
  restoreArchivedSession,
  saveMaxConcurrent,
  saveProjectPermission,
  isAgentCliProviderKind,
  isRoleTeamProviderKind,
  isTextOnlyProviderKind,
  sendMessage,
  SETTINGS_SAVED_EVENT,
  SETTINGS_TAB_EVENT,
  startArchiveSweep,
  startRoleRun,
  stopSession,
  windowSessionSnapshot,
  type ArchiveStatus,
  type ArchivedSession,
  type DiscussionParticipant,
  type Effort,
  type PermissionLevel,
  type Phase,
  type Project,
  type ReviewLevel,
  type RoleTeam,
  type Session,
  type Settings,
  type Transcript,
  type WorkflowSkill,
} from "./api";
import { forkSession, rewindSession } from "./api-rewind";
import {
  canSubmitMessageEdit,
  messageActionPreparation,
  rewindComposerRefill,
} from "./message-actions";

/* 低频页面各自拆成异步 chunk，首屏（项目列表/对话）不必先下载部署与设置。
   默认路由的 ProjectsPage 保持同步，避免打开应用时先闪一个加载占位。 */
const DeployPage = lazy(() =>
  import("./components/DeployPage").then((module) => ({ default: module.DeployPage })),
);
const SettingsPage = lazy(() =>
  import("./components/SettingsPage").then((module) => ({ default: module.SettingsPage })),
);
const OverviewPage = lazy(() =>
  import("./components/OverviewPage").then((module) => ({ default: module.OverviewPage })),
);
const AgentsPage = lazy(() =>
  import("./components/AgentsPage").then((module) => ({ default: module.AgentsPage })),
);
const SkillsPage = lazy(() =>
  import("./components/SkillsPage").then((module) => ({ default: module.SkillsPage })),
);
const McpServersPage = lazy(() =>
  import("./components/McpServersPage").then((module) => ({ default: module.McpServersPage })),
);
const TerminalPage = lazy(() =>
  import("./components/TerminalPage").then((module) => ({ default: module.TerminalPage })),
);
const InboxPage = lazy(() =>
  import("./components/InboxPage").then((module) => ({ default: module.InboxPage })),
);

function RouteFallback() {
  return (
    <section className="page center-note">
      <p className="muted">正在加载</p>
    </section>
  );
}

/** 服务端关闭 terminal（terminal:false / QUBIUS_TERMINAL=0）时的 /terminal 提示页。 */
function TerminalDisabledPage() {
  return (
    <section className="page">
      <h1>命令行</h1>
      <p className="muted">
        当前实例已关闭命令行功能（terminal: false 或 QUBIUS_TERMINAL=0）。
        如需使用，请在服务端配置中开启 terminal 后重启。
      </p>
    </section>
  );
}

/**
 * Route changes move focus to the new page heading so keyboard and screen
 * reader users start at the content instead of the header controls.
 * ProjectsPage owns its h1 and cannot be edited here, so make it focusable
 * at runtime; SettingsPage and the chat title set tabIndex directly.
 *
 * 挂在 Suspense 内部：懒加载页面解析完成、真实内容提交后才挂载并聚焦，
 * 避免首次进入 /overview、/deploy、/settings（含 setupRequired 自动跳转和深链）
 * 时只看到 fallback 而漏掉焦点。
 */
function RouteFocus({
  path,
  focusKey,
}: {
  path: string;
  /** 只在当前渲染页面确实变化时改变；不要传与路由无关的值，否则会抢焦点。 */
  focusKey?: boolean;
}) {
  useEffect(() => {
    const heading = document.querySelector<HTMLElement>(".chat-title, .page h1");
    if (!heading) return;
    if (!heading.hasAttribute("tabindex")) heading.setAttribute("tabindex", "-1");
    heading.focus();
  }, [path, focusKey]);
  return null;
}

/**
 * 只包住三个懒加载路由。发布后旧 index.html 引用的 hashed chunk 会 404，
 * lazy 的 rejection 若无人捕获会卸载整个 App（手机上白屏）；这里退化为
 * 可恢复提示，页面框架和导航仍然可用。同步渲染的项目/对话页不经过这个
 * boundary，它们的错误照旧向上冒泡。
 */
class RouteErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean; error: unknown }> {
  state: { failed: boolean; error: unknown } = { failed: false, error: null };

  static getDerivedStateFromError(error: unknown): { failed: boolean; error: unknown } {
    return { failed: true, error };
  }

  componentDidCatch(error: Error): void {
    console.error("懒加载页面出错，提示用户刷新", error);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    /* 懒加载 chunk 404 才提示「资源已更新」；页面自身的渲染异常刷新也解决
       不了，换一条准确的提示，避免把代码 bug 误报成发布导致的资源过期。 */
    const staleChunk = isStaleChunkError(this.state.error);
    return (
      <ErrorState
        message={staleChunk ? "页面资源已更新，请刷新后继续使用。" : "页面出错了，请刷新页面后重试。"}
        retryLabel="刷新页面"
        onRetry={() => window.location.reload()}
      />
    );
  }
}

/* SSE 首帧（全量快照）通常远快于此；超过该时间仍没有任何帧才用完整 GET 兜底，
   正常打开详情时只经 SSE 传输一次历史。 */
const SSE_FALLBACK_MS = 2500;

/* 固定选项的下拉内容；模块级常量避免每次渲染重新建数组。 */
const EFFORT_OPTIONS: ChipSelectOption[] = EFFORTS.map((effort) => ({
  value: effort,
  label: effortOptionLabel(effort),
  description: EFFORT_DESCRIPTION[effort],
}));

const PERMISSION_OPTIONS: ChipSelectOption[] = PERMISSIONS.map((permission) => ({
  value: permission,
  label: PERMISSION_LABEL[permission],
}));

const REVIEW_OPTIONS: ChipSelectOption[] = [
  { value: "off", label: "关闭", description: "主模型只在每轮开始规划" },
  { value: "key", label: "仅关键动作", description: "写文件、执行命令等动作执行后评审一次" },
  { value: "all", label: "每条动作", description: "每次工具调用都评审，调用次数最多" },
];

/* Text size is a percentage of the normal 13px root size. The header buttons
   step it up and down by 10% at a time (holding one keeps stepping until it
   hits the bound), and the reset button returns to 100%. */
function useFontPercent() {
  const [percent, setPercent] = useState(() => readStoredFontPercent());
  useLayoutEffect(() => {
    document.documentElement.style.setProperty("--font-scale", String(fontPercentToScale(percent)));
    try {
      window.localStorage.setItem(FONT_PERCENT_KEY, String(percent));
    } catch {
      // Ignore storage failures; the size still applies for this session.
    }
  }, [percent]);
  return [percent, setPercent] as const;
}

function FontStepButton({
  symbol,
  direction,
  label,
  disabled,
  onStep,
}: {
  symbol: string;
  /** 窄屏/大字号的紧凑顶栏里用图标代替「小」「大」。 */
  direction: "down" | "up";
  label: string;
  disabled: boolean;
  onStep: () => void;
}) {
  const holdDelay = useRef(0);
  const holdTimer = useRef(0);
  function stop() {
    window.clearTimeout(holdDelay.current);
    window.clearInterval(holdTimer.current);
    holdDelay.current = 0;
    holdTimer.current = 0;
  }
  useEffect(() => {
    if (disabled) stop();
  }, [disabled]);
  useEffect(() => stop, []);
  return (
    <button
      type="button"
      className="nav-btn font-btn"
      disabled={disabled}
      aria-label={label}
      title={label}
      onClick={onStep}
      onPointerDown={() => {
        stop();
        holdDelay.current = window.setTimeout(() => {
          holdTimer.current = window.setInterval(onStep, 90);
        }, 400);
      }}
      onPointerUp={stop}
      onPointerLeave={stop}
      onPointerCancel={stop}
    >
      <span className="bar-btn-text" aria-hidden="true">{symbol}</span>
      <FontSizeIcon direction={direction} className="bar-btn-icon" />
    </button>
  );
}

/**
 * 顶栏左上角：所有对话里正在运行的 agent 总数（主 agent + 子 agent）/ 设置里的上限，
 * 右侧是全部 agent 当前输出速度的合计（tokens/s，按流式增量估算）；空闲时隐藏。
 *
 * 计数本身就是设置并发上限的入口：点击后在原位置展开输入框（不弹对话框），
 * 回车或「保存」写回设置，Esc /「取消」收起。
 */
function AgentBadge({ running, limit, speed, onSaveLimit }: {
  running: number;
  limit: number;
  speed: number;
  /** 保存并发上限；成功返回 null，失败返回可展示的错误文案。 */
  onSaveLimit: (limit: number) => Promise<string | null>;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(String(limit));
  const [saving, setSaving] = useState(false);
  /* 顶栏只放一段短提示，完整原因放在 title 里。 */
  const [error, setError] = useState("");
  const [errorDetail, setErrorDetail] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  const label = speed > 0
    ? `运行中的并发 agent ${running}，上限 ${limit}，当前输出速度 ${speed} token/s`
    : `运行中的并发 agent ${running}，上限 ${limit}`;

  /* 每次进入编辑都从当前上限开始，并直接聚焦、全选，键盘可以直接改。 */
  useEffect(() => {
    if (!editing) return;
    setDraft(String(limit));
    setError("");
    setErrorDetail("");
    const frame = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => window.cancelAnimationFrame(frame);
    // 只在打开时同步一次；编辑期间外部改上限不应该覆盖用户正在输入的值。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing]);

  async function commit() {
    if (saving) return;
    const next = parseMaxConcurrentInput(draft);
    if (next === null) {
      setError(`${MAX_CONCURRENT_MIN}-${MAX_CONCURRENT_MAX} 的整数`);
      setErrorDetail(`并发上限必须是 ${MAX_CONCURRENT_MIN} 到 ${MAX_CONCURRENT_MAX} 之间的整数`);
      inputRef.current?.focus();
      return;
    }
    setSaving(true);
    setError("");
    setErrorDetail("");
    let message: string | null = null;
    try {
      message = await onSaveLimit(next);
    } catch (reason) {
      message = reason instanceof Error ? reason.message : "保存失败";
    } finally {
      setSaving(false);
    }
    if (message) {
      setError("保存失败");
      setErrorDetail(message);
      inputRef.current?.focus();
      return;
    }
    setEditing(false);
  }

  function cancel() {
    if (saving) return;
    setEditing(false);
    setError("");
    setErrorDetail("");
  }

  if (editing) {
    return (
      <span
        className="agent-badge agent-badge-editing"
        data-over={running > limit || undefined}
        title={`运行中的并发 agent ${running}，当前上限 ${limit}`}
      >
        <span className="agent-badge-label">并发</span>
        <span className="agent-badge-count">{running}</span>
        <span className="agent-badge-limit-label">上限</span>
        <input
          ref={inputRef}
          className="agent-limit-input"
          type="number"
          min={MAX_CONCURRENT_MIN}
          max={MAX_CONCURRENT_MAX}
          step={1}
          inputMode="numeric"
          aria-label={`并发上限（${MAX_CONCURRENT_MIN} 到 ${MAX_CONCURRENT_MAX}）`}
          value={draft}
          disabled={saving}
          onChange={(event) => {
            setDraft(event.target.value);
            if (error) {
              setError("");
              setErrorDetail("");
            }
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              void commit();
            } else if (event.key === "Escape") {
              event.preventDefault();
              /* 键盘用户收起编辑时不要让 Esc 继续冒泡到页面的其他快捷键。 */
              event.stopPropagation();
              cancel();
            }
          }}
        />
        {error && (
          <span className="agent-badge-error" role="alert" title={errorDetail || error}>
            {error}
          </span>
        )}
        <button
          type="button"
          className="agent-badge-action"
          disabled={saving}
          onClick={() => void commit()}
        >
          {saving ? "保存中…" : "保存"}
        </button>
        <button
          type="button"
          className="agent-badge-action"
          disabled={saving}
          onClick={cancel}
        >
          取消
        </button>
      </span>
    );
  }

  return (
    <button
      type="button"
      className="agent-badge"
      data-over={running > limit || undefined}
      title={`${label}；点击设置并发上限`}
      aria-label={`${label}；点击设置并发上限`}
      onClick={() => setEditing(true)}
    >
      <span className="agent-badge-label">并发</span>
      <span className="agent-badge-count">{running}/{limit}</span>
      {speed > 0 && <span className="agent-badge-speed" aria-hidden="true">{speed} tok/s</span>}
    </button>
  );
}

export function App() {
  useVisibleViewport();
  const [fontPercent, setFontPercent] = useFontPercent();
  /* 字号放大后顶栏会明显变宽，和窄屏一样把次要入口收进「更多」。 */
  const compact = fontPercent > 100;
  /* 一次连接里地址栏不会变，启动时判断一次访问模式即可。 */
  const accessMode = useMemo(() => accessModeForHost(window.location.hostname), []);
  /* 手机/平板用下拉刷新，顶栏不再重复放刷新按钮；命令行页刷新会重建 PTY，
     手势容易误触，保留按钮继续作为显式入口。 */
  const pullRefresh = useMemo(supportsPullToRefresh, []);
  const [path, setPath] = useState(window.location.pathname);
  /* 全局订阅一次，用于并发/输出速度等运行指标。 */
  const attention = useGlobalAttention();
  /* 顶栏「待处理」badge 和标签页标题统一用收件箱未读数。收件箱页自己会加载并
     广播未读数，其它页面后台轮询。 */
  const inboxUnread = useInboxAttention(path !== "/inbox");
  useEffect(() => {
    setAttentionCount(inboxUnread);
  }, [inboxUnread]);
  /* 并发上限来自设置；顶栏的 agent 上限共用这个值。设置页保存后通过事件即时同步。 */
  const [sessionLimit, setSessionLimit] = useState(DEFAULT_MAX_CONCURRENT);
  useEffect(() => {
    let cancelled = false;
    getSettings()
      .then((data) => {
        if (!cancelled) setSessionLimit(clampMaxConcurrent(data.maxConcurrent));
      })
      .catch(() => {
        // 设置读取失败时保留默认值，不影响顶栏显示。
      });
    function onSaved(event: Event) {
      const detail = (event as CustomEvent<Partial<Settings>>).detail;
      if (detail) setSessionLimit(clampMaxConcurrent(detail.maxConcurrent));
    }
    window.addEventListener(SETTINGS_SAVED_EVENT, onSaved);
    return () => {
      cancelled = true;
      window.removeEventListener(SETTINGS_SAVED_EVENT, onSaved);
    };
  }, []);
  /* 顶栏计数旁的即时入口：只把并发上限作为补丁提交，接口配置和 effort 不动。 */
  const saveAgentLimit = useCallback(async (limit: number): Promise<string | null> => {
    try {
      const saved = await saveMaxConcurrent(limit);
      setSessionLimit(clampMaxConcurrent(saved.maxConcurrent));
      // 其他监听者（例如设置页）与顶栏使用同一份最新设置。
      window.dispatchEvent(new CustomEvent(SETTINGS_SAVED_EVENT, { detail: saved }));
      return null;
    } catch (reason) {
      return reason instanceof Error ? reason.message : "保存失败";
    }
  }, []);
  /* 命令行页的上下文放在 query 里：`?session=<id>` 在会话自己的 worktree（或
     隔离目录）下启动，`?project=<id>` 在项目仓库路径下启动，都没有时用主目录。 */
  const [terminalProject, setTerminalProject] = useState(
    () => new URLSearchParams(window.location.search).get("project") ?? "",
  );
  const [terminalSession, setTerminalSession] = useState(
    () => new URLSearchParams(window.location.search).get("session") ?? "",
  );
  useEffect(() => {
    const onPop = () => {
      const params = new URLSearchParams(window.location.search);
      setPath(window.location.pathname);
      setTerminalProject(params.get("project") ?? "");
      setTerminalSession(params.get("session") ?? "");
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  const go = useCallback((to: string) => {
    window.history.pushState({}, "", to);
    // 路由匹配只看 pathname；query 里的终端上下文单独保存给命令行页。
    const url = new URL(to, window.location.origin);
    setPath(url.pathname);
    setTerminalProject(url.searchParams.get("project") ?? "");
    setTerminalSession(url.searchParams.get("session") ?? "");
  }, []);

  /* 项目配置已从设置页并入主页的「管理项目」弹窗；旧链接用 replace 跳过去，
     避免在浏览器历史里留下一条会再次触发跳转的记录。 */
  useEffect(() => {
    if (path !== "/settings") return;
    if (new URLSearchParams(window.location.search).get("tab") !== "projects") return;
    window.history.replaceState(window.history.state, "", "/?manage=1");
    setPath("/");
  }, [path]);

  /* 副实例换用 co-Qubius 品牌名，避免和主实例混淆。
     接口失败时退回主实例名称，不影响正常使用。 */
  const [instanceRole, setInstanceRole] = useState<"primary" | "secondary" | null>(null);
  /* 顶栏品牌名下方的小字版本号；旧服务端没有这个字段时留空。 */
  const [instanceVersion, setInstanceVersion] = useState("");
  /* null 表示实例信息还没拿到（请求失败也保持 null）：入口先不显示，
     /terminal 仍按旧服务端兼容渲染，避免入口闪一下再消失。 */
  const [terminalEnabled, setTerminalEnabled] = useState<boolean | null>(null);
  /* 除本机外实例还开放了哪些入口；顶部主图标仍只表示当前页面用的入口。 */
  const [accessEntries, setAccessEntries] = useState<AccessEntries>({ lan: false, public: false });
  useEffect(() => {
    let cancelled = false;
    function loadInstance() {
      getInstance()
        .then((info) => {
          if (cancelled) return;
          setInstanceRole(info.role);
          setInstanceVersion(info.version ?? "");
          setTerminalEnabled(info.terminal !== false);
          setAccessEntries({
            lan: info.access?.lan === true,
            public: info.access?.public === true,
          });
        })
        .catch(() => {});
    }
    loadInstance();
    /* 部署成功后入口配置可能变化（例如刚勾选局域网入口），不必刷新整页。 */
    window.addEventListener(INSTANCE_REFRESH_EVENT, loadInstance);
    return () => {
      cancelled = true;
      window.removeEventListener(INSTANCE_REFRESH_EVENT, loadInstance);
    };
  }, []);
  const extraAccessEntries = otherEnabledEntries(accessMode, accessEntries);
  const accessModeHint = accessModeTooltip(accessMode, accessEntries);
  const brand = instanceBrand(instanceRole);

  /* 还没有配置文件时，第一次打开应用直接带到部署页。
     接口失败（例如服务端是旧版本）时忽略，不影响正常使用。 */
  const setupChecked = useRef(false);
  useEffect(() => {
    if (setupChecked.current) return;
    setupChecked.current = true;
    const initialPath = window.location.pathname;
    getDeployState()
      .then((state) => {
        // 只在用户仍停留在启动时的路径才自动跳转，避免覆盖期间的手动导航。
        if (state.setupRequired && initialPath !== "/deploy" && window.location.pathname === initialPath) {
          go("/deploy");
        }
      })
      .catch(() => {});
    // 只在应用启动时检查一次。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const project = path.match(/^\/projects\/([a-z0-9][a-z0-9-]{0,62})$/);
  const session = path.match(/^\/sessions\/([0-9a-f-]{36})$/i);
  /* 在会话详情页点「命令行」时优先在该会话自己的工作目录启动，项目页则用
     项目仓库路径；都没有时用主目录。 */
  const projectId = project?.[1] ?? "";
  const sessionId = session?.[1] ?? "";
  const openTerminal = useCallback(() => {
    // 已经在命令行页时重复点击不换掉当前终端会话。
    if (path === "/terminal") return;
    if (sessionId) go(`/terminal?session=${encodeURIComponent(sessionId)}`);
    else go(projectId ? `/terminal?project=${encodeURIComponent(projectId)}` : "/terminal");
  }, [go, path, projectId, sessionId]);

  /* Keep the tab title in sync with the route. Pages that load their own data
     refine it once it arrives (project name, session title). 统一走 title.ts，
     全局待处理计数才能叠加在标题前。
     路由变化时强制重置优先级；同一路由下 brand 迟到更新不能覆盖页面已细化
     的标题（例如副实例名称从 Qubius 变为 co-Qubius）。 */
  const titlePath = useRef("");
  useEffect(() => {
    const force = titlePath.current !== path;
    titlePath.current = path;
    if (path === "/overview") setBaseTitle(`总览 · ${brand}`, 0, force);
    else if (path === "/terminal") setBaseTitle(`命令行 · ${brand}`, 0, force);
    else if (path === "/deploy") setBaseTitle(`部署 · ${brand}`, 0, force);
    else if (path === "/settings") setBaseTitle(`设置 · ${brand}`, 0, force);
    else if (path === "/skills") setBaseTitle(`技能 · ${brand}`, 0, force);
    else if (path === "/mcp") setBaseTitle(`MCP 服务器 · ${brand}`, 0, force);
    else if (path === "/inbox") setBaseTitle(`收件箱 · ${brand}`, 0, force);
    else if (path === "/agents") setBaseTitle(`Agent · ${brand}`, 0, force);
    else if (project) setBaseTitle(`${project[1]} · ${brand}`, 0, force);
    else if (session) setBaseTitle(`对话 · ${brand}`, 0, force);
    else setBaseTitle(brand, 0, force);
  }, [path, brand]);

  /* 路由焦点由 Suspense 内部的 RouteFocus 负责：它只有在真实页面提交后才挂载，
     因此懒加载页面首次出现时也能聚焦到标题。 */

  let page: ReactNode;
  if (path === "/overview") {
    page = (
      <OverviewPage go={go}>
        <UsagePanel />
      </OverviewPage>
    );
  } else if (path === "/deploy") page = <DeployPage />;
  else if (path === "/settings") page = <SettingsPage />;
  else if (path === "/skills") page = <SkillsPage />;
  else if (path === "/mcp") page = <McpServersPage />;
  else if (path === "/inbox") page = <InboxPage go={go} />;
  else if (path === "/agents") page = <AgentsPage />;
  else if (path === "/terminal") {
    /* 明确关闭时不加载 TerminalPage（它一挂载就会请求 /api/terminal 并 404）；
       实例信息未知时仍渲染，兼容没有 terminal 字段的旧服务端。 */
    page = terminalEnabled === false
      ? <TerminalDisabledPage />
      : <TerminalPage project={terminalProject} session={terminalSession} />;
  } else if (project) page = <BoardPage key={project[1]} projectId={project[1] || ""} go={go} brand={brand} />;
  else if (session) {
    page = (
      <DetailPage
        key={session[1]}
        sessionId={session[1] || ""}
        go={go}
        brand={brand}
        terminal={terminalEnabled !== false}
      />
    );
  } else page = <ProjectsPage go={go} />;

  /* 只有低频页面是异步 chunk；error boundary 也只包它们。key 随 path 变化，
     切到别的路由时不会把旧的失败状态带过去；真正恢复仍靠刷新重新拿 index.html。 */
  const lazyRoute = path === "/overview" || path === "/deploy" || path === "/settings"
    || path === "/skills" || path === "/mcp" || path === "/inbox" || path === "/agents"
    || path === "/terminal";

  /* 顶栏导航的单一来源：桌面 .bar-scroll 和窄屏「更多」菜单都由它生成，
     避免两处手写入口失步（此前收件箱只出现在「更多」里）。 */
  type NavItem = {
    id: string;
    label: string;
    /** 当前路由高亮用；同时也是该入口的目标路径。 */
    to: string;
    onSelect: () => void;
    /** 可收起的次要导航：桌面带 bar-secondary，窄屏收进「更多」。 */
    secondary?: boolean;
  };
  const navItems: NavItem[] = [
    { id: "inbox", label: "收件箱", to: "/inbox", onSelect: () => go("/inbox"), secondary: true },
    { id: "overview", label: "总览", to: "/overview", onSelect: () => go("/overview"), secondary: true },
    ...(terminalEnabled === true
      ? [{ id: "terminal", label: "命令行", to: "/terminal", onSelect: openTerminal, secondary: true }]
      : []),
    { id: "agents", label: "Agent", to: "/agents", onSelect: () => go("/agents"), secondary: true },
    { id: "skills", label: "技能", to: "/skills", onSelect: () => go("/skills"), secondary: true },
    { id: "mcp", label: "MCP", to: "/mcp", onSelect: () => go("/mcp"), secondary: true },
    { id: "deploy", label: "部署", to: "/deploy", onSelect: () => go("/deploy"), secondary: true },
    { id: "settings", label: "设置", to: "/settings", onSelect: () => go("/settings"), secondary: true },
  ];
  /* Menu 的 items 需要 onSelect；窄屏「更多」和桌面导航共用同一份配置。 */
  const moreItems: MenuItem[] = navItems.map(({ id, label, onSelect }) => ({ id, label, onSelect }));

  return (
    <div className="app">
      {/* 键盘/读屏用户跳过顶栏导航，直接进入路由内容；聚焦时才显示。 */}
      <a className="skip-link" href="#main">跳到主要内容</a>
      <header className={compact ? "bar compact" : "bar"}>
        <button
          className="brand"
          title={instanceVersion ? `返回首页 · v${instanceVersion}` : "返回首页"}
          aria-label={`返回首页（${brand}）`}
          onClick={() => go("/")}
        >
          {/* 品牌名左侧的主页图标：提示整个品牌区都可点击回到首页。 */}
          <svg className="brand-home" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
            <path
              d="M2.9 7.1 8 2.8l5.1 4.3V13a.7.7 0 0 1-.7.7H9.7V9.9H6.3v3.8H3.6a.7.7 0 0 1-.7-.7z"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          <span className="brand-text">
            <span className="brand-name">{brand}</span>
            {instanceVersion && <span className="brand-version">v{instanceVersion}</span>}
          </span>
        </button>
        {/* agent 计数器左侧：主图标表示本次页面通过哪个入口打开；旁边的小圆点
            标出实例另外还启用了哪些入口。悬停时用自绘提示立即显示说明。 */}
        <span
          className="access-mode"
          data-mode={accessMode}
          data-tooltip={accessModeHint}
          role="img"
          aria-label={accessModeHint}
        >
          <AccessModeIcon mode={accessMode} className="access-mode-icon" />
          {extraAccessEntries.length > 0 && (
            <span className="access-mode-entries" aria-hidden="true">
              {extraAccessEntries.map((entry) => (
                <span key={entry} className="access-mode-dot" data-mode={entry} />
              ))}
            </span>
          )}
        </span>
        {/* PostgreSQL 分析状态：未配置也常显，点击进入设置页的分析区块。
            先 pushState 再派发事件：已在设置页时靠事件切标签，未挂载时靠 ?tab。 */}
        <AnalyticsBadge
          onOpen={() => {
            go("/settings?tab=other");
            window.dispatchEvent(new CustomEvent(SETTINGS_TAB_EVENT, { detail: { tab: "other" } }));
          }}
        />
        <AgentBadge
          running={attention.runningAgents}
          limit={sessionLimit}
          speed={attention.tokenSpeed}
          onSaveLimit={saveAgentLimit}
        />
        <nav className="bar-actions">
          {/* 极窄宽度下只有这层导航滚动；字号组和「更多」菜单留在滚动层外面，
              前者始终可见，后者弹层不会被裁剪。 */}
          <div className="bar-scroll">
            {navItems.map((item) => (
              <button
                key={item.id}
                className={item.secondary === false ? "nav-btn" : "nav-btn bar-secondary"}
                data-on={path === item.to}
                aria-current={path === item.to ? "page" : undefined}
                onClick={item.onSelect}
              >{item.label}</button>
            ))}
          </div>
          {/* 字号按钮常驻在滚动层外：任何宽度/字号下都不隐藏，也不随导航横向滚动。
             缩小/放大保留长按连发。 */}
          <div className="font-controls" role="group" aria-label="字号">
            <FontStepButton
              symbol="小"
              direction="down"
              label={`缩小字号（当前 ${fontPercent}%）`}
              disabled={fontPercent <= FONT_PERCENT_MIN}
              onStep={() => setFontPercent((value) => stepFontPercent(value, -1))}
            />
            <FontStepButton
              symbol="大"
              direction="up"
              label={`放大字号（当前 ${fontPercent}%）`}
              disabled={fontPercent >= FONT_PERCENT_MAX}
              onStep={() => setFontPercent((value) => stepFontPercent(value, 1))}
            />
          </div>
          {/* 待处理 badge 放在滚动层外：极窄/大字号时它也必须一眼可见。
              计数直接取收件箱未读数，点击进入收件箱处理。 */}
          {inboxUnread > 0 && (
            <button
              type="button"
              className="attention-badge"
              aria-live="polite"
              aria-label={`${inboxUnread} 条收件箱未读，前往收件箱`}
              title={`${inboxUnread} 条收件箱未读，前往收件箱`}
              onClick={() => go("/inbox")}
            >
              {inboxUnread > 99 ? "99+" : inboxUnread}
              <span className="attention-label"> 待处理</span>
            </button>
          )}
          <Menu
            className="bar-more"
            buttonClassName="nav-btn menu-trigger"
            label={(
              <>
                <span className="bar-btn-text" aria-hidden="true">更多</span>
                <MoreIcon className="bar-btn-icon" />
              </>
            )}
            ariaLabel="更多导航"
            align="right"
            items={moreItems}
          />
          {/* 桌面保留顶栏刷新入口：窗口模式下不一定能一眼找到浏览器刷新。
              手机/平板改为内容区下拉刷新（含 iOS 主屏 PWA），不再重复放按钮；
              命令行页刷新会重建 PTY，手势容易误触，仍保留按钮。
              index.html 走 no-cache + ETag，reload 会重新校验并拿到新构建。 */}
          {(!pullRefresh || path === "/terminal") && (
            <button
              type="button"
              className="nav-btn"
              aria-label="刷新页面"
              title="重新加载页面"
              onClick={() => window.location.reload()}
            >
              <span className="bar-btn-text" aria-hidden="true">刷新</span>
              <RefreshIcon className="bar-btn-icon" />
            </button>
          )}
        </nav>
      </header>
      {/* 路由内容的可聚焦地标：skip link 的目标，也是页面滚动容器（.page/.chat）
          的 flex 父级。放在 header 之后保持原有「顶栏固定、内容占满剩余高度」布局。 */}
      <main id="main" tabIndex={-1} className="app-main">
        {/* 手机/平板：内容滚到顶部后继续下拉，松手刷新整页。命令行页不启用。 */}
        <PullToRefresh enabled={pullRefresh && path !== "/terminal"} />
        {lazyRoute ? (
          <RouteErrorBoundary key={path}>
            <Suspense fallback={<RouteFallback />}>
              {page}
              {/* 停留在 /terminal 时实例信息迟到、页面从 TerminalPage 换成
                  TerminalDisabledPage：path 没变，靠 focusKey 变化重新聚焦新标题。 */}
              <RouteFocus path={path} focusKey={path === "/terminal" && terminalEnabled === false} />
            </Suspense>
          </RouteErrorBoundary>
        ) : (
          <>
            {page}
            <RouteFocus path={path} focusKey={path === "/terminal" && terminalEnabled === false} />
          </>
        )}
      </main>
    </div>
  );
}

/**
 * 列表 GET 返回的是请求发出那一刻的整表，而同一时间 SSE 可能已经送来了更新的
 * 单项，或在请求期间新增了会话。这里以 current 为基础按 updatedAt 合并：
 * 旧整表不会覆盖较新的单项；GET 里没有的项只有在请求发出后经 SSE 新增时才保留
 * （否则说明服务端已删除）。removedIds 记录删除时间，防止删除前发出的旧 GET
 * 把会话加回来；删除后发起的新 GET 仍返回它时视为服务端已恢复，清除标记。
 */
function mergeSessions(
  current: Session[],
  incoming: Session[],
  requestedAt: number,
  removedIds: Map<string, number>,
  touchedAt: Map<string, number>,
): Session[] {
  const merged = new Map<string, Session>();
  for (const item of incoming) {
    const removedAt = removedIds.get(item.id);
    if (removedAt !== undefined) {
      // 删除前发出的整表请求：结果可能还包含已删除会话，过滤。
      if (requestedAt <= removedAt) continue;
      // 删除后发出的新请求仍然返回它：服务端权威结果（例如归档恢复），清墓碑。
      removedIds.delete(item.id);
    }
    merged.set(item.id, item);
  }
  for (const item of current) {
    if (removedIds.has(item.id)) continue;
    const fetched = merged.get(item.id);
    if (!fetched) {
      // GET 里没有：只有请求发出后才由 SSE 新增的会话才保留，否则视为已删除。
      if ((touchedAt.get(item.id) ?? 0) > requestedAt) merged.set(item.id, item);
      continue;
    }
    // GET 的快照可能比已经收到的 SSE 增量旧；updatedAt 较新的一方胜出。
    if (item.updatedAt > fetched.updatedAt) merged.set(item.id, item);
  }
  /* 删除后发起的整表已经由服务端确认过：列表里没有的 id 不必再保留墓碑，
     避免长时间运行的页面累积；列表里有的 id 已在上面清除。 */
  const incomingIds = new Set(incoming.map((item) => item.id));
  for (const [id, removedAt] of removedIds) {
    if (requestedAt > removedAt && !incomingIds.has(id)) removedIds.delete(id);
  }
  return [...merged.values()].sort(compareSessionOrder);
}

/** 占位行和监听任务混排；两者都不参与置顶，也没有用户消息时间。 */
function compareBoardEntries(a: BoardEntry, b: BoardEntry): number {
  const order = (
    entry: BoardEntry,
  ): { pinned?: boolean; createdAt: string; lastUserMessageAt?: string } => {
    if (entry.kind === "session") return entry.session;
    if (entry.kind === "watch") return { pinned: false, createdAt: entry.watch.createdAt };
    return { pinned: false, createdAt: new Date(entry.pending.startedAt).toISOString() };
  };
  return compareSessionOrder(order(a), order(b));
}

/**
 * 把单条 SSE 更新放进列表。排序只看 pinned 和最近用户消息时间，这两项
 * 没变时原位替换即可，避免每个 token 都对整张列表重新排序。
 */
function upsertSession(current: Session[], incoming: Session): Session[] {
  const index = current.findIndex((item) => item.id === incoming.id);
  if (index === -1) return [...current, incoming].sort(compareSessionOrder);
  const previous = current[index];
  if (previous === incoming) return current;
  const next = current.slice();
  next[index] = incoming;
  if (
    previous.pinned === incoming.pinned
    && previous.lastUserMessageAt === incoming.lastUserMessageAt
    && previous.createdAt === incoming.createdAt
  ) return next;
  return next.sort(compareSessionOrder);
}

/* 左滑露出的删除按钮在 100% 字号下的基准宽度；实际宽度是它乘以
   --control-scale，和 styles.css 里 .convo-del 的 width 保持一致。 */
const SWIPE_DELETE_WIDTH = 76;

/* 读取当前控件缩放，让左滑距离和 .convo-del 的实际宽度同步。
   只在渲染/手势事件里调用，不要放到模块顶层。 */
function swipeDeleteWidth(): number {
  if (typeof document === "undefined") return SWIPE_DELETE_WIDTH;
  const raw = getComputedStyle(document.documentElement).getPropertyValue("--control-scale");
  const scale = Number.parseFloat(raw);
  return SWIPE_DELETE_WIDTH * (Number.isFinite(scale) && scale > 0 ? scale : 1);
}

/**
 * 对话列表的一行：向左拖动露出删除按钮，向右或点正文收起。
 * 竖向拖动交给页面滚动（touch-action: pan-y），横向才由这里接管。
 */
const SwipeRow = memo(function SwipeRow({
  open,
  onOpen,
  onDelete,
  busy,
  deleteLabel,
  archiveEnabled,
  hasContinue = false,
  children,
}: {
  open: boolean;
  onOpen: (open: boolean) => void;
  onDelete: () => void;
  busy: boolean;
  deleteLabel: string;
  /** 服务端是否开启冷归档；未开启时按钮实际是永久删除。 */
  archiveEnabled: boolean;
  /** 行内已有「继续」按钮时，桌面的归档按钮左移，避免两个入口重叠。 */
  hasContinue?: boolean;
  children: ReactNode;
}) {
  const wording = archiveWording(archiveEnabled);
  const [dragX, setDragX] = useState<number | null>(null);
  const dragRef = useRef<number | null>(null);
  const gesture = useRef<{ x: number; y: number; base: number; axis: "x" | "y" | null; width: number } | null>(null);
  /* 拖动或点按展开行后浏览器仍会派发 click；拦掉它，避免误进对话。 */
  const suppressClick = useRef(false);
  /* 只有真正展开或正在拖动时才挂删除按钮。静止的行不能靠正文层去“盖住”
     红色按钮：iOS Safari 会把带 transform 的正文层提升成合成层，频繁更新
     （运行中的会话）时这一层可能整块不绘制，露出背后的红色删除区。 */
  const revealed = open || dragX !== null;

  function onPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (busy) return;
    /* 任何下一次按下都清掉上一次手势残留的 click 抑制，否则触摸被系统
       取消后，紧接着的鼠标点击会被误吞一次。 */
    suppressClick.current = false;
    /* 隐藏手势只服务触摸；鼠标/笔改用行右侧的可见删除按钮。 */
    if (!isTouchPointer(event)) return;
    /* 手势开始时读取一次当前宽度；move/up 都用这份缓存。 */
    const width = swipeDeleteWidth();
    gesture.current = {
      x: event.clientX,
      y: event.clientY,
      base: open ? -width : 0,
      axis: null,
      width,
    };
  }

  function onPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    const current = gesture.current;
    if (!current) return;
    const dx = event.clientX - current.x;
    const dy = event.clientY - current.y;
    if (!current.axis) {
      // 先分清方向：竖向让给滚动，横向才接管。
      if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
      current.axis = Math.abs(dx) > Math.abs(dy) ? "x" : "y";
      if (current.axis === "x") event.currentTarget.setPointerCapture(event.pointerId);
    }
    if (current.axis !== "x") return;
    suppressClick.current = true;
    const next = Math.min(0, Math.max(-current.width, current.base + dx));
    dragRef.current = next;
    setDragX(next);
  }

  function onPointerUp() {
    const current = gesture.current;
    if (!current) return;
    gesture.current = null;
    if (current.axis === "x") {
      const next = dragRef.current ?? current.base;
      dragRef.current = null;
      setDragX(null);
      onOpen(next <= -current.width / 2);
      return;
    }
    if (current.axis === null && open) {
      // 已展开时点按正文只收起，不进入对话。
      suppressClick.current = true;
      onOpen(false);
    }
  }

  function onPointerCancel() {
    if (gesture.current?.axis === "x") {
      suppressClick.current = true;
      dragRef.current = null;
      setDragX(null);
    }
    gesture.current = null;
  }

  return (
    <div
      className={
        (dragX === null ? "convo-swipe" : "convo-swipe dragging")
        + (hasContinue ? " has-continue" : "")
      }
      /* 展开或拖动中标记出来，桌面端据此隐藏行内删除按钮，避免和红色滑出按钮重叠。 */
      data-open={open || dragX !== null || undefined}
    >
      {revealed && (
        <button
          type="button"
          className="convo-del"
          aria-label={deleteLabel}
          tabIndex={open ? 0 : -1}
          disabled={busy}
          onClick={onDelete}
        >
          {busy ? wording.busy : wording.verb}
        </button>
      )}
      <div
        className="convo-swipe-body"
        /* 静止时不写 transform：没有合成层，Safari 不会漏画这一层。
           展开态用 CSS 变量，字号变化时位移会自动跟随，不会留下 stale 像素值。 */
        style={
          dragX !== null
            ? { transform: `translateX(${dragX}px)` }
            : open
              ? { transform: "translateX(calc(-1 * var(--swipe-delete-width)))" }
              : undefined
        }
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onClickCapture={(event: ReactMouseEvent<HTMLDivElement>) => {
          if (suppressClick.current) {
            suppressClick.current = false;
            event.preventDefault();
            event.stopPropagation();
            return;
          }
          /* 混合输入：触摸滑开后用鼠标点正文只收起，不进入对话。 */
          if (open) {
            event.preventDefault();
            event.stopPropagation();
            onOpen(false);
          }
        }}
      >
        {children}
      </div>
      {/* 精确指针（鼠标/笔）的可见删除入口；触摸端仍用左滑。必须是正文层的兄弟，
          不能放进 .convo 里，避免 button 嵌套。 */}
      <button
        type="button"
        className="convo-del-inline"
        aria-label={deleteLabel}
        title={busy ? `正在${wording.verb}` : wording.title}
        disabled={busy}
        onClick={onDelete}
      >
        {busy ? wording.busy : wording.verb}
      </button>
    </div>
  );
});

/**
 * Board 上的一行会话。memo 的边界放在 SwipeRow 外面：children 是每次渲染新建的
 * React 元素，只有把整行作为组件缓存，未变化的会话才能真正跳过重渲染。
 */
const BoardSessionRow = memo(function BoardSessionRow({
  session,
  open,
  busy,
  continuing,
  selectMode,
  selected,
  lamp,
  mergeBase,
  usage,
  onToggleOpen,
  onDelete,
  onContinue,
  onToggleSelect,
  archiveEnabled,
  go,
}: {
  session: Session;
  open: boolean;
  busy: boolean;
  continuing: boolean;
  selectMode: boolean;
  selected: boolean;
  /** 分支灯状态：灰=本轮还没产出提交，橙=有未提交改动，黄=未合入，绿=已合入，青绿=做过答复且无改动。 */
  lamp?: BranchLamp;
  mergeBase?: string;
  /** 这场会话的累计 token 用量和成本；还没有用量时为空。 */
  usage?: SessionUsageInfo;
  onToggleOpen: (id: string, open: boolean) => void;
  onDelete: (session: Session) => void;
  onContinue: (session: Session) => void;
  onToggleSelect: (id: string) => void;
  archiveEnabled: boolean;
  go: (to: string) => void;
}) {
  const wording = archiveWording(archiveEnabled);
  const handleOpen = useCallback(
    (value: boolean) => onToggleOpen(session.id, value),
    [onToggleOpen, session.id],
  );
  const handleDelete = useCallback(() => onDelete(session), [onDelete, session]);
  const handleContinue = useCallback(
    (event: ReactMouseEvent<HTMLButtonElement>) => {
      // 按钮是正文按钮的兄弟节点；停掉冒泡，避免意外触发整行导航。
      event.stopPropagation();
      onContinue(session);
    },
    [onContinue, session],
  );
  const handleSelect = useCallback(() => onToggleSelect(session.id), [onToggleSelect, session.id]);
  const handleBody = useCallback(
    () => (selectMode ? handleSelect() : go(`/sessions/${session.id}`)),
    [go, handleSelect, selectMode, session.id],
  );
  /* 选择模式下隐藏「继续」，整行点击用于勾选，避免两个动作抢点击。 */
  const resumable = canContinue(session) && !selectMode;
  /* 超时失败时按钮改成「重试」：重发最后一条用户消息，不追加「继续」文案。 */
  const retryable = resumable
    && session.phase === "failed"
    && shouldRetryFailure(session.lastError);
  return (
    <SwipeRow
      open={open}
      onOpen={handleOpen}
      onDelete={handleDelete}
      busy={busy}
      deleteLabel={`${wording.verb}对话「${session.title}」`}
      archiveEnabled={archiveEnabled}
      hasContinue={resumable}
    >
      <div className={`convo-row${resumable ? " has-continue" : ""}${selectMode ? " selecting" : ""}`}>
        <button
          className={`convo${selected ? " selected" : ""}`}
          onClick={handleBody}
          aria-pressed={selectMode ? selected : undefined}
        >
          {selectMode
            ? <span className={`convo-check${selected ? " on" : ""}`} aria-hidden="true" />
            : <PhaseMark phase={session.phase} />}
          <span className="convo-text">
            <span className="convo-head">
              {session.branch && (
                <BranchBadge
                  branch={session.branch}
                  className="convo-branch"
                  state={lamp}
                  base={mergeBase}
                />
              )}
              <strong className="convo-title" title={session.title}>{session.title}</strong>
            </span>
            <span className="convo-sub">{session.summary || PHASE_LABEL[session.phase]}</span>
            {session.lastError && session.phase === "failed" && <span className="error">{session.lastError}</span>}
          </span>
          <SessionMeta session={session} usage={usage} />
        </button>
        {resumable && (
          <button
            type="button"
            className="convo-continue"
            aria-label={retryable ? `重试对话「${session.title}」` : `继续对话「${session.title}」`}
            title={session.lastError ? `上一轮失败：${session.lastError}` : "继续这个对话"}
            disabled={continuing || busy}
            onClick={handleContinue}
          >
            {continuing
              ? (retryable ? "重试中" : "继续中")
              : (retryable ? "重试" : "继续")}
          </button>
        )}
      </div>
    </SwipeRow>
  );
});

/**
 * 发送后、服务端建好 worktree/会话之前的占位行。
 * 不可点击、不可滑动归档：还没有真实 id，点进去也没有内容。
 */
const PendingSessionRow = memo(function PendingSessionRow({ pending }: { pending: PendingSession }) {
  return (
    <div className="board-session" data-creating="true">
      <div className="convo-row">
        <div
          className="convo convo-creating"
          role="status"
          aria-live="polite"
          title="正在创建对话，请稍候"
        >
          <PhaseMark phase="queued" />
          <span className="convo-text">
            <span className="convo-head">
              <strong className="convo-title" title={pending.title}>{pending.title}</strong>
            </span>
            <span className="convo-sub">正在创建对话…</span>
          </span>
        </div>
      </div>
    </div>
  );
});

/**
 * 列表右侧：运行中的会话显示已运行时长（每秒刷新），落定后显示结束时间；
 * 下面追加这场会话的累计 token 用量和成本。
 * 运行状态只看 phase：后台子 agent 的通知会在主轮 result 之后唤醒主 agent 继续跑，
 * 这时残留的 runEndedAt 不能再决定“结束”。没有时间数据（旧会话、还没运行过）时
 * 退回子 agent 计数或阶段文案。
 */
function SessionMeta({ session, usage }: { session: Session; usage?: SessionUsageInfo }) {
  const [now, setNow] = useState(() => Date.now());
  const { live, timing } = runMeta(session, now);
  useEffect(() => {
    if (!live) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [live, session.runStartedAt]);
  const counts = session.subagentTotal > 0
    ? `${session.subagentDone}/${session.subagentTotal}`
    : "";
  const usageLabel = formatSessionUsage(usage);
  return (
    <span className="convo-meta convo-run-meta">
      {timing ? (
        <span
          className="convo-run-time"
          title={live
            ? `开始 ${formatMessageFullTime(session.runStartedAt)}`
            : `结束 ${formatMessageFullTime(session.runEndedAt)}`}
        >
          {timing}
        </span>
      ) : counts ? null : PHASE_LABEL[session.phase]}
      {counts && <span className="convo-meta-sub">{counts}</span>}
      {usage && usageLabel && (
        <span className="convo-meta-sub convo-usage" title={sessionUsageTitle(usage)}>
          {usageLabel}
        </span>
      )}
    </span>
  );
}

function formatArchiveTime(value: string): string {
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return value;
  return new Date(time).toLocaleString("zh-CN", {
    hour12: false,
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** 距底部 80px 以内都算贴底，允许轻微抖动。 */
function nearBottom(node: HTMLDivElement): boolean {
  return node.scrollHeight - node.scrollTop - node.clientHeight < 80;
}

/** 真正贴着底部（2px 内）才算。键盘触发的重排用严格判定，避免手机上的
    80px 容差把“只是往上滑了一点”误判成跟随。 */
function atExactBottom(node: HTMLDivElement): boolean {
  return node.scrollHeight - node.scrollTop - node.clientHeight <= 2;
}

/* 批量归档任务条：只要任务还活着就显示，跨页面切换后回来仍能看到进度/结果。
   运行中给「终止」，结束后给「查看归档」和「关闭」。 */
const BulkArchiveProgress = memo(function BulkArchiveProgress({
  task,
  onCancel,
  onDismiss,
  onOpenArchive,
}: {
  task: BulkArchiveState;
  onCancel: () => void;
  onDismiss: () => void;
  onOpenArchive: () => void;
}) {
  const wording = archiveWording(task.archiveEnabled);
  const busy = task.status === "running" || task.status === "cancelling";
  const percent = task.total > 0 ? Math.min(100, Math.round((task.processed / task.total) * 100)) : 0;
  const counts: string[] = [];
  if (task.archived > 0) counts.push(`成功 ${task.archived}`);
  if (task.failed.length > 0) counts.push(`失败 ${task.failed.length}`);
  if (task.skippedRunning.length > 0) counts.push(`运行中跳过 ${task.skippedRunning.length}`);
  if (task.missing > 0) counts.push(`已不存在 ${task.missing}`);
  return (
    <div className={`archive-bar bulk-archive${busy ? "" : " is-done"}`} role="status" aria-live="polite">
      <span className="bulk-archive-title">
        {busy
          ? `${task.status === "cancelling" ? "正在终止" : wording.busy} ${task.processed}/${task.total}`
          : task.status === "cancelled"
            ? `已终止：完成 ${task.processed}/${task.total}，${wording.done} ${task.archived} 个`
            : `${wording.done} ${task.archived}/${task.total} 个对话`}
      </span>
      {busy && (
        <span className="bulk-progress" aria-hidden="true">
          <span style={{ width: `${percent}%` }} />
        </span>
      )}
      {counts.length > 0 && <span className="archive-path">{counts.join(" · ")}</span>}
      {busy && task.active.length > 0 && (
        <span className="archive-path bulk-active">
          {task.status === "cancelling" ? "等待在途" : "正在处理"}：
          {task.active.map((item) => item.title || item.id).join("、")}
        </span>
      )}
      {!busy && task.failed.length > 0 && (
        <span className="archive-path bulk-failed">失败：{task.failed.join("、")}</span>
      )}
      {!busy && task.skippedRunning.length > 0 && (
        <span className="archive-path">运行中跳过：{task.skippedRunning.join("、")}</span>
      )}
      {busy ? (
        <button
          className="text-btn danger"
          disabled={task.status === "cancelling"}
          onClick={onCancel}
        >
          {task.status === "cancelling" ? "正在终止…" : "终止"}
        </button>
      ) : (
        <>
          {task.archiveEnabled && task.archived > 0 && (
            <button className="text-btn" onClick={onOpenArchive}>查看归档</button>
          )}
          <button className="text-btn" onClick={onDismiss}>关闭</button>
        </>
      )}
    </div>
  );
});

function BoardPage({ projectId, go, brand }: { projectId: string; go: (to: string) => void; brand: string }) {
  const dialogs = useDialogs();
  const [project, setProject] = useState<Project | null>(null);
  const [sessions, setSessions] = useState<Session[]>([]);
  /* 会话 id → 累计 token 用量和成本；由 /api/usage 的 bySession 汇总，列表行直接查。 */
  const [sessionUsage, setSessionUsage] = useState<ReadonlyMap<string, SessionUsageInfo>>(() => new Map());
  /* 只接受最新一次用量请求的结果，避免慢响应把新数据覆盖回旧值。 */
  const usageSeq = useRef(0);
  /* 供 onCreate 读取最新列表；ref 不参与依赖，避免 SSE 更新让回调不断重建。 */
  const sessionsRef = useRef<Session[]>([]);
  sessionsRef.current = sessions;
  const [settings, setSettings] = useState<Settings | null>(null);
  const attachments = useAttachments();
  const draft = useDraftPersistence(projectDraftKey(projectId), attachments.texts, attachments.restoreTexts);
  const prompt = draft.prompt;
  const setPrompt = draft.setPrompt;
  /* 新建会话可选的 agent 档案；空串表示普通会话。加载失败只是没有这个选项，不影响新建。 */
  const [agents, setAgents] = useState<AgentProfile[]>([]);
  const [agentId, setAgentId] = useState("");
  /* 选中 agent 后预填了接口/模型时的短暂说明；手动改接口或模型即清除。 */
  const [agentPrefillNote, setAgentPrefillNote] = useState("");
  const [providerId, setProviderId] = useState("");
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState<Effort>("high");
  /* 首轮执行模型：先选接口，再选该接口的模型；接口为空表示不启用。 */
  const [executorProviderId, setExecutorProviderId] = useState("");
  const [executorModel, setExecutorModel] = useState("");
  /* 主模型评审动作的级别；默认关闭。 */
  const [reviewLevel, setReviewLevel] = useState<ReviewLevel>("off");
  /* 发送区选择的工作流；保持粘性，不因发送而重置。 */
  const [workflowMode, setWorkflowMode] = useState<WorkflowSkill | "">("");
  const [error, setError] = useState("");
  /* 加载失败才给「重新加载」；创建/删除/权限等操作错误只允许关闭提示。 */
  const [errorRetry, setErrorRetry] = useState(false);
  /* 归档成功的提示与错误提示分开：成功时仍可继续操作，且带「查看归档」入口。 */
  const [archiveNotice, setArchiveNotice] = useState("");
  /* 项目页会话搜索：按标题、摘要、分支名过滤，不改变选择/归档逻辑。 */
  const [boardQuery, setBoardQuery] = useState("");
  const [busy, setBusy] = useState(false);
  /* listReady：本次列表请求已结束；listLoaded：至少成功加载过一次。
     失败时 listReady 为 true 但 listLoaded 仍为 false，不能显示「还没有对话」。 */
  const [listReady, setListReady] = useState(false);
  const [listLoaded, setListLoaded] = useState(false);
  /* 发送后、服务端返回前的占位行：建 worktree 要一两秒，列表先出现一条
     「正在创建对话…」，否则点发送后看起来毫无反应。 */
  const [pendingSessions, setPendingSessions] = useState<readonly PendingSession[]>([]);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  /* Only the newest list request may write state, so a refresh triggered by a
     reconnect or the tab becoming visible cannot overwrite fresher data. */
  const listSeq = useRef(0);
  /* 已收到 removed 的会话，旧列表 GET 不能再把它加回来。 */
  /* 会话 id → 本地删除时间；只过滤删除前发出的旧整表，重连后的新整表可恢复它。 */
  const removedIds = useRef(new Map<string, number>());
  /* 每个会话最近一次通过 SSE 更新的本地时间，用来判断“GET 期间新增”的会话。 */
  const sseTouchedAt = useRef(new Map<string, number>());
  /* 连续保存权限时只认最新一次响应。 */
  const permissionSeq = useRef(0);
  /* 左滑一次只展开一行；点删除后请求返回前禁用该行。 */
  const [swipeOpenId, setSwipeOpenId] = useState("");
  const [deletingIds, setDeletingIds] = useState<ReadonlySet<string>>(() => new Set());
  const deletingIdsRef = useRef(new Set<string>());
  /* 多选：进入选择模式后点整行或勾选图标都能切换选中，批量归档只处理选中的项。 */
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set());
  /* 从列表直接「继续」时的在途请求；按会话 id 记录，互不影响。 */
  const [continuingIds, setContinuingIds] = useState<ReadonlySet<string>>(() => new Set());
  const continuingIdsRef = useRef(new Set<string>());
  /* 列表内联回答：按会话记录在途状态，会话之间互不影响；同一会话防连点。 */
  const [answeringIds, setAnsweringIds] = useState<ReadonlySet<string>>(() => new Set());
  const answeringIdsRef = useRef(new Set<string>());
  /* 批量归档任务放在模块级单例里：离开页面组件会卸载，任务和进度仍要保留；
     回来时通过订阅拿到当前 processed / total、在途会话和结果。 */
  const bulkTask = useSyncExternalStore(
    bulkArchive.subscribe,
    bulkArchive.getState,
    bulkArchive.getState,
  );
  const bulkTaskForProject = bulkTask && bulkTask.projectId === projectId ? bulkTask : null;
  const clearing = bulkTask?.status === "running" || bulkTask?.status === "cancelling";
  /* 卸载后任务仍可能在跑；启动它的组件不再更新本地提示，改由结果条展示。 */
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  /* 分支合入 / 改动状态：列表里用分支标签底色展示（绿=已合入，黄=未合入，
     橙=有未提交改动，青绿=做过答复且无改动，灰=本轮还没产出提交），「全部归档」跳过
     运行中的会话，默认只归档已合入的。进入项目时先用客户端缓存立即渲染。 */
  const [mergeStatus, setMergeStatus] = useState<MergeStatus | null>(() => getCachedMergeStatus(projectId));
  const mergeSeq = useRef(0);
  const mergeAbortRef = useRef<AbortController | null>(null);
  const mergeRunningRef = useRef(false);
  const mergeTrailingRef = useRef(false);
  const mergeTrailingFreshRef = useRef(false);
  const refreshMergeRef = useRef<(fresh?: boolean) => void>(() => {});
  const headAbortRef = useRef<AbortController | null>(null);
  const refreshHeadRef = useRef<(fresh?: boolean) => void>(() => {});
  const mergeRefreshTimer = useRef(0);
  const mergedBranches = useMemo(() => new Set(mergeStatus?.merged ?? []), [mergeStatus]);
  /* 分支创建后从未提交过代码；本轮结束后据此显示青绿灯，归档按已合入处理。 */
  const untouchedBranches = useMemo(() => new Set(mergeStatus?.untouched ?? []), [mergeStatus]);
  /* 有未提交改动的分支：橙灯，归档会连同这些文件一起删掉。 */
  const dirtyBranches = useMemo(() => new Set(mergeStatus?.dirty ?? []), [mergeStatus]);
  const mergeBase = mergeStatus?.base ?? undefined;
  /* 主检出当前分支的汇总状态：搜索栏右侧用命令行提示符风格展示。单独请求，
     主检出 git status 慢时不阻塞分支灯的合入/改动状态。 */
  const [headStatus, setHeadStatus] = useState<ProjectHeadStatus | null>(
    () => getCachedHeadStatus(projectId) ?? null,
  );
  /* posh-git 风格的改动分类计数（+新增 ~修改 -删除）；旧服务端返回 null。 */
  const headChanges = headStatus ? gitChangeSegments(headStatus) : null;
  const hasActiveSessions = useMemo(
    () => sessions.some((session) => isActivePhase(session.phase)),
    [sessions],
  );
  const [archived, setArchived] = useState<ArchivedSession[]>([]);
  const [archiveStatus, setArchiveStatus] = useState<ArchiveStatus | null>(null);
  /* 所有「归档/删除」文案按服务端是否开启冷归档切换：未开启时实际是永久删除。 */
  const archiveEnabled = archiveStatus?.enabled === true;
  const wording = useMemo(() => archiveWording(archiveEnabled), [archiveEnabled]);
  /* 本项目的批量任务进行中时，按钮直接带进度；别的项目在跑时只显示「归档中」。 */
  const bulkBusyLabel = bulkTaskForProject && clearing
    ? `${wording.busy} ${bulkTaskForProject.processed}/${bulkTaskForProject.total}`
    : wording.busy;
  const [showArchive, setShowArchive] = useState(false);
  const [archiveQuery, setArchiveQuery] = useState("");
  const visibleArchived = useMemo(
    () => filterArchivedSessions(archived, archiveQuery),
    [archived, archiveQuery],
  );
  /* 冷备完成但本机副本没删掉的条目数：在面板顶部提示，用户不用往下翻。 */
  const pendingCleanupCount = useMemo(
    () => archived.filter(isPendingCleanup).length,
    [archived],
  );
  const [archivedBusy, setArchivedBusy] = useState<{ id: string; action: "restore" | "delete" | "cleanup" } | null>(null);
  const [sweeping, setSweeping] = useState(false);
  const [showSchedules, setShowSchedules] = useState(false);
  const [showBatchWatch, setShowBatchWatch] = useState(false);
  const [showApplyDiff, setShowApplyDiff] = useState(false);
  /* 监听任务由项目页统一轮询：整合面板和列表条目共用同一份数据。 */
  const [batchWatches, setBatchWatches] = useState<BatchWatch[] | null>(null);
  const [batchWatchError, setBatchWatchError] = useState("");
  const [watchNotice, setWatchNotice] = useState("");
  /* 监听任务刷新可能重叠（5 秒轮询与创建/取消/编辑并发），只接受最后一次请求的结果。 */
  const watchSeqRef = useRef(0);
  const batchWatchCount = useMemo(() => activeWatchCount(batchWatches ?? []), [batchWatches]);
  /* 脚本监听/暂停/审核整合中的任务都作为列表条目展示：审核期间继续保留
     监听胶囊，整合审核会话本身另作为普通会话条目出现。 */
  const monitorWatches = useMemo(
    () => (batchWatches ?? []).filter(isWatchInBoard),
    [batchWatches],
  );
  /* 面板打开、还有活跃任务（含审核中）或列表里有监听行时需要轮询。 */
  const shouldPollWatches = showBatchWatch || batchWatchCount > 0 || monitorWatches.length > 0;
  const [batchWatchSeed, setBatchWatchSeed] = useState<string[] | undefined>(undefined);
  const clearBatchWatchSeed = useCallback(() => setBatchWatchSeed(undefined), []);
  /* 创建成功后收起整合框：任务本身已经作为列表条目出现。 */
  const onWatchCreated = useCallback((watch: BatchWatch) => {
    setShowBatchWatch(false);
    setWatchNotice(
      watch.status === "reviewing"
        ? "监听任务已创建，并已自动启动整合审核会话"
        : watch.status === "launching"
          ? "监听任务已创建，正在采集来源会话并启动整合审核"
          : watch.status === "paused"
            ? "监听任务已创建，已暂停等待处理"
            : "监听任务已创建，正在脚本监听所选会话",
    );
  }, []);
  /* 应用 diff 成功：收起面板，把新会话并入列表并跳到详情。 */
  const onApplyDiffCreated = useCallback((session: Session) => {
    sseTouchedAt.current.set(session.id, Date.now());
    setSessions((current) => upsertSession(current, windowSessionSnapshot(session)));
    setShowApplyDiff(false);
    go(`/sessions/${session.id}`);
  }, [go]);
  const archiveSeq = useRef(0);

  const refreshArchive = useCallback(async () => {
    // 只允许最新一次刷新写状态：mount/SSE/visibility/删除后都会并发触发，
    // 旧响应不能把刚删掉的归档或更新的 sweeping 状态写回来。
    const seq = ++archiveSeq.current;
    // 归档是辅助功能；读取失败不打断对话列表，但能拿到多少就展示多少。
    const [list, status] = await Promise.allSettled([
      getArchivedSessions(projectId),
      getArchiveStatus(),
    ]);
    if (seq !== archiveSeq.current) return;
    if (list.status === "fulfilled") setArchived(list.value.sessions);
    if (status.status === "fulfilled") setArchiveStatus(status.value.archive);
  }, [projectId]);

  // 内容没变时保留旧对象，避免定时刷新让整个列表重渲染。
  const sameBranches = (a: readonly string[], b: readonly string[]) => (
    a.length === b.length && a.every((branch, index) => branch === b[index])
  );
  // 分支 tip 的提交时间也要比较：本轮提交后即使合入/改动状态没变，
  // 灯也要从灰灯切到黄灯或绿灯。
  const sameTipTimes = (
    a: Record<string, string> | undefined,
    b: Record<string, string> | undefined,
  ) => {
    const left = a ?? {};
    const right = b ?? {};
    const keys = Object.keys(left);
    return keys.length === Object.keys(right).length
      && keys.every((branch) => left[branch] === right[branch]);
  };
  const sameHeadStatus = (
    a: ProjectHeadStatus | null | undefined,
    b: ProjectHeadStatus | null | undefined,
  ) => (
    a === b || Boolean(a && b
      && a.branch === b.branch
      && a.dirty === b.dirty
      && a.added === b.added
      && a.modified === b.modified
      && a.deleted === b.deleted
      && a.ahead === b.ahead
      && a.behind === b.behind
      && a.upstream === b.upstream)
  );

  /* 合入状态是辅助信息：失败时保留上一次结果，不打断对话列表。
     同一个项目同一时刻只跑一个请求，期间再有刷新请求时排一次尾随刷新。 */
  const refreshMerge = useCallback(async (fresh = false) => {
    if (mergeRunningRef.current) {
      mergeTrailingRef.current = true;
      if (fresh) mergeTrailingFreshRef.current = true;
      return;
    }
    mergeRunningRef.current = true;
    const seq = ++mergeSeq.current;
    const controller = new AbortController();
    mergeAbortRef.current = controller;
    try {
      const status = await getMergeStatus(projectId, controller.signal, false, fresh);
      if (seq !== mergeSeq.current || controller.signal.aborted) return;
      setCachedMergeStatus(projectId, status);
      setMergeStatus((current) => (
        current
        && current.base === status.base
        && sameBranches(current.merged, status.merged)
        && sameBranches(current.untouched, status.untouched)
        && sameBranches(current.dirty ?? [], status.dirty ?? [])
        && sameTipTimes(current.tipTimes, status.tipTimes)
          ? current
          : status
      ));
    } catch {
      // 读取失败不影响列表；下一次刷新会再试。
    } finally {
      if (mergeAbortRef.current === controller) mergeAbortRef.current = null;
      mergeRunningRef.current = false;
      if (mergeTrailingRef.current) {
        const trailingFresh = mergeTrailingFreshRef.current;
        mergeTrailingRef.current = false;
        mergeTrailingFreshRef.current = false;
        if (!controller.signal.aborted) refreshMergeRef.current(trailingFresh);
      }
    }
  }, [projectId]);
  refreshMergeRef.current = (fresh) => { void refreshMerge(fresh); };

  /* 主检出状态单独刷新；与分支灯互不阻塞。 */
  const refreshHead = useCallback(async (fresh = false) => {
    headAbortRef.current?.abort();
    const controller = new AbortController();
    headAbortRef.current = controller;
    try {
      const { head } = await getProjectHeadStatus(projectId, controller.signal, fresh);
      if (controller.signal.aborted) return;
      setCachedHeadStatus(projectId, head);
      setHeadStatus((current) => (sameHeadStatus(current, head) ? current : head));
    } catch {
      // 读取失败保留上一次结果，下一次刷新再试。
    }
  }, [projectId]);
  refreshHeadRef.current = (fresh) => { void refreshHead(fresh); };

  const scheduleMergeRefresh = useCallback((delayMs: number) => {
    window.clearTimeout(mergeRefreshTimer.current);
    mergeRefreshTimer.current = window.setTimeout(() => {
      if (document.visibilityState === "visible") {
        refreshMergeRef.current(true);
        refreshHeadRef.current(true);
      }
    }, delayMs);
  }, []);

  useEffect(() => () => {
    mergeAbortRef.current?.abort();
    headAbortRef.current?.abort();
    window.clearTimeout(mergeRefreshTimer.current);
  }, []);

  /* 监听任务是列表条目和整合面板的共同数据源；读取失败只影响监听相关 UI。 */
  const refreshWatches = useCallback(async () => {
    const seq = ++watchSeqRef.current;
    try {
      const data = await getBatchWatches(projectId);
      if (seq !== watchSeqRef.current) return;
      setBatchWatches(data.watches);
      setBatchWatchError("");
    } catch (reason) {
      if (seq !== watchSeqRef.current) return;
      setBatchWatchError(reason instanceof Error && reason.message.trim()
        ? reason.message
        : "无法读取监听任务");
    }
  }, [projectId]);

  /* 操作类错误（创建/删除/保存权限等）没有可重放的加载动作，只允许关闭。 */
  const reportActionError = useCallback((message: string) => {
    setError(message);
    setErrorRetry(false);
  }, []);

  /* 页面基础数据：失败时标记为可重试的加载错误。 */
  const loadProject = useCallback(() => {
    getProjects()
      .then((data) => setProject(data.projects.find((item) => item.id === projectId) ?? null))
      .catch((reason: Error) => {
        setError(reason.message);
        setErrorRetry(true);
      });
  }, [projectId]);

  const loadSettings = useCallback(() => {
    getSettings()
      .then((data) => {
        setSettings(data);
        // 主输入区不接 agy：默认接口取第一个非 agy 接口。
        const first = data.providers.find((item) => !isTextOnlyProviderKind(item.kind));
        setProviderId(first?.id ?? "");
        setModel(first?.models[0] ?? "");
        setEffort(data.effort);
      })
      .catch((reason: Error) => {
        setError(reason.message);
        setErrorRetry(true);
      });
  }, []);

  useEffect(() => {
    let active = true;
    getAgents()
      .then((data) => {
        if (!active) return;
        setAgents(data.agents);
        // 已选的 agent 若在别处被删，退回普通会话，避免发送时被服务端 400 拒绝。
        setAgentId((current) => (data.agents.some((item) => item.id === current) ? current : ""));
      })
      .catch(() => {
        if (active) setAgents([]);
      });
    return () => {
      active = false;
    };
  }, []);

  async function onRestoreArchived(item: ArchivedSession) {
    if (archivedBusy) return;
    // 作废在途刷新，避免它把即将恢复的归档项又写回来。
    archiveSeq.current += 1;
    setArchivedBusy({ id: item.id, action: "restore" });
    setError("");
    try {
      const data = await restoreArchivedSession(item.id);
      setArchived((current) => current.filter((entry) => entry.id !== item.id));
      setShowArchive(false);
      go(`/sessions/${data.session.id}`);
    } catch (reason) {
      reportActionError(reason instanceof Error ? reason.message : "恢复归档失败");
      void refreshArchive();
    } finally {
      setArchivedBusy(null);
    }
  }

  async function onDeleteArchived(item: ArchivedSession) {
    if (archivedBusy) return;
    const confirmed = await dialogs.confirm({
      title: "永久删除归档",
      message: `永久删除归档「${item.title}」？\n\nSSD 上如果还有正在使用的副本，不受影响。`,
      confirmLabel: "永久删除",
      danger: true,
    });
    if (!confirmed) return;
    archiveSeq.current += 1;
    setArchivedBusy({ id: item.id, action: "delete" });
    setError("");
    try {
      await deleteArchivedSession(item.id);
      setArchived((current) => current.filter((entry) => entry.id !== item.id));
    } catch (reason) {
      reportActionError(reason instanceof Error ? reason.message : "删除归档失败");
    } finally {
      setArchivedBusy(null);
      // 删除成功后也刷新一次，修正在途旧响应可能带回来的数据。
      void refreshArchive();
    }
  }

  /* 冷备已完成、本机副本上次没删掉：重试 DELETE。服务端会复用现有归档，
     只补做没完成的步骤，不会重新复制整份 transcript。 */
  async function onCleanupArchived(item: ArchivedSession) {
    if (archivedBusy) return;
    setArchivedBusy({ id: item.id, action: "cleanup" });
    setError("");
    try {
      await deleteSession(item.id);
      removedIds.current.set(item.id, Date.now());
      setSessions((current) => current.filter((entry) => entry.id !== item.id));
      setSelectedIds((current) => {
        if (!current.has(item.id)) return current;
        const next = new Set(current);
        next.delete(item.id);
        return next;
      });
    } catch (reason) {
      reportActionError(reason instanceof Error ? reason.message : "清理失败");
    } finally {
      setArchivedBusy(null);
      // 成功时条目会变成普通归档（本机副本没了），失败时保留「待清理」状态；
      // 两种情况都以服务端结果为准。
      void refreshArchive();
      void refreshSessions();
    }
  }

  async function onSweepArchive() {
    // 服务端已经在整理时也允许点击：后端会复用同一个任务，前端重新开始轮询。
    if (sweeping) return;
    setSweeping(true);
    setError("");
    try {
      await startArchiveSweep();
      // 整理在服务端后台执行；轮询到 sweeping 结束。单次状态读取失败不
      // 代表整理失败，继续有限轮询。
      for (let index = 0; index < 45; index += 1) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        try {
          const status = await getArchiveStatus();
          setArchiveStatus(status.archive);
          if (!status.archive.sweeping) break;
        } catch {
          // 继续下一轮。
        }
      }
    } catch (reason) {
      reportActionError(reason instanceof Error ? reason.message : "整理归档失败");
    } finally {
      setSweeping(false);
      // 轮询超时/失败也要刷新状态；按钮的 disabled 只看本地 sweeping，
      // 不会因为服务端仍 sweeping 而永久卡死。
      try {
        const status = await getArchiveStatus();
        setArchiveStatus(status.archive);
      } catch {
        setArchiveStatus((current) => current ? { ...current, sweeping: false } : current);
      }
      await refreshArchive();
    }
  }

  /* 启动批量归档任务并等它结束；进度、终止和结果由模块级任务条展示。
     任务本身不依赖组件挂载，离开页面后仍会继续并保留状态。 */
  async function startArchiveTask(targets: Session[]): Promise<BulkArchiveResult | null> {
    setError("");
    setArchiveNotice("");
    // 单个删除流程里正在处理的会话不重复提交。
    const excluded = new Set<string>([
      ...deletingIdsRef.current,
      ...removedIds.current.keys(),
    ]);
    try {
      const result = await bulkArchive.start({ projectId, targets, excludedIds: excluded });
      if (!result) {
        reportActionError("已有归档任务在进行");
        return null;
      }
      if (mountedRef.current) {
        // SSE 会逐条移除列表；完成后再兜底刷新一次，断线期间也不会留下旧行/旧归档数。
        void refreshSessions();
        void refreshArchive();
      }
      return result;
    } catch (reason) {
      reportActionError(reason instanceof Error ? reason.message : "启动归档任务失败");
      return null;
    }
  }

  async function onClearAll() {
    if (bulkArchive.busy()) return;
    if (sessions.length === 0) return;
    // project 和会话列表可能先后到达；非 git 项目没有可比较的会话分支。
    const isGitProject = project?.git ?? sessions.some((session) => session.git);
    if (isGitProject && !mergeStatus) {
      reportActionError("正在读取分支合入状态，请稍后再试");
      return;
    }
    const base = mergeStatus?.base ?? "";
    const mergedBranches = new Set(mergeStatus?.merged ?? []);
    // 只有找到基准分支时才能在弹窗里提供「仅归档已合入」；找不到时明确提示会归档全部。
    const canFilter = isGitProject && Boolean(mergeStatus?.base);
    // 运行中的会话始终保留；其余会话在取消勾选时都会归档（包括未合入的）。
    const candidates = clearAllCandidates(sessions);
    const runningCount = sessions.length - candidates.length;
    // 勾选项默认打开：只归档已合入、且没有未提交改动的会话（含青绿灯分支）。
    const defaultTargets = pickArchiveTargets(sessions, canFilter, mergedBranches, dirtyBranches);
    if (candidates.length === 0) {
      reportActionError(`没有可${wording.verb}的对话：运行中的会话会保留`);
      return;
    }
    const choice = await dialogs.confirmChoice({
      title: wording.all,
      message:
        (canFilter
          ? `${wording.verb}「${project?.name || projectId}」下的对话？共 ${sessions.length} 个，可${wording.verb} ${candidates.length} 个；默认只${wording.verb}已合入 ${base} 且改过代码的 ${defaultTargets.length} 个。`
          : `${wording.verb}「${project?.name || projectId}」下的对话？共 ${sessions.length} 个，可${wording.verb} ${candidates.length} 个。`
            + (isGitProject ? `\n\n找不到 main 分支，无法判断哪些会话已合入，将${wording.verb}所有可${wording.verb}的对话。` : ""))
        + (runningCount > 0 ? `\n\n运行中的 ${runningCount} 个对话会保留。` : "")
        + `\n\n${archiveBulkDetail(wording.enabled)}${wording.enabled ? archiveRestoreNote(true) : ""}`,
      checkbox: canFilter
        ? {
            label: `仅${wording.verb}已合入 ${base} 的会话`,
            checked: true,
            description: candidates.length > defaultTargets.length
              ? `取消勾选会把可${wording.verb}的 ${candidates.length} 个对话全部${wording.verb}（多 ${candidates.length - defaultTargets.length} 个），包括尚未合入 ${base} 和有未提交改动的会话。`
              : undefined,
          }
        : undefined,
      confirmLabel: wording.all,
      danger: true,
    });
    if (!choice.confirmed) return;
    // 弹窗期间列表可能已刷新（SSE 推来新的运行状态/新会话）：按最新列表
    // 重算目标，不能继续用点击时闭包里的旧快照。
    const targets = pickArchiveTargets(
      sessionsRef.current,
      canFilter && choice.checked,
      mergedBranches,
      dirtyBranches,
    );
    if (targets.length === 0) {
      reportActionError(
        canFilter && choice.checked
          ? `没有已合入 ${base || "main"} 的对话可${wording.verb}`
          : `没有可${wording.verb}的对话：运行中的会话会保留`,
      );
      return;
    }
    await startArchiveTask(targets);
  }

  async function onArchiveSelected() {
    if (bulkArchive.busy()) return;
    const targets = pickSelected(selectedIds, sessions);
    if (targets.length === 0) return;
    const confirmed = await dialogs.confirm({
      title: `批量${wording.verb}`,
      message:
        `${wording.verb}选中的 ${targets.length} 个对话？\n\n`
        + `${archiveBulkDetail(wording.enabled)}${wording.enabled ? archiveRestoreNote(true) : ""}`,
      confirmLabel: wording.verb,
      danger: true,
    });
    if (!confirmed) return;
    // 确认期间列表可能已刷新（会话在别的端重新运行）：按最新列表重算目标。
    const latestTargets = pickSelected(selectedIds, sessionsRef.current);
    if (latestTargets.length === 0) {
      reportActionError("选中的对话已不在列表里");
      setSelectMode(false);
      return;
    }
    const result = await startArchiveTask(latestTargets);
    if (!result || !mountedRef.current) return;
    // 失败或运行中跳过的目标仍在选中集合里，保留选择模式方便直接重试。
    if (
      result.status === "done"
      && result.failed.length === 0
      && result.skippedRunning.length === 0
    ) {
      setSelectMode(false);
    }
  }

  const onToggleSelect = useCallback((id: string) => {
    setSelectedIds((current) => toggleSelected(current, id));
  }, []);

  /* 从列表直接继续，不跳转详情页；SSE 会推后续输出。 */
  const onContinueSession = useCallback(async (target: Session) => {
    if (!canContinue(target) || continuingIdsRef.current.has(target.id)) return;
    continuingIdsRef.current.add(target.id);
    setContinuingIds(new Set(continuingIdsRef.current));
    setError("");
    try {
      /* 超时失败用「重试」：重发最后一条用户消息，而不是追加「继续」文案。 */
      const next = target.phase === "failed" && shouldRetryFailure(target.lastError)
        ? await sendRetry(target)
        : await sendContinue(target);
      /* 本地写入结果，不必等下一次整表刷新；SSE 帧之后会覆盖同一会话。
         HTTP 快照带完整 messages，先窗口化再进列表，避免长会话全量数组驻留。 */
      sseTouchedAt.current.set(next.id, Date.now());
      setSessions((current) => upsertSession(current, windowSessionSnapshot(next)));
    } catch (reason) {
      reportActionError(reason instanceof Error ? reason.message : "继续对话失败");
    } finally {
      continuingIdsRef.current.delete(target.id);
      setContinuingIds(new Set(continuingIdsRef.current));
    }
  }, [reportActionError]);

  /* 列表里直接回答提问/授权，不进入详情页；结果先写回列表，后续 SSE 会覆盖。 */
  const onAnswerSession = useCallback(async (
    target: Session,
    behavior: "allow" | "deny",
    answers?: Record<string, string>,
    remember?: boolean,
    approvedFull?: boolean,
  ) => {
    if (!target.pending || hasPending(answeringIdsRef.current, target.id)) return;
    const next = addPending(answeringIdsRef.current, target.id);
    if (!next) return;
    answeringIdsRef.current = next;
    setAnsweringIds(next);
    setError("");
    try {
      const data = await answerSession(
        target.id,
        answerBody(target.pending, behavior, answers, remember, approvedFull),
      );
      sseTouchedAt.current.set(data.session.id, Date.now());
      // 同 onContinueSession：列表只展示摘要，窗口化后再存，避免全量 messages 常驻。
      setSessions((current) => upsertSession(current, windowSessionSnapshot(data.session)));
    } catch (reason) {
      reportActionError(reason instanceof Error ? reason.message : "提交回答失败");
    } finally {
      answeringIdsRef.current = removePending(answeringIdsRef.current, target.id);
      setAnsweringIds(answeringIdsRef.current);
    }
  }, [reportActionError]);

  const onDeleteSession = useCallback(async (target: Session) => {
    if (bulkArchive.busy() || deletingIdsRef.current.has(target.id)) return;
    const confirmed = await dialogs.confirm({
      title: wording.title,
      message: `${wording.verb}「${target.title || "未命名对话"}」？\n\n${deleteDetail(target, wording.enabled)}。${archiveRestoreNote(wording.enabled)}`,
      confirmLabel: wording.verb,
      danger: true,
    });
    if (!confirmed) return;
    // 确认期间可能已在别的标签页/手机上重新运行；显式归档也先复查 phase，
    // 运行中就跳过并提示，避免停掉当前轮、连 worktree/分支一起删掉。
    const latest = sessionsRef.current.find((item) => item.id === target.id);
    if (latest && isActivePhase(latest.phase)) {
      reportActionError(`「${latest.title || target.title}」正在运行，等结束后再${wording.verb}`);
      return;
    }
    deletingIdsRef.current.add(target.id);
    setDeletingIds(new Set(deletingIdsRef.current));
    setError("");
    setArchiveNotice("");
    try {
      await deleteSession(target.id);
      removedIds.current.set(target.id, Date.now());
      setSessions((current) => current.filter((item) => item.id !== target.id));
      setSwipeOpenId((current) => (current === target.id ? "" : current));
      setArchiveNotice(`${wording.done}「${target.title}」`);
      void refreshArchive();
    } catch (reason) {
      reportActionError(reason instanceof Error ? reason.message : `${wording.verb}失败`);
    } finally {
      deletingIdsRef.current.delete(target.id);
      setDeletingIds(new Set(deletingIdsRef.current));
    }
  }, [dialogs, refreshArchive, reportActionError, wording]);

  /* 稳定的按 id 分发：memo 行不需要因为父组件重渲染而换回调。 */
  const onToggleSwipe = useCallback((id: string, open: boolean) => {
    setSwipeOpenId(open ? id : "");
  }, []);

  async function refreshSessions() {
    const seq = ++listSeq.current;
    const requestedAt = Date.now();
    try {
      const data = await getSessions(projectId);
      if (seq !== listSeq.current) return;
      setSessions((current) =>
        mergeSessions(current, data.sessions, requestedAt, removedIds.current, sseTouchedAt.current),
      );
      setListLoaded(true);
    } catch (reason) {
      if (seq === listSeq.current) {
        setError(reason instanceof Error ? reason.message : "无法加载对话");
        setErrorRetry(true);
      }
    } finally {
      if (seq === listSeq.current) setListReady(true);
    }
  }

  /* 会话用量是辅助信息：读取失败保留上一次结果，不打断对话列表；内容没变时
     复用旧 Map，定时刷新不会让整个列表重渲染。 */
  const refreshUsage = useCallback(async () => {
    const seq = ++usageSeq.current;
    try {
      const next = sessionUsageById(await getUsage());
      if (seq !== usageSeq.current) return;
      setSessionUsage((current) => (sameSessionUsage(current, next) ? current : next));
    } catch {
      // 下一次刷新会再试。
    }
  }, []);

  useEffect(() => {
    loadProject();
    setListReady(false);
    setListLoaded(false);
    setSelectMode(false);
    setSelectedIds(new Set());
    setMergeStatus(getCachedMergeStatus(projectId));
    setHeadStatus(getCachedHeadStatus(projectId) ?? null);
    setSessionUsage(new Map());
    void refreshSessions();
    void refreshUsage();
    void refreshArchive();
    void refreshMerge(true);
    void refreshHead(true);
    loadSettings();
    setBatchWatches(null);
    setBatchWatchError("");
    void refreshWatches();
  }, [projectId, loadProject, loadSettings, refreshMerge, refreshHead, refreshWatches, refreshUsage]);

  /* 会话被归档或被其他端删除后，选中集合里已经不在列表中的 id 要丢掉。 */
  useEffect(() => {
    setSelectedIds((current) => pruneSelected(current, sessions));
  }, [sessions]);

  /* 任务结束时兜底刷新列表和归档数：SSE 断线或任务在别的页面跑完时也能对齐。
     只在落定后触发一次，refresh 函数每次渲染都会重建，不放进依赖。 */
  const bulkFinished = bulkTaskForProject?.finishedAt;
  useEffect(() => {
    if (bulkFinished === undefined) return;
    void refreshSessions();
    void refreshArchive();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bulkFinished]);

  /* 整页刷新或切换项目后，从服务端恢复仍在跑/刚结束的批量归档任务。 */
  useEffect(() => {
    void bulkArchive.sync();
  }, [projectId]);

  /* SSE / 整表刷新可能比创建请求先带回真实会话：同一条对话不能同时出现两行。 */
  useEffect(() => {
    setPendingSessions((current) => dropMatchedPending(current, sessions));
  }, [sessions]);

  /* Replace the slug fallback from App with the project's display name. */
  useEffect(() => {
    if (project) setBaseTitle(`${project.name} · ${brand}`, 1);
  }, [project, brand]);

  const { status: connection, reconnect } = useEventStream({
    url: "/api/events",
    /* 每次 open 都刷新；listSeq 会丢弃重复/过期请求，也能覆盖首次连接失败的情况。 */
    onOpen: () => {
      void refreshSessions();
      void refreshUsage();
      void refreshArchive();
      void refreshMerge(true);
      void refreshHead(true);
    },
    handlers: {
      session: (event) => {
        // 畸形帧（代理错误页、连接中断留下的半截 JSON）直接跳过，不能让
        // handler 抛错；后续正常帧还要继续更新列表。
        const data = parseSessionEvent(event.data);
        if (!data) return;
        if (data.removed) {
          const known = sessionsRef.current.some((item) => item.id === data.id);
          removedIds.current.set(data.id, Date.now());
          setSessions((current) => current.filter((item) => item.id !== data.id));
          void refreshArchive();
          // 会话被删除后它占用的分支/工作区也不在了，立即刷新分支灯。
          if (known) scheduleMergeRefresh(0);
          return;
        }
        if (data.projectId !== projectId) return;
        const previous = sessionsRef.current.find((item) => item.id === data.id);
        /* 归档恢复会以同 id 重新出现：清掉删除墓碑，后续整表刷新不会把它过滤掉。 */
        removedIds.current.delete(data.id);
        sseTouchedAt.current.set(data.id, Date.now());
        setSessions((current) => upsertSession(current, data));
        const finishedTurn = previous
          && isActivePhase(previous.phase)
          && !isActivePhase(data.phase);
        /* 一轮跑完时用量才落定：只在 running → 落定这个跳变时补拉一次，
           避免每个流式分片都请求整表用量。 */
        if (finishedTurn) {
          void refreshUsage();
        }
        /* 分支灯依赖本轮起点、阶段和分支名：这些变化时立即重新分析合并/改动
           状态；回合结束的提交已经落定，不等 4 秒轮询。流式分片不触发。 */
        if (
          !previous
          || previous.phase !== data.phase
          || previous.runStartedAt !== data.runStartedAt
          || previous.branch !== data.branch
        ) {
          scheduleMergeRefresh(finishedTurn ? 0 : 150);
        }
      },
    },
  });

  useEffect(() => {
    function onVisibility() {
      if (document.visibilityState === "visible") {
        void bulkArchive.sync();
        void refreshSessions();
        void refreshUsage();
        void refreshArchive();
        void refreshMerge(true);
        void refreshHead(true);
        void refreshWatches();
      }
    }
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [projectId, refreshMerge, refreshHead, refreshWatches, refreshUsage]);

  /* 用量随每轮对话增长，低频兜底刷新；页面的 SSE/可见性刷新会更及时。 */
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refreshUsage();
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [refreshUsage]);

  /* 分支合入状态可能在本页打开期间变化（例如在终端里跑完 ttb）：有活跃会话
     时 4 秒轮询，本轮中途提交/改动也能尽快反映；空闲时 20 秒兜底。页面不可见
     时暂停；内容没变时 refreshMerge 不会触发重渲染。非 git 项目不轮询。 */
  useEffect(() => {
    if (project?.git === false) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refreshMerge();
    }, hasActiveSessions ? 4_000 : 20_000);
    return () => window.clearInterval(timer);
  }, [refreshMerge, project?.git, hasActiveSessions]);

  /* 主检出状态和分支灯分开轮询，低频兜底外部提交/切分支。 */
  useEffect(() => {
    if (project?.git === false) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refreshHead();
    }, 20_000);
    return () => window.clearInterval(timer);
  }, [refreshHead, project?.git]);

  /* 监听任务的就绪/暂停状态由服务端脚本推进；面板、列表行或审核中的任务
     存在时低频轮询，全部落定后停下来。 */
  useEffect(() => {
    if (!shouldPollWatches) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refreshWatches();
    }, 5_000);
    return () => window.clearInterval(timer);
  }, [refreshWatches, shouldPollWatches]);

  /* 打开面板时先取一次最新状态，不必等第一个轮询周期。 */
  useEffect(() => {
    if (showBatchWatch) {
      // 面板的默认预选依赖最新橙灯状态；打开时主动刷新一次，不必等 20 秒轮询，
      // 避免刚完成的会话因为 merge-status 还是旧值而漏选。
      void refreshWatches();
      void refreshMerge(true);
      void refreshHead(true);
    }
  }, [showBatchWatch, refreshWatches, refreshMerge, refreshHead]);

  /* 从收件箱的 batch_paused / schedule_failed 条目进入时，直接展开对应面板
     并滚到可见位置。依赖 projectId，确保先切到目标项目再执行。 */
  useEffect(() => {
    const focus = new URLSearchParams(window.location.search).get("focus");
    if (focus !== "batch" && focus !== "schedule") return;
    if (focus === "batch") setShowBatchWatch(true);
    else setShowSchedules(true);
    const frame = window.requestAnimationFrame(() => {
      document.querySelector(".batch-watch, .schedules")?.scrollIntoView({ block: "start" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [projectId]);

  /* Composer 是 memo 组件：回调引用必须稳定，否则列表/会话更新会连带重渲染输入框。 */
  const onCreate = useCallback(async (event: FormEvent) => {
    event.preventDefault();
    const mainProvider = settings?.providers.find((item) => item.id === providerId);
    const initialExecutorProvider = settings?.providers.find((item) => item.id === executorProviderId);
    const executorReady = !isTextOnlyProviderKind(mainProvider?.kind)
      || Boolean(
        executorProviderId
        && executorModel
        && initialExecutorProvider
        && !isTextOnlyProviderKind(initialExecutorProvider.kind),
      );
    if (
      (!prompt.trim() && attachments.images.length === 0 && attachments.texts.length === 0)
      || !providerId
      || !model
      || !executorReady
      || attachments.busy
    ) return;
    setBusy(true);
    setError("");
    /* 清空输入区要用的快照；创建失败时据此恢复，用户可以直接重发。 */
    const draftText = prompt;
    const draftImages = attachments.images;
    const draftTexts = attachments.texts;
    const executor = executorProviderId && executorModel
      ? { providerId: executorProviderId, model: executorModel }
      : undefined;
    let pending: PendingSession | null = null;
    try {
      // 正文末尾的 token 在本地立即生效：切换发送区选项，并作为显式 workflow
      // 随请求发出，不依赖服务端等 agent 消费 prompt 后再识别。
      const detected = detectWorkflowSkill(prompt);
      const workflow = detected ?? (workflowMode || undefined);
      if (detected) setWorkflowMode(detected);
      const text = mergeTextAttachments(prompt, attachments.texts);
      /* 建 worktree 可能要一两秒：先把占位行插进列表并清空输入区，点发送立刻有反馈。
         发送成功不再重复清空，避免覆盖创建期间用户新输入的内容。 */
      const createdPending = beginPendingSession({
        projectId,
        existingIds: sessionsRef.current.map((item) => item.id),
        prompt: text,
      });
      pending = createdPending;
      setPendingSessions((current) => [createdPending, ...current]);
      draft.clearDraft();
      attachments.clear();
      const created = await createSession(projectId, {
        prompt: text,
        providerId,
        model,
        effort,
        images: draftImages.length > 0 ? draftImages : undefined,
        workflow,
        ...(executor ? { executor } : {}),
        reviewLevel,
        ...(agentId ? { agentId } : {}),
      });
      setPendingSessions((current) => current.filter((item) => item.id !== createdPending.id));
      /* 本地刚创建的会话与 GET 期间新增的会话同理：记录时间戳，避免在途的旧列表快照把它丢掉。 */
      sseTouchedAt.current.set(created.session.id, Date.now());
      // 创建响应同样是完整快照；列表不需要 messages，窗口化后驻留内存有界。
      setSessions((current) => upsertSession(current, windowSessionSnapshot(created.session)));
      /* prl-role / discuss 等需要先在详情页配置参与模型的会话，创建后直接进入详情页弹窗/面板。 */
      if (created.session.phase === "setup") {
        go(`/sessions/${created.session.id}`);
      }
    } catch (reason) {
      if (pending) {
        setPendingSessions((current) => current.filter((item) => item.id !== pending!.id));
        // 创建期间用户可能已经在输入新内容；只补回空白的输入框，不覆盖新输入。
        setPrompt((current) => (current.trim() ? current : draftText));
        attachments.restoreImages(draftImages);
        attachments.restoreTexts(draftTexts);
      }
      reportActionError(reason instanceof Error ? reason.message : "无法创建对话");
    } finally {
      setBusy(false);
    }
  }, [agentId, executorModel, executorProviderId, settings, reviewLevel, attachments, draft.clearDraft, effort, go, model, projectId, prompt, providerId, reportActionError, setPrompt, workflowMode]);

  /* 多模型对比：同一个 prompt/附件，按用户选的模型各建一个独立会话。
     这里只负责“建一个”，选择、逐个调用和汇总由 MultiModelRun 负责。 */
  const createRunOne = useCallback(async (selection: RunSelection) => {
    const detected = detectWorkflowSkill(prompt);
    const workflow = detected ?? (workflowMode || undefined);
    const text = mergeTextAttachments(prompt, attachments.texts);
    const created = await createSession(projectId, {
      prompt: text,
      providerId: selection.providerId,
      model: selection.model,
      effort: selection.effort,
      images: attachments.images.length > 0 ? attachments.images : undefined,
      workflow,
      title: `多模型 · ${selection.model}`,
      ...(agentId ? { agentId } : {}),
    });
    sseTouchedAt.current.set(created.session.id, Date.now());
    setSessions((current) => upsertSession(current, created.session));
    return created.session;
  }, [agentId, attachments, projectId, prompt, workflowMode]);

  const provider = settings?.providers.find((item) => item.id === providerId);
  /* 主模型是纯文本问答接口时不能调用工具，必须再选一个可用（存在且非纯文本）的执行模型。 */
  const mainNeedsExecutor = isTextOnlyProviderKind(provider?.kind);
  const initialExecutorProvider = settings?.providers.find((item) => item.id === executorProviderId);
  const executorReady = !mainNeedsExecutor || Boolean(
    executorProviderId
    && executorModel
    && initialExecutorProvider
    && !isTextOnlyProviderKind(initialExecutorProvider.kind),
  );
  const canSend = Boolean(
    (prompt.trim() || attachments.images.length > 0 || attachments.texts.length > 0)
      && providerId
      && model
      && executorReady
      && project?.available !== false
      && !busy
      && !attachments.busy,
  );

  const providerOptions = useMemo(
    () => (settings?.providers ?? [])
      .map((item) => ({ value: item.id, label: item.name })),
    [settings],
  );
  const modelOptions = useMemo(
    () => (provider?.models ?? []).map((item) => ({ value: item, label: item })),
    [provider],
  );

  /* Composer 的 chips 每次渲染新建会让 memo 失效；只在这些配置真正变化时更新。 */
  const boardChips = useMemo(() => {
    const changeProvider = (nextId: string) => {
      /* 用户手动改接口后，agent 预填的说明不再准确，直接清掉。 */
      setAgentPrefillNote("");
      const next = settings?.providers.find((item) => item.id === nextId);
      setProviderId(nextId);
      setModel(next?.models[0] ?? "");
    };
    const changeModel = (nextId: string) => {
      setAgentPrefillNote("");
      setModel(nextId);
    };
    const changePermission = (next: string) => {
      // 连续保存只认最新响应，避免先发后到的旧权限覆盖新值。
      const seq = ++permissionSeq.current;
      saveProjectPermission(projectId, next as PermissionLevel)
        .then((saved) => {
          if (seq === permissionSeq.current) setProject(saved.project);
        })
        .catch((reason) => reportActionError(reason instanceof Error ? reason.message : "无法保存授权级别"));
    };
    // 首轮执行模型：只列能调用工具的接口，先选接口再选该接口下的模型。
    const executorProvider = settings?.providers.find((item) => item.id === executorProviderId);
    const executorProviderOptions: Array<{ value: string; label: string }> = [
      { value: "", label: "无（主模型执行）" },
      ...(settings?.providers ?? [])
        .filter((item) => !isTextOnlyProviderKind(item.kind))
        .map((item) => ({ value: item.id, label: item.name })),
    ];
    if (executorProviderId && (!executorProvider || isTextOnlyProviderKind(executorProvider.kind))) {
      executorProviderOptions.push({ value: executorProviderId, label: "已删除或不可用的执行接口" });
    }
    const executorModels = executorProvider?.models ?? (executorModel ? [executorModel] : []);
    const executorModelOptions = executorModels.map((item) => ({ value: item, label: item }));
    if (executorModel && !executorModels.includes(executorModel)) {
      executorModelOptions.push({ value: executorModel, label: `${executorModel}（不可用）` });
    }
    // 选 agent 只是用它的默认配置预填，之后仍可在下面的 chip 里再改；
    // agent 的接口已被删除或是纯文本接口时保持当前配置，不报错。
    // 下拉项里写明每个 agent 的默认模型/思考强度，选择前就能看出会预填什么。
    const agentOptions: ChipSelectOption[] = [
      { value: "", label: "无 Agent" },
      ...agents.map((item) => {
        const description = [
          item.description,
          item.providerId && item.model
            ? `默认模型 ${item.model}`
            : item.effort
              ? `默认思考强度 ${item.effort}`
              : "",
        ].filter(Boolean).join(" · ");
        return { value: item.id, label: item.name, ...(description ? { description } : {}) };
      }),
    ];
    const changeAgent = (nextId: string) => {
      setAgentId(nextId);
      const picked = agents.find((item) => item.id === nextId);
      if (!picked) {
        setAgentPrefillNote("");
        return;
      }
      let prefilled = false;
      const nextProvider = picked.providerId
        ? settings?.providers.find((item) => item.id === picked.providerId && !isTextOnlyProviderKind(item.kind))
        : undefined;
      if (nextProvider) {
        setProviderId(nextProvider.id);
        setModel(picked.model && nextProvider.models.includes(picked.model) ? picked.model : nextProvider.models[0] ?? "");
        prefilled = true;
      }
      if (picked.effort) {
        setEffort(picked.effort);
        prefilled = true;
      }
      setAgentPrefillNote(prefilled ? "已用 Agent 的默认接口/模型预填" : "");
    };
    const changeExecutorProvider = (providerId: string) => {
      if (!providerId) {
        setExecutorProviderId("");
        setExecutorModel("");
        return;
      }
      const next = settings?.providers.find((item) => item.id === providerId);
      setExecutorProviderId(providerId);
      setExecutorModel(next?.models[0] ?? "");
    };
    /* prl / ser / plan 配置了可用执行模型时，拆解/计划、单元/集成评审由
       consult_primary 的节点评审负责，下面「主模型评审」的逐动作级别不生效，
       需要在这里提示，避免误导。
       工作流按实际生效的取值判断：正文末尾的 token 优先于下拉。 */
    const effectiveWorkflow = detectWorkflowSkill(prompt) ?? workflowMode;
    // cursor / 通用 CLI 执行模型没有 consult_primary，会退化为普通计划 + 执行，
    // 不能再按「主模型节点评审」提示。
    const consultWorkflow = effectiveWorkflow === "prl"
      || effectiveWorkflow === "ser"
      || effectiveWorkflow === "plan";
    const prlConsult = consultWorkflow && Boolean(
      executorProvider
      && !isTextOnlyProviderKind(executorProvider.kind)
      && !isAgentCliProviderKind(executorProvider.kind)
      && executorModel,
    );
    const consultHint = effectiveWorkflow === "plan"
      ? "plan 模式下由主模型制定与修订计划，这里的逐动作评审不生效"
      : "prl / ser 模式下由主模型按节点协作（拆解、单元/集成评审），这里的逐动作评审不生效";
    return (
      <>
        <ChipSelect
          ariaLabel="工作流"
          className="wf-mode"
          value={workflowMode}
          options={WORKFLOW_OPTIONS}
          onChange={(next) => setWorkflowMode(next as WorkflowSkill | "")}
        />
        {agents.length > 0 && (
          /* 行内 Agent chip 在窄屏隐藏，由下面的抽屉统一渲染，避免重复。
             桌面 display:contents 不改变原有排版。 */
          <div className="composer-config-inline">
            <ChipSelect
              ariaLabel="Agent"
              title="选用 agent 档案：它的指令会注入系统提示，默认接口、模型和思考强度会预填到这里"
              value={agentId}
              options={agentOptions}
              onChange={changeAgent}
            />
          </div>
        )}
        {agentPrefillNote && (
          <span className="muted" role="status">{agentPrefillNote}</span>
        )}
        <div className="composer-config-inline">
          <ChipSelect
            ariaLabel="接口"
            value={providerId}
            placeholder={providerOptions.length > 0 ? "接口" : "未配置"}
            disabled={providerOptions.length === 0}
            options={providerOptions}
            onChange={changeProvider}
          />
          <ChipSelect
            ariaLabel="模型"
            value={model}
            placeholder="模型"
            disabled={modelOptions.length === 0}
            options={modelOptions}
            onChange={changeModel}
          />
        </div>
        <ChipSelect
          ariaLabel="思考强度"
          title={EFFORT_DESCRIPTION[effort]}
          value={effort}
          options={EFFORT_OPTIONS}
          onChange={(next) => setEffort(next as Effort)}
        />
        <div className="composer-config-inline">
          <ChipSelect
            ariaLabel="授权"
            value={project?.permission ?? ""}
            placeholder="授权"
            disabled={!project?.permission}
            options={PERMISSION_OPTIONS}
            onChange={changePermission}
          />
          <ChipSelect
            ariaLabel="执行接口"
            title="执行模型负责调用工具、修改文件和执行命令；主模型只负责思考和给出计划"
            value={executorProviderId}
            options={executorProviderOptions}
            onChange={changeExecutorProvider}
          />
          {executorProviderId && (
            <ChipSelect
              ariaLabel="执行模型"
              value={executorModel}
              options={executorModelOptions}
              onChange={setExecutorModel}
            />
          )}
          {isAgentCliProviderKind(executorProvider?.kind) ? (
            /* cursor / 通用 CLI 执行模型没有主模型逐动作评审；显式说明，避免控件
               直接消失让人以为配置丢了。 */
            <span className="muted" role="status">
              {executorProvider?.kind === "cli" ? "CLI" : "Cursor"} 执行模型自行规划动作，不提供主模型逐动作评审
            </span>
          ) : (
            <ChipSelect
              ariaLabel="主模型评审"
              title={prlConsult
                ? consultHint
                : "主模型在执行过程中评审动作；只给建议，不会阻止工具执行（需要执行模型）"}
              value={reviewLevel}
              options={REVIEW_OPTIONS}
              onChange={(next) => setReviewLevel(next as ReviewLevel)}
            />
          )}
          {mainNeedsExecutor && !executorReady && (
            <span className="config-warning" role="status">主模型是纯文本问答模型，必须选择执行模型</span>
          )}
        </div>
        {/* 行内配置区在窄屏收起；补一条只在窄屏显示的说明，避免 CLI 模式下
            用户以为「主模型评审」配置丢了。 */}
        {isAgentCliProviderKind(executorProvider?.kind) && (
          <span className="executor-warning-narrow muted" role="status">
            {executorProvider?.kind === "cli" ? "CLI" : "Cursor"} 执行模型自行规划动作，不提供主模型逐动作评审
          </span>
        )}
        <div className="composer-config-drawer">
          <ComposerConfig
            groups={[
              ...(agents.length > 0
                ? [{ label: "Agent", value: agentId, options: agentOptions, onChange: changeAgent }]
                : []),
              {
                label: "接口",
                value: providerId,
                options: providerOptions,
                disabled: providerOptions.length === 0,
                onChange: changeProvider,
              },
              {
                label: "模型",
                value: model,
                options: modelOptions,
                disabled: modelOptions.length === 0,
                onChange: changeModel,
              },
              {
                label: "执行接口",
                value: executorProviderId,
                options: executorProviderOptions,
                hint: mainNeedsExecutor && !executorReady ? "主模型是纯文本问答模型，必须选择执行模型" : undefined,
                onChange: changeExecutorProvider,
              },
              {
                label: "执行模型",
                value: executorModel,
                options: executorModelOptions,
                disabled: !executorProviderId,
                onChange: setExecutorModel,
              },
              ...(isAgentCliProviderKind(executorProvider?.kind) ? [] : [{
                label: "主模型评审",
                value: reviewLevel,
                options: REVIEW_OPTIONS,
                hint: prlConsult ? consultHint : undefined,
                onChange: (next: string) => setReviewLevel(next as ReviewLevel),
              }]),
              {
                label: "授权",
                value: project?.permission ?? "",
                options: PERMISSION_OPTIONS,
                disabled: !project?.permission,
                onChange: changePermission,
              },
            ]}
          />
        </div>
      </>
    );
  }, [agentPrefillNote, agents, agentId, executorModel, executorProviderId, executorReady, providerOptions, modelOptions, providerId, model, effort, mainNeedsExecutor, project, projectId, prompt, reportActionError, settings, reviewLevel, workflowMode]);

  /* 窄屏顶栏只留返回图标，其余入口收进「更多」，避免文字按钮把标题挤没。
     宽屏仍用原来的文字按钮，行为不变。 */
  const narrowMoreItems: MenuItem[] = [
    {
      id: "select",
      label: selectMode ? "取消选择" : "选择",
      disabled: sessions.length === 0 && !selectMode,
      onSelect: () => {
        if (selectMode) {
          setSelectMode(false);
          setSelectedIds(new Set());
        } else {
          setSelectMode(true);
        }
      },
    },
    {
      id: "clear-all",
      label: clearing ? bulkBusyLabel : wording.all,
      danger: true,
      disabled: clearing || sessions.length === 0,
      onSelect: () => void onClearAll(),
    },
    ...(archiveStatus?.enabled
      ? [
          {
            id: "archive",
            label: showArchive ? "收起归档" : `归档${archived.length > 0 ? ` (${archived.length})` : ""}`,
            separatorBefore: true,
            onSelect: () => {
              const next = !showArchive;
              setShowArchive(next);
              if (next) void refreshArchive();
            },
          },
          {
            id: "sweep",
            label: archiveStatus.writable === false
              ? "目录不可写"
              : sweeping || archiveStatus.sweeping
                ? "整理中"
                : "立即整理",
            disabled: sweeping || archiveStatus.writable === false,
            onSelect: () => void onSweepArchive(),
          },
          ...(!archiveStatus.writable
            ? [{ id: "archive-error", label: `归档目录不可写：${archiveStatus.dir}`, disabled: true, onSelect: () => {} }]
            : []),
          ...(archiveStatus.lastSweepError
            ? [{ id: "sweep-error", label: archiveStatus.lastSweepError, disabled: true, onSelect: () => {} }]
            : []),
        ]
      : []),
    {
      id: "batch-watch",
      label: showBatchWatch
        ? "收起监听整合"
        : `监听整合${batchWatchCount > 0 ? ` (${batchWatchCount})` : ""}`,
      separatorBefore: true,
      onSelect: () => setShowBatchWatch((value) => !value),
    },
    {
      id: "schedules",
      label: showSchedules ? "收起定时任务" : "定时任务",
      onSelect: () => setShowSchedules((value) => !value),
    },
    ...(project?.git
      ? [
          {
            id: "apply-diff",
            label: showApplyDiff ? "收起应用diff" : "应用diff",
            onSelect: () => setShowApplyDiff((value) => !value),
          },
        ]
      : []),
  ];

  /* 真实会话、「创建中」占位行和监听任务一起排序：置顶优先，其余按创建时间倒序。 */
  const allBoardEntries = useMemo<BoardEntry[]>(() => {
    const entries: BoardEntry[] = [
      ...sessions.map((session) => ({ kind: "session" as const, session })),
      ...monitorWatches.map((watch) => ({ kind: "watch" as const, watch })),
      ...pendingSessions.map((pending) => ({ kind: "pending" as const, pending })),
    ];
    return entries.sort(compareBoardEntries);
  }, [sessions, monitorWatches, pendingSessions]);
  /* 搜索只影响渲染：排序、选择集合和「全选/归档」仍按完整会话列表计算。 */
  const boardEntries = useMemo(
    () => filterBoardEntries(allBoardEntries, boardQuery),
    [allBoardEntries, boardQuery],
  );
  const trimmedBoardQuery = boardQuery.trim();
  /* 不匹配但必须保留的行数，用来在搜索提示里说明它们仍然可见。 */
  const alwaysVisibleCount = useMemo(
    () => (trimmedBoardQuery
      ? allBoardEntries.filter(
          (entry) => isBoardEntryAlwaysVisible(entry) && !boardEntryMatches(entry, trimmedBoardQuery),
        ).length
      : 0),
    [allBoardEntries, trimmedBoardQuery],
  );

  /* 从收件箱的批量/定时条目进入项目页时，返回键回到收件箱而不是首页。 */
  const fromInbox = new URLSearchParams(window.location.search).get("from") === "inbox";

  return (
    <section className="chat">
      <div className="chat-head">
        <button
          className="text-btn chat-back"
          title={fromInbox ? "返回收件箱" : "返回"}
          aria-label={fromInbox ? "返回收件箱" : "返回"}
          onClick={() => go(fromInbox ? "/inbox" : "/")}
        >
          <span className="wide-only" aria-hidden="true">{fromInbox ? "返回收件箱" : "返回"}</span>
          <span className="narrow-only" aria-hidden="true">←</span>
        </button>
        <div className="chat-title" tabIndex={-1}>
          <strong>{project?.name || projectId}</strong>
          {project && <span className="mono">{project.path}</span>}
        </div>
        <button
          className="text-btn"
          title="在主页打开项目上下文"
          onClick={() => go(`/?manage=1&context=${encodeURIComponent(projectId)}`)}
        >上下文</button>
        <button
          className="text-btn chat-select"
          disabled={sessions.length === 0 && !selectMode}
          aria-pressed={selectMode}
          onClick={() => {
            if (selectMode) {
              setSelectMode(false);
              setSelectedIds(new Set());
            } else {
              setSelectMode(true);
            }
          }}
        >
          {selectMode ? "取消选择" : "选择"}
        </button>
        <button
          className="text-btn danger chat-clear-all"
          disabled={clearing || sessions.length === 0}
          onClick={() => void onClearAll()}
        >
          {clearing ? bulkBusyLabel : wording.all}
        </button>
        {archiveStatus?.enabled && (
          <div className="archive-bar chat-archive-wide">
            <button
              className="text-btn"
              aria-expanded={showArchive}
              aria-controls="archive-panel"
              onClick={() => {
                const next = !showArchive;
                setShowArchive(next);
                if (next) void refreshArchive();
              }}
            >
              {showArchive ? "收起归档" : `归档${archived.length > 0 ? ` (${archived.length})` : ""}`}
            </button>
            {!archiveStatus.writable && <span className="error">归档目录不可写：{archiveStatus.dir}</span>}
            {archiveStatus.lastSweepError && <span className="error">{archiveStatus.lastSweepError}</span>}
            <button
              className="text-btn"
              disabled={sweeping || archiveStatus.writable === false}
              title={archiveStatus.writable === false ? "归档目录不可写" : undefined}
              onClick={() => void onSweepArchive()}
            >
              {archiveStatus.writable === false
                ? "目录不可写"
                : sweeping || archiveStatus.sweeping
                  ? "整理中"
                  : "立即整理"}
            </button>
          </div>
        )}
        <Menu
          className="chat-more"
          buttonClassName="text-btn menu-trigger"
          label="更多"
          ariaLabel="更多操作"
          align="right"
          items={narrowMoreItems}
        />
      </div>
      <ConnectionBanner status={connection} onRetry={reconnect} />
      {project && !project.git && !project.isolated && <p className="banner">这个目录不是 git 仓库，同时只能有一个进行中的对话。</p>}
      {settings && settings.providers.length === 0 && <p className="banner">还没有接口配置。先到设置里添加名称、地址、密钥和模型。</p>}
      {showArchive && archiveStatus?.enabled && (
        <div className="archive-panel" id="archive-panel">
          <div className="archive-panel-head">
            <span className="archive-path">
              {archiveStatus.instance ?? "main"} · 列表保留 {archiveStatus.retentionDays ?? 30} 天 · 到期归档到冷存储
              {pendingCleanupCount > 0 && (
                <span className="error"> · {pendingCleanupCount} 条待清理</span>
              )}
            </span>
            <div className="archive-search" role="search">
              <input
                type="search"
                value={archiveQuery}
                placeholder="搜索归档…"
                aria-label="搜索归档"
                onChange={(event) => setArchiveQuery(event.target.value)}
              />
              {archiveQuery !== "" && (
                <button className="text-btn" type="button" onClick={() => setArchiveQuery("")}>
                  清除
                </button>
              )}
            </div>
          </div>
          {archived.length === 0 && (
            <p className="empty">
              还没有归档的对话。手动归档的会话，以及会话列表里超过 {archiveStatus.retentionDays ?? 30} 天的会话，都会先完整归档到这里再从列表移除；归档不按天数清理，只有在这里永久删除才会消失。
            </p>
          )}
          {archived.length > 0 && visibleArchived.length === 0 && (
            <p className="empty">没有匹配「{archiveQuery.trim()}」的归档。</p>
          )}
          {visibleArchived.map((item) => {
            const restoring = archivedBusy?.id === item.id && archivedBusy.action === "restore";
            const deleting = archivedBusy?.id === item.id && archivedBusy.action === "delete";
            const cleaning = archivedBusy?.id === item.id && archivedBusy.action === "cleanup";
            const rowBusy = Boolean(archivedBusy) || sweeping || Boolean(archiveStatus?.sweeping);
            /* 冷备已完成、本机副本还在：恢复会被服务端拒绝，只能重试清理。 */
            const pendingCleanup = isPendingCleanup(item);
            return (
              <div className={pendingCleanup ? "archive-row pending-cleanup" : "archive-row"} key={item.id}>
                <div className="archive-text">
                  <strong className="convo-title" title={item.title}>{item.title}</strong>
                  <span className="convo-sub">{item.summary}</span>
                  <span className="archive-meta">
                    {pendingCleanup && <span className="error">待清理 · 本机副本仍在 · </span>}
                    更新 {formatArchiveTime(item.updatedAt)} · 归档 {formatArchiveTime(item.archivedAt)} · {item.messageCount} 条
                  </span>
                </div>
                {pendingCleanup ? (
                  <button
                    className="text-btn"
                    disabled={rowBusy}
                    title="重新删除本机副本；归档已完成，不会重复写入"
                    aria-label={`重试清理「${item.title}」`}
                    onClick={() => void onCleanupArchived(item)}
                  >
                    {cleaning ? "清理中" : "重试清理"}
                  </button>
                ) : (
                  <>
                    <button
                      className="text-btn"
                      disabled={rowBusy}
                      aria-label={`恢复归档「${item.title}」`}
                      onClick={() => void onRestoreArchived(item)}
                    >
                      {restoring ? "恢复中" : "恢复"}
                    </button>
                    <button
                      className="text-btn danger"
                      disabled={rowBusy}
                      aria-label={`永久删除归档「${item.title}」`}
                      onClick={() => void onDeleteArchived(item)}
                    >
                      {deleting ? "删除中" : "删除"}
                    </button>
                  </>
                )}
              </div>
            );
          })}
        </div>
      )}
      <div className="archive-bar schedules-bar-wide">
        <button
          className="text-btn panel-toggle"
          aria-expanded={showBatchWatch}
          data-tooltip="脚本监听多个会话，全部完成后用指定模型审核合入"
          onClick={() => setShowBatchWatch((value) => !value)}
        >
          {showBatchWatch
            ? "收起监听整合"
            : `监听整合${batchWatchCount > 0 ? ` (${batchWatchCount})` : ""}`}
        </button>
        <button
          className="text-btn panel-toggle"
          aria-expanded={showSchedules}
          data-tooltip="按固定间隔自动新建对话"
          onClick={() => setShowSchedules((value) => !value)}
        >
          {showSchedules ? "收起定时任务" : "定时任务"}
        </button>
        {project?.git && (
          <button
            className="text-btn panel-toggle"
            aria-expanded={showApplyDiff}
            data-tooltip="创建新会话和 worktree，把粘贴的 diff 应用到工作区"
            onClick={() => setShowApplyDiff((value) => !value)}
          >
            {showApplyDiff ? "收起应用diff" : "应用diff"}
          </button>
        )}
      </div>
      {showBatchWatch && (
        <BatchWatchPanel
          projectId={projectId}
          sessions={sessions}
          dirtyBranches={dirtyBranches}
          providers={settings?.providers?.filter((item) => !isTextOnlyProviderKind(item.kind)) ?? []}
          defaultProviderId={providerId}
          defaultModel={model}
          defaultEffort={effort}
          watches={batchWatches}
          loadError={batchWatchError}
          onRefresh={refreshWatches}
          initialSessionIds={batchWatchSeed}
          onInitialConsumed={clearBatchWatchSeed}
          onCreated={onWatchCreated}
          go={go}
        />
      )}
      {showSchedules && <SchedulesPanel projectId={projectId} go={go} />}
      {showApplyDiff && project?.git && (
        <ApplyDiffPanel
          projectId={projectId}
          providers={settings?.providers?.filter((item) => !isTextOnlyProviderKind(item.kind)) ?? []}
          defaultProviderId={providerId}
          defaultModel={model}
          defaultEffort={effort}
          go={go}
          onCreated={onApplyDiffCreated}
        />
      )}
      {bulkTaskForProject && (
        <BulkArchiveProgress
          task={bulkTaskForProject}
          onCancel={() => void bulkArchive.cancel()}
          onDismiss={() => void bulkArchive.dismiss()}
          onOpenArchive={() => {
            setShowArchive(true);
            void refreshArchive();
          }}
        />
      )}
      {selectMode && (
        <div className="archive-bar select-bar">
          <span className="archive-path">已选 {selectedIds.size} 个</span>
          <button
            className="text-btn"
            disabled={clearing || sessions.length === 0 || selectedIds.size === sessions.length}
            onClick={() => setSelectedIds(new Set(sessions.map((item) => item.id)))}
          >
            全选
          </button>
          <button
            className="text-btn"
            disabled={clearing || selectedIds.size === 0}
            onClick={() => setSelectedIds(new Set())}
          >
            清除
          </button>
          <button
            className="text-btn"
            disabled={clearing || selectedIds.size === 0}
            onClick={() => {
              setBatchWatchSeed([...selectedIds]);
              setShowBatchWatch(true);
              setSelectMode(false);
              setSelectedIds(new Set());
            }}
          >
            监听整合 ({selectedIds.size})
          </button>
          <button
            className="text-btn danger"
            disabled={clearing || selectedIds.size === 0}
            onClick={() => void onArchiveSelected()}
          >
            {clearing ? bulkBusyLabel : `${wording.verb} (${selectedIds.size})`}
          </button>
        </div>
      )}
      {/* 没有会话时也保留这一行，只显示右侧的主分支状态：空项目同样能看出
          主检出当前在哪个分支、有哪些未提交改动。 */}
      {(allBoardEntries.length > 0 || headStatus !== null) && (
        <div
          className="archive-bar board-search-bar"
          role={allBoardEntries.length > 0 ? "search" : undefined}
        >
          {allBoardEntries.length > 0 && (
            <>
              <div className="archive-search">
                <input
                  type="search"
                  value={boardQuery}
                  placeholder="搜索标题、摘要或分支"
                  aria-label="搜索对话"
                  onChange={(event) => setBoardQuery(event.target.value)}
                />
                {boardQuery !== "" && (
                  <button className="text-btn" type="button" onClick={() => setBoardQuery("")}>
                    清除
                  </button>
                )}
              </div>
              {trimmedBoardQuery && (
                <span className="archive-path">
                  匹配 {boardEntries.length - alwaysVisibleCount} 个
                  {alwaysVisibleCount > 0 && ` · ${alwaysVisibleCount} 个进行中/监听中始终显示`}
                </span>
              )}
            </>
          )}
          {headStatus && (
            <span
              className="board-git"
              role="img"
              title={gitHeadTitle(headStatus)}
              aria-label={gitHeadTitle(headStatus)}
            >
              <span className="board-git-branch">{headStatus.branch}</span>
              {headStatus.dirty > 0 && (headChanges?.length ? (
                <span className="board-git-changes" aria-hidden="true">
                  {headChanges.map((segment) => (
                    <span key={segment.key} className={`board-git-${segment.key}`}>
                      {segment.text}
                    </span>
                  ))}
                </span>
              ) : (
                // 旧服务端只给改动总数；保留原来的 * 标记。
                <span className="board-git-dirty" aria-hidden="true">*</span>
              ))}
              {headStatus.ahead !== null && headStatus.ahead > 0 && (
                <span className="board-git-ahead" aria-hidden="true">↑{headStatus.ahead}</span>
              )}
              {headStatus.behind !== null && headStatus.behind > 0 && (
                <span className="board-git-behind" aria-hidden="true">↓{headStatus.behind}</span>
              )}
            </span>
          )}
        </div>
      )}
      <div className="thread">
        {!listReady && boardEntries.length === 0 && <InlineLoading label="正在加载对话" />}
        {listReady && !listLoaded && boardEntries.length === 0 && (
          <p className="empty">对话列表暂时没有加载出来。</p>
        )}
        {listLoaded && boardEntries.length === 0 && (
          trimmedBoardQuery
            ? <p className="empty">没有匹配「{trimmedBoardQuery}」的对话。</p>
            : <p className="empty">还没有对话。在下面写下要做的事。</p>
        )}
        {boardEntries.map((entry) => {
          if (entry.kind === "pending") {
            return <PendingSessionRow key={entry.pending.id} pending={entry.pending} />;
          }
          if (entry.kind === "watch") {
            return (
              <WatchBoardRow
                key={`watch-${entry.watch.id}`}
                projectId={projectId}
                watch={entry.watch}
                sessions={sessions}
                providers={settings?.providers?.filter((item) => !isTextOnlyProviderKind(item.kind)) ?? []}
                onChanged={refreshWatches}
                onOpenPanel={() => setShowBatchWatch(true)}
                go={go}
              />
            );
          }
          return (
            <div className="board-session" key={entry.session.id}>
              <BoardSessionRow
                session={entry.session}
                open={swipeOpenId === entry.session.id}
                busy={deletingIds.has(entry.session.id)}
                continuing={continuingIds.has(entry.session.id)}
                selectMode={selectMode}
                selected={selectedIds.has(entry.session.id)}
                lamp={entry.session.branch ? branchLampState({
                  merged: mergeBase ? mergedBranches.has(entry.session.branch) : undefined,
                  untouched: untouchedBranches.has(entry.session.branch),
                  dirty: dirtyBranches.has(entry.session.branch),
                  active: isActivePhase(entry.session.phase),
                  runStartedAt: entry.session.runStartedAt,
                  tipAt: mergeStatus?.tipTimes?.[entry.session.branch],
                }) : undefined}
                mergeBase={mergeBase}
                usage={sessionUsage.get(entry.session.id)}
                onToggleOpen={onToggleSwipe}
                onDelete={onDeleteSession}
                onContinue={onContinueSession}
                onToggleSelect={onToggleSelect}
                archiveEnabled={archiveEnabled}
                go={go}
              />
              {entry.session.pending && !selectMode && (
                <Approval
                  pending={entry.session.pending}
                  variant="inline"
                  busy={answeringIds.has(entry.session.id)}
                  onAnswer={(behavior, answers, remember, approvedFull) => {
                    void onAnswerSession(entry.session, behavior, answers, remember, approvedFull);
                  }}
                />
              )}
            </div>
          );
        })}
      </div>
      {error && (
        <Notice
          tone="error"
          className="dock-notice"
          onDismiss={() => {
            setError("");
            setErrorRetry(false);
          }}
          action={errorRetry ? {
            label: "重新加载",
            onClick: () => {
              setError("");
              setErrorRetry(false);
              setListReady(false);
              loadProject();
              /* 设置已成功加载时不要重拉：会把用户选好的接口/模型/强度重置。 */
              if (!settings) loadSettings();
              void refreshSessions();
              void refreshArchive();
            },
          } : undefined}
        >
          {error}
        </Notice>
      )}
      {archiveNotice && (
        <Notice
          tone="success"
          className="dock-notice"
          onDismiss={() => setArchiveNotice("")}
          action={archiveStatus?.enabled ? {
            label: "查看归档",
            onClick: () => {
              setShowArchive(true);
              void refreshArchive();
            },
          } : undefined}
        >
          {archiveNotice}
        </Notice>
      )}
      {watchNotice && (
        <Notice
          tone="success"
          className="dock-notice"
          onDismiss={() => setWatchNotice("")}
          action={{
            label: "查看监听整合",
            onClick: () => {
              setWatchNotice("");
              setShowBatchWatch(true);
            },
          }}
        >
          {watchNotice}
        </Notice>
      )}
      {draft.restored && (
        <Notice tone="info" className="draft-notice" onDismiss={draft.dismissRestored}>
          已恢复上次未发送的草稿
        </Notice>
      )}
      {mainNeedsExecutor && !executorReady && (
        <div className="executor-warning-narrow">
          <Notice tone="warn">主模型是纯文本问答模型，必须选择执行模型</Notice>
        </div>
      )}
      <Composer
        onSubmit={onCreate}
        value={prompt}
        setValue={setPrompt}
        placeholder="要做的事，可粘贴图片/文件"
        canSend={canSend}
        sendLabel={busy ? "正在创建" : "开始对话"}
        textareaRef={inputRef}
        attachments={attachments}
        chips={boardChips}
        /* 多模型对比入口放在语音按键左侧，不再单独占一行把输入框顶高。 */
        extraActions={(
          <MultiModelRun
            projectId={projectId}
            providers={settings?.providers?.filter((item) => !isTextOnlyProviderKind(item.kind)) ?? []}
            defaults={{ providerId, model, effort }}
            disabled={
              busy
              || attachments.busy
              || (!prompt.trim() && attachments.images.length === 0 && attachments.texts.length === 0)
            }
            createOne={createRunOne}
            onError={reportActionError}
            onDone={() => {
              draft.clearDraft();
              attachments.clear();
            }}
            onOpen={(id) => go(`/sessions/${id}`)}
          />
        )}
        voiceDisabled={busy}
        attachDisabled={busy || attachments.busy}
        onError={reportActionError}
      />
    </section>
  );
}

function DetailPage({ sessionId, go, brand, terminal }: {
  sessionId: string;
  go: (to: string) => void;
  brand: string;
  /** 服务端是否开启命令行；关闭时工作目录不可点击。 */
  terminal: boolean;
}) {
  const dialogs = useDialogs();
  const [session, setSession] = useState<Session | null>(null);
  /* 对话展开程度：详细（逐行平铺）/ 简要（活动组折叠，进行中展开）/ 精简（默认，始终折叠）。 */
  const [density, setDensity] = useDensity();
  /* 继续对话时选择的工作流；保持粘性，不因发送而重置。 */
  const [workflowMode, setWorkflowMode] = useState<WorkflowSkill | "">("");
  const [diff, setDiff] = useState("");
  const [patch, setPatch] = useState("");
  const [diffLoaded, setDiffLoaded] = useState(false);
  const [diffLoading, setDiffLoading] = useState(false);
  /* Diff 栏的落地状态胶囊（提交 / 合入 / 推送 / 部署）；读不到时保留上一次。 */
  const [landing, setLanding] = useState<SessionLandingStatus | null>(null);
  const [error, setError] = useState("");
  const [settings, setSettings] = useState<Settings | null>(null);
  const [permission, setPermission] = useState<PermissionLevel | "">("");
  /* 标题下的副标题显示项目名，和总览的会话列表一致；分支/目录只放在提示里。 */
  const [projectName, setProjectName] = useState("");
  const [showGit, setShowGit] = useState(false);
  const [sending, setSending] = useState(false);
  const [answering, setAnswering] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [showJump, setShowJump] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [deleting, setDeleting] = useState(false);
  /* 服务端是否开启冷归档：未开启时确认框和菜单按永久删除措辞。 */
  const [archiveEnabled, setArchiveEnabled] = useState(false);
  const wording = useMemo(() => archiveWording(archiveEnabled), [archiveEnabled]);
  useEffect(() => {
    let cancelled = false;
    getArchiveStatus()
      .then((status) => {
        if (!cancelled) setArchiveEnabled(status.archive.enabled === true);
      })
      .catch(() => {
        // 读不到状态时按未开启处理，避免把删除承诺成可恢复的归档。
      });
    return () => {
      cancelled = true;
    };
  }, []);
  /* 回滚/编辑重发/分叉共用一份 busy，避免同时触发多个记录变更。 */
  const [messageBusy, setMessageBusy] = useState(false);
  const [messageNotice, setMessageNotice] = useState("");
  /* 用户手动关掉失败提示后，同一轮失败不再重复出现；下一轮结束再恢复。 */
  const [failureDismissed, setFailureDismissed] = useState(false);
  /* 复制标题的短暂反馈；卸载时清掉定时器。 */
  const [titleCopied, setTitleCopied] = useState<"" | "copied" | "failed">("");
  const titleCopyTimer = useRef(0);
  useEffect(() => () => window.clearTimeout(titleCopyTimer.current), []);
  const attachments = useAttachments();
  const draft = useDraftPersistence(sessionDraftKey(sessionId), attachments.texts, attachments.restoreTexts);
  const prompt = draft.prompt;
  const setPrompt = draft.setPrompt;
  /* HTTP 快照（GET/POST 的 summary(id,true)）带完整 messages，但没有
     historyStart；统一按最近一页窗口化，避免下一帧增量把历史起点重置成 0、
     把整段历史重新挂回页面。SSE 帧仍走 mergeSessionFrame。 */
  const applySnapshot = useCallback((next: Session) => setSession(windowSessionSnapshot(next)), []);
  const handleSessionChange = applySnapshot;
  const actions = useSessionActions(session, handleSessionChange, setError, setWorkflowMode);
  /* 讨论会话重新打开时，发送区默认继续留在对应模式（discuss 或 dis-prl），
     用户接着发消息就能用同一批参与模型再讨论一轮。 */
  const discussionSkill = session?.discussion
    ? (session.workflow?.skill === "dis-prl" ? "dis-prl" : "discuss")
    : undefined;
  useEffect(() => {
    if (discussionSkill) setWorkflowMode(discussionSkill);
  }, [sessionId, discussionSkill]);
  /* prl-role 会话重新打开时，发送区默认留在 prl-role 模式；
     以当前工作流为准，跑完后再切到 discuss/普通模式不会被拉回。 */
  const roleSkill: WorkflowSkill | undefined = session?.workflow?.skill === "prl-role" ? "prl-role" : undefined;
  useEffect(() => {
    if (roleSkill) setWorkflowMode(roleSkill);
  }, [sessionId, roleSkill]);
  const threadRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const titleRef = useRef<HTMLDivElement>(null);
  const titleFocused = useRef(false);
  const stickToBottom = useRef(true);
  /* 输入框获得焦点那一刻的消息区位置。键盘弹出会同时改变可见视口并触发布局
     重排，只有原本就贴着底部才继续跟随；否则按这里的位置钉住，避免 iPhone
     为了露出输入框滚动页面时把正在读的内容顶走。 */
  const composerFocus = useRef<{ scrollTop: number; atBottom: boolean } | null>(null);
  const composerBlurTimer = useRef(0);
  /* 统一在途 guard：Composer 发送、「继续上次」和三种消息操作共用。
     同步置位，React 重新渲染前也能挡住第二次点击。 */
  const operationBusyRef = useRef(false);
  /* 在途发送的本地乐观消息：POST/SSE 只要没确认这条，就把它保留在记录末尾。 */
  const optimisticRef = useRef<OptimisticSend | null>(null);
  const answeringRef = useRef(false);
  const stoppingRef = useRef(false);
  /* Only the newest reload may write state; a GET that resolves after a more
     recent one (or after switching sessions) is dropped. */
  const reloadSeq = useRef(0);
  const permissionSeq = useRef(0);
  /* 挂载 effect 与首次 SSE open 可能同时触发 reload；共享在途请求避免重复 GET。 */
  const reloadInFlight = useRef<Promise<Session | null> | null>(null);
  /* 本页是否已经拿到过数据（GET 成功或收到任一 SSE 帧）。open 用它与在途
     状态判断首次加载是否已被覆盖，不依赖墙钟，慢网络下也不会重复 GET。 */
  const initialLoadDone = useRef(false);
  /* 首帧迟迟不到时的兜底 GET 计时器；收到帧或卸载时清掉。 */
  const fallbackTimer = useRef(0);
  const reloadAbort = useRef<AbortController | null>(null);
  const diffAbort = useRef<AbortController | null>(null);
  const landingAbort = useRef<AbortController | null>(null);
  /* Diff 行/Git 面板当前是否展开；展开时终态变化要按新 key 重拉 diff。 */
  const diffOpenRef = useRef(false);
  const showGitRef = useRef(false);
  /* 供稳定回调读取最新会话（diff 懒加载时拿当前 id/updatedAt）。 */
  const sessionRef = useRef<Session | null>(null);
  sessionRef.current = session;
  showGitRef.current = showGit;
  const showJumpRef = useRef(false);
  const historyLoadingRef = useRef(false);
  const historyAbort = useRef<AbortController | null>(null);
  const scrollFrame = useRef(0);

  /* 会话就在当前窗口里，本轮结束（完成/失败/停止）时用户已经看到了，
     不再把收件箱条目改成未读。只认非终态 → 终态的转换：直接打开一个
     早已结束的会话不改变它的未读状态。 */
  const inboxPhase = useRef<Phase | undefined>(undefined);
  useEffect(() => {
    const next = session?.phase;
    if (!next) return;
    const previous = inboxPhase.current;
    inboxPhase.current = next;
    if (shouldAutoReadInbox(previous, next)) void autoReadSessionInbox(sessionId);
  }, [sessionId, session?.phase]);

  function reload(): Promise<Session | null> {
    if (reloadInFlight.current) return reloadInFlight.current;
    const controller = new AbortController();
    reloadAbort.current = controller;
    const promise = (async () => {
      const seq = ++reloadSeq.current;
      try {
        const data = await getSession(sessionId, controller.signal);
        if (controller.signal.aborted || seq !== reloadSeq.current) return null;
        initialLoadDone.current = true;
        clearFallbackTimer();
        // 完整 GET 可能比在途发送旧：仍在发送中的消息要继续显示。
        setSession(reconcileOptimistic(windowSessionSnapshot(data.session), optimisticRef.current));
        return data.session;
      } catch (reason) {
        // 被更新的 GET/SSE 取代或页面卸载时，错误也不应写到当前页面。
        if (controller.signal.aborted) return null;
        if (seq === reloadSeq.current) setError(reason instanceof Error ? reason.message : "加载失败");
        return null;
      }
    })().finally(() => {
      // 只有在途请求仍是这一次时才清理；StrictMode 重挂载时新请求可能已经接替。
      if (reloadAbort.current === controller) {
        reloadAbort.current = null;
        reloadInFlight.current = null;
      }
    });
    reloadInFlight.current = promise;
    return promise;
  }

  /* 丢弃在途的完整历史 GET：SSE 帧比它新，或页面已经卸载。 */
  function cancelReload() {
    const controller = reloadAbort.current;
    if (!controller) return;
    controller.abort();
    reloadAbort.current = null;
    reloadInFlight.current = null;
  }

  function clearFallbackTimer() {
    if (!fallbackTimer.current) return;
    window.clearTimeout(fallbackTimer.current);
    fallbackTimer.current = 0;
  }

  /* 展开/收起“回到底部”只在值变化时写 state，避免滚动事件每帧都触发渲染。 */
  const updateShowJump = useCallback((next: boolean) => {
    if (showJumpRef.current === next) return;
    showJumpRef.current = next;
    setShowJump(next);
  }, []);

  /* 一帧最多读/写一次 scrollTop；连续 token 的布局请求合并到同一个 rAF。 */
  const scrollToBottom = useCallback(() => {
    if (scrollFrame.current) return;
    scrollFrame.current = requestAnimationFrame(() => {
      scrollFrame.current = 0;
      const node = threadRef.current;
      if (node && stickToBottom.current) node.scrollTop = node.scrollHeight;
    });
  }, []);

  useEffect(() => () => {
    if (scrollFrame.current) cancelAnimationFrame(scrollFrame.current);
  }, []);

  useEffect(() => {
    stickToBottom.current = true;
    updateShowJump(false);
    initialLoadDone.current = false;
    /* 正常路径由 SSE 首帧（全量快照）提供历史，避免挂载 GET 与首帧各传一遍。
       只有连接迟迟没有任何帧时才用完整 GET 兜底。StrictMode 重挂载会清掉旧 timer。 */
    fallbackTimer.current = window.setTimeout(() => {
      fallbackTimer.current = 0;
      if (!initialLoadDone.current && !reloadInFlight.current) void reload();
    }, SSE_FALLBACK_MS);
    return () => {
      clearFallbackTimer();
      cancelReload();
      diffAbort.current?.abort();
      historyAbort.current?.abort();
      historyAbort.current = null;
    };
    // reload/updateShowJump 只依赖 ref 与 setState，切换会话时重新订阅即可。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  /* App's route effect cannot focus the heading while the session is still
     loading, so focus it on the first render that actually has one.
     有审批请求时把焦点留给 Approval 的标题，避免父组件 effect 后跑把它抢走。 */
  useEffect(() => {
    if (!session || titleFocused.current) return;
    titleFocused.current = true;
    if (session.pending) return;
    titleRef.current?.focus();
  }, [session]);

  /* Follow the session title as the conversation is renamed or updated. */
  useEffect(() => {
    if (session) setBaseTitle(`${session.title || "对话"} · ${brand}`, 1);
  }, [session?.title, brand]);

  /* Fetch the project's permission and display name from whichever load first
     supplies the session. A manual save invalidates an in-flight fetch. */
  useEffect(() => {
    const projectId = session?.projectId;
    if (!projectId) return;
    const seq = ++permissionSeq.current;
    setPermission("");
    setProjectName("");
    getProjects()
      .then((data) => {
        if (seq !== permissionSeq.current) return;
        const project = data.projects.find((item) => item.id === projectId);
        setPermission(project?.permission ?? "");
        setProjectName(project?.name ?? "");
      })
      .catch((reason: Error) => {
        if (seq === permissionSeq.current) setError(reason.message);
      });
  }, [session?.projectId]);

  useEffect(() => {
    let cancelled = false;
    function reloadSettings() {
      getSettings()
        .then((data) => {
          if (!cancelled) setSettings(data);
        })
        .catch(() => {
          // 设置只用于切换接口/模型；加载失败不阻断对话。
        });
    }
    reloadSettings();
    /* 设置页保存（含默认 prl-role 团队）后回到会话页时刷新，不必重新挂载页面。 */
    window.addEventListener(SETTINGS_SAVED_EVENT, reloadSettings);
    return () => {
      cancelled = true;
      window.removeEventListener(SETTINGS_SAVED_EVENT, reloadSettings);
    };
  }, []);

  // 只订阅当前会话的事件；服务端只推这个会话的帧，其他会话的流量不会进来。
  const { status: connection, reconnect } = useEventStream({
    url: `/api/events?session=${encodeURIComponent(sessionId)}`,
    /* 首次加载由 SSE 首帧负责，挂载时另有定时器兜底；open 不抢先发完整 GET。
       只有定时器已经触发过（或重连仍无数据）时才补一次，避免正常路径传两遍。 */
    onOpen: () => {
      if (initialLoadDone.current || reloadInFlight.current || fallbackTimer.current) return;
      void reload();
    },
    handlers: {
      session: (event) => {
        // 和列表连接一样：畸形帧跳过，避免 handler 抛错后这一条会话停止更新。
        const frame = parseSessionEvent(event.data);
        if (!frame) return;
        if (frame.id !== sessionId) return;
        if (frame.removed) {
          go("/");
          return;
        }
        // reset 帧会重建本地历史起点；在途的“加载更早”页面可能已错位，直接取消。
        if (frame.reset) {
          historyAbort.current?.abort();
          historyAbort.current = null;
        }
        // SSE 帧（首帧即全量快照）总是比在途 GET 新：作废并在必要时中止它，
        // 避免打开详情时把完整历史传输两遍。
        reloadSeq.current += 1;
        cancelReload();
        clearFallbackTimer();
        initialLoadDone.current = true;
        setSession((previous) => {
          const merged = mergeSessionFrame(previous, frame);
          // 帧可能比在途 POST 旧：服务端还没确认的乐观消息要留在末尾，
          // 否则刚发出的内容会被一帧旧快照冲掉再出现。
          return merged ? reconcileOptimistic(merged, optimisticRef.current) : merged;
        });
      },
    },
  });

  useEffect(() => {
    function onVisibility() {
      if (document.visibilityState === "visible") void reload();
    }
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [sessionId]);

  const tail = session?.messages?.at(-1);
  useEffect(() => {
    scrollToBottom();
  }, [session?.updatedAt, session?.messages?.length, tail?.text, session?.phase, session?.subagents.length, session?.pending?.requestId, scrollToBottom]);

  /* 只有用户滚动才允许关闭自动跟随。键盘开着时用户主动滚动，要同步更新锚点，
     否则下一次视口变化会把位置拽回点击输入框之前的旧位置。 */
  const onThreadScroll = useCallback(() => {
    const node = threadRef.current;
    if (!node) return;
    const focus = composerFocus.current;
    if (focus) {
      focus.scrollTop = node.scrollTop;
      focus.atBottom = atExactBottom(node);
    }
    const near = nearBottom(node);
    stickToBottom.current = near;
    updateShowJump(!near);
  }, [updateShowJump]);

  /* 视口、字号、审批面板等尺寸变化只刷新按钮；若原本在跟随，继续保持贴底。
     键盘引起的视口变化按输入框获得焦点时的位置决定：原来真贴底才跟着输入框
     上移，否则钉住原来的滚动位置，正在读的消息不会跟着键盘跑。
     贴底写入和 token 滚动共用同一个 rAF，避免每帧多次强制布局。 */
  function followResize() {
    const node = threadRef.current;
    if (!node) return;
    const focus = composerFocus.current;
    if (focus) {
      if (focus.atBottom) {
        stickToBottom.current = true;
        scrollToBottom();
        updateShowJump(false);
        return;
      }
      if (node.scrollTop !== focus.scrollTop) node.scrollTop = focus.scrollTop;
      updateShowJump(!nearBottom(node));
      return;
    }
    if (stickToBottom.current) {
      scrollToBottom();
      updateShowJump(false);
      return;
    }
    updateShowJump(!nearBottom(node));
  }

  useEffect(() => onVisibleViewportChange(followResize), []);

  /* 键盘弹出/收起会让可见视口连续变化，iPhone 还会另外滚动页面来露出输入框。
     输入框获得焦点时记下当时的滚动位置；收起键盘的 resize 紧跟失焦到达，
     所以延迟清掉锚点，让那次 resize 也按同一个位置处理。输入框内部换焦点
     会在 400ms 内重新触发 focusin 并取消清理。 */
  useEffect(() => {
    function onFocusIn(event: FocusEvent) {
      const target = event.target;
      if (!(target instanceof Element) || !target.closest(".composer")) return;
      /* 已经记过位置（输入框内部换焦点）时不重新锚定，保住最初的位置。 */
      if (composerFocus.current) {
        window.clearTimeout(composerBlurTimer.current);
        composerBlurTimer.current = 0;
        return;
      }
      const node = threadRef.current;
      if (!node) return;
      composerFocus.current = { scrollTop: node.scrollTop, atBottom: atExactBottom(node) };
    }
    function onFocusOut(event: FocusEvent) {
      const target = event.target;
      if (!(target instanceof Element) || !target.closest(".composer")) return;
      window.clearTimeout(composerBlurTimer.current);
      composerBlurTimer.current = window.setTimeout(() => {
        composerBlurTimer.current = 0;
        composerFocus.current = null;
      }, 400);
    }
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("focusout", onFocusOut);
    return () => {
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("focusout", onFocusOut);
      window.clearTimeout(composerBlurTimer.current);
    };
  }, []);

  useEffect(() => {
    const node = threadRef.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => followResize());
    observer.observe(node);
    return () => observer.disconnect();
  }, [session?.id]);

  /* 落地状态和 diff 分开拉取：胶囊要一直显示，不能等用户展开 Diff 才加载。
     合入、推送、部署可能由其它会话或外部脚本完成，所以页面可见时按 20 秒轮询；
     切会话立即清空旧值，避免先闪一帧上一个会话的胶囊。 */
  const landingSeq = useRef(0);
  const loadLanding = useCallback((id: string) => {
    landingAbort.current?.abort();
    const controller = new AbortController();
    landingAbort.current = controller;
    const seq = ++landingSeq.current;
    void getSessionLanding(id, controller.signal)
      .then((next) => {
        if (controller.signal.aborted || seq !== landingSeq.current) return;
        setLanding(next);
      })
      .catch(() => {
        // 读不到状态不影响对话；保留上一次结果，下一轮轮询再试。
      });
  }, []);
  /* Git 面板提交/推送后立刻刷新胶囊；稳定引用，避免 memo 的 GitPanel 跟着
     流式输出重渲染。 */
  const onGitChanged = useCallback(() => loadLanding(sessionId), [loadLanding, sessionId]);
  useEffect(() => {
    setLanding(null);
    const tick = () => {
      if (document.visibilityState === "visible") loadLanding(sessionId);
    };
    tick();
    const timer = window.setInterval(tick, 20_000);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
      landingAbort.current?.abort();
    };
  }, [sessionId, loadLanding]);

  /* diff 只在用户展开 Diff 行/Git 面板时按需加载，并按 id + updatedAt 缓存：
     进入会话和每轮完成都不再无条件拉取整个 patch。 */
  const diffSeq = useRef(0);
  const diffLoadedKey = useRef("");
  const diffLoadingKey = useRef("");

  const loadDiff = useCallback((id: string, updatedAt: string) => {
    const key = `${id}:${updatedAt}`;
    if (diffLoadedKey.current === key || diffLoadingKey.current === key) return;
    diffAbort.current?.abort();
    const controller = new AbortController();
    diffAbort.current = controller;
    diffLoadingKey.current = key;
    const seq = ++diffSeq.current;
    setDiffLoading(true);
    void (async () => {
      try {
        const data = await getDiff(id, controller.signal);
        if (controller.signal.aborted || seq !== diffSeq.current) return;
        diffLoadedKey.current = key;
        setDiff(data.stat);
        setPatch(data.patch);
        setDiffLoaded(true);
      } catch (reason) {
        if (controller.signal.aborted || seq !== diffSeq.current) return;
        // 失败的 key 也记下来，避免每次展开都重复请求同一个错误。
        diffLoadedKey.current = key;
        setDiff(reason instanceof Error ? reason.message : "无法读取 diff");
        setPatch("");
        setDiffLoaded(true);
      } finally {
        if (!controller.signal.aborted && seq === diffSeq.current) {
          diffLoadingKey.current = "";
          setDiffLoading(false);
        }
      }
    })();
  }, []);

  /* 稳定回调：ToolRow 是 memo 的，避免每个流式 token 都换一个 onOpen。 */
  const onDiffOpen = useCallback(() => {
    const current = sessionRef.current;
    if (current) loadDiff(current.id, current.updatedAt);
  }, [loadDiff]);

  const onDiffToggle = useCallback((open: boolean) => {
    diffOpenRef.current = open;
    if (open) onDiffOpen();
  }, [onDiffOpen]);

  /* 首帧只带最近一页；点“显示更早”时按 historyStart 向前拉一页并 prepend。 */
  const loadEarlier = useCallback(async () => {
    const current = sessionRef.current;
    if (!current || historyLoadingRef.current) return;
    const before = current.historyStart ?? 0;
    if (before <= 0) {
      // 起点已是 0 但仍有隐藏历史（计数与本地不一致）：退回一次完整 GET，
      // 避免“显示更早”按钮点了没有反应。
      if ((current.messageCount ?? 0) > (current.messages?.length ?? 0)) void reload();
      return;
    }
    historyLoadingRef.current = true;
    setHistoryLoading(true);
    const controller = new AbortController();
    historyAbort.current = controller;
    try {
      const page = await getSessionMessages(current.id, before, HISTORY_PAGE, controller.signal);
      setSession((previous) => {
        if (!previous || previous.id !== current.id) return previous;
        // 加载期间若收到 reset 帧（历史起点被重置），这一页可能已错位，丢弃。
        if ((previous.historyStart ?? 0) !== before) return previous;
        return prependHistoryPage(previous, page);
      });
    } catch (reason) {
      // 切换会话/卸载时的主动取消不显示为错误。
      if (!controller.signal.aborted) {
        setError(reason instanceof Error ? reason.message : "加载更早的消息失败");
      }
    } finally {
      if (historyAbort.current === controller) historyAbort.current = null;
      historyLoadingRef.current = false;
      setHistoryLoading(false);
    }
  }, []);

  /* 稳定引用：Thread 可能被 memo，每次渲染新建箭头函数会让优化失效。 */
  const onLoadEarlier = useCallback(() => {
    void loadEarlier();
  }, [loadEarlier]);

  /* 每轮结束（completed/failed/stopped）后让旧 patch 失效；Diff/Git 若仍展开，
     按新的 id+updatedAt 自动重拉，加载期间由 Thread 显示“读取中…”并隐藏旧 patch。
     运行中 updatedAt 会随 token 变化，这里只在终态触发，避免变回逐 token 加载。 */
  useEffect(() => {
    const current = sessionRef.current;
    if (!current) return;
    if (current.phase !== "completed" && current.phase !== "failed" && current.phase !== "stopped") return;
    diffLoadedKey.current = "";
    setDiffLoaded(false);
    if (diffOpenRef.current || showGitRef.current) loadDiff(current.id, current.updatedAt);
    // 一轮结束后 agent 可能刚提交/合入/推送/部署过，立即刷新胶囊。
    loadLanding(current.id);
  }, [session?.updatedAt, session?.phase, loadDiff, loadLanding]);

  function toggleGit() {
    const next = !showGit;
    setShowGit(next);
    if (next) onDiffOpen();
  }

  /* Composer 是 memo 组件：流式输出期间这些回调必须保持引用稳定。
     interject 为 true 表示插话（Ctrl+Enter / 长按发送），否则排队。 */
  const onSend = useCallback(async (event: FormEvent, interject = false) => {
    event.preventDefault();
    if (operationBusyRef.current) return;
    if ((!prompt.trim() && attachments.images.length === 0 && attachments.texts.length === 0) || attachments.busy) return;
    /* merge 超过长度上限会同步抛错：必须在置位 busy 之前处理，否则不会进入
       下面的 try/finally，按钮和消息操作会永久禁用。 */
    let text: string;
    try {
      text = mergeTextAttachments(prompt, attachments.texts);
    } catch (reason) {
      setError(reason instanceof Error && reason.message ? reason.message : "发送失败");
      return;
    }
    operationBusyRef.current = true;
    setSending(true);
    setError("");
    /* 清空输入区要用的快照；发送失败时据此恢复，用户可以直接重发。 */
    const draftText = prompt;
    const draftImages = attachments.images;
    const draftTexts = attachments.texts;
    // 正文末尾的 token 在本地立即生效：切换发送区选项，并作为显式 workflow
    // 随请求发出，不依赖服务端等 agent 消费 prompt 后再识别。
    const detected = detectWorkflowSkill(prompt);
    const workflow = detected ?? (workflowMode || undefined);
    if (detected) setWorkflowMode(detected);
    /* 先把这条消息画进记录，再发请求：POST 往返 + SSE 回显期间的空白不再出现。
       条目带 status = "sending"，由服务端返回的真实条目替换。
       排队发送的那条不画进记录：它只在输入框上方的排队面板里，等 agent 真正
       取走后才出现在消息记录中。 */
    const current = sessionRef.current;
    const queuedSend = current ? willQueue(current, interject) : false;
    const optimistic = current && !queuedSend ? beginOptimisticSend(current, text, draftImages) : null;
    if (current) {
      draft.clearDraft();
      attachments.clear();
    }
    if (optimistic) {
      optimisticRef.current = optimistic;
      setSession((previous) => (previous ? appendOptimistic(previous, optimistic.item) : previous));
    }
    try {
      const data = await sendMessage(
        sessionId,
        text,
        draftImages.length > 0 ? draftImages : undefined,
        undefined,
        workflow,
        interject,
      );
      optimisticRef.current = null;
      applySnapshot(data.session);
      // 发送前已有会话时输入区已经清过一次；这里再清会覆盖等待 POST
      // （图片上传最长 180 秒）期间用户新输入的内容。只有会话尚未建立、
      // 发送前那次清理被跳过时才补清。
      if (!current) {
        attachments.clear();
        draft.clearDraft();
      }
    } catch (reason) {
      // 失败：撤掉临时条目并把内容放回输入区（若服务端其实已落库，SSE 会带来真实条目）。
      if (optimistic) {
        optimisticRef.current = null;
        setSession((previous) => (previous ? dropOptimistic(previous, optimistic.item.id) : previous));
      }
      // 排队发送没有临时条目，但输入区一样已经清空：失败时同样要补回。
      if (current) {
        // 发送期间用户可能已经在输入新内容；只补回空白的输入框，不覆盖新输入。
        setPrompt((current) => (current.trim() ? current : draftText));
        attachments.restoreImages(draftImages);
        attachments.restoreTexts(draftTexts);
      }
      setError(reason instanceof Error ? reason.message : "发送失败");
    } finally {
      operationBusyRef.current = false;
      setSending(false);
    }
  }, [applySnapshot, attachments, draft.clearDraft, prompt, sessionId, setPrompt, workflowMode]);

  /* 用户消息的回滚 / 编辑重发 / 分叉共用 busy：同步 ref 挡重复点击，
     state 让菜单项和编辑器按钮一起禁用。 */
  const beginMessageAction = useCallback((): boolean => {
    /* 发送/「继续上次」在途时不再回滚：乐观消息会被已删除的记录复活。 */
    if (operationBusyRef.current) return false;
    operationBusyRef.current = true;
    setMessageBusy(true);
    setError("");
    return true;
  }, []);

  const endMessageAction = useCallback(() => {
    operationBusyRef.current = false;
    setMessageBusy(false);
  }, []);

  /* 回滚/分叉要求会话完全落定。用户想第一时间改刚发出去的消息时，当前轮、
     后台任务或排队消息可能还在：先停止会话（停止响应里运行时会按 transcript
     补齐回滚截断点，并把后台任务收成 stopped、清空排队消息），再执行原操作。
     气泡旁的内联面板会提前提示会停止/丢弃什么。 */
  const prepareMessageAction = useCallback(async (): Promise<boolean> => {
    const current = sessionRef.current;
    if (!current) return false;
    if (messageActionPreparation(current) === "proceed") return true;
    try {
      const data = await stopSession(sessionId);
      applySnapshot(data.session);
      return true;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "停止当前任务失败");
      return false;
    }
  }, [applySnapshot, sessionId]);

  /* 回滚/分叉的前置选择已经由气泡旁的内联面板完成，这里直接执行请求。 */
  const onRewindMessage = useCallback(async (item: Transcript, files: boolean) => {
    if (!sessionRef.current || !beginMessageAction()) return;
    try {
      if (!await prepareMessageAction()) return;
      const result = await rewindSession(sessionId, item.id, files);
      applySnapshot(result.session);
      /* 不覆盖用户已经输入的草稿；纯回滚只回填文本，不挂载服务端图片。 */
      setPrompt((value) => rewindComposerRefill(value, result.prompt.text) ?? value);
      setMessageNotice("已回滚到这条消息之前");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "回滚失败");
    } finally {
      endMessageAction();
    }
  }, [applySnapshot, beginMessageAction, endMessageAction, prepareMessageAction, sessionId, setPrompt]);

  const onEditMessage = useCallback(async (
    item: Transcript,
    text: string,
    choice: { fork: boolean; files: boolean },
  ): Promise<boolean> => {
    /* 纯图片消息允许空文本；服务端按 keepImages 复用原消息图片。 */
    if (
      !sessionRef.current
      || !canSubmitMessageEdit(text, item.images?.length ?? 0)
      || !beginMessageAction()
    ) return false;
    try {
      if (!await prepareMessageAction()) return false;
      const options = {
        prompt: text,
        /* 图片按原消息的 ref 交给服务端复用，输入框不会再上传一遍。 */
        keepImages: item.images && item.images.length > 0 ? item.images : undefined,
        workflow: detectWorkflowSkill(text) ?? undefined,
      };
      if (choice.fork) {
        const forked = await forkSession(sessionId, item.id);
        const forkedId = forked.session.id;
        try {
          await rewindSession(forkedId, item.id, false, options);
        } catch (reason) {
          /* 新分叉没被使用，删掉避免留下半成品；编辑内容仍留在原会话编辑器里。 */
          deleteSession(forkedId).catch(() => undefined);
          const detail = reason instanceof Error ? reason.message : "未知错误";
          setError(`分叉后重新发送失败：${detail}`);
          return false;
        }
        go("/sessions/" + forkedId);
        return true;
      }
      const result = await rewindSession(sessionId, item.id, choice.files, options);
      applySnapshot(result.session);
      return true;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "重新发送失败");
      return false;
    } finally {
      endMessageAction();
    }
  }, [applySnapshot, beginMessageAction, endMessageAction, go, prepareMessageAction, sessionId]);

  const onForkMessage = useCallback(async (item: Transcript) => {
    if (!beginMessageAction()) return;
    try {
      if (!await prepareMessageAction()) return;
      const result = await forkSession(sessionId, item.id);
      go("/sessions/" + result.session.id);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "分叉失败");
    } finally {
      endMessageAction();
    }
  }, [beginMessageAction, endMessageAction, go, prepareMessageAction, sessionId]);

  /* 「继续上次」也是发送路径：和 Composer/消息操作共用同一个同步 guard，
     成功时仍由 useSessionActions 更新会话，不改变原有行为。 */
  const onContinueLast = useCallback(async () => {
    if (operationBusyRef.current) return;
    operationBusyRef.current = true;
    try {
      await actions.continueLast();
    } finally {
      operationBusyRef.current = false;
    }
  }, [actions]);

  /* 「重试」和「继续上次」共用同一个发送 guard，避免双击并发。 */
  const onRetryLast = useCallback(async () => {
    if (operationBusyRef.current) return;
    operationBusyRef.current = true;
    try {
      await actions.retryLast();
    } finally {
      operationBusyRef.current = false;
    }
  }, [actions]);

  /* 多模型讨论：提交参与模型并开始一轮讨论。讨论本身在服务端串行调用模型，
     每一轮发言通过 SSE 追加到对话记录。发送区选的 discuss/dis-prl 决定是否
     走并行讨论。 */
  const onStartDiscussion = useCallback(async (
    participants: DiscussionParticipant[],
    skill: "discuss" | "dis-prl",
    maxRounds: number,
  ) => {
    const data = await startDiscussion(sessionId, participants, skill, maxRounds);
    applySnapshot(data.session);
  }, [applySnapshot, sessionId]);

  /* prl-role：提交四角色团队并开始运行；进度仍通过 SSE 推送。 */
  const onStartRoleRun = useCallback(async (team: RoleTeam) => {
    const data = await startRoleRun(sessionId, team);
    applySnapshot(data.session);
  }, [applySnapshot, sessionId]);

  async function onAnswer(
    behavior: "allow" | "deny",
    answers?: Record<string, string>,
    remember?: boolean,
    approvedFull?: boolean,
  ) {
    if (!session?.pending || answeringRef.current) return;
    answeringRef.current = true;
    setAnswering(true);
    setError("");
    try {
      const data = await answerSession(
        sessionId,
        answerBody(session.pending, behavior, answers, remember, approvedFull),
      );
      applySnapshot(data.session);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "提交失败");
    } finally {
      answeringRef.current = false;
      setAnswering(false);
    }
  }

  const onStop = useCallback(async () => {
    if (stoppingRef.current) return;
    stoppingRef.current = true;
    setStopping(true);
    setError("");
    try {
      const data = await stopSession(sessionId);
      applySnapshot(data.session);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "停止失败");
    } finally {
      stoppingRef.current = false;
      setStopping(false);
    }
  }, [applySnapshot, sessionId]);

  function jumpToBottom() {
    stickToBottom.current = true;
    updateShowJump(false);
    scrollToBottom();
  }

  const onConfigChange = useCallback(async (patch: { providerId?: string; model?: string; effort?: Effort }) => {
    try {
      const data = await patchSession(sessionId, patch);
      applySnapshot(data.session);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "无法切换配置");
    }
  }, [applySnapshot, sessionId]);

  /* 执行模型只影响下一轮：服务端在轮间发现配置变化后会重启 query。 */
  const onExecutorChange = useCallback(async (executor: { providerId: string; model: string } | null) => {
    try {
      const data = await patchSession(sessionId, { executor });
      applySnapshot(data.session);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "无法切换执行模型");
    }
  }, [applySnapshot, sessionId]);

  /* 评审级别由 hook 实时读取，改完立即对之后的动作生效。 */
  const onReviewLevelChange = useCallback(async (reviewLevel: ReviewLevel) => {
    try {
      const data = await patchSession(sessionId, { reviewLevel });
      applySnapshot(data.session);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "无法切换主模型评审");
    }
  }, [applySnapshot, sessionId]);

  /* 一轮结束后重新允许失败提示；运行中/完成时不显示。 */
  useEffect(() => {
    if (session?.phase !== "failed" && session?.phase !== "stopped") setFailureDismissed(false);
  }, [session?.phase]);

  /* 接口/模型/思考强度从原来的独立配置行挪进输入框 chips；memo 稳定引用。 */
  const detailChips = useMemo(() => {
    if (!session) return null;
    const provider = settings?.providers.find((item) => item.id === session.providerId);
    const models = provider && provider.models.length > 0 ? provider.models : [session.model];
    // 主模型可以是纯文本问答接口；是否必须搭配执行模型由下面的校验提示负责。
    const providerOptions = (settings?.providers ?? [])
      .map((item) => ({ value: item.id, label: item.name }));
    // 会话当前接口可能是已删除的配置；补一项让选择器能显示当前值。
    if (!settings || !providerOptions.some((item) => item.value === session.providerId)) {
      providerOptions.unshift({
        value: session.providerId,
        label: session.providerName || "已删除的接口",
      });
    }
    const modelOptions = models.map((item) => ({ value: item, label: item }));
    const changeProvider = (providerId: string) => {
      const next = settings?.providers.find((item) => item.id === providerId);
      void onConfigChange({ providerId, model: next?.models[0] ?? session.model });
    };
    const changeModel = (model: string) => void onConfigChange({ model });
    const changeEffort = (effort: string) => void onConfigChange({ effort: effort as Effort });
    // 主模型是纯文本问答接口时必须选择执行模型；执行模型只列能调用工具的接口。
    const mainProvider = settings?.providers.find((item) => item.id === session.providerId)
      ?? provider;
    const mainNeedsExecutor = isTextOnlyProviderKind(mainProvider?.kind);
    const executor = session.executor;
    const executorProvider = settings?.providers.find((item) => item.id === executor?.providerId);
    /* prl / ser / plan 配置了可用执行模型时，拆解/计划、单元/集成评审由
       consult_primary 的节点评审负责，下面「主模型评审」的逐动作级别不生效，
       需要在这里提示，避免误导。
       工作流按实际生效的取值判断：正文末尾的 token 优先于下拉；下拉为空但正在跑
       任一 consult 工作流时，插话也会沿用它。 */
    const detectedWorkflow = detectWorkflowSkill(prompt);
    const effectiveWorkflow = detectedWorkflow ?? workflowMode;
    /* 正文末尾没有 token、下拉也为空时，插话沿用正在跑且未结束的 consult 工作流。 */
    const runningSkill = session.workflow?.skill;
    const runningConsult = !detectedWorkflow
      && !workflowMode
      && (runningSkill === "prl" || runningSkill === "ser" || runningSkill === "plan")
      && !session.workflow?.endedAt;
    // cursor / 通用 CLI 执行模型没有 consult_primary，会退化为普通计划 + 执行。
    const consultWorkflow = effectiveWorkflow === "prl"
      || effectiveWorkflow === "ser"
      || effectiveWorkflow === "plan"
      || runningConsult;
    const prlConsult = consultWorkflow && Boolean(
      executor
      && executorProvider
      && !isTextOnlyProviderKind(executorProvider.kind)
      && !isAgentCliProviderKind(executorProvider.kind),
    );
    const consultHint = (effectiveWorkflow === "plan" || (!effectiveWorkflow && runningConsult && runningSkill === "plan"))
      ? "plan 模式下由主模型制定与修订计划，这里的逐动作评审不生效"
      : "prl / ser 模式下由主模型按节点协作（拆解、单元/集成评审），这里的逐动作评审不生效";
    const executorProviderOptions: Array<{ value: string; label: string }> = [
      { value: "", label: "无（主模型执行）" },
      ...(settings?.providers ?? [])
        .filter((item) => !isTextOnlyProviderKind(item.kind))
        .map((item) => ({ value: item.id, label: item.name })),
    ];
    if (executor && !executorProvider) {
      executorProviderOptions.push({
        value: executor.providerId,
        label: `${executor.providerName || executor.providerId}（不可用）`,
      });
    }
    const executorModels = executorProvider?.models ?? (executor ? [executor.model] : []);
    const executorModelOptions = executorModels.map((item) => ({ value: item, label: item }));
    if (executor && !executorModels.includes(executor.model)) {
      executorModelOptions.push({ value: executor.model, label: `${executor.model}（不可用）` });
    }
    const executorReady = !mainNeedsExecutor || Boolean(
      executor?.model && executorProvider && !isTextOnlyProviderKind(executorProvider.kind),
    );
    const changeExecutorProvider = (providerId: string) => {
      if (!providerId) {
        void onExecutorChange(null);
        return;
      }
      const next = settings?.providers.find((item) => item.id === providerId);
      const model = next?.models[0] ?? "";
      if (!model) return;
      void onExecutorChange({ providerId, model });
    };
    const changeExecutorModel = (model: string) => {
      if (!executor) return;
      void onExecutorChange({ providerId: executor.providerId, model });
    };
    const changePermission = (next: string) => {
      // 用户手动保存后，丢弃仍在途的项目权限拉取；连续保存只认最新响应。
      const seq = ++permissionSeq.current;
      saveProjectPermission(session.projectId, next as PermissionLevel)
        .then((saved) => {
          if (seq === permissionSeq.current) setPermission(saved.project.permission);
        })
        .catch((reason) => setError(reason instanceof Error ? reason.message : "无法保存授权级别"));
    };
    return (
      <>
        <ChipSelect
          ariaLabel="工作流"
          className="wf-mode"
          value={workflowMode}
          options={WORKFLOW_OPTIONS}
          onChange={(next) => setWorkflowMode(next as WorkflowSkill | "")}
        />
        <div className="composer-config-inline">
          <ChipSelect
            ariaLabel="接口"
            value={session.providerId}
            options={providerOptions}
            onChange={changeProvider}
          />
          <ChipSelect
            ariaLabel="模型"
            value={session.model}
            placeholder="模型"
            disabled={!session.model}
            options={modelOptions}
            onChange={changeModel}
          />
        </div>
        <ChipSelect
          ariaLabel="思考强度"
          title={EFFORT_DESCRIPTION[session.effort]}
          value={session.effort}
          placeholder="思考强度"
          disabled={!session.effort}
          options={EFFORT_OPTIONS}
          onChange={changeEffort}
        />
        <div className="composer-config-inline">
          <ChipSelect
            ariaLabel="授权"
            value={permission || ""}
            placeholder="授权"
            disabled={!permission}
            options={PERMISSION_OPTIONS}
            onChange={changePermission}
          />
          {/* 和接口/模型/授权一样放在 inline 容器里：窄屏由配置抽屉统一展示。 */}
          <ChipSelect
            ariaLabel="执行接口"
            title="执行模型负责调用工具、修改文件和执行命令；主模型只负责思考和给出计划"
            value={executor?.providerId ?? ""}
            options={executorProviderOptions}
            onChange={changeExecutorProvider}
          />
          {executor && (
            <ChipSelect
              ariaLabel="执行模型"
              value={executor.model}
              options={executorModelOptions}
              onChange={changeExecutorModel}
            />
          )}
          {!isAgentCliProviderKind(executorProvider?.kind) && (
            <ChipSelect
              ariaLabel="主模型评审"
              title={prlConsult
                ? consultHint
                : "主模型在执行过程中评审动作；只给建议，不会阻止工具执行（需要执行模型）"}
              value={session.reviewLevel ?? "off"}
              options={REVIEW_OPTIONS}
              onChange={(next) => void onReviewLevelChange(next as ReviewLevel)}
            />
          )}
          {!executorReady && (
            <span className="config-warning" role="status">主模型是纯文本问答模型，必须选择执行模型</span>
          )}
        </div>
        <div className="composer-config-drawer">
          <ComposerConfig
            groups={[
              {
                label: "接口",
                value: session.providerId,
                options: providerOptions,
                onChange: changeProvider,
              },
              {
                label: "模型",
                value: session.model,
                options: modelOptions,
                disabled: !session.model,
                onChange: changeModel,
              },
              {
                label: "执行接口",
                value: executor?.providerId ?? "",
                options: executorProviderOptions,
                hint: !executorReady ? "主模型是纯文本问答模型，必须选择执行模型" : undefined,
                onChange: changeExecutorProvider,
              },
              {
                label: "执行模型",
                value: executor?.model ?? "",
                options: executorModelOptions,
                disabled: !executor,
                onChange: changeExecutorModel,
              },
              ...(isAgentCliProviderKind(executorProvider?.kind) ? [] : [{
                label: "主模型评审",
                value: session.reviewLevel ?? "off",
                options: REVIEW_OPTIONS,
                hint: prlConsult ? consultHint : undefined,
                onChange: (next: string) => void onReviewLevelChange(next as ReviewLevel),
              }]),
              {
                label: "授权",
                value: permission || "",
                options: PERMISSION_OPTIONS,
                disabled: !permission,
                onChange: changePermission,
              },
            ]}
          />
        </div>
      </>
    );
  }, [
    session?.providerId,
    session?.providerName,
    session?.model,
    session?.effort,
    session?.projectId,
    session?.executor?.providerId,
    session?.executor?.providerName,
    session?.executor?.model,
    session?.reviewLevel,
    session?.workflow?.skill,
    session?.workflow?.endedAt,
    settings,
    permission,
    prompt,
    onConfigChange,
    onExecutorChange,
    onReviewLevelChange,
    workflowMode,
  ]);

  async function onDelete() {
    if (!session) return;
    const confirmed = await dialogs.confirm({
      title: wording.title,
      message: `${wording.verb}这个对话？\n\n${deleteDetail(session, wording.enabled)}。${archiveRestoreNote(wording.enabled)}`,
      confirmLabel: wording.verb,
      danger: true,
    });
    if (!confirmed) return;
    // 确认期间这一轮可能已经开始（例如在另一个标签页点了继续）；服务端删除
    // 不做 phase 保护，会直接停掉当前轮并删掉 worktree/分支。运行中就跳过。
    const latest = sessionRef.current;
    if (latest && isActivePhase(latest.phase)) {
      setError(`这个对话正在运行，等结束后再${wording.verb}`);
      return;
    }
    setDeleting(true);
    setError("");
    try {
      await deleteSession(sessionId);
      go(`/projects/${session.projectId}`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : `${wording.verb}失败`);
    } finally {
      setDeleting(false);
    }
  }

  if (!session) {
    return (
      <section className="chat">
        <ConnectionBanner status={connection} onRetry={reconnect} />
        {error
          ? (
            <ErrorState
              message={error}
              onRetry={() => {
                setError("");
                void reload();
              }}
            />
          )
          : <PageLoading label="正在加载对话" />}
      </section>
    );
  }

  /* 列表里标题会被省略，复制时始终用完整标题。 */
  const sessionTitle = session.title;
  async function copyTitle(): Promise<void> {
    const ok = await writeClipboard(sessionTitle);
    setTitleCopied(ok ? "copied" : "failed");
    window.clearTimeout(titleCopyTimer.current);
    titleCopyTimer.current = window.setTimeout(() => setTitleCopied(""), 1600);
  }

  const active = session.phase === "queued" || session.phase === "running" || session.phase === "needs_input";
  /* 轮次刚落定但还有排队消息没被取走时，Enter 仍然是排队语义。 */
  const queueMode = willQueue(session, false);
  /* 失败原因是调用超时：失败提示里的默认动作改成「重试」，重发原请求。 */
  const retryFailure = session.phase === "failed" && shouldRetryFailure(session.lastError);
  const continueBusy = actions.busy === "continue" || actions.busy === "retry";
  /* 讨论运行中不能在会话里再发消息：服务端会拒绝，输入框先禁用。 */
  const discussionRunning = session.discussion?.phase === "running";
  /* prl-role 运行中同样会收到 409，先禁用发送。 */
  const roleRunning = session.roleRun?.phase === "running";
  /* 主模型是纯文本问答接口时必须先选好可用（存在且非纯文本）的执行模型，否则没有模型能调用工具。 */
  const sessionMainProvider = settings?.providers.find((item) => item.id === session.providerId);
  const sessionExecutorProvider = settings?.providers.find(
    (item) => item.id === session.executor?.providerId,
  );
  const executorReady = !isTextOnlyProviderKind(sessionMainProvider?.kind)
    || Boolean(
      session.executor?.model
      && sessionExecutorProvider
      && !isTextOnlyProviderKind(sessionExecutorProvider.kind),
    );
  const canSend = Boolean(
    (prompt.trim() || attachments.images.length > 0 || attachments.texts.length > 0)
      && executorReady
      && !attachments.busy
      && !sending
      /* 回滚/编辑重发/分叉/继续上次进行中不能并发发送。 */
      && !messageBusy
      && !continueBusy
      && !discussionRunning
      && !roleRunning,
  );

  /* 从收件箱打开详情时返回收件箱，其余入口仍回项目页。 */
  const fromInbox = new URLSearchParams(window.location.search).get("from") === "inbox";

  return (
    <section className="chat">
      <div className="chat-head">
        <button
          className="text-btn"
          aria-label={fromInbox ? "返回收件箱" : "返回"}
          title={fromInbox ? "返回收件箱" : "返回"}
          onClick={() => go(fromInbox ? "/inbox" : `/projects/${session.projectId}`)}
        >{fromInbox ? "返回收件箱" : "返回"}</button>
        <div className="chat-title" tabIndex={-1} ref={titleRef}>
          <div className="chat-title-head">
            {session.branch && <BranchBadge branch={session.branch} />}
            <strong title={session.title}>{session.title}</strong>
            <button
              type="button"
              className="text-btn chat-title-copy"
              title="复制标题"
              aria-label="复制会话标题"
              onClick={() => void copyTitle()}
            >
              {titleCopied === "copied" ? "已复制" : titleCopied === "failed" ? "复制失败" : "复制"}
            </button>
          </div>
          <span className="chat-sub" title={session.branch || session.cwd}>
            <span className="chat-sub-project">{projectName || session.projectId}</span>
            {/* 会话自己的工作目录（git 项目是 worktree）：点击到命令行页在该目录
                启动 shell。手机/平板隐藏，避免挤占标题行。 */}
            {session.cwd && (terminal
              ? (
                <button
                  type="button"
                  className="chat-sub-cwd mono"
                  title={`打开命令行：${session.cwd}`}
                  onClick={() => go(`/terminal?session=${encodeURIComponent(session.id)}`)}
                >{session.cwd}</button>
              )
              : <span className="chat-sub-cwd mono" title={session.cwd}>{session.cwd}</span>)}
            {session.agentName && <span> · Agent：{session.agentName}</span>}
          </span>
        </div>
        <span className="phase-label" data-phase={session.phase} aria-live="polite">{PHASE_LABEL[session.phase]}</span>
        <div className="density-toggle" role="group" aria-label="对话展开程度">
          {DENSITY_OPTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              className="density-option"
              data-on={density === option.value}
              aria-pressed={density === option.value}
              title={option.hint}
              onClick={() => setDensity(option.value)}
            >{option.label}</button>
          ))}
        </div>
        <SessionActionsMenu
          session={session}
          actions={{ ...actions, continueLast: onContinueLast, retryLast: onRetryLast }}
          gitOpen={showGit}
          onToggleGit={toggleGit}
          onDelete={() => void onDelete()}
          deleting={deleting}
          externallyLocked={messageBusy || sending}
          archiveEnabled={archiveEnabled}
        />
      </div>
      <ConnectionBanner status={connection} onRetry={reconnect} />
      {showGit && (
        <GitPanel
          sessionId={session.id}
          git={session.git}
          onError={setError}
          onChanged={onGitChanged}
        />
      )}
      <div className="thread-wrap">
        <Thread
          session={session}
          density={density}
          scrollRef={threadRef}
          onScroll={onThreadScroll}
          stickRef={stickToBottom}
          onLoadEarlier={onLoadEarlier}
          historyLoading={historyLoading}
          messageBusy={messageBusy}
          sending={sending}
          continuing={continueBusy}
          onRewindMessage={onRewindMessage}
          onEditMessage={onEditMessage}
          onForkMessage={onForkMessage}
        />
        {showJump && (
          <button type="button" className="jump-bottom" onClick={jumpToBottom} aria-label="回到底部">
            回到底部
          </button>
        )}
      </div>
      {session.pending && (
        <Approval pending={session.pending} onAnswer={onAnswer} busy={answering} />
      )}
      {(session.phase === "failed" || session.phase === "stopped") && !failureDismissed && (
        <Notice
          tone={session.phase === "failed" ? "error" : "warn"}
          className="failure-notice"
          onDismiss={() => setFailureDismissed(true)}
          action={{
            label: retryFailure ? "重试" : "继续上次",
            /* 与其他会话操作共用 busy：改名/置顶/导出/删除/发送/消息操作期间不能并发发送。 */
            busy: actions.busy !== "" || deleting || sending || messageBusy,
            onClick: () => void (retryFailure ? onRetryLast() : onContinueLast()),
          }}
        >
          {session.phase === "failed"
            ? (session.lastError
              ? `上一轮失败：${session.lastError}`
              : (retryFailure ? "上一轮失败，可以重试。" : "上一轮失败，可以继续上次。"))
            : "上一轮已停止，可以继续上次。"}
        </Notice>
      )}
      {error && (
        <Notice tone="error" className="dock-notice" onDismiss={() => setError("")}>
          {error}
        </Notice>
      )}
      {messageNotice && (
        <Notice tone="info" className="dock-notice" onDismiss={() => setMessageNotice("")}>
          {messageNotice}
        </Notice>
      )}
      {draft.restored && (
        <Notice tone="info" className="draft-notice" onDismiss={draft.dismissRestored}>
          已恢复上次未发送的草稿
        </Notice>
      )}
      {/* 面板跟随发送区当前模式：切到讨论就展开（会话还没有讨论状态也能对当前
          对话随时开始），切回普通/prl 等模式就收起；讨论正在运行时始终显示进度。 */}
      {(workflowMode === "discuss" || workflowMode === "dis-prl" || session.discussion?.phase === "running") && (
        <DiscussionPanel
          /* 阶段或开始时间变化时重挂载，让本地编辑表单重新读入服务端保存的参与者。 */
          key={session.id + ":" + (session.discussion?.phase ?? "none") + ":" + (session.discussion?.startedAt ?? "")}
          session={session}
          providers={settings?.providers?.filter((item) => item.kind !== "cli") ?? []}
          mode={workflowMode === "discuss" || workflowMode === "dis-prl" ? workflowMode : ""}
          onStart={onStartDiscussion}
          onError={setError}
        />
      )}
      {session.roleRun && session.workflow?.skill === "prl-role" && (
        <RoleTeamPanel
          key={session.id + ":" + (session.roleRun.startedAt ?? "")}
          session={session}
          providers={settings?.providers?.filter((item) => isRoleTeamProviderKind(item.kind)) ?? []}
          defaultTeam={settings?.roleTeam}
          onStart={onStartRoleRun}
          onError={setError}
        />
      )}
      <WorkflowDock
        key={session.id + ":" + (session.workflow?.startedAt ?? "")}
        session={session}
        /* cursor / 通用 CLI 执行模型没有 consult_primary，和后端的 executionKind 判断保持一致。 */
        consultCapable={
          !isAgentCliProviderKind(
            settings?.providers.find(
              (item) => item.id === (session.executor?.providerId ?? session.providerId),
            )?.kind,
          )
        }
      />
      {/* 输入框上方的固定栈自上而下：工作流/子任务进度 → 当前改动 → 排队/其他。 */}
      {session.git !== false && (
        <DiffDock
          diff={diff}
          patch={diffLoading ? "" : patch}
          cwd={session.cwd}
          sessionId={session.id}
          landing={landing}
          loaded={diffLoaded}
          loading={diffLoading}
          onToggle={onDiffToggle}
        />
      )}
      <QueuePanel session={session} onChange={handleSessionChange} />
      {!executorReady && (
        <div className="executor-warning-narrow">
          <Notice tone="warn">主模型是纯文本问答模型，必须选择执行模型</Notice>
        </div>
      )}
      <Composer
        onSubmit={onSend}
        value={prompt}
        setValue={setPrompt}
        placeholder="继续这个对话，可粘贴图片/文件"
        canSend={canSend}
        sendLabel={queueMode ? "排队发送" : "发送"}
        textareaRef={inputRef}
        attachments={attachments}
        chips={detailChips}
        active={queueMode}
        voiceDisabled={attachments.busy}
        attachDisabled={attachments.busy}
        onError={setError}
        onStop={active ? onStop : undefined}
        stopDisabled={stopping}
      />
    </section>
  );
}

function toneForPhase(phase: Phase): string {
  if (phase === "completed") return "ok";
  if (phase === "failed") return "bad";
  if (phase === "stopped") return "stop";
  if (phase === "running") return "run";
  if (phase === "needs_input" || phase === "setup") return "wait";
  return "queue";
}

/** 会话行的阶段标记：本轮完成显示绿色对勾，其余仍是状态圆点。 */
function PhaseMark({ phase }: { phase: Phase }) {
  if (phase === "completed") {
    return (
      <svg className="phase-check" viewBox="0 0 12 12" aria-hidden="true" focusable="false">
        <path d="M2.4 6.4 4.9 8.9 9.6 3.3" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  return <i className="dot" data-tone={toneForPhase(phase)} />;
}
