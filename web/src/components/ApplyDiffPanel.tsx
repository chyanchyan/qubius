import { memo, useEffect, useState, type FormEvent } from "react";
import {
  applyProjectDiff,
  EFFORTS,
  type Effort,
  type Provider,
  type Session,
} from "../api";
import { effortOptionLabel } from "../format";
import { Notice } from "../ui";

export interface ApplyDiffPanelProps {
  projectId: string;
  /** 可调用工具的接口列表（纯文本接口不在此列）。 */
  providers: readonly Provider[];
  defaultProviderId: string;
  defaultModel: string;
  defaultEffort: Effort;
  go: (to: string) => void;
  /** 创建成功：项目页据此收起面板、把新会话加入列表并跳转详情。 */
  onCreated: (session: Session) => void;
}

function errorText(reason: unknown, fallback: string): string {
  if (reason instanceof Error && reason.message.trim()) return reason.message;
  return fallback;
}

// BoardPage 每次 SSE 推送都会重渲染；props 不变时用 memo 跳过多余渲染。
export const ApplyDiffPanel = memo(function ApplyDiffPanel({
  projectId,
  providers,
  defaultProviderId,
  defaultModel,
  defaultEffort,
  go,
  onCreated,
}: ApplyDiffPanelProps) {
  const [diff, setDiff] = useState("");
  const [providerId, setProviderId] = useState(defaultProviderId);
  const [model, setModel] = useState(defaultModel);
  const [effort, setEffort] = useState<Effort>(defaultEffort);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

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

  const currentProvider = providers.find((item) => item.id === providerId);

  function chooseProvider(nextProviderId: string): void {
    const provider = providers.find((item) => item.id === nextProviderId);
    setProviderId(nextProviderId);
    setModel(provider?.models[0] ?? "");
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    // 只拿 trim 判空，提交原样文本：diff 行尾空白可能属于内容。
    if (!diff.trim()) {
      setError("请先粘贴要应用的 diff");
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
    setBusy(true);
    setError("");
    try {
      const result = await applyProjectDiff(projectId, {
        diff,
        providerId: provider.id,
        model: resolvedModel,
        effort,
      });
      setDiff("");
      onCreated(result.session);
    } catch (reason) {
      setError(errorText(reason, "应用 diff 失败"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="apply-diff" aria-label="应用diff">
      <div className="ad-head">
        <strong>应用diff</strong>
        <span className="muted">
          创建新会话和 worktree，把 diff 应用到工作区，然后在会话里发送「应用diff成功」和修改文件概要
        </span>
      </div>

      {providers.length === 0 && (
        <Notice tone="warn">
          还没有可调用工具的接口配置，无法应用 diff。
          {" "}
          <button type="button" className="text-btn" onClick={() => go("/settings")}>去设置里添加</button>
        </Notice>
      )}

      {error && <Notice tone="error" onDismiss={() => setError("")}>{error}</Notice>}

      <form className="ad-form" onSubmit={(event) => void onSubmit(event)}>
        <label className="field">
          diff
          <textarea
            className="ad-textarea"
            value={diff}
            rows={10}
            maxLength={8_000_000}
            spellCheck={false}
            disabled={busy}
            placeholder={"diff --git a/src/app.ts b/src/app.ts\nindex 1234567..89abcde 100644\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,3 +1,4 @@\n ..."}
            onChange={(event) => setDiff(event.target.value)}
          />
        </label>

        <div className="ad-grid">
          <div className="field">
            <label htmlFor="ad-provider">接口</label>
            <select
              id="ad-provider"
              value={providerId}
              disabled={busy || providers.length === 0}
              onChange={(event) => chooseProvider(event.target.value)}
            >
              {providers.length === 0 && <option value="">无可用配置</option>}
              {providers.map((item) => (
                <option key={item.id} value={item.id}>{item.name}</option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="ad-model">模型</label>
            <select
              id="ad-model"
              value={model}
              disabled={busy || !currentProvider || currentProvider.models.length === 0}
              onChange={(event) => setModel(event.target.value)}
            >
              {(!currentProvider || currentProvider.models.length === 0) && <option value="">无可用模型</option>}
              {(currentProvider?.models ?? []).map((item) => (
                <option key={item} value={item}>{item}</option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="ad-effort">Effort</label>
            <select
              id="ad-effort"
              value={effort}
              disabled={busy}
              onChange={(event) => setEffort(event.target.value as Effort)}
            >
              {EFFORTS.map((item) => (
                <option key={item} value={item}>{effortOptionLabel(item)}</option>
              ))}
            </select>
          </div>
        </div>

        <div className="actions">
          <button
            type="submit"
            className="btn"
            disabled={busy || !diff.trim() || providers.length === 0 || !providerId || !model}
          >
            {busy ? "正在应用…" : "应用diff"}
          </button>
        </div>
      </form>
    </section>
  );
});
