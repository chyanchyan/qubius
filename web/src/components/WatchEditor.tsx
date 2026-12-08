import { memo, useEffect, useMemo, useState } from "react";
import {
  EFFORTS,
  PHASE_LABEL,
  type Effort,
  type Phase,
  type Provider,
  type Session,
} from "../api";
import type {
  BatchMergeMode,
  BatchWatch,
  BatchWatchActions,
  BatchWatchPostReview,
} from "../api-batch-watch";
import {
  MAX_WATCH_SESSIONS,
  MERGE_MODE_LABEL,
  toggleWatchAction,
} from "../batch-watch";
import { effortOptionLabel } from "../format";
import { Notice } from "../ui";
import "./WatchEditor.css";

interface EditorOption {
  id: string;
  title: string;
  phase: Phase | "missing";
  skipped?: boolean;
}

/** 编辑监听任务后提交的完整设置。 */
export interface WatchEditorSaveInput {
  sessionIds: string[];
  providerId: string;
  model: string;
  effort: Effort;
  actions: BatchWatchActions;
  /** 集成评审设置；enabled 为 false 表示整合完成后不再单独评审。 */
  postReview: BatchWatchPostReview;
  /** null 表示清空额外审核说明。 */
  extraPrompt: string | null;
}

/**
 * 监听任务设置编辑器：一次修改监听会话、审核接口/模型/effort、
 * 收尾动作（提交 / Merge / Rebase / 推送 / 部署 / 目标分支）与额外说明。
 *
 * `watch.targetViews` 里已归档/删除的来源会话仍然列出，允许取消勾选把它移出
 * 任务，但不能重新勾选（Store 里已经找不到它了）。
 */
export const WatchEditor = memo(function WatchEditor({
  sessions,
  watch,
  providers,
  busy = false,
  onSave,
  onCancel,
}: {
  sessions: readonly Session[];
  watch: BatchWatch;
  providers: readonly Provider[];
  busy?: boolean;
  onSave: (input: WatchEditorSaveInput) => Promise<void>;
  onCancel: () => void;
}) {
  const [selected, setSelected] = useState<ReadonlySet<string>>(
    () => new Set(watch.targetViews.map((target) => target.sessionId)),
  );
  const [providerId, setProviderId] = useState(() => {
    const provider = providers.find((item) => item.id === watch.providerId);
    return provider?.id ?? providers[0]?.id ?? "";
  });
  const [model, setModel] = useState(() => {
    const provider = providers.find((item) => item.id === watch.providerId) ?? providers[0];
    if (!provider) return watch.model;
    return provider.models.includes(watch.model) ? watch.model : (provider.models[0] ?? "");
  });
  const [effort, setEffort] = useState<Effort>(watch.effort);
  const [actions, setActions] = useState<BatchWatchActions>(() => ({ ...watch.actions }));
  const [postReviewEnabled, setPostReviewEnabled] = useState(watch.postReview?.enabled === true);
  const [postReviewProviderId, setPostReviewProviderId] = useState(() => {
    const provider = providers.find((item) => item.id === watch.postReview?.providerId)
      ?? providers.find((item) => item.id === watch.providerId)
      ?? providers[0];
    return provider?.id ?? "";
  });
  const [postReviewModel, setPostReviewModel] = useState(() => {
    const provider = providers.find((item) => item.id === watch.postReview?.providerId)
      ?? providers.find((item) => item.id === watch.providerId)
      ?? providers[0];
    const stored = watch.postReview?.model;
    if (!provider) return stored ?? watch.model;
    return stored && provider.models.includes(stored) ? stored : (provider.models[0] ?? "");
  });
  const [postReviewEffort, setPostReviewEffort] = useState<Effort>(watch.postReview?.effort ?? watch.effort);
  const [extraPrompt, setExtraPrompt] = useState(watch.extraPrompt ?? "");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  const currentProvider = providers.find((item) => item.id === providerId);
  const currentPostReviewProvider = providers.find((item) => item.id === postReviewProviderId);

  // 接口配置可能晚于编辑器到达或被删除：保持当前选择有效，模型回落到第一项。
  useEffect(() => {
    if (providers.length === 0) return;
    const provider = providers.find((item) => item.id === providerId);
    if (!provider) {
      const fallback = providers[0]!;
      setProviderId(fallback.id);
      setModel(fallback.models[0] ?? "");
      return;
    }
    setModel((current) =>
      current && provider.models.includes(current) ? current : (provider.models[0] ?? ""),
    );
  }, [providers, providerId]);

  // 集成评审的接口选择同样随接口列表变化回落，避免保存时提交已失效的配置。
  useEffect(() => {
    if (providers.length === 0) return;
    const provider = providers.find((item) => item.id === postReviewProviderId);
    if (!provider) {
      const fallback = providers.find((item) => item.id === providerId) ?? providers[0]!;
      setPostReviewProviderId(fallback.id);
      setPostReviewModel(fallback.models[0] ?? "");
      return;
    }
    setPostReviewModel((current) =>
      current && provider.models.includes(current) ? current : (provider.models[0] ?? ""),
    );
  }, [providers, postReviewProviderId, providerId]);

  const options = useMemo<EditorOption[]>(() => {
    const known = watch.targetViews.map((target) => ({
      id: target.sessionId,
      title: target.currentTitle,
      phase: target.phase,
      ...(target.skipped ? { skipped: true } : {}),
    }));
    const knownIds = new Set(known.map((item) => item.id));
    const extra = sessions
      .filter((session) => !knownIds.has(session.id))
      .map((session) => ({ id: session.id, title: session.title, phase: session.phase as Phase }));
    return [...known, ...extra];
  }, [watch.targetViews, sessions]);

  function toggle(id: string): void {
    setError("");
    if (!selected.has(id) && selected.size >= MAX_WATCH_SESSIONS) {
      setError(`最多同时监听 ${MAX_WATCH_SESSIONS} 个会话`);
      return;
    }
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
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

  async function save(): Promise<void> {
    if (saving) return;
    if (selected.size === 0) {
      setError("请至少勾选一个要监听的会话");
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
    setSaving(true);
    setError("");
    try {
      await onSave({
        sessionIds: [...selected],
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
        extraPrompt: extraPrompt.trim() || null,
      });
    } catch (reason) {
      setError(reason instanceof Error && reason.message.trim() ? reason.message : "保存监听设置失败");
    } finally {
      setSaving(false);
    }
  }

  const disabled = busy || saving;

  return (
    <div className="we">
      <p className="we-hint">
        勾选要一起监听的会话，取消勾选会从监听任务里移除。已选 {selected.size}/{MAX_WATCH_SESSIONS}。
      </p>
      <div className="we-picker" role="group" aria-label="编辑监听会话">
        {options.length === 0 && <p className="muted">当前项目还没有会话。</p>}
        {options.map((option) => {
          const checked = selected.has(option.id);
          return (
            <label key={option.id} className="we-option" data-missing={option.phase === "missing" ? "true" : undefined}>
              <input
                type="checkbox"
                checked={checked}
                disabled={disabled || (option.phase === "missing" && !checked)}
                onChange={() => toggle(option.id)}
              />
              <span className="we-title" title={option.title}>{option.title}</span>
              <span className="we-phase">
                {option.phase === "missing" ? "已删除" : PHASE_LABEL[option.phase]}
                {option.skipped ? " · 已跳过" : ""}
              </span>
            </label>
          );
        })}
      </div>

      <div className="we-grid">
        <div className="field">
          <label htmlFor={`we-provider-${watch.id}`}>审核接口</label>
          <select
            id={`we-provider-${watch.id}`}
            value={providerId}
            disabled={disabled || providers.length === 0}
            onChange={(event) => chooseProvider(event.target.value)}
          >
            {providers.length === 0 && <option value="">无可用配置</option>}
            {providers.map((item) => (
              <option key={item.id} value={item.id}>{item.name}</option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor={`we-model-${watch.id}`}>审核模型</label>
          <select
            id={`we-model-${watch.id}`}
            value={model}
            disabled={disabled || !currentProvider || currentProvider.models.length === 0}
            onChange={(event) => setModel(event.target.value)}
          >
            {(!currentProvider || currentProvider.models.length === 0) && <option value="">无可用模型</option>}
            {(currentProvider?.models ?? []).map((item) => (
              <option key={item} value={item}>{item}</option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor={`we-effort-${watch.id}`}>Effort</label>
          <select
            id={`we-effort-${watch.id}`}
            value={effort}
            disabled={disabled}
            onChange={(event) => setEffort(event.target.value as Effort)}
          >
            {EFFORTS.map((item) => (
              <option key={item} value={item}>{effortOptionLabel(item)}</option>
            ))}
          </select>
        </div>
      </div>

      <div className="we-actions-box">
        <span className="we-actions-label">收尾动作</span>
        <div className="we-actions-row">
          <label className="we-check">
            <input
              type="checkbox"
              checked={actions.commit}
              disabled={disabled}
              onChange={(event) => setActions((cur) => toggleWatchAction(cur, { commit: event.target.checked }))}
            />
            提交
          </label>
          <label className="we-inline-select">
            合入方式
            <select
              aria-label="合入方式"
              value={actions.mergeMode}
              disabled={disabled}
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
            <label className="we-inline-input">
              目标分支
              <input
                type="text"
                aria-label="目标分支"
                value={actions.baseBranch ?? "main"}
                disabled={disabled}
                onChange={(event) => setActions((cur) => ({ ...cur, baseBranch: event.target.value }))}
                placeholder="main"
              />
            </label>
          )}
          <label className="we-check">
            <input
              type="checkbox"
              checked={actions.push}
              disabled={disabled}
              onChange={(event) => setActions((cur) => toggleWatchAction(cur, { push: event.target.checked }))}
            />
            推送
          </label>
          <label className="we-check">
            <input
              type="checkbox"
              checked={actions.deploy}
              disabled={disabled}
              onChange={(event) => setActions((cur) => toggleWatchAction(cur, { deploy: event.target.checked }))}
            />
            部署
          </label>
        </div>
      </div>

      <div className="we-actions-box">
        <label className="we-check we-post-review-toggle">
          <input
            type="checkbox"
            checked={postReviewEnabled}
            disabled={disabled}
            onChange={(event) => setPostReviewEnabled(event.target.checked)}
          />
          集成评审
        </label>
        <span className="we-actions-label">
          整合完成后，用指定模型只读评审集成分支相对 {actions.baseBranch || "main"} 的整体改动；不勾选时整合只在合并出现代码冲突时复查，不做最后阶段的整体评审（默认不勾选）
        </span>
        {postReviewEnabled && (
          <div className="we-actions-row">
            <label className="we-inline-select">
              评审接口
              <select
                aria-label="集成评审接口"
                value={postReviewProviderId}
                disabled={disabled || providers.length === 0}
                onChange={(event) => choosePostReviewProvider(event.target.value)}
              >
                {providers.length === 0 && <option value="">无可用配置</option>}
                {providers.map((item) => (
                  <option key={item.id} value={item.id}>{item.name}</option>
                ))}
              </select>
            </label>
            <label className="we-inline-select">
              评审模型
              <select
                aria-label="集成评审模型"
                value={postReviewModel}
                disabled={disabled || !currentPostReviewProvider || currentPostReviewProvider.models.length === 0}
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
            <label className="we-inline-select">
              Effort
              <select
                aria-label="集成评审 Effort"
                value={postReviewEffort}
                disabled={disabled}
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
        <label htmlFor={`we-extra-${watch.id}`}>额外审核说明（可选）</label>
        <textarea
          id={`we-extra-${watch.id}`}
          className="we-textarea"
          rows={2}
          value={extraPrompt}
          disabled={disabled}
          onChange={(event) => setExtraPrompt(event.target.value)}
          placeholder="例如：重点检查移动端布局回归、合入后按项目规范递增版本号…"
        />
      </div>

      {error && <Notice tone="error" onDismiss={() => setError("")}>{error}</Notice>}
      <div className="actions">
        <button type="button" className="btn" disabled={disabled || selected.size === 0} onClick={() => void save()}>
          {saving ? "保存中…" : "保存监听设置"}
        </button>
        <button type="button" className="text-btn" disabled={saving} onClick={onCancel}>取消</button>
      </div>
    </div>
  );
});
