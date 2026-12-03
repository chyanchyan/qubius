import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  createSkill,
  describeSkillChanges,
  getSkill,
  getSkillInstalls,
  getSkills,
  installSkill,
  isSkillConflict,
  saveSkill,
  setSkillEnabled,
  skillConflictSuggestion,
  skillErrorCode,
  skillSaveRequest,
  uninstallInstalledSkill,
  updateInstalledSkill,
  type InstallSkillRequest,
  type InstallSkillResult,
  type SkillDomain,
  type SkillInstallRecord,
  type SkillList,
  type SkillSummary,
} from "../api-skills";
import { formatRelativeTime } from "../format";
import { InlineLoading, Notice } from "../ui";
import "./SkillsPage.css";

const SKILL_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

function errorText(reason: unknown, fallback: string): string {
  if (reason instanceof Error && reason.message.trim()) return reason.message.trim();
  return fallback;
}

function domainTitle(domain: SkillDomain): string {
  if (domain.kind === "user") return "用户级技能";
  if (domain.kind === "plugin") return "插件技能";
  return `项目 · ${domain.label}`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

/** 冲突提示文案：只有真正刷新成功后才能说“已读取最新内容”。 */
export function skillConflictMessage(refreshed: boolean): string {
  return refreshed
    ? "文件已被其他会话修改，已读取服务端最新内容；普通保存已禁用，请确认覆盖，或点「撤销修改」改用最新内容。"
    : "文件已被其他会话修改，读取最新内容失败；普通保存已禁用，可以重试，或确认覆盖对方的修改。";
}

/** 新建技能时生成的骨架；description 用 JSON 字符串写法，避免 YAML 特殊字符。 */
function skillTemplate(name: string, description: string): string {
  return `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n# ${name}\n\n`;
}

function SkillItem({
  skill,
  install,
  onChanged,
  onInstallsChanged,
}: {
  skill: SkillSummary;
  install?: SkillInstallRecord;
  onChanged: (skill: SkillSummary) => void;
  onInstallsChanged: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [content, setContent] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  /**
   * 当前编辑器内容对应的版本基线。必须来自 getSkill 详情，不能用列表里可能
   * 过期的 skill.updatedAt；冲突刷新后也不自动改它，避免普通保存绕过确认。
   */
  const [baseUpdatedAt, setBaseUpdatedAt] = useState<string | undefined>(undefined);
  /**
   * 保存时发现文件被其它会话改过：保留草稿，提示用户确认覆盖。
   * latest 只在 getSkill 刷新成功后存在，用于「撤销修改」采用最新内容。
   */
  const [conflict, setConflict] = useState<{
    refreshed: boolean;
    latestContent?: string;
    latestUpdatedAt?: string;
  } | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  /** 安装来源技能的更新/卸载状态。 */
  const [updating, setUpdating] = useState(false);
  const [updateError, setUpdateError] = useState("");
  const [updateNotice, setUpdateNotice] = useState("");
  const [localConflict, setLocalConflict] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [removeConflict, setRemoveConflict] = useState(false);
  const [removing, setRemoving] = useState(false);
  const loaded = useRef(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (!open || loaded.current) return;
    loaded.current = true;
    setLoading(true);
    getSkill(skill.domain, skill.dir)
      .then((detail) => {
        if (!mounted.current) return;
        setContent(detail.content);
        setDraft(detail.content);
        setBaseUpdatedAt(detail.skill.updatedAt);
      })
      .catch((reason: unknown) => {
        // 允许重新展开时再试一次。
        loaded.current = false;
        if (mounted.current) setError(errorText(reason, "读取技能内容失败"));
      })
      .finally(() => {
        if (mounted.current) setLoading(false);
      });
  }, [open, skill.domain, skill.dir]);

  async function toggle(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await setSkillEnabled(skill.domain, skill.dir, !skill.enabled);
      if (mounted.current) onChanged(result.skill);
    } catch (reason) {
      if (mounted.current) setError(errorText(reason, skill.enabled ? "停用技能失败" : "启用技能失败"));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  async function save(force = false): Promise<void> {
    if (saving || content === null) return;
    if (!force && draft === content) return;
    const request = skillSaveRequest(baseUpdatedAt, {
      force,
      conflict: conflict !== null,
    });
    // 冲突提示出现后普通保存被拦截；必须点「覆盖保存」或「撤销修改」。
    if (!request.allowed) return;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      // 普通保存使用详情加载时的 updatedAt；覆盖保存省略它，按最新内容写入。
      const result = await saveSkill(skill.domain, skill.dir, draft, {
        expectedUpdatedAt: request.expectedUpdatedAt,
      });
      if (!mounted.current) return;
      setContent(draft);
      setBaseUpdatedAt(result.skill.updatedAt ?? baseUpdatedAt);
      setConflict(null);
      setNotice("已保存，下一轮或新对话生效。");
      onChanged(result.skill);
    } catch (reason) {
      if (!mounted.current) return;
      if (!force && isSkillConflict(reason)) {
        // 刷新详情只更新“可展示的最新内容”，不改保存基线；普通保存因此
        // 仍然会冲突，只有显式覆盖或撤销修改能继续。
        try {
          const detail = await getSkill(skill.domain, skill.dir);
          if (!mounted.current) return;
          setContent(detail.content);
          onChanged(detail.skill);
          setConflict({
            refreshed: true,
            latestContent: detail.content,
            latestUpdatedAt: detail.skill.updatedAt,
          });
        } catch {
          // 详情读取失败时 refreshed=false，提示里不会谎称已刷新。
          if (mounted.current) setConflict({ refreshed: false });
        }
        return;
      }
      setError(errorText(reason, "保存技能失败"));
    } finally {
      if (mounted.current) setSaving(false);
    }
  }

  /** 重新拉取安装来源并覆盖；force 用于确认覆盖本地修改。 */
  async function refreshFromSource(force = false): Promise<void> {
    if (updating) return;
    setUpdating(true);
    setUpdateError("");
    setUpdateNotice("");
    setLocalConflict(false);
    try {
      const result = await updateInstalledSkill(skill.domain, skill.dir, { force });
      if (!mounted.current) return;
      onChanged(result.skill);
      onInstallsChanged();
      if (!result.changed) {
        setUpdateNotice("已是最新版本，没有需要更新的内容。");
      } else {
        const backup = result.backup ? `；旧版本备份在 ${result.backup}` : "";
        setUpdateNotice(`已更新：${describeSkillChanges(result.changes)}${backup}`);
      }
    } catch (reason) {
      if (!mounted.current) return;
      if (!force && skillErrorCode(reason) === "local-modified") {
        setLocalConflict(true);
        return;
      }
      setUpdateError(errorText(reason, "更新技能失败"));
    } finally {
      if (mounted.current) setUpdating(false);
    }
  }

  async function removeInstalled(force = false): Promise<void> {
    if (removing) return;
    setRemoving(true);
    setUpdateError("");
    setUpdateNotice("");
    setRemoveConflict(false);
    try {
      await uninstallInstalledSkill(skill.domain, skill.dir, { force });
      if (mounted.current) onInstallsChanged();
    } catch (reason) {
      if (!mounted.current) return;
      if (!force && skillErrorCode(reason) === "local-modified") {
        setRemoveConflict(true);
        return;
      }
      setUpdateError(errorText(reason, "卸载技能失败"));
      setConfirmRemove(false);
    } finally {
      if (mounted.current) setRemoving(false);
    }
  }

  function discardDraft(): void {
    if (conflict?.latestContent !== undefined) {
      // 刷新成功：采用服务端最新内容，并把基线一起推进。
      setContent(conflict.latestContent);
      setDraft(conflict.latestContent);
      setBaseUpdatedAt(conflict.latestUpdatedAt);
      setNotice("已改用服务端最新内容。");
    } else if (content !== null) {
      setDraft(content);
      setNotice("");
    }
    setConflict(null);
  }

  const dirty = content !== null && draft !== content;
  return (
    <li>
      <details
        className="skill-item"
        open={open}
        onToggle={(event) => setOpen(event.currentTarget.open)}
      >
        <summary className="skill-summary">
          <span className="skill-name">{skill.name}</span>
          {skill.plugin && <span className="skill-chip">{skill.plugin}</span>}
          {install && <span className="skill-chip">已安装</span>}
          {!skill.writable && <span className="skill-chip">只读</span>}
          <span className="skill-description">{skill.description || "没有描述"}</span>
          <span className="skill-state" data-on={skill.enabled}>
            {skill.enabled ? "已启用" : "已停用"}
          </span>
        </summary>
        <div className="skill-body">
          <p className="skill-meta mono">
            {skill.path}
            <span className="skill-meta-size">
              {formatBytes(skill.bytes)}
              {skill.updatedAt ? ` · 更新于 ${formatRelativeTime(skill.updatedAt)}` : ""}
            </span>
          </p>
          {install && (
            <p className="skill-meta skill-install-meta">
              <span>
                来源 {install.source.type === "git" ? install.source.url : install.source.path}
                {install.source.subdir ? ` / ${install.source.subdir}` : ""}
              </span>
              {install.source.type === "git" && install.source.ref && (
                <span>分支 {install.source.ref}</span>
              )}
              {install.commit && <span className="mono">{install.commit.slice(0, 10)}</span>}
              <span>安装于 {formatRelativeTime(install.installedAt)}</span>
            </p>
          )}
          <div className="actions">
            <button type="button" className="btn" disabled={busy} onClick={() => void toggle()}>
              {busy ? "处理中…" : skill.enabled ? "停用" : "启用"}
            </button>
            <span className="muted">
              停用后 agent 看不到这个技能，但文件仍保留在磁盘上。
            </span>
          </div>
          {install && (
            <div className="actions skill-install-actions">
              <button
                type="button"
                className="btn"
                disabled={updating || removing}
                onClick={() => void refreshFromSource(false)}
              >
                {updating ? "更新中…" : "更新"}
              </button>
              {confirmRemove ? (
                <>
                  <button
                    type="button"
                    className="btn btn-danger"
                    disabled={removing}
                    onClick={() => void removeInstalled()}
                  >
                    {removing ? "卸载中…" : "确认卸载"}
                  </button>
                  <button
                    type="button"
                    className="btn"
                    disabled={removing}
                    onClick={() => setConfirmRemove(false)}
                  >
                    取消
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="btn"
                  disabled={updating || removing}
                  onClick={() => setConfirmRemove(true)}
                >
                  卸载
                </button>
              )}
              <span className="muted">
                更新会重新拉取来源；覆盖前自动备份。卸载只删除 qubius 安装记录匹配的目录。
              </span>
            </div>
          )}
          {localConflict && (
            <Notice
              tone="warn"
              action={{ label: "仍要覆盖", onClick: () => void refreshFromSource(true), busy: updating }}
              onDismiss={() => setLocalConflict(false)}
            >
              技能目录里有本地修改，继续更新会覆盖这些修改；覆盖前会把旧版本备份到数据目录的 skill-backups。
            </Notice>
          )}
          {removeConflict && (
            <Notice
              tone="warn"
              action={{ label: "仍要删除", onClick: () => void removeInstalled(true), busy: removing }}
              onDismiss={() => setRemoveConflict(false)}
            >
              目录内容与安装记录不一致（可能有本地修改）。确认后仍可强制删除这个目录。
            </Notice>
          )}
          {updateError && (
            <Notice tone="error" onDismiss={() => setUpdateError("")}>{updateError}</Notice>
          )}
          {updateNotice && (
            <Notice tone="success" onDismiss={() => setUpdateNotice("")}>{updateNotice}</Notice>
          )}
          {loading && <InlineLoading label="正在读取 SKILL.md" />}
          {conflict && (
            <Notice
              tone="warn"
              action={{ label: "覆盖保存", onClick: () => void save(true), busy: saving }}
              onDismiss={() => setConflict(null)}
            >
              {skillConflictMessage(conflict.refreshed)}
            </Notice>
          )}
          {error && (
            <Notice tone="error" onDismiss={() => setError("")}>{error}</Notice>
          )}
          {notice && (
            <Notice tone="success" onDismiss={() => setNotice("")}>{notice}</Notice>
          )}
          {content !== null && (
            <>
              <label className="field skill-editor-field">
                SKILL.md
                <textarea
                  className="skill-editor mono"
                  spellCheck={false}
                  readOnly={!skill.writable}
                  rows={18}
                  value={draft}
                  onChange={(event) => {
                    setDraft(event.target.value);
                    setNotice("");
                  }}
                />
              </label>
              {skill.writable ? (
                <div className="actions skill-editor-actions">
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={saving || !dirty || conflict !== null}
                    onClick={() => void save()}
                  >
                    {saving ? "保存中…" : "保存"}
                  </button>
                  <button
                    type="button"
                    className="btn"
                    disabled={saving || (!dirty && conflict === null)}
                    onClick={discardDraft}
                  >
                    撤销修改
                  </button>
                  <span className="muted skill-editor-count">{draft.length} 字符</span>
                </div>
              ) : (
                <p className="muted">插件技能由插件自己管理，不能在这里编辑；可以切换启用状态。</p>
              )}
            </>
          )}
        </div>
      </details>
    </li>
  );
}

function NewSkillForm({
  domain,
  onCreated,
  onCancel,
}: {
  domain: SkillDomain;
  onCreated: (name: string) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const cleanName = name.trim();
    const cleanDescription = description.trim();
    if (!SKILL_NAME_RE.test(cleanName)) {
      setError("技能名只能包含字母、数字、点、下划线和连字符，且不超过 64 个字符。");
      return;
    }
    if (!cleanDescription) {
      setError("请填写描述。");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await createSkill(domain.id, cleanName, skillTemplate(cleanName, cleanDescription));
      if (mounted.current) onCreated(cleanName);
    } catch (reason) {
      if (mounted.current) setError(errorText(reason, "新建技能失败"));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  return (
    <form className="skill-new" onSubmit={(event) => void submit(event)}>
      <p className="muted">在 {domain.path} 下新建 &lt;技能名&gt;/SKILL.md。</p>
      <div className="skill-new-fields">
        <label className="field">
          技能名
          <input
            value={name}
            autoFocus
            placeholder="例如 my-skill"
            onChange={(event) => {
              setName(event.target.value);
              setError("");
            }}
          />
        </label>
        <label className="field">
          描述
          <input
            value={description}
            placeholder="一句话说明什么时候使用这个技能"
            onChange={(event) => {
              setDescription(event.target.value);
              setError("");
            }}
          />
        </label>
      </div>
      <div className="actions">
        <button type="submit" className="btn-primary" disabled={busy}>
          {busy ? "创建中…" : "创建"}
        </button>
        <button type="button" className="btn" disabled={busy} onClick={onCancel}>取消</button>
      </div>
      {error && <Notice tone="error" onDismiss={() => setError("")}>{error}</Notice>}
    </form>
  );
}

function InstallSkillForm({
  domains,
  onInstalled,
  onCancel,
}: {
  domains: SkillDomain[];
  onInstalled: (result: InstallSkillResult) => void;
  onCancel: () => void;
}) {
  const targets = domains.filter((domain) => domain.writable && domain.kind !== "plugin");
  const [source, setSource] = useState("");
  const [domain, setDomain] = useState(targets[0]?.id ?? "user");
  const [subdir, setSubdir] = useState("");
  const [ref, setRef] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState<{
    message: string;
    suggestedName?: string;
    candidates?: string[];
  } | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  async function submit(overwrite = false, nameOverride?: string): Promise<void> {
    if (busy) return;
    const cleanSource = source.trim();
    if (!cleanSource) {
      setError("请填写 Git 地址、owner/repo 或本地目录。");
      return;
    }
    const input: InstallSkillRequest = {
      source: cleanSource,
      domain,
      ...(subdir.trim() ? { subdir: subdir.trim() } : {}),
      ...(ref.trim() ? { ref: ref.trim() } : {}),
      ...((nameOverride ?? name).trim() ? { name: (nameOverride ?? name).trim() } : {}),
      ...(overwrite ? { overwrite: true } : {}),
    };
    setBusy(true);
    setError("");
    setConflict(null);
    try {
      const result = await installSkill(input);
      if (mounted.current) onInstalled(result);
    } catch (reason) {
      if (!mounted.current) return;
      const code = skillErrorCode(reason);
      if (!overwrite && (code === "skill-exists" || code === "multiple-skills")) {
        const suggestion = skillConflictSuggestion(reason);
        setConflict({
          message: errorText(reason, "安装技能失败"),
          ...(suggestion.suggestedName ? { suggestedName: suggestion.suggestedName } : {}),
          ...(suggestion.candidates ? { candidates: suggestion.candidates } : {}),
        });
      } else {
        setError(errorText(reason, "安装技能失败"));
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  return (
    <form
      className="skill-new skill-install"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <p className="muted">
        从 HTTPS Git 仓库（或 owner/repo 简写）或本地目录安装包含 SKILL.md 的技能。
        只复制文件，不执行仓库里的任何内容。
      </p>
      <label className="field">
        来源
        <input
          value={source}
          autoFocus
          placeholder="https://github.com/owner/repo 或 owner/repo，或本地绝对路径"
          onChange={(event) => {
            setSource(event.target.value);
            setError("");
            setConflict(null);
          }}
        />
      </label>
      <div className="skill-new-fields">
        <label className="field">
          安装到
          <select value={domain} onChange={(event) => setDomain(event.target.value)}>
            {targets.map((target) => (
              <option key={target.id} value={target.id}>{domainTitle(target)}</option>
            ))}
          </select>
        </label>
        <label className="field">
          子目录（可选）
          <input
            value={subdir}
            placeholder="例如 skills/my-skill"
            onChange={(event) => {
              setSubdir(event.target.value);
              setConflict(null);
            }}
          />
        </label>
        <label className="field">
          分支 / 标签（可选）
          <input
            value={ref}
            placeholder="默认分支"
            onChange={(event) => {
              setRef(event.target.value);
              setError("");
            }}
          />
        </label>
        <label className="field">
          目录名（可选）
          <input
            value={name}
            placeholder="默认用 SKILL.md 的 name"
            onChange={(event) => {
              setName(event.target.value);
              setConflict(null);
            }}
          />
        </label>
      </div>
      <div className="actions">
        <button type="submit" className="btn-primary" disabled={busy}>
          {busy ? "安装中…" : "安装"}
        </button>
        <button type="button" className="btn" disabled={busy} onClick={onCancel}>取消</button>
      </div>
      {conflict && (
        <div className="skill-install-conflict">
          <Notice tone="warn" onDismiss={() => setConflict(null)}>{conflict.message}</Notice>
          <div className="actions">
            {conflict.suggestedName && (
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => {
                  setName(conflict.suggestedName!);
                  void submit(false, conflict.suggestedName);
                }}
              >
                改名为 {conflict.suggestedName}
              </button>
            )}
            {conflict.candidates?.map((candidate) => (
              <button
                key={candidate}
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => {
                  setSubdir(candidate);
                  setConflict(null);
                }}
              >
                子目录 {candidate}
              </button>
            ))}
            <button
              type="button"
              className="btn btn-danger"
              disabled={busy}
              onClick={() => void submit(true)}
            >
              覆盖安装
            </button>
          </div>
        </div>
      )}
      {error && <Notice tone="error" onDismiss={() => setError("")}>{error}</Notice>}
    </form>
  );
}

export function SkillsPage() {
  const [data, setData] = useState<SkillList | null>(null);
  const [installs, setInstalls] = useState<Record<string, SkillInstallRecord>>({});
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [creatingDomain, setCreatingDomain] = useState<string | null>(null);
  const [installing, setInstalling] = useState(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const refresh = useCallback(async (): Promise<void> => {
    try {
      const next = await getSkills();
      // 安装记录只用于展示来源和更新/卸载按钮；旧服务端没有这个接口时不影响列表。
      let records: SkillInstallRecord[] = [];
      try {
        records = (await getSkillInstalls()).installs;
      } catch {
        records = [];
      }
      if (!mounted.current) return;
      const map: Record<string, SkillInstallRecord> = {};
      for (const record of records) map[record.id] = record;
      setData(next);
      setInstalls(map);
      setError("");
    } catch (reason) {
      if (mounted.current) setError(errorText(reason, "读取技能列表失败"));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  function applySkill(next: SkillSummary): void {
    setData((current) => {
      if (!current) return current;
      return {
        ...current,
        skills: current.skills.map((item) => (item.id === next.id ? next : item)),
      };
    });
  }

  if (!data) {
    return (
      <section className="page skills-page">
        <h1 tabIndex={-1}>技能</h1>
        <p className="lead">按来源查看和管理磁盘上的 Claude Code 技能。</p>
        {error ? (
          <Notice tone="error" action={{ label: "重试", onClick: () => void refresh() }}>
            {error}
          </Notice>
        ) : (
          <InlineLoading label="正在加载技能" />
        )}
      </section>
    );
  }

  const disabled = data.skills.filter((skill) => !skill.enabled).length;
  return (
    <section className="page skills-page">
      <h1 tabIndex={-1}>技能</h1>
      <p className="lead">
        按来源域查看和管理 Claude Code 技能。停用只会把技能从 agent 的技能列表里去掉，不会删除文件；
        保存或切换后，改动对下一轮或新对话生效。这里只显示磁盘上的技能。
      </p>
      {error && (
        <Notice tone="error" action={{ label: "重试", onClick: () => void refresh() }} onDismiss={() => setError("")}>
          {error}
        </Notice>
      )}
      {message && <Notice tone="success" onDismiss={() => setMessage("")}>{message}</Notice>}
      <div className="skills-toolbar">
        <p className="skills-summary">
          共 {data.skills.length} 个技能
          {disabled > 0 ? `，已停用 ${disabled} 个` : "，全部启用"}
          {Object.keys(installs).length > 0 ? `，其中 ${Object.keys(installs).length} 个由安装记录管理` : ""}
        </p>
        <button
          type="button"
          className="btn-primary"
          onClick={() => setInstalling((current) => !current)}
        >
          {installing ? "取消安装" : "安装技能"}
        </button>
      </div>
      {installing && (
        <InstallSkillForm
          domains={data.domains}
          onCancel={() => setInstalling(false)}
          onInstalled={(result) => {
            setInstalling(false);
            setMessage(
              result.renamed
                ? `已安装技能 ${result.skill.name}（目录 ${result.skill.dir}）。`
                : `已安装技能 ${result.skill.name}。`,
            );
            void refresh();
          }}
        />
      )}
      {data.domains.map((domain) => {
        const skills = data.skills.filter((skill) => skill.domain === domain.id);
        return (
          <section className="skill-domain" key={domain.id}>
            <header className="skill-domain-head">
              <div className="skill-domain-title">
                <h2>{domainTitle(domain)}</h2>
                <p className="mono skill-domain-path">
                  {domain.path}
                  {!domain.available ? "（目录还不存在）" : ""}
                </p>
              </div>
              <span className="skill-domain-count">{skills.length} 个</span>
              {domain.writable && (
                <button
                  type="button"
                  className="btn"
                  onClick={() => setCreatingDomain((current) => current === domain.id ? null : domain.id)}
                >
                  {creatingDomain === domain.id ? "取消新建" : "新建技能"}
                </button>
              )}
            </header>
            {creatingDomain === domain.id && (
              <NewSkillForm
                domain={domain}
                onCancel={() => setCreatingDomain(null)}
                onCreated={(name) => {
                  setCreatingDomain(null);
                  setMessage(`已创建技能 ${name}。`);
                  void refresh();
                }}
              />
            )}
            {skills.length === 0 ? (
              <p className="muted">这个来源域还没有技能。</p>
            ) : (
              <ul className="skill-list">
                {skills.map((skill) => (
                  <SkillItem
                    key={skill.id}
                    skill={skill}
                    install={installs[skill.id]}
                    onChanged={applySkill}
                    onInstallsChanged={() => void refresh()}
                  />
                ))}
              </ul>
            )}
          </section>
        );
      })}
    </section>
  );
}
