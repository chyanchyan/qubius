import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { EFFORTS, getSettings, type Effort, type Provider } from "../api";
import {
  AGENT_LIMITS,
  createAgent,
  deleteAgent,
  getAgents,
  updateAgent,
  type AgentDraft,
  type AgentProfile,
} from "../api-agents";
import { writeClipboard } from "../clipboard";
import { InlineLoading, Notice, useDialogs } from "../ui";
import "./AgentsPage.css";

function errorText(reason: unknown, fallback: string): string {
  if (reason instanceof Error && reason.message.trim()) return reason.message.trim();
  return fallback;
}

/** 按字符计长，与服务端一致：中文和 emoji 都只算一个字。 */
function charCount(text: string): number {
  return Array.from(text).length;
}

const EFFORT_LABEL: Record<Effort, string> = {
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "超高",
  max: "最高",
};

/** 创建和编辑共用的表单；provider / model / effort 都是可选的默认配置。 */
function AgentForm({
  agent,
  providers,
  onSaved,
  onCancel,
  onDirtyChange,
}: {
  agent?: AgentProfile;
  providers: Provider[];
  onSaved: (agent: AgentProfile) => void;
  onCancel: () => void;
  /** 表单内容与初始值不同（dirty）时通知父组件，用于父级取消按钮的放弃确认。 */
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const [name, setName] = useState(agent?.name ?? "");
  const [description, setDescription] = useState(agent?.description ?? "");
  const [instructions, setInstructions] = useState(agent?.instructions ?? "");
  const [providerId, setProviderId] = useState(agent?.providerId ?? "");
  const [model, setModel] = useState(agent?.model ?? "");
  const [effort, setEffort] = useState<Effort | "">(agent?.effort ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const mounted = useRef(true);
  const dialogs = useDialogs();
  /* 编辑时以打开表单时的值为基准；创建时基准为空。 */
  const initial = useRef({
    name: agent?.name ?? "",
    description: agent?.description ?? "",
    instructions: agent?.instructions ?? "",
    providerId: agent?.providerId ?? "",
    model: agent?.model ?? "",
    effort: agent?.effort ?? "",
  });

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const dirty =
    name !== initial.current.name ||
    description !== initial.current.description ||
    instructions !== initial.current.instructions ||
    providerId !== initial.current.providerId ||
    model !== initial.current.model ||
    effort !== initial.current.effort;

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  const provider = providers.find((item) => item.id === providerId);
  const models = provider?.models ?? [];

  /* 模型只在某个接口下才有意义：换接口时清掉旧模型，服务端也不接受没有接口的模型。 */
  function changeProvider(next: string): void {
    setProviderId(next);
    setModel("");
    setError("");
  }

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const cleanName = name.trim();
    const cleanDescription = description.trim();
    const cleanInstructions = instructions.trim();
    if (!cleanName) {
      setError("请填写名称。");
      return;
    }
    if (charCount(cleanName) > AGENT_LIMITS.name) {
      setError(`名称最多 ${AGENT_LIMITS.name} 个字。`);
      return;
    }
    if (charCount(cleanDescription) > AGENT_LIMITS.description) {
      setError(`描述最多 ${AGENT_LIMITS.description} 个字。`);
      return;
    }
    if (!cleanInstructions) {
      setError("请填写指令：它会在每个使用该 agent 的对话里注入系统提示。");
      return;
    }
    if (charCount(cleanInstructions) > AGENT_LIMITS.instructions) {
      setError(`指令最多 ${AGENT_LIMITS.instructions} 个字。`);
      return;
    }
    const draft: AgentDraft = {
      name: cleanName,
      description: cleanDescription || null,
      instructions: cleanInstructions,
      providerId: providerId || null,
      model: providerId && model ? model : null,
      effort: effort || null,
    };
    setBusy(true);
    setError("");
    try {
      const result = agent ? await updateAgent(agent.id, draft) : await createAgent(draft);
      if (mounted.current) onSaved(result.agent);
    } catch (reason) {
      if (mounted.current) setError(errorText(reason, agent ? "保存 agent 失败" : "创建 agent 失败"));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  async function cancel(): Promise<void> {
    if (busy) return;
    if (dirty) {
      const confirmed = await dialogs.confirm({
        title: "放弃未保存的修改？",
        confirmLabel: "放弃",
        cancelLabel: "继续编辑",
        danger: true,
      });
      if (!confirmed) return;
    }
    onCancel();
  }

  const instructionsLength = charCount(instructions);
  return (
    <form className="agent-form" onSubmit={(event) => void submit(event)}>
      <label className="field">
        名称
        <input
          value={name}
          autoFocus
          placeholder="例如 代码评审员"
          onChange={(event) => {
            setName(event.target.value);
            setError("");
          }}
        />
      </label>
      <label className="field">
        描述（可选）
        <input
          value={description}
          placeholder="一句话说明这个 agent 负责什么"
          onChange={(event) => {
            setDescription(event.target.value);
            setError("");
          }}
        />
      </label>
      <label className="field">
        指令
        <textarea
          className="agent-instructions"
          rows={8}
          value={instructions}
          placeholder="这个 agent 的身份、职责和工作方式；会追加到系统提示里。"
          onChange={(event) => {
            setInstructions(event.target.value);
            setError("");
          }}
        />
        <span className="agent-counter" data-over={instructionsLength > AGENT_LIMITS.instructions}>
          {instructionsLength} / {AGENT_LIMITS.instructions}
        </span>
      </label>
      <div className="agent-form-row">
        <label className="field">
          默认接口
          <select value={providerId} onChange={(event) => changeProvider(event.target.value)}>
            <option value="">不指定</option>
            {providers.map((item) => (
              <option key={item.id} value={item.id}>{item.name}</option>
            ))}
            {providerId && !provider && <option value={providerId}>{providerId}（已不存在）</option>}
          </select>
        </label>
        <label className="field">
          默认模型
          <select
            value={model}
            disabled={!providerId}
            onChange={(event) => {
              setModel(event.target.value);
              setError("");
            }}
          >
            <option value="">不指定</option>
            {models.map((item) => (
              <option key={item} value={item}>{item}</option>
            ))}
            {model && !models.includes(model) && <option value={model}>{model}（不可用）</option>}
          </select>
        </label>
        <label className="field">
          思考强度
          <select value={effort} onChange={(event) => setEffort(event.target.value as Effort | "")}>
            <option value="">不指定</option>
            {EFFORTS.map((item) => (
              <option key={item} value={item}>{EFFORT_LABEL[item]}</option>
            ))}
          </select>
        </label>
      </div>
      <p className="muted">默认配置只在新建对话时预填，新建时仍可修改。</p>
      <div className="actions">
        <button type="submit" className="btn-primary" disabled={busy}>
          {busy ? "保存中…" : agent ? "保存" : "创建"}
        </button>
        <button type="button" className="btn" disabled={busy} onClick={() => void cancel()}>取消</button>
      </div>
      {error && <Notice tone="error" onDismiss={() => setError("")}>{error}</Notice>}
    </form>
  );
}

/** 纯文本接口（agy / cursor）不能单独当主模型跑工具循环，不放进默认接口候选。 */
function usableProviders(providers: Provider[]): Provider[] {
  return providers.filter((item) => item.kind !== "agy" && item.kind !== "cursor");
}

function AgentItem({
  agent,
  providers,
  confirming,
  busy,
  onEdit,
  onAskDelete,
  onCancelDelete,
  onDelete,
}: {
  agent: AgentProfile;
  providers: Provider[];
  confirming: boolean;
  busy: boolean;
  onEdit: () => void;
  onAskDelete: () => void;
  onCancelDelete: () => void;
  onDelete: () => void;
}) {
  /* 接口可能在 agent 保存之后被删掉；列表里如实标出，新建会话时服务端会再校验。 */
  const providerName = agent.providerId
    ? providers.find((item) => item.id === agent.providerId)?.name ?? `${agent.providerId}（已不存在）`
    : undefined;
  const [copyState, setCopyState] = useState<"" | "copied" | "failed">("");
  const copyTimer = useRef<number | undefined>(undefined);
  const [expanded, setExpanded] = useState(false);
  const longInstructions =
    Array.from(agent.instructions).length > 120 || agent.instructions.includes("\n");

  useEffect(() => () => window.clearTimeout(copyTimer.current), []);

  async function copyInstructions(): Promise<void> {
    const ok = await writeClipboard(agent.instructions);
    setCopyState(ok ? "copied" : "failed");
    window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopyState(""), 2000);
  }

  return (
    <li className="agent-item">
      <div className="agent-head">
        <div className="agent-title">
          <h2>{agent.name}</h2>
          {agent.description && <p className="agent-desc">{agent.description}</p>}
        </div>
        {confirming ? (
          <>
            <button type="button" className="btn btn-danger" disabled={busy} onClick={onDelete}>
              {busy ? "删除中…" : "确认删除"}
            </button>
            <button type="button" className="btn" disabled={busy} onClick={onCancelDelete}>取消</button>
          </>
        ) : (
          <>
            <button type="button" className="btn" onClick={onEdit}>编辑</button>
            <button type="button" className="btn" onClick={() => void copyInstructions()}>
              {copyState === "copied" ? "已复制" : copyState === "failed" ? "复制失败" : "复制"}
            </button>
            <button type="button" className="btn" onClick={onAskDelete}>删除</button>
          </>
        )}
      </div>
      <div className="agent-meta">
        {providerName && <span>接口：{providerName}</span>}
        {agent.model && <span>模型：{agent.model}</span>}
        {agent.effort && <span>思考强度：{EFFORT_LABEL[agent.effort]}</span>}
        {!providerName && !agent.effort && <span>未设置默认配置</span>}
      </div>
      <p className="agent-preview" data-expanded={expanded && longInstructions ? "true" : undefined}>
        {agent.instructions}
      </p>
      {longInstructions && (
        <button
          type="button"
          className="text-btn agent-preview-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((current) => !current)}
        >
          {expanded ? "收起" : "展开"}
        </button>
      )}
      {confirming && (
        <p className="muted">删除后，已经用它创建的对话不会报错，只是不再注入这些指令。</p>
      )}
    </li>
  );
}

export function AgentsPage() {
  const [agents, setAgents] = useState<AgentProfile[] | null>(null);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [settingsFailed, setSettingsFailed] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  /* "new" 表示新建表单；否则是正在编辑的 agent id。 */
  const [editing, setEditing] = useState<string | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  /* 当前打开的表单是否有未保存的修改；父级「取消新建」也据此确认。 */
  const [formDirty, setFormDirty] = useState(false);
  const dialogs = useDialogs();
  const mounted = useRef(true);

  const handleDirtyChange = useCallback((dirty: boolean) => setFormDirty(dirty), []);

  function closeForm(): void {
    setFormDirty(false);
    setEditing(null);
  }

  /* 从一条 agent 切到编辑另一条时也要放弃当前表单；和工具栏切换共用同一套确认。 */
  async function startEdit(id: string): Promise<void> {
    if (editing !== null && formDirty) {
      const confirmed = await dialogs.confirm({
        title: "放弃未保存的修改？",
        confirmLabel: "放弃",
        cancelLabel: "继续编辑",
        danger: true,
      });
      if (!confirmed) return;
    }
    setMessage("");
    setConfirmId(null);
    setFormDirty(false);
    setEditing(id);
  }

  /* 工具栏按钮同时负责关闭新建表单和从编辑切到新建，都会丢弃当前表单内容。 */
  async function toggleNew(): Promise<void> {
    if (editing !== null && formDirty) {
      const confirmed = await dialogs.confirm({
        title: "放弃未保存的修改？",
        confirmLabel: "放弃",
        cancelLabel: "继续编辑",
        danger: true,
      });
      if (!confirmed) return;
    }
    setMessage("");
    setFormDirty(false);
    setEditing((current) => (current === "new" ? null : "new"));
  }

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const refresh = useCallback(async (): Promise<void> => {
    try {
      const data = await getAgents();
      if (!mounted.current) return;
      setAgents(data.agents);
      setError("");
    } catch (reason) {
      if (mounted.current) setError(errorText(reason, "读取 agent 列表失败"));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  /* 接口配置只用来填下拉；读取失败不影响 agent 本身的增删改。 */
  useEffect(() => {
    getSettings()
      .then((data) => {
        if (mounted.current) setProviders(data.providers);
      })
      .catch(() => {
        if (mounted.current) setSettingsFailed(true);
      });
  }, []);

  function saved(agent: AgentProfile, created: boolean): void {
    setFormDirty(false);
    setEditing(null);
    setMessage(created ? `已创建 agent ${agent.name}。` : `已保存 agent ${agent.name}。`);
    void refresh();
  }

  async function remove(agent: AgentProfile): Promise<void> {
    if (deletingId) return;
    setDeletingId(agent.id);
    setError("");
    try {
      await deleteAgent(agent.id);
      if (!mounted.current) return;
      setConfirmId(null);
      setMessage(`已删除 agent ${agent.name}。`);
      setAgents((current) => current?.filter((item) => item.id !== agent.id) ?? current);
    } catch (reason) {
      if (mounted.current) {
        setError(errorText(reason, "删除 agent 失败"));
        void refresh();
      }
    } finally {
      if (mounted.current) setDeletingId(null);
    }
  }

  const heading = (
    <>
      <h1 tabIndex={-1}>Agent</h1>
      <p className="lead">
        定义可复用的 agent 身份和默认配置。新建对话时选择它，指令会注入系统提示；
        修改或删除后，进行中的对话从下一轮起生效。
      </p>
    </>
  );

  if (!agents) {
    return (
      <section className="page agents-page">
        {heading}
        {error ? (
          <Notice tone="error" action={{ label: "重试", onClick: () => void refresh() }}>
            {error}
          </Notice>
        ) : (
          <InlineLoading label="正在加载 agent" />
        )}
      </section>
    );
  }

  const providerChoices = usableProviders(providers);
  return (
    <section className="page agents-page">
      {heading}
      {error && (
        <Notice tone="error" action={{ label: "重试", onClick: () => void refresh() }} onDismiss={() => setError("")}>
          {error}
        </Notice>
      )}
      {settingsFailed && (
        <Notice tone="warn" onDismiss={() => setSettingsFailed(false)}>
          读取接口配置失败，默认接口和模型暂时无法选择；其余内容仍可编辑。
        </Notice>
      )}
      {message && <Notice tone="success" onDismiss={() => setMessage("")}>{message}</Notice>}
      <div className="agents-toolbar">
        <p className="agents-summary">共 {agents.length} 个 agent（最多 100 个）</p>
        <button
          type="button"
          className="btn-primary"
          onClick={() => void toggleNew()}
        >
          {editing === "new" ? "取消新建" : "新建 agent"}
        </button>
      </div>
      {editing === "new" && (
        <AgentForm
          providers={providerChoices}
          onSaved={(agent) => saved(agent, true)}
          onCancel={closeForm}
          onDirtyChange={handleDirtyChange}
        />
      )}
      {agents.length === 0 && editing !== "new" ? (
        <p className="agents-empty">还没有 agent。点「新建 agent」写一份身份和指令，之后新建对话时就能选用。</p>
      ) : (
        <ul className="agent-list">
          {agents.map((agent) =>
            editing === agent.id ? (
              <li key={agent.id}>
                <AgentForm
                  agent={agent}
                  providers={providerChoices}
                  onSaved={(next) => saved(next, false)}
                  onCancel={closeForm}
                  onDirtyChange={handleDirtyChange}
                />
              </li>
            ) : (
              <AgentItem
                key={agent.id}
                agent={agent}
                providers={providers}
                confirming={confirmId === agent.id}
                busy={deletingId === agent.id}
                onEdit={() => void startEdit(agent.id)}
                onAskDelete={() => setConfirmId(agent.id)}
                onCancelDelete={() => setConfirmId(null)}
                onDelete={() => void remove(agent)}
              />
            ),
          )}
        </ul>
      )}
    </section>
  );
}
