import { memo, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { EFFORTS, PHASE_LABEL, type Effort, type Provider, type Session } from "../api";
import {
  cancelBatchWatch,
  createBatchWatch,
  deleteBatchWatch,
  resumeBatchWatch,
  updateBatchWatch,
  type BatchMergeMode,
  type BatchWatch,
  type BatchWatchActions,
} from "../api-batch-watch";
import {
  MAX_WATCH_SESSIONS,
  MERGE_MODE_LABEL,
  WATCH_STATUS_LABEL,
  defaultWatchSessionIds,
  paginateWatches,
  summarizeActions,
  summarizePostReview,
  toggleWatchAction,
  watchCanEditSettings,
  watchExcludedSessionIds,
  watchTitle,
} from "../batch-watch";
import { effortLabel, effortOptionLabel, formatMessageFullTime, formatRelativeTime } from "../format";
import { Notice, useDialogs } from "../ui";
import { useNow } from "../useNow";
import { WatchEditor } from "./WatchEditor";
import "./BatchWatchPanel.css";

const NOW_REFRESH_MS = 30_000;

export interface BatchWatchPanelProps {
  projectId: string;
  sessions: readonly Session[];
  /** 有未提交改动的分支（橙灯）；默认预选会带上这些分支上已完成的会话。 */
  dirtyBranches?: ReadonlySet<string>;
  providers: readonly Provider[];
  defaultProviderId: string;
  defaultModel: string;
  defaultEffort: Effort;
  /** 由项目页统一轮询的监听任务列表；null 表示还没读取到。 */
  watches: readonly BatchWatch[] | null;
  /** 列表读取失败时的提示；操作刷新失败由面板自己提示。 */
  loadError?: string;
  /** 重新读取监听任务（创建/恢复/取消/删除/编辑后调用）。 */
  onRefresh: () => Promise<void>;
  /** 从外部（如列表多选模式）一键带入要监听的会话 id。 */
  initialSessionIds?: readonly string[];
  onInitialConsumed?: () => void;
  /** 创建成功：项目页据此收起整合框，新任务作为列表条目展示。 */
  onCreated?: (watch: BatchWatch) => void;
  go: (to: string) => void;
}

function errorText(reason: unknown, fallback: string): string {
  if (reason instanceof Error && reason.message.trim()) return reason.message;
  return fallback;
}

/** 两个 id 集合是否完全相同；用于异步数据到达时避免无意义的状态更新。 */
function sameIds(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left.size !== right.size) return false;
  for (const id of left) if (!right.has(id)) return false;
  return true;
}

export const BatchWatchPanel = memo(function BatchWatchPanel({
  projectId,
  sessions,
  dirtyBranches,
  providers,
  defaultProviderId,
  defaultModel,
  defaultEffort,
  watches,
  loadError,
  onRefresh,
  initialSessionIds,
  onInitialConsumed,
  onCreated,
  go,
}: BatchWatchPanelProps) {
  const dialogs = useDialogs();
  const now = useNow(NOW_REFRESH_MS);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [editingId, setEditingId] = useState("");
  const [busy, setBusy] = useState<Set<string>>(() => new Set());
  const busyAnywhere = busy.size > 0;
  const busyRef = useRef(false);
  useEffect(() => {
    busyRef.current = busyAnywhere;
  }, [busyAnywhere]);

  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => {
    if (initialSessionIds && initialSessionIds.length > 0) return new Set(initialSessionIds);
    return new Set(defaultWatchSessionIds(sessions, dirtyBranches, watchExcludedSessionIds(watches)));
  });
  /**
   * 用户是否手动调整过勾选。默认为 false：会话列表、改动状态或监听任务
   * 异步到达/更新时按默认规则重新预选；用户一旦手动操作就不再覆盖选择。
   */
  const userTouched = useRef(Boolean(initialSessionIds && initialSessionIds.length > 0));
  const [providerId, setProviderId] = useState(defaultProviderId);
  const [model, setModel] = useState(defaultModel);
  const [effort, setEffort] = useState<Effort>(defaultEffort);
  const [actions, setActions] = useState<BatchWatchActions>({
    commit: true,
    mergeMode: "rebase",
    push: false,
    deploy: false,
    baseBranch: "main",
  });
  /* 集成评审默认不勾选；勾选后用下面单独选择的接口/模型评审集成分支相对主分支的整体改动。 */
  const [postReviewEnabled, setPostReviewEnabled] = useState(false);
  const [postReviewProviderId, setPostReviewProviderId] = useState(defaultProviderId);
  const [postReviewModel, setPostReviewModel] = useState(defaultModel);
  const [postReviewEffort, setPostReviewEffort] = useState<Effort>(defaultEffort);
  const [extraPrompt, setExtraPrompt] = useState("");
  /* 面板分成「新建监听」和「历史监听」两个标签：默认只露出建表单，历史记录
     单独翻页查看，避免记录越积越多把面板撑满、把提交按钮挤到很远。 */
  const [tab, setTab] = useState<"create" | "history">("create");
  const [historyPage, setHistoryPage] = useState(1);
  /* 同一时间只展开一条监听记录的详情，手机上不会同时摊开多段会话列表。 */
  const [expandedId, setExpandedId] = useState("");
  const history = useMemo(
    () => paginateWatches(watches ?? [], historyPage),
    [watches, historyPage],
  );

  // 外部传入预选会话（例如在列表多选后点「监听整合」）时覆盖当前勾选。
  useEffect(() => {
    if (!initialSessionIds || initialSessionIds.length === 0) return;
    userTouched.current = true;
    setSelectedIds(new Set(initialSessionIds));
    setTab("create");
    onInitialConsumed?.();
  }, [initialSessionIds, onInitialConsumed]);

  // 接口列表就绪或变化时，对齐默认接口和模型。
  useEffect(() => {
    const provider = providers.find((item) => item.id === providerId)
      ?? providers.find((item) => item.id === defaultProviderId)
      ?? providers[0];
    if (!provider) return;
    if (provider.id !== providerId) setProviderId(provider.id);
    if (!provider.models.includes(model)) {
      const nextModel = provider.models.includes(defaultModel) ? defaultModel : (provider.models[0] ?? "");
      if (nextModel !== model) setModel(nextModel);
    }
  }, [providers, providerId, model, defaultProviderId, defaultModel]);

  // 会话、改动状态（橙灯）和监听任务都可能晚于面板异步到达。用户还没手动
  // 调整时把新符合默认条件的会话补进勾选，避免「打开面板时 merge-status
  // 尚未返回」导致已完成橙灯会话漏选。已经自动选中的会话在面板打开期间
  // 进入完成状态（可能已无改动）也要保留，不能让用户看着它消失；唯一的例外
  // 是后来被排除的会话（例如监听记录晚于会话列表到达，才认出某条是上一轮的
  // 整合审核会话），这类要从自动勾选里剔除。
  useEffect(() => {
    if (userTouched.current) return;
    const excluded = watchExcludedSessionIds(watches);
    const defaults = defaultWatchSessionIds(sessions, dirtyBranches, excluded);
    setSelectedIds((current) => {
      const next = new Set<string>();
      let changed = false;
      for (const id of current) {
        if (excluded.has(id)) changed = true;
        else next.add(id);
      }
      for (const id of defaults) next.add(id);
      return changed || !sameIds(current, next) ? next : current;
    });
  }, [sessions, dirtyBranches, watches]);

  // 会话被归档/删除后，从表单勾选中剔除无效 id（用户手动选择时同样适用）。
  useEffect(() => {
    const valid = new Set(sessions.map((item) => item.id));
    setSelectedIds((current) => {
      let changed = false;
      const next = new Set<string>();
      for (const id of current) {
        if (valid.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : current;
    });
  }, [sessions]);

  // 集成评审的接口配置可能晚于面板到达或被删除：保持选择有效，模型回落到第一项。
  useEffect(() => {
    const provider = providers.find((item) => item.id === postReviewProviderId)
      ?? providers.find((item) => item.id === defaultProviderId)
      ?? providers[0];
    if (!provider) return;
    if (provider.id !== postReviewProviderId) setPostReviewProviderId(provider.id);
    if (!provider.models.includes(postReviewModel)) {
      const nextModel = provider.models.includes(defaultModel) ? defaultModel : (provider.models[0] ?? "");
      if (nextModel !== postReviewModel) setPostReviewModel(nextModel);
    }
  }, [providers, postReviewProviderId, postReviewModel, defaultProviderId, defaultModel]);

  const currentProvider = providers.find((item) => item.id === providerId);
  const currentPostReviewProvider = providers.find((item) => item.id === postReviewProviderId);

  function markBusy(key: string): void {
    setBusy((current) => {
      if (current.has(key)) return current;
      const next = new Set(current);
      next.add(key);
      return next;
    });
  }

  function clearBusy(key: string): void {
    setBusy((current) => {
      if (!current.has(key)) return current;
      const next = new Set(current);
      next.delete(key);
      return next;
    });
  }

  function toggleSession(id: string): void {
    userTouched.current = true;
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function selectActiveSessions(): void {
    userTouched.current = true;
    setSelectedIds(new Set(defaultWatchSessionIds(sessions, dirtyBranches, watchExcludedSessionIds(watches))));
  }

  function chooseProvider(nextProviderId: string): void {
    const provider = providers.find((item) => item.id === nextProviderId);
    setProviderId(nextProviderId);
    setModel(provider?.models[0] ?? "");
  }

  function choosePostReviewProvider(nextProviderId: string): void {
    const provider = providers.find((item) => item.id === nextProviderId);
    setPostReviewProviderId(nextProviderId);
    setPostReviewModel(provider?.models[0] ?? "");
  }

  async function onCreate(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busyAnywhere) return;
    if (selectedIds.size === 0) {
      setError("请至少勾选一个要监听的会话");
      return;
    }
    if (selectedIds.size > MAX_WATCH_SESSIONS) {
      setError(`最多同时监听 ${MAX_WATCH_SESSIONS} 个会话，请取消多余勾选`);
      return;
    }
    const provider = providers.find((item) => item.id === providerId);
    if (!provider) {
      setError("先在设置里添加一套接口配置");
      return;
    }
    const resolvedModel = model || provider.models[0] || "";
    if (!resolvedModel) {
      setError("这套配置还没有模型，先在设置里添加");
      return;
    }
    if (postReviewEnabled) {
      const reviewProvider = providers.find((item) => item.id === postReviewProviderId);
      if (!reviewProvider || !postReviewModel) {
        setError("集成评审需要选择可用的接口和模型");
        return;
      }
    }
    const key = "create";
    markBusy(key);
    setError("");
    setNote("");
    try {
      const data = await createBatchWatch(projectId, {
        sessionIds: [...selectedIds],
        providerId: provider.id,
        model: resolvedModel,
        effort,
        actions,
        postReview: {
          enabled: postReviewEnabled,
          providerId: postReviewProviderId,
          model: postReviewModel,
          effort: postReviewEffort,
        },
        extraPrompt: extraPrompt.trim() || undefined,
      });
      setExtraPrompt("");
      setNote(
        data.watch.status === "reviewing"
          ? "所选会话已全部完成，已自动启动整合审核会话"
          : data.watch.status === "launching"
            ? "所选会话已全部完成，正在采集改动并启动整合审核"
            : data.watch.status === "paused"
              ? "监听已创建，但有会话需要处理，已暂停等待确认"
              : "已开始脚本监听（等待阶段零 token），全部完成后将自动启动审核整合",
      );
      await onRefresh();
      onCreated?.(data.watch);
    } catch (reason) {
      setError(errorText(reason, "创建批量监听失败"));
    } finally {
      clearBusy(key);
    }
  }

  async function onResume(watch: BatchWatch, options: { skipBlockers?: boolean; skipSessionId?: string }): Promise<void> {
    if (busyAnywhere) return;
    const key = `${watch.id}:resume`;
    markBusy(key);
    setError("");
    setNote("");
    try {
      const data = await resumeBatchWatch(projectId, watch.id, options);
      if (data.watch.status === "reviewing") {
        setNote("已恢复并自动启动整合审核会话");
      } else if (data.watch.status === "waiting") {
        setNote("已恢复脚本监听，等待其余会话完成");
      }
      await onRefresh();
    } catch (reason) {
      setError(errorText(reason, "恢复监听失败"));
    } finally {
      clearBusy(key);
    }
  }

  async function onCancel(watch: BatchWatch): Promise<void> {
    if (busyAnywhere) return;
    const key = `${watch.id}:cancel`;
    markBusy(key);
    setError("");
    try {
      await cancelBatchWatch(projectId, watch.id);
      await onRefresh();
    } catch (reason) {
      setError(errorText(reason, "取消监听失败"));
    } finally {
      clearBusy(key);
    }
  }

  async function onRemove(watch: BatchWatch): Promise<void> {
    if (busyAnywhere) return;
    const confirmed = await dialogs.confirm({
      title: "删除监听记录",
      message: "确定删除这条批量监听记录吗？已创建的来源会话和整合审核会话不会受影响。",
      confirmLabel: "删除",
      danger: true,
    });
    if (!confirmed || busyRef.current) return;
    const key = `${watch.id}:delete`;
    markBusy(key);
    setError("");
    try {
      await deleteBatchWatch(projectId, watch.id);
      await onRefresh();
    } catch (reason) {
      setError(errorText(reason, "删除监听记录失败"));
    } finally {
      clearBusy(key);
    }
  }

  return (
    <section className="batch-watch" aria-label="批量监听整合">
      <div className="bw-head">
        <strong>批量监听整合</strong>
        <span className="muted">服务端脚本监听所选会话（等待阶段 0 token），全部完成后自动用指定模型审核修订</span>
      </div>

      <div className="bw-tabs" role="tablist" aria-label="批量监听分类">
        <button
          type="button"
          role="tab"
          id="bw-tab-create"
          className="bw-tab"
          aria-selected={tab === "create"}
          aria-controls="bw-panel-create"
          tabIndex={tab === "create" ? 0 : -1}
          onClick={() => setTab("create")}
        >
          新建监听
        </button>
        <button
          type="button"
          role="tab"
          id="bw-tab-history"
          className="bw-tab"
          aria-selected={tab === "history"}
          aria-controls="bw-panel-history"
          tabIndex={tab === "history" ? 0 : -1}
          onClick={() => setTab("history")}
        >
          历史监听{watches && watches.length > 0 ? ` (${watches.length})` : ""}
        </button>
      </div>

      {error && <Notice tone="error" onDismiss={() => setError("")}>{error}</Notice>}
      {note && <Notice tone="success" onDismiss={() => setNote("")}>{note}</Notice>}
      {loadError && <Notice tone="error">{loadError}</Notice>}

      {tab === "history" && (
        <div className="bw-history" role="tabpanel" id="bw-panel-history" aria-labelledby="bw-tab-history">
          {watches === null && !loadError && <p className="muted">正在读取监听任务…</p>}
          {watches && watches.length === 0 && (
            <p className="muted">还没有监听记录。切到「新建监听」创建第一条。</p>
          )}
          {watches && watches.length > 0 && (
            <div className="bw-list">
              {history.items.map((watch) => {
                const readyCount = watch.targetViews.filter((t) => t.ready).length;
                const totalCount = watch.targetViews.length;
                const canCancel = watch.status === "waiting" || watch.status === "paused";
                const canResume = watch.status === "paused" || watch.status === "failed";
                const hasBlockers = (watch.pausedSessionIds?.length ?? 0) > 0;
                const expanded = expandedId === watch.id;
                return (
                  <article key={watch.id} className="bw-item" data-status={watch.status}>
                    <div className="bw-item-head">
                      <span className="bw-badge" data-status={watch.status}>
                        {WATCH_STATUS_LABEL[watch.status]}
                      </span>
                      <span className="bw-progress">
                        就绪 {readyCount}/{totalCount}
                      </span>
                      <span className="bw-item-title" title={watchTitle(watch)}>
                        {watchTitle(watch)}
                      </span>
                      <button
                        type="button"
                        className="text-btn bw-detail-toggle"
                        aria-expanded={expanded}
                        aria-controls={`bw-detail-${watch.id}`}
                        onClick={() => {
                          if (expanded && editingId === watch.id) setEditingId("");
                          setExpandedId(expanded ? "" : watch.id);
                        }}
                      >
                        {expanded ? "收起" : "详情"}
                      </button>
                    </div>
                    <p className="bw-meta">
                      收尾动作：{summarizeActions(watch.actions)}
                      {watch.postReview?.enabled ? ` · ${summarizePostReview(watch.postReview)}` : ""} · 创建于{" "}
                      <time
                        dateTime={watch.createdAt}
                        title={formatMessageFullTime(watch.createdAt) || watch.createdAt}
                      >
                        {formatRelativeTime(watch.createdAt, now) || watch.createdAt}
                      </time>
                    </p>

                    {expanded && (
                      <div className="bw-detail" id={`bw-detail-${watch.id}`}>
                        <p className="bw-meta-inline">
                          审核模型：{watch.providerName} · {watch.model} · {effortLabel(watch.effort)}
                        </p>

                        {editingId === watch.id ? (
                          <WatchEditor
                            sessions={sessions}
                            watch={watch}
                            providers={providers}
                            busy={busyAnywhere}
                            onSave={async (input) => {
                              await updateBatchWatch(projectId, watch.id, input);
                              setEditingId("");
                              await onRefresh();
                            }}
                            onCancel={() => setEditingId("")}
                          />
                        ) : (
                          <ul className="bw-targets">
                            {watch.targetViews.map((target) => (
                              <li
                                key={target.sessionId}
                                className="bw-target"
                                data-skipped={target.skipped ? "true" : undefined}
                                data-blocked={target.blocker ? "true" : undefined}
                              >
                                <button
                                  type="button"
                                  className="bw-target-link"
                                  disabled={target.phase === "missing"}
                                  onClick={() => go(`/sessions/${target.sessionId}`)}
                                >
                                  {target.currentTitle}
                                </button>
                                <span className="bw-target-state">
                                  {target.skipped
                                    ? "已跳过"
                                    : target.phase === "missing"
                                      ? "已删除"
                                      : PHASE_LABEL[target.phase]}
                                </span>
                                {canResume && !target.skipped && target.blocker && (
                                  <button
                                    type="button"
                                    className="text-btn bw-skip-one"
                                    disabled={busyAnywhere}
                                    onClick={() => void onResume(watch, { skipSessionId: target.sessionId })}
                                  >
                                    跳过此会话
                                  </button>
                                )}
                              </li>
                            ))}
                          </ul>
                        )}

                        {watch.pauseReason && watch.status === "paused" && (
                          <Notice tone="warn" className="bw-notice">
                            已暂停：{watch.pauseReason}
                            {watch.targetViews.some((target) => !target.skipped && target.phase === "needs_input")
                              ? "；回答或确认后会自动继续监听"
                              : ""}
                          </Notice>
                        )}
                        {watch.lastError && watch.status === "failed" && (
                          <Notice tone="error" className="bw-notice">
                            失败：{watch.lastError}
                          </Notice>
                        )}

                        {editingId !== watch.id && (
                          <div className="actions">
                            {watchCanEditSettings(watch) && (
                              <button
                                type="button"
                                className="btn"
                                disabled={busyAnywhere}
                                onClick={() => setEditingId(watch.id)}
                              >
                                编辑监听设置
                              </button>
                            )}
                            {watch.reviewSessionId && (
                              <button
                                type="button"
                                className="btn"
                                onClick={() => go(`/sessions/${watch.reviewSessionId}`)}
                              >
                                打开审核会话
                                {watch.reviewPhase && watch.reviewPhase !== "missing"
                                  ? `（${PHASE_LABEL[watch.reviewPhase]}）`
                                  : ""}
                              </button>
                            )}
                            {watch.postReviewSessionId && (
                              <button
                                type="button"
                                className="btn"
                                onClick={() => go(`/sessions/${watch.postReviewSessionId}`)}
                              >
                                打开集成评审
                                {watch.postReviewPhase && watch.postReviewPhase !== "missing"
                                  ? `（${PHASE_LABEL[watch.postReviewPhase]}）`
                                  : ""}
                              </button>
                            )}
                            {canResume && (
                              <button
                                type="button"
                                className="btn"
                                disabled={busyAnywhere}
                                onClick={() => void onResume(watch, { skipBlockers: false })}
                              >
                                重新检查并继续
                              </button>
                            )}
                            {canResume && hasBlockers && (
                              <button
                                type="button"
                                className="text-btn"
                                disabled={busyAnywhere}
                                onClick={() => void onResume(watch, { skipBlockers: true })}
                              >
                                跳过异常会话继续
                              </button>
                            )}
                            {canCancel && (
                              <button
                                type="button"
                                className="text-btn danger"
                                disabled={busyAnywhere}
                                onClick={() => void onCancel(watch)}
                              >
                                取消监听
                              </button>
                            )}
                            <button
                              type="button"
                              className="text-btn danger"
                              disabled={busyAnywhere}
                              onClick={() => void onRemove(watch)}
                            >
                              删除记录
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
          {history.pageCount > 1 && (
            <div className="bw-pager" role="group" aria-label="监听记录翻页">
              <button
                type="button"
                className="text-btn"
                disabled={history.page <= 1}
                onClick={() => setHistoryPage(history.page - 1)}
              >
                上一页
              </button>
              <span className="muted">
                第 {history.page}/{history.pageCount} 页 · 共 {history.total} 条
              </span>
              <button
                type="button"
                className="text-btn"
                disabled={history.page >= history.pageCount}
                onClick={() => setHistoryPage(history.page + 1)}
              >
                下一页
              </button>
            </div>
          )}
        </div>
      )}

      {tab === "create" && (
        <div className="bw-create" role="tabpanel" id="bw-panel-create" aria-labelledby="bw-tab-create">
          {providers.length === 0 && (
            <Notice tone="warn">
              还没有接口配置，无法创建审核整合任务。
              {" "}
              <button type="button" className="text-btn" onClick={() => go("/settings")}>去设置里添加</button>
            </Notice>
          )}

          <form className="bw-form" onSubmit={(event) => void onCreate(event)}>
            <div className="bw-section-head">
              <strong>新建监听任务</strong>
              <div className="bw-quick-actions">
                <button
                  type="button"
                  className="text-btn"
                  disabled={sessions.length === 0}
                  onClick={selectActiveSessions}
                >
                  选运行中/有改动
                </button>
                <button
                  type="button"
                  className="text-btn"
                  disabled={sessions.length === 0}
                  onClick={() => {
                    userTouched.current = true;
                    setSelectedIds(new Set(sessions.map((item) => item.id)));
                  }}
                >
                  全选
                </button>
                <button
                  type="button"
                  className="text-btn"
                  disabled={selectedIds.size === 0}
                  onClick={() => {
                    userTouched.current = true;
                    setSelectedIds(new Set());
                  }}
                >
                  清空
                </button>
              </div>
            </div>

            <div className="bw-session-picker" role="group" aria-label="选择要监听的会话">
              {sessions.length === 0 && (
                <p className="muted">当前项目还没有会话，先发起开发会话后再监听。</p>
              )}
              {sessions.map((item) => (
                <label key={item.id} className="bw-session-option">
                  <input
                    type="checkbox"
                    checked={selectedIds.has(item.id)}
                    disabled={busyAnywhere}
                    onChange={() => toggleSession(item.id)}
                  />
                  <span className="bw-session-title" title={item.title}>{item.title}</span>
                  <span className="bw-session-phase">{PHASE_LABEL[item.phase]}</span>
                </label>
              ))}
            </div>

            <div className="bw-grid">
              <div className="field">
                <label htmlFor="bw-provider">审核接口</label>
                <select
                  id="bw-provider"
                  value={providerId}
                  disabled={busyAnywhere || providers.length === 0}
                  onChange={(event) => chooseProvider(event.target.value)}
                >
                  {providers.length === 0 && <option value="">无可用配置</option>}
                  {providers.map((item) => (
                    <option key={item.id} value={item.id}>{item.name}</option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label htmlFor="bw-model">审核模型</label>
                <select
                  id="bw-model"
                  value={model}
                  disabled={busyAnywhere || !currentProvider || currentProvider.models.length === 0}
                  onChange={(event) => setModel(event.target.value)}
                >
                  {(!currentProvider || currentProvider.models.length === 0) && <option value="">无可用模型</option>}
                  {(currentProvider?.models ?? []).map((item) => (
                    <option key={item} value={item}>{item}</option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label htmlFor="bw-effort">Effort</label>
                <select
                  id="bw-effort"
                  value={effort}
                  disabled={busyAnywhere}
                  onChange={(event) => setEffort(event.target.value as Effort)}
                >
                  {EFFORTS.map((item) => (
                    <option key={item} value={item}>{effortOptionLabel(item)}</option>
                  ))}
                </select>
              </div>
            </div>

            <div className="bw-actions-box">
              <span className="bw-actions-label">收尾动作</span>
              <div className="bw-actions-row">
                <label className="bw-check">
                  <input
                    type="checkbox"
                    checked={actions.commit}
                    disabled={busyAnywhere}
                    onChange={(event) => setActions((cur) => toggleWatchAction(cur, { commit: event.target.checked }))}
                  />
                  提交
                </label>
                <label className="bw-inline-select">
                  合入方式
                  <select
                    aria-label="合入方式"
                    value={actions.mergeMode}
                    disabled={busyAnywhere}
                    onChange={(event) => setActions((cur) =>
                      toggleWatchAction(cur, { mergeMode: event.target.value as BatchMergeMode }),
                    )}
                  >
                    {(["none", "merge", "rebase"] as const).map((mode) => (
                      <option key={mode} value={mode}>{MERGE_MODE_LABEL[mode]}</option>
                    ))}
                  </select>
                </label>
                {actions.mergeMode !== "none" && (
                  <label className="bw-inline-input">
                    目标分支
                    <input
                      type="text"
                      aria-label="目标分支"
                      value={actions.baseBranch ?? "main"}
                      disabled={busyAnywhere}
                      onChange={(event) => setActions((cur) => ({ ...cur, baseBranch: event.target.value }))}
                      placeholder="main"
                    />
                  </label>
                )}
                <label className="bw-check">
                  <input
                    type="checkbox"
                    checked={actions.push}
                    disabled={busyAnywhere}
                    onChange={(event) => setActions((cur) => toggleWatchAction(cur, { push: event.target.checked }))}
                  />
                  推送
                </label>
                <label className="bw-check">
                  <input
                    type="checkbox"
                    checked={actions.deploy}
                    disabled={busyAnywhere}
                    onChange={(event) => setActions((cur) => toggleWatchAction(cur, { deploy: event.target.checked }))}
                  />
                  部署
                </label>
              </div>
            </div>

            <div className="bw-actions-box">
              <label className="bw-check bw-post-review-toggle">
                <input
                  type="checkbox"
                  checked={postReviewEnabled}
                  disabled={busyAnywhere}
                  onChange={(event) => setPostReviewEnabled(event.target.checked)}
                />
                集成评审
              </label>
              <span className="bw-actions-label">
                整合完成后，用指定模型只读评审集成分支相对 {actions.baseBranch || "main"} 的整体改动；不勾选时整合只在合并出现代码冲突时复查，不做最后阶段的整体评审（默认不勾选）
              </span>
              {postReviewEnabled && (
                <div className="bw-actions-row">
                  <label className="bw-inline-select">
                    评审接口
                    <select
                      aria-label="集成评审接口"
                      value={postReviewProviderId}
                      disabled={busyAnywhere || providers.length === 0}
                      onChange={(event) => choosePostReviewProvider(event.target.value)}
                    >
                      {providers.length === 0 && <option value="">无可用配置</option>}
                      {providers.map((item) => (
                        <option key={item.id} value={item.id}>{item.name}</option>
                      ))}
                    </select>
                  </label>
                  <label className="bw-inline-select">
                    评审模型
                    <select
                      aria-label="集成评审模型"
                      value={postReviewModel}
                      disabled={busyAnywhere || !currentPostReviewProvider || currentPostReviewProvider.models.length === 0}
                      onChange={(event) => setPostReviewModel(event.target.value)}
                    >
                      {(!currentPostReviewProvider || currentPostReviewProvider.models.length === 0) && (
                        <option value="">无可用模型</option>
                      )}
                      {(currentPostReviewProvider?.models ?? []).map((item) => (
                        <option key={item} value={item}>{item}</option>
                      ))}
                    </select>
                  </label>
                  <label className="bw-inline-select">
                    Effort
                    <select
                      aria-label="集成评审 Effort"
                      value={postReviewEffort}
                      disabled={busyAnywhere}
                      onChange={(event) => setPostReviewEffort(event.target.value as Effort)}
                    >
                      {EFFORTS.map((item) => (
                        <option key={item} value={item}>{effortOptionLabel(item)}</option>
                      ))}
                    </select>
                  </label>
                </div>
              )}
            </div>

            <div className="field">
              <label htmlFor="bw-extra">额外审核说明（可选）</label>
              <textarea
                id="bw-extra"
                className="bw-textarea"
                rows={2}
                value={extraPrompt}
                disabled={busyAnywhere}
                onChange={(event) => setExtraPrompt(event.target.value)}
                placeholder="例如：重点检查移动端布局回归、合入后按项目规范递增版本号…"
              />
            </div>

            <div className="actions bw-submit-row">
              <button
                type="submit"
                className="btn btn-primary bw-submit"
                disabled={busyAnywhere || selectedIds.size === 0 || providers.length === 0}
              >
                {busy.has("create") ? "创建中…" : `开始监听（已选 ${selectedIds.size} 个）`}
              </button>
            </div>
          </form>
        </div>
      )}
    </section>
  );
});
