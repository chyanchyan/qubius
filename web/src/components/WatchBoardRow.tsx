import { memo, useState } from "react";
import { PHASE_LABEL, type Provider, type Session } from "../api";
import {
  cancelBatchWatch,
  resumeBatchWatch,
  updateBatchWatch,
  type BatchWatch,
} from "../api-batch-watch";
import {
  WATCH_STATUS_LABEL,
  summarizeActions,
  summarizePostReview,
  watchCanEditSettings,
  watchReadyCount,
  watchTitle,
} from "../batch-watch";
import { effortLabel } from "../format";
import { Notice } from "../ui";
import type { InboxItemKind } from "../api-inbox";
import { UNREAD_KIND_LABEL, unreadKindCapsule, unreadTone } from "../unread";
import { WatchEditor } from "./WatchEditor";
import "./WatchBoardRow.css";

type ActionKey = "" | "resume" | "skip" | "cancel";

/**
 * 项目页列表里的监听任务行。
 *
 * 脚本监听中/已暂停/审核整合中的任务都作为一条「会话条目」留在列表里：
 * 点开可以看到来源会话、处理阻塞，审核开始前还能增减监听会话；审核期间
 * 提供「打开审核会话」入口，整合审核会话本身另作为普通会话条目出现。
 */
export const WatchBoardRow = memo(function WatchBoardRow({
  projectId,
  watch,
  sessions,
  providers,
  unreadKind,
  onMarkRead,
  onChanged,
  onOpenPanel,
  go,
}: {
  projectId: string;
  watch: BatchWatch;
  sessions: readonly Session[];
  providers: readonly Provider[];
  /** 未读条目类型；展开详情即视为已读。 */
  unreadKind?: InboxItemKind;
  onMarkRead?: () => void;
  onChanged: () => Promise<void> | void;
  onOpenPanel?: () => void;
  go: (to: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState<ActionKey>("");
  const [error, setError] = useState("");

  const ready = watchReadyCount(watch);
  const total = watch.targetViews.length;
  const title = watchTitle(watch);
  const paused = watch.status === "paused";
  const failed = watch.status === "failed";
  const canResume = paused || failed;
  const hasBlockers = (watch.pausedSessionIds?.length ?? 0) > 0;
  const canCancel = watch.status === "waiting" || watch.status === "paused";
  const canEdit = watchCanEditSettings(watch);

  async function run(key: Exclude<ActionKey, "">, action: () => Promise<unknown>): Promise<void> {
    if (busy) return;
    setBusy(key);
    setError("");
    try {
      await action();
      await onChanged();
    } catch (reason) {
      setError(reason instanceof Error && reason.message.trim() ? reason.message : "操作失败");
    } finally {
      setBusy("");
    }
  }

  return (
    <div className="board-session watch-board">
      <div className="convo-row">
        <button
          type="button"
          className="convo watch-convo"
          aria-expanded={open}
          onClick={() => {
            if (!open) onMarkRead?.();
            setOpen((value) => !value);
          }}
        >
          <span className="watch-mark" data-status={watch.status} aria-hidden="true" />
          <span className="convo-text">
            <span className="convo-head">
              <span className="watch-badge" data-status={watch.status}>
                {WATCH_STATUS_LABEL[watch.status]}
              </span>
              {unreadKind && (
                <span
                  className="unread-badge convo-unread-badge"
                  data-tone={unreadTone(unreadKind)}
                  title={`未读条目：${UNREAD_KIND_LABEL[unreadKind]}`}
                >
                  {unreadKindCapsule(unreadKind)}
                </span>
              )}
              <strong className="convo-title" title={title}>{title}</strong>
            </span>
            <span className="convo-sub">
              就绪 {ready}/{total} · {summarizeActions(watch.actions)}
              {watch.postReview?.enabled ? ` · ${summarizePostReview(watch.postReview)}` : ""}
            </span>
            {paused && watch.pauseReason && <span className="error">{watch.pauseReason}</span>}
            {failed && watch.lastError && <span className="error">{watch.lastError}</span>}
          </span>
          <span className="convo-meta watch-toggle">{open ? "收起" : "详情"}</span>
        </button>
      </div>

      {open && (
        <div className="watch-detail">
          <div className="watch-detail-head">
            <span className="watch-detail-meta">
              审核模型：{watch.providerName} · {watch.model} · {effortLabel(watch.effort)}
              {watch.postReview?.enabled ? ` · ${summarizePostReview(watch.postReview)}` : ""}
            </span>
            {onOpenPanel && (
              <button type="button" className="text-btn" onClick={onOpenPanel}>
                打开监听整合
              </button>
            )}
          </div>

          {!editing && (
            <ul className="watch-targets">
              {watch.targetViews.map((target) => (
                <li
                  key={target.sessionId}
                  className="watch-target"
                  data-skipped={target.skipped ? "true" : undefined}
                  data-blocked={target.blocker ? "true" : undefined}
                >
                  <button
                    type="button"
                    className="watch-target-link"
                    disabled={target.phase === "missing"}
                    onClick={() => go(`/sessions/${target.sessionId}`)}
                  >
                    {target.currentTitle}
                  </button>
                  <span className="watch-target-state">
                    {target.skipped
                      ? "已跳过"
                      : target.phase === "missing"
                        ? "已删除"
                        : PHASE_LABEL[target.phase]}
                  </span>
                </li>
              ))}
            </ul>
          )}

          {error && <Notice tone="error" onDismiss={() => setError("")}>{error}</Notice>}

          {editing ? (
            <WatchEditor
              sessions={sessions}
              watch={watch}
              providers={providers}
              busy={Boolean(busy)}
              onSave={async (input) => {
                await updateBatchWatch(projectId, watch.id, input);
                await onChanged();
                /* 和创建后收起整合面板一致：保存成功即折叠整层详情，
                   编辑表单随详情一起消失，列表回到紧凑状态。 */
                setEditing(false);
                setOpen(false);
              }}
              onCancel={() => setEditing(false)}
            />
          ) : (
            <div className="actions">
              {watch.status === "reviewing" && watch.reviewSessionId && (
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
              {canEdit && (
                <button type="button" className="btn" disabled={Boolean(busy)} onClick={() => setEditing(true)}>
                  编辑监听设置
                </button>
              )}
              {canResume && (
                <button
                  type="button"
                  className="btn"
                  disabled={Boolean(busy)}
                  onClick={() => void run("resume", () => resumeBatchWatch(projectId, watch.id, { skipBlockers: false }))}
                >
                  {busy === "resume" ? "检查中…" : "重新检查并继续"}
                </button>
              )}
              {canResume && hasBlockers && (
                <button
                  type="button"
                  className="text-btn"
                  disabled={Boolean(busy)}
                  onClick={() => void run("skip", () => resumeBatchWatch(projectId, watch.id, { skipBlockers: true }))}
                >
                  {busy === "skip" ? "处理中…" : "跳过异常会话继续"}
                </button>
              )}
              {canCancel && (
                <button
                  type="button"
                  className="text-btn danger"
                  disabled={Boolean(busy)}
                  onClick={() => void run("cancel", () => cancelBatchWatch(projectId, watch.id))}
                >
                  {busy === "cancel" ? "取消中…" : "取消监听"}
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
});
