import { useCallback, useEffect, useState, type FormEvent } from "react";
import {
  addProject,
  addProjectRoot,
  createRepo,
  deleteProject,
  getProjects,
  PERMISSION_LABEL,
  projectRootSuggestion,
  saveProjectOrder,
  saveProjectSwarmMaxUnits,
  type Project,
} from "../api";
import {
  canReplaceProjectContext,
  getProjectContext,
  parseResources,
  PROJECT_CONTEXT_LIMITS,
  projectContextLimitError,
  saveProjectContext,
} from "../api-project-context";
import {
  normalizeSwarmMaxUnits,
  parseSwarmMaxUnitsInput,
  SWARM_MAX_UNITS_MAX,
  SWARM_MAX_UNITS_MIN,
} from "../project-swarm";
import { Notice, Skeleton, useDialogs } from "../ui";
import { FolderBrowser } from "./FolderBrowser";

const LOAD_ERROR_FALLBACK = "请检查网络或服务器状态";

function errorText(reason: unknown, fallback: string): string {
  return reason instanceof Error && reason.message ? reason.message : fallback;
}

/** 目录选择按钮上的文件夹图标，和顶栏图标一样跟随 currentColor。 */
function FolderIcon() {
  return (
    <svg
      className="project-manage-browse-icon"
      viewBox="0 0 16 16"
      aria-hidden="true"
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M1.75 4.5c0-.55.45-1 1-1h2.9l1.5 1.5h5.1c.55 0 1 .45 1 1v5.5c0 .55-.45 1-1 1H2.75c-.55 0-1-.45-1-1z" />
    </svg>
  );
}

/**
 * 单个项目的 swarm 单元上限：失焦或回车时保存，非法输入不保存并提示。
 * 只影响 swarm 拆解，不碰全局并发上限或 prl 的拆解参数。
 */
function SwarmLimitEditor({
  project,
  onSaved,
}: {
  project: Project;
  onSaved?: (value: number) => void;
}) {
  const current = normalizeSwarmMaxUnits(project.swarmMaxUnits);
  const [value, setValue] = useState(String(current));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    setValue(String(normalizeSwarmMaxUnits(project.swarmMaxUnits)));
  }, [project.swarmMaxUnits]);

  async function save() {
    if (busy) return;
    const parsed = parseSwarmMaxUnitsInput(value);
    // 非法输入只提示、不落库，避免把用户当前的配置悄悄改成默认 8。
    if (parsed.error) {
      setError(parsed.error);
      return;
    }
    setValue(String(parsed.value));
    setError("");
    // 没有改值时不重复请求。
    if (parsed.value === current) return;
    setBusy(true);
    try {
      const { project: updated } = await saveProjectSwarmMaxUnits(project.id, parsed.value);
      const saved = normalizeSwarmMaxUnits(updated.swarmMaxUnits);
      setValue(String(saved));
      setError("");
      onSaved?.(saved);
    } catch (reason) {
      setValue(String(current));
      setError(errorText(reason, "保存失败，请检查服务器状态"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <label className="project-manage-swarm" title="swarm 工作流最多拆成几个单元（默认 8）；不影响 prl">
      swarm 单元上限
      <input
        type="number"
        min={SWARM_MAX_UNITS_MIN}
        max={SWARM_MAX_UNITS_MAX}
        step={1}
        value={value}
        disabled={busy}
        aria-label="swarm 单元上限"
        onChange={(event) => setValue(event.target.value)}
        onBlur={() => void save()}
        onKeyDown={(event) => {
          if (event.key !== "Enter") return;
          event.preventDefault();
          event.currentTarget.blur();
        }}
      />
      {busy ? <span className="muted">保存中…</span> : null}
      {error && <span className="project-manage-swarm-error" role="alert">{error}</span>}
    </label>
  );
}

/**
 * 单个项目的持久上下文编辑：一段文本加一组资料路径/链接，保存后每次对话自动注入
 * 系统提示。资料只作为路径提示交给模型，服务端不读取文件内容。
 */
function ProjectContextEditor({
  projectId,
  onDirtyChange,
  onSaved,
}: {
  projectId: string;
  onDirtyChange?: (dirty: boolean) => void;
  /** 保存/清空成功后回报当前是否已有配置，用于更新列表徽标。 */
  onSaved?: (configured: boolean) => void;
}) {
  const dialogs = useDialogs();
  const [text, setText] = useState("");
  const [resources, setResources] = useState("");
  const [updatedAt, setUpdatedAt] = useState("");
  const [loading, setLoading] = useState(true);
  // 只有真的读到过服务端记录才允许保存：PUT 是整体替换，拿着一套因为加载失败而
  // 空着的表单点保存会把已存的上下文和资料覆盖掉，服务端没有备份可恢复。
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [retryToken, setRetryToken] = useState(0);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  // 加载成功（或保存成功）时的原始值，用来判断有没有未保存的修改。
  const [snapshot, setSnapshot] = useState<{ text: string; resources: string } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    getProjectContext(projectId, controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        const nextText = data.context.text;
        const nextResources = data.context.resources.join("\n");
        setText(nextText);
        setResources(nextResources);
        setSnapshot({ text: nextText, resources: nextResources });
        setUpdatedAt(data.context.updatedAt);
        setLoadError("");
        setLoaded(true);
        setLoading(false);
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return;
        setLoadError(errorText(reason, LOAD_ERROR_FALLBACK));
        setLoaded(false);
        setLoading(false);
      });
    return () => controller.abort();
  }, [projectId, retryToken]);

  const dirty = snapshot !== null && (text !== snapshot.text || resources !== snapshot.resources);

  // 把未保存状态上报给管理者，收起/切换/关闭时据此确认。
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  async function save(next: { text: string; resources: string[] }) {
    // 守卫按本次要发送的负载判断：清空发的是空内容，不受当前表单超限影响。
    const limit = projectContextLimitError(next);
    if (!canReplaceProjectContext({ loaded, busy, overLimit: limit !== "" })) {
      if (limit) setError(limit);
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const { context } = await saveProjectContext(projectId, next);
      const savedResources = context.resources.join("\n");
      setText(context.text);
      setResources(savedResources);
      // 保存后以服务端返回的内容为新快照，并让上层知道已经没有未保存修改。
      setSnapshot({ text: context.text, resources: savedResources });
      setUpdatedAt(context.updatedAt);
      // 列表里的「已配置上下文」徽标跟着保存结果即时更新。
      onSaved?.(Boolean(context.text.trim() || context.resources.length > 0));
      // 下一轮对话才会读到新内容：进行中的那一轮用的是启动时的系统提示。
      setNotice(context.updatedAt ? "已保存，下一轮对话生效。" : "已清空上下文。");
    } catch (reason) {
      setError(errorText(reason, "保存失败，请检查服务器日志"));
    } finally {
      setBusy(false);
    }
  }

  async function clearContext() {
    if (!canReplaceProjectContext({ loaded, busy })) return;
    const confirmed = await dialogs.confirm({
      title: "清空上下文",
      message: "清空这个项目的上下文和资料？清空后无法恢复。",
      confirmLabel: "清空",
      danger: true,
    });
    if (!confirmed) return;
    await save({ text: "", resources: [] });
  }

  if (loading) {
    return (
      <div className="project-context-body" role="status" aria-live="polite">
        <Skeleton lines={2} />
        <span className="visually-hidden">正在加载项目上下文…</span>
      </div>
    );
  }

  // 加载失败时不渲染表单：避免用户以为「还没有保存过」，一次保存就覆盖掉已有内容。
  if (!loaded) {
    return (
      <div className="project-context-body">
        <Notice tone="error">无法加载上下文：{loadError || LOAD_ERROR_FALLBACK}</Notice>
        <p className="project-manage-add-hint">
          没读到当前内容前不能保存，否则会覆盖这个项目已存的上下文。
        </p>
        <div className="project-manage-add-actions">
          <button className="btn" type="button" onClick={() => setRetryToken((value) => value + 1)}>
            重试
          </button>
        </div>
      </div>
    );
  }

  const parsed = parseResources(resources);
  // 具体说明是哪一项超限，否则「保存」置灰后用户不知道要改什么。
  const overLimit = projectContextLimitError({ text, resources: parsed });
  const empty = !text.trim() && parsed.length === 0;

  return (
    <div className="project-context-body">
      {notice && <Notice tone="success" onDismiss={() => setNotice("")}>{notice}</Notice>}
      {error && <Notice tone="error" onDismiss={() => setError("")}>{error}</Notice>}
      <label className="field">
        上下文
        <textarea
          className="project-context-text"
          value={text}
          rows={5}
          placeholder="这个项目的长期背景：技术栈、约定、注意事项…"
          onChange={(event) => {
            setText(event.target.value);
            setNotice("");
          }}
        />
      </label>
      <label className="field">
        资料路径 / 链接（每行一条）
        <textarea
          className="project-context-text mono"
          value={resources}
          rows={4}
          placeholder={"docs/architecture.md\nhttps://example.com/wiki"}
          onChange={(event) => {
            setResources(event.target.value);
            setNotice("");
          }}
        />
      </label>
      <p className="project-manage-add-hint">
        保存后每次新开的对话轮次都会注入这段上下文；资料只作为路径提示，模型需要时自己打开。
        上下文最多 {PROJECT_CONTEXT_LIMITS.text} 字，资料最多 {PROJECT_CONTEXT_LIMITS.resources} 条、每条 {PROJECT_CONTEXT_LIMITS.resource} 字。
        {" "}
        {updatedAt ? `最近保存：${new Date(updatedAt).toLocaleString()}` : "还没有保存过。"}
      </p>
      {overLimit && <p className="error" role="alert">{overLimit}</p>}
      <div className="project-manage-add-actions">
        <button
          className="btn btn-primary"
          type="button"
          disabled={!canReplaceProjectContext({ loaded, busy, overLimit: overLimit !== "" })}
          onClick={() => void save({ text: text.trim(), resources: parsed })}
        >
          {busy ? "保存中…" : "保存"}
        </button>
        <button
          className="btn"
          type="button"
          disabled={!canReplaceProjectContext({ loaded, busy }) || empty}
          onClick={() => void clearContext()}
        >
          清空
        </button>
      </div>
    </div>
  );
}

/**
 * 项目列表的管理面板（主页「管理项目」弹窗里）：管理跟踪的仓库条目，支持增删，
 * 也可以在机器上新建 git 仓库并直接加入列表。
 * 只增删运行期项目文件里的条目；config.yaml 项目和内置项目只展示，不能在这里删。
 */
export function ProjectManager({
  onChange,
  initialContextId = "",
  onContextDirtyChange,
}: {
  onChange?: () => void;
  /** 从看板入口带过来的项目 id：直接展开该项目的上下文编辑。 */
  initialContextId?: string;
  /** 上下文的未保存状态：关闭管理弹窗时据此确认。 */
  onContextDirtyChange?: (dirty: boolean) => void;
}) {
  const dialogs = useDialogs();
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [reloadToken, setReloadToken] = useState(0);
  const [form, setForm] = useState<null | "add" | "create">(null);
  /** 打开目录选择弹窗的字段：添加仓库的路径，或新建仓库的母目录。 */
  const [browseTarget, setBrowseTarget] = useState<null | "path" | "parent">(null);
  const [draft, setDraft] = useState({ path: "" });
  const [addError, setAddError] = useState("");
  const [addBusy, setAddBusy] = useState(false);
  const [createDraft, setCreateDraft] = useState({ name: "", parent: "" });
  const [createError, setCreateError] = useState("");
  const [createBusy, setCreateBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [removingId, setRemovingId] = useState<string | null>(null);
  /** 调整顺序请求进行中：禁用上移/下移，避免并发保存覆盖另一条顺序。 */
  const [ordering, setOrdering] = useState(false);
  // 一次只展开一个项目的上下文编辑，避免同时拉多份请求、也省纵向空间。
  // 初始值可以是列表里还没有的项目 id：渲染时只有匹配的项目才会展开。
  const [contextId, setContextId] = useState<string | null>(initialContextId || null);
  const [contextDirty, setContextDirty] = useState(false);
  // 已保存过上下文（文本或资料非空）的项目，用来在列表里一眼看出来。
  const [contextConfigured, setContextConfigured] = useState<ReadonlySet<string>>(() => new Set());

  const handleContextDirty = useCallback(
    (dirty: boolean) => {
      setContextDirty(dirty);
      onContextDirtyChange?.(dirty);
    },
    [onContextDirtyChange],
  );

  const handleContextSaved = useCallback((projectId: string, configured: boolean) => {
    setContextConfigured((current) => {
      if (current.has(projectId) === configured) return current;
      const next = new Set(current);
      if (configured) next.add(projectId);
      else next.delete(projectId);
      return next;
    });
  }, []);

  async function loadContextConfigured(list: Project[], signal: AbortSignal) {
    // 项目数量少，一次性并发读取；单个失败静默忽略，不打断项目列表。
    const results = await Promise.allSettled(
      list.map((project) => getProjectContext(project.id, signal)),
    );
    if (signal.aborted) return;
    const configured = new Set<string>();
    results.forEach((result, index) => {
      if (result.status !== "fulfilled") return;
      const { text, resources } = result.value.context;
      if (text.trim() || resources.length > 0) configured.add(list[index].id);
    });
    setContextConfigured(configured);
  }

  useEffect(() => {
    const controller = new AbortController();
    getProjects(controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        setProjects(data.projects);
        setLoadError("");
        void loadContextConfigured(data.projects, controller.signal);
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return;
        setLoadError(errorText(reason, LOAD_ERROR_FALLBACK));
      });
    return () => controller.abort();
  }, [reloadToken]);

  async function toggleContext(projectId: string) {
    const open = contextId === projectId;
    if (!open && !contextDirty) {
      setContextId(projectId);
      return;
    }
    if (contextDirty) {
      const confirmed = await dialogs.confirm({
        title: "放弃未保存的修改",
        message: "放弃未保存的上下文修改？",
        confirmLabel: "放弃",
        danger: true,
      });
      if (!confirmed) return;
    }
    handleContextDirty(false);
    setContextId(open ? null : projectId);
  }

  /**
   * 目标路径被项目根目录拦住时，弹窗让用户确认把建议的根目录加入白名单，
   * 确认后重试一次；取消或其它错误保持原样抛给调用方展示。
   */
  async function allowRootAndRetry<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (reason) {
      const suggestion = projectRootSuggestion(reason);
      if (!suggestion) throw reason;
      const confirmed = await dialogs.confirm({
        title: "允许这个项目根目录",
        message:
          `目标路径不在允许的项目根目录内：\n${suggestion.path}\n\n`
          + `要把「${suggestion.root}」加入允许的项目根目录并重试吗？`
          + "加入后该目录下的项目都可以添加。",
        confirmLabel: "添加并重试",
      });
      if (!confirmed) throw reason;
      await addProjectRoot(suggestion.root);
      // 只重试一次：再次被拒（例如软链接指向别处）按普通错误展示。
      return await action();
    }
  }

  async function onAdd(event: FormEvent) {
    event.preventDefault();
    if (addBusy) return;
    setAddBusy(true);
    setAddError("");
    setError("");
    try {
      const { project } = await allowRootAndRetry(() => addProject({
        path: draft.path.trim(),
      }));
      setProjects((current) => (current ? [...current, project] : [project]));
      setNotice(`已添加「${project.name}」；无需重启，刷新页面后仍保留。`);
      setDraft({ path: "" });
      setForm(null);
      onChange?.();
    } catch (reason) {
      setAddError(errorText(reason, "添加失败，请检查服务器日志"));
    } finally {
      setAddBusy(false);
    }
  }

  async function onCreate(event: FormEvent) {
    event.preventDefault();
    if (createBusy) return;
    setCreateBusy(true);
    setCreateError("");
    setError("");
    try {
      const { project } = await allowRootAndRetry(() => createRepo({
        name: createDraft.name.trim(),
        parent: createDraft.parent.trim(),
      }));
      setProjects((current) => (current ? [...current, project] : [project]));
      setNotice(`已创建仓库「${project.name}」：${project.path}`);
      setCreateDraft({ name: "", parent: "" });
      setForm(null);
      onChange?.();
    } catch (reason) {
      setCreateError(errorText(reason, "创建失败，请检查服务器日志"));
    } finally {
      setCreateBusy(false);
    }
  }

  async function onRemove(project: Project) {
    if (!project.removable || removingId !== null) return;
    const confirmed = await dialogs.confirm({
      title: "移除项目",
      message: `从跟踪列表移除「${project.name}」？不会删除磁盘上的仓库或已有对话记录。`,
      confirmLabel: "移除",
      danger: true,
    });
    if (!confirmed) return;
    setRemovingId(project.id);
    setError("");
    try {
      await deleteProject(project.id);
      setProjects((current) => (current ? current.filter((item) => item.id !== project.id) : current));
      setContextConfigured((current) => {
        if (!current.has(project.id)) return current;
        const next = new Set(current);
        next.delete(project.id);
        return next;
      });
      // 被移除的项目如果正展开着上下文编辑器，编辑器会随列表一起消失；
      // 同步清掉选中和 dirty 状态，避免之后关闭弹窗时弹出无意义的放弃确认。
      if (contextId === project.id) {
        setContextId(null);
        handleContextDirty(false);
      }
      setNotice(`已移除「${project.name}」。`);
      onChange?.();
    } catch (reason) {
      setError(errorText(reason, "移除失败，请检查服务器日志"));
    } finally {
      setRemovingId(null);
    }
  }

  // 内置「普通对话」放最前面，和项目列表页保持一致的顺序；其余项目按服务端返回的顺序。
  const ordered = projects
    ? [...projects].sort((a, b) => Number(b.builtin) - Number(a.builtin))
    : null;

  /** 上移/下移一个项目并保存整个列表的新顺序；内置项目固定在最前，不参与移动。 */
  async function moveProject(project: Project, delta: -1 | 1) {
    if (!ordered || ordering || project.builtin) return;
    const from = ordered.findIndex((item) => item.id === project.id);
    const to = from + delta;
    if (from < 0 || to < 0 || to >= ordered.length) return;
    if (ordered[to]?.builtin) return;
    const next = [...ordered];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    const previous = projects;
    setProjects(next);
    setOrdering(true);
    setError("");
    setNotice("");
    try {
      const saved = await saveProjectOrder(next.map((item) => item.id));
      setProjects(saved.projects);
      setNotice(`已调整「${moved.name}」的顺序。`);
      onChange?.();
    } catch (reason) {
      setProjects(previous);
      setError(errorText(reason, "调整顺序失败，请检查服务器状态"));
    } finally {
      setOrdering(false);
    }
  }

  const addDisabled = addBusy || !draft.path.trim();
  const createDisabled = createBusy || !createDraft.name.trim() || !createDraft.parent.trim();

  return (
    <div className="project-manage">
      <p className="project-manage-lead">
        每个项目可以配置长期上下文和资料，保存后每次新开的对话都会注入；展开列表里的「上下文」编辑。
        列表里的项目可以用「上移 / 下移」调整顺序，内置项目固定在最前。
        config.yaml 里定义的项目和内置项目需要改配置后重启。
      </p>
      {notice && <Notice tone="success" onDismiss={() => setNotice("")}>{notice}</Notice>}
      {error && <Notice tone="error" onDismiss={() => setError("")}>{error}</Notice>}
      <div className="project-manage-add">
        {form === "add" ? (
          <form className="project-manage-add-form" onSubmit={(event) => void onAdd(event)}>
            <div className="project-manage-add-grid project-manage-add-single">
              <div className="field">
                <label htmlFor="project-manage-add-path">路径</label>
                <div className="project-manage-path-row">
                  <input
                    id="project-manage-add-path"
                    value={draft.path}
                    placeholder="/home/you/repo"
                    autoComplete="off"
                    onChange={(event) => setDraft({ path: event.target.value })}
                  />
                  <button
                    className="btn project-manage-browse"
                    type="button"
                    disabled={addBusy}
                    title="选择文件夹"
                    aria-label="选择文件夹"
                    onClick={() => setBrowseTarget("path")}
                  >
                    <FolderIcon />
                    浏览…
                  </button>
                </div>
              </div>
            </div>
            <p className="project-manage-add-hint">
              名称取 git 仓库名，id 由名称自动生成。路径必须在运行服务的开发机上；目录不存在时会自动创建并初始化 git 仓库，已存在的目录必须是 git 仓库。可以点「浏览…」选择整台机器上的文件夹；如果不在允许的项目根目录内，添加时会提示把所在目录加入白名单并重试。添加后立即出现在项目列表里，重启后仍保留。
            </p>
            {addError && <p className="error" role="alert">{addError}</p>}
            <div className="project-manage-add-actions">
              <button className="btn btn-primary" type="submit" disabled={addDisabled}>
                {addBusy ? "添加中…" : "添加"}
              </button>
              <button
                className="btn"
                type="button"
                disabled={addBusy}
                onClick={() => {
                  setForm(null);
                  setAddError("");
                }}
              >
                取消
              </button>
            </div>
          </form>
        ) : form === "create" ? (
          <form className="project-manage-add-form" onSubmit={(event) => void onCreate(event)}>
            <div className="project-manage-add-grid project-manage-create-grid">
              <label className="field">
                仓库名称
                <input
                  value={createDraft.name}
                  placeholder="例如 demo"
                  autoComplete="off"
                  onChange={(event) => setCreateDraft((current) => ({ ...current, name: event.target.value }))}
                />
              </label>
              <div className="field">
                <label htmlFor="project-manage-create-parent">目录路径（母目录）</label>
                <div className="project-manage-path-row">
                  <input
                    id="project-manage-create-parent"
                    value={createDraft.parent}
                    placeholder="/home/you/projects（不要带仓库名）"
                    autoComplete="off"
                    onChange={(event) => setCreateDraft((current) => ({ ...current, parent: event.target.value }))}
                  />
                  <button
                    className="btn project-manage-browse"
                    type="button"
                    disabled={createBusy}
                    title="选择文件夹"
                    aria-label="选择文件夹"
                    onClick={() => setBrowseTarget("parent")}
                  >
                    <FolderIcon />
                    浏览…
                  </button>
                </div>
              </div>
            </div>
            <p className="project-manage-add-hint">
              可以点「浏览…」选择母目录；如果不在允许的项目根目录内，创建时会提示加入白名单并重试。会在
              {" "}
              <span className="mono">
                {createDraft.parent.trim() || "<目录路径>"}/{createDraft.name.trim() || "<仓库名称>"}
              </span>
              {" "}
              创建目录并初始化 git 仓库（一个空初始提交），然后加入项目列表。母目录必须已存在，目标目录不能已存在。
            </p>
            {createError && <p className="error" role="alert">{createError}</p>}
            <div className="project-manage-add-actions">
              <button className="btn btn-primary" type="submit" disabled={createDisabled}>
                {createBusy ? "创建中…" : "创建"}
              </button>
              <button
                className="btn"
                type="button"
                disabled={createBusy}
                onClick={() => {
                  setForm(null);
                  setCreateError("");
                }}
              >
                取消
              </button>
            </div>
          </form>
        ) : (
          <div className="project-manage-add-actions">
            <button
              className="btn"
              type="button"
              onClick={() => {
                setForm("add");
                setNotice("");
              }}
            >
              添加已有仓库
            </button>
            <button
              className="btn"
              type="button"
              onClick={() => {
                setForm("create");
                setNotice("");
              }}
            >
              新建仓库
            </button>
          </div>
        )}
      </div>
      {browseTarget && (
        <FolderBrowser
          title={browseTarget === "parent" ? "选择母目录" : "选择项目目录"}
          initialPath={browseTarget === "parent" ? createDraft.parent : draft.path}
          confirmLabel={browseTarget === "parent" ? "使用此目录" : "选择此目录"}
          onPick={(selected) => {
            if (browseTarget === "parent") {
              setCreateDraft((current) => ({ ...current, parent: selected }));
            } else {
              setDraft({ path: selected });
            }
            setBrowseTarget(null);
          }}
          onClose={() => setBrowseTarget(null)}
        />
      )}
      {loadError ? (
        <div className="project-manage-error">
          <Notice tone="error" onDismiss={() => setLoadError("")}>
            无法加载项目列表：{loadError}
          </Notice>
          <button
            className="btn"
            type="button"
            onClick={() => {
              setLoadError("");
              setReloadToken((value) => value + 1);
            }}
          >
            重试
          </button>
        </div>
      ) : ordered ? (
        ordered.length === 0 ? (
          <p className="muted">还没有项目。</p>
        ) : (
          <ul className="project-manage-list">
            {ordered.map((project, index) => {
              const canMoveUp = !ordering
                && !project.builtin
                && index > 0
                && !ordered[index - 1]?.builtin;
              const canMoveDown = !ordering
                && !project.builtin
                && index < ordered.length - 1;
              const source = project.builtin
                ? "内置"
                : project.removable
                  ? "运行期添加"
                  : "config.yaml";
              const removeHint = project.builtin
                ? "内置项目不能删除"
                : project.removable
                  ? "从跟踪列表移除"
                  : "来自 config.yaml，请修改配置文件后重启";
              const contextOpen = contextId === project.id;
              return (
                <li key={project.id} className="project-manage-item" data-available={project.available}>
                  <div className="project-manage-row">
                  <div className="project-manage-main">
                    <div className="project-manage-title">
                      <strong>{project.name}</strong>
                      <span className="mono muted">{project.id}</span>
                      {contextConfigured.has(project.id) && (
                        <span className="project-manage-badge project-context-badge">已配置上下文</span>
                      )}
                      {!project.available && <span className="project-manage-badge">不可用</span>}
                    </div>
                    <span className="project-manage-path mono" title={project.path}>{project.path}</span>
                    <span className="project-manage-meta">
                      {PERMISSION_LABEL[project.permission]} · {source}{project.isolated ? " · 独立目录" : ""}
                    </span>
                    <SwarmLimitEditor
                      project={project}
                      onSaved={(value) => {
                        setProjects((current) => current?.map((item) => (
                          item.id === project.id ? { ...item, swarmMaxUnits: value } : item
                        )) ?? current);
                      }}
                    />
                  </div>
                  <div className="project-manage-actions">
                    <button
                      type="button"
                      className="text-btn"
                      disabled={!canMoveUp}
                      title={project.builtin ? "内置项目固定在最前" : "上移"}
                      aria-label={`上移「${project.name}」`}
                      onClick={() => void moveProject(project, -1)}
                    >
                      上移
                    </button>
                    <button
                      type="button"
                      className="text-btn"
                      disabled={!canMoveDown}
                      title={project.builtin ? "内置项目固定在最前" : "下移"}
                      aria-label={`下移「${project.name}」`}
                      onClick={() => void moveProject(project, 1)}
                    >
                      下移
                    </button>
                    <button
                      type="button"
                      className="text-btn"
                      aria-expanded={contextOpen}
                      title="编辑每次对话注入的项目上下文"
                      onClick={() => void toggleContext(project.id)}
                    >
                      {contextOpen ? "收起上下文" : "上下文"}
                    </button>
                    <button
                      type="button"
                      className="text-btn danger"
                      disabled={!project.removable || removingId !== null || ordering}
                      title={removeHint}
                      onClick={() => void onRemove(project)}
                    >
                      {removingId === project.id ? "移除中…" : "移除"}
                    </button>
                  </div>
                  </div>
                  {contextOpen && (
                    <ProjectContextEditor
                      projectId={project.id}
                      onDirtyChange={handleContextDirty}
                      onSaved={(configured) => handleContextSaved(project.id, configured)}
                    />
                  )}
                </li>
              );
            })}
          </ul>
        )
      ) : (
        <div className="project-manage-loading" role="status" aria-live="polite">
          <Skeleton lines={3} />
          <span className="visually-hidden">正在加载项目列表…</span>
        </div>
      )}
    </div>
  );
}
