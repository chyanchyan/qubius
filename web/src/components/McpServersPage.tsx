import { useEffect, useRef, useState } from "react";
import {
  deleteMcpServer,
  getMcpServers,
  saveMcpServer,
  setMcpServerEnabled,
  testMcpServer,
  type McpDomain,
  type McpList,
  type McpServerSummary,
  type McpTestResult,
} from "../api-mcp";
import { formatRelativeTime } from "../format";
import {
  argsToText,
  envRowsToRecord,
  envToRows,
  MCP_TYPE_LABEL,
  testResultSummary,
  textToArgs,
  type EnvRow,
} from "../mcp-page";
import { InlineLoading, Notice } from "../ui";
import { SecretInput } from "../ui/SecretInput";
import "./McpServersPage.css";

function errorText(reason: unknown, fallback: string): string {
  if (reason instanceof Error && reason.message.trim()) return reason.message.trim();
  return fallback;
}

function domainNote(domain: McpDomain): string {
  if (domain.kind === "user") return "~/.claude.json 顶层的 mcpServers，对本机所有项目生效。";
  if (domain.kind === "local") return "~/.claude.json 里这个项目的 mcpServers，只对该项目生效。";
  return "项目根目录的 .mcp.json，通常随仓库共享。";
}

function serverTypeLabel(server: McpServerSummary): string {
  return MCP_TYPE_LABEL[server.type] ?? server.type;
}

function McpServerItem({
  server,
  mask,
  onChanged,
  onDeleted,
}: {
  server: McpServerSummary;
  mask: string;
  onChanged: (server: McpServerSummary) => void;
  onDeleted: (server: McpServerSummary) => void;
}) {
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [command, setCommand] = useState(server.command ?? "");
  const [argsText, setArgsText] = useState(argsToText(server.args));
  const [rows, setRows] = useState<EnvRow[]>([]);
  const [baseUpdatedAt, setBaseUpdatedAt] = useState<string | undefined>(server.updatedAt);
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<McpTestResult | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const seq = useRef(0);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const nextRowId = (): string => `env-${++seq.current}`;

  /** 用服务端最新摘要重置编辑器；保存/刷新后调用。 */
  function resetDraft(next: McpServerSummary): void {
    setCommand(next.command ?? "");
    setArgsText(argsToText(next.args));
    setRows(envToRows(next.env, nextRowId));
    setBaseUpdatedAt(next.updatedAt);
  }

  useEffect(() => {
    if (open && !loaded) {
      resetDraft(server);
      setLoaded(true);
    }
    // 只在第一次展开时初始化；之后以用户草稿为准。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, loaded]);

  async function toggle(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await setMcpServerEnabled(server.domain, server.name, !server.enabled);
      if (mounted.current) onChanged(result.server);
    } catch (reason) {
      if (mounted.current) setError(errorText(reason, server.enabled ? "停用失败" : "启用失败"));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  async function save(): Promise<void> {
    if (saving) return;
    const parsed = envRowsToRecord(rows);
    if (parsed.error) {
      setError(parsed.error);
      return;
    }
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const result = await saveMcpServer(server.domain, server.name, {
        command,
        args: textToArgs(argsText),
        env: parsed.env,
      }, { expectedUpdatedAt: baseUpdatedAt });
      if (!mounted.current) return;
      onChanged(result.server);
      resetDraft(result.server);
      setNotice("已保存；新会话或下一轮重启后生效。");
    } catch (reason) {
      if (mounted.current) setError(errorText(reason, "保存 MCP 配置失败"));
    } finally {
      if (mounted.current) setSaving(false);
    }
  }

  async function runTest(): Promise<void> {
    if (testing) return;
    setTesting(true);
    setError("");
    setTestResult(null);
    try {
      const result = await testMcpServer(server.domain, server.name);
      if (mounted.current) setTestResult(result.result);
    } catch (reason) {
      if (mounted.current) setError(errorText(reason, "测试连通性失败"));
    } finally {
      if (mounted.current) setTesting(false);
    }
  }

  async function remove(): Promise<void> {
    if (busy) return;
    if (!window.confirm(`从 ${server.path} 删除 MCP 服务器「${server.name}」？`)) return;
    setBusy(true);
    setError("");
    try {
      await deleteMcpServer(server.domain, server.name, server.updatedAt);
      if (mounted.current) onDeleted(server);
    } catch (reason) {
      if (mounted.current) setError(errorText(reason, "删除失败"));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  function updateRow(id: string, patch: Partial<Pick<EnvRow, "key" | "value">>): void {
    setRows((current) => current.map((row) => (row.id === id ? { ...row, ...patch } : row)));
    setNotice("");
  }

  const serverEnv = Object.fromEntries(server.env.map((entry) => [entry.key, entry.value]));
  const draftEnv = envRowsToRecord(rows).env;
  const envDirty = JSON.stringify(Object.keys(draftEnv).sort().map((key) => [key, draftEnv[key]]))
    !== JSON.stringify(Object.keys(serverEnv).sort().map((key) => [key, serverEnv[key]]));
  const dirty = loaded && (
    command !== (server.command ?? "")
    || argsText !== argsToText(server.args)
    || envDirty
    || envRowsToRecord(rows).error !== undefined
  );

  // 外部（列表刷新）改了这个条目时，未编辑的编辑器跟随更新；
  // 已编辑时只同步乐观锁时间，避免保存同文件其它条目后把草稿重置掉。
  useEffect(() => {
    if (!loaded) return;
    if (dirty) {
      setBaseUpdatedAt(server.updatedAt);
      return;
    }
    resetDraft(server);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [server.updatedAt]);

  return (
    <li>
      <details
        className="mcp-item"
        open={open}
        onToggle={(event) => setOpen(event.currentTarget.open)}
      >
        <summary className="mcp-summary">
          <span className="mcp-name">{server.name}</span>
          <span className="mcp-chip">{serverTypeLabel(server)}</span>
          {!server.editable && <span className="mcp-chip">只读</span>}
          {server.env.length > 0 && <span className="mcp-chip">{server.env.length} 个环境变量</span>}
          <span className="mcp-description mono">{server.command ?? server.url ?? "配置不完整"}</span>
          <span className="mcp-state" data-on={server.enabled}>
            {server.enabled ? "已启用" : "已停用"}
          </span>
        </summary>
        <div className="mcp-body">
          <p className="mcp-meta mono">
            {server.path}
            {server.updatedAt ? ` · 更新于 ${formatRelativeTime(server.updatedAt)}` : ""}
          </p>
          {server.error && <Notice tone="warn">{server.error}</Notice>}
          <div className="actions">
            <button type="button" className="btn" disabled={busy} onClick={() => void toggle()}>
              {busy ? "处理中…" : server.enabled ? "停用" : "启用"}
            </button>
            <button type="button" className="btn" disabled={testing} onClick={() => void runTest()}>
              {testing ? "测试中…" : "测试连通性"}
            </button>
            {server.deletable && (
              <button type="button" className="btn mcp-danger" disabled={busy} onClick={() => void remove()}>
                删除
              </button>
            )}
            <span className="muted">
              停用只影响之后的会话或下一轮重启，不会中断正在进行的对话；服务器文件保持原样。
            </span>
          </div>
          {testResult && (
            <Notice
              tone={testResult.ok ? "success" : "error"}
              onDismiss={() => setTestResult(null)}
            >
              <span>{testResultSummary(testResult)}</span>
              {testResult.ok && testResult.tools && testResult.tools.length > 0 && (
                <span className="mcp-tools mono">{testResult.tools.join(", ")}</span>
              )}
            </Notice>
          )}
          {error && <Notice tone="error" onDismiss={() => setError("")}>{error}</Notice>}
          {notice && <Notice tone="success" onDismiss={() => setNotice("")}>{notice}</Notice>}
          {server.editable ? (
            <>
              <label className="field">
                command
                <input
                  value={command}
                  spellCheck={false}
                  onChange={(event) => {
                    setCommand(event.target.value);
                    setNotice("");
                  }}
                />
              </label>
              <label className="field">
                args（一行一个参数）
                <textarea
                  className="mono"
                  spellCheck={false}
                  rows={Math.min(Math.max(textToArgs(argsText).length, 3), 8)}
                  value={argsText}
                  onChange={(event) => {
                    setArgsText(event.target.value);
                    setNotice("");
                  }}
                />
              </label>
              <div className="field">
                env
                <div className="mcp-env-rows">
                  {rows.length === 0 && <p className="muted">还没有环境变量。</p>}
                  {rows.map((row) => (
                    <div className="mcp-env-row" key={row.id}>
                      <input
                        className="mono mcp-env-key"
                        placeholder="KEY"
                        spellCheck={false}
                        value={row.key}
                        onChange={(event) => updateRow(row.id, { key: event.target.value })}
                      />
                      <span className="mcp-env-value">
                        <SecretInput
                          className="mono"
                          placeholder="值"
                          spellCheck={false}
                          value={row.value}
                          revealLabel={`环境变量 ${row.key || "值"}`}
                          onChange={(event) => updateRow(row.id, { value: event.target.value })}
                        />
                      </span>
                      <button
                        type="button"
                        className="btn mcp-env-remove"
                        aria-label={`删除环境变量 ${row.key || ""}`}
                        onClick={() => setRows((current) => current.filter((item) => item.id !== row.id))}
                      >
                        移除
                      </button>
                    </div>
                  ))}
                </div>
                <p className="muted mcp-env-hint">
                  读取时只返回掩码；不修改的掩码值保存后仍沿用原密钥，清空某行的键即删除该变量。
                </p>
                <div className="actions">
                  <button
                    type="button"
                    className="btn"
                    onClick={() => setRows((current) => [...current, { id: nextRowId(), key: "", value: "" }])}
                  >
                    添加环境变量
                  </button>
                </div>
              </div>
              <div className="actions">
                <button type="button" className="btn-primary" disabled={saving} onClick={() => void save()}>
                  {saving ? "保存中…" : "保存"}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={saving}
                  onClick={() => {
                    resetDraft(server);
                    setNotice("");
                    setError("");
                  }}
                >
                  撤销修改
                </button>
                {dirty && <span className="muted">测试按钮使用已保存的配置。</span>}
              </div>
            </>
          ) : (
            <>
              <dl className="mcp-readonly">
                {server.command && (
                  <>
                    <dt>command</dt>
                    <dd className="mono">{server.command}</dd>
                  </>
                )}
                {server.args.length > 0 && (
                  <>
                    <dt>args</dt>
                    <dd className="mono">{server.args.join(" ")}</dd>
                  </>
                )}
                {server.url && (
                  <>
                    <dt>url</dt>
                    <dd className="mono">{server.url}</dd>
                  </>
                )}
                {server.env.length > 0 && (
                  <>
                    <dt>env</dt>
                    <dd className="mono">{server.env.map((entry) => entry.key).join(", ")}</dd>
                  </>
                )}
              </dl>
              <p className="muted">{server.readonlyReason ?? "这个条目不能在这里编辑。"}</p>
            </>
          )}
          <p className="muted mcp-mask-hint">编辑时表示原值的掩码：{mask}</p>
        </div>
      </details>
    </li>
  );
}

export function McpServersPage() {
  const [data, setData] = useState<McpList | null>(null);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  async function refresh(): Promise<void> {
    try {
      const next = await getMcpServers();
      if (!mounted.current) return;
      setData(next);
      setError("");
    } catch (reason) {
      if (mounted.current) setError(errorText(reason, "读取 MCP 服务器列表失败"));
    }
  }

  useEffect(() => {
    void refresh();
    // 只在挂载时读取一次；后续刷新由操作触发。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function applyServer(next: McpServerSummary): void {
    setData((current) => {
      if (!current) return current;
      return {
        ...current,
        servers: current.servers.map((item) => (item.id === next.id ? next : item)),
      };
    });
    // 同一配置文件里的其它条目 updatedAt 也变了；重新拉取，避免下一次保存 409。
    void refresh();
  }

  function removeServer(server: McpServerSummary): void {
    setData((current) => {
      if (!current) return current;
      return { ...current, servers: current.servers.filter((item) => item.id !== server.id) };
    });
    setMessage(`已从 ${server.path} 删除 ${server.name}。`);
    void refresh();
  }

  if (!data) {
    return (
      <section className="page mcp-page">
        <h1 tabIndex={-1}>MCP 服务器</h1>
        <p className="lead">合并查看和管理用户级、项目本地、项目级 MCP 配置。</p>
        {error ? (
          <Notice tone="error" action={{ label: "重试", onClick: () => void refresh() }}>
            {error}
          </Notice>
        ) : (
          <InlineLoading label="正在加载 MCP 服务器" />
        )}
      </section>
    );
  }

  const disabled = data.servers.filter((server) => !server.enabled).length;
  return (
    <section className="page mcp-page">
      <h1 tabIndex={-1}>MCP 服务器</h1>
      <p className="lead">
        Claude Code 会从用户级、项目本地和项目 <span className="mono">.mcp.json</span> 读取 MCP 服务器。
        这里合并展示三个来源，编辑直接写入原文件；启用/停用只影响之后的会话或下一轮重启。
      </p>
      {error && (
        <Notice tone="error" action={{ label: "重试", onClick: () => void refresh() }} onDismiss={() => setError("")}>
          {error}
        </Notice>
      )}
      {message && <Notice tone="success" onDismiss={() => setMessage("")}>{message}</Notice>}
      <p className="mcp-summary-line">
        共 {data.servers.length} 个 MCP 服务器
        {disabled > 0 ? `，已停用 ${disabled} 个` : "，全部启用"}
      </p>
      {data.domains.map((domain) => {
        const servers = data.servers.filter((server) => server.domain === domain.id);
        return (
          <section className="mcp-domain" key={domain.id}>
            <header className="mcp-domain-head">
              <div className="mcp-domain-title">
                <h2>{domain.label}</h2>
                <p className="mono mcp-domain-path">
                  {domain.path}
                  {!domain.available && !domain.error ? "（文件还不存在）" : ""}
                </p>
                <p className="muted mcp-domain-note">{domainNote(domain)}</p>
              </div>
              <span className="mcp-domain-count">{servers.length} 个</span>
            </header>
            {domain.error && <Notice tone="warn">{domain.error}</Notice>}
            {servers.length === 0 ? (
              <p className="muted">{domain.error ? "这个来源暂时不可用。" : "这个来源还没有 MCP 服务器。"}</p>
            ) : (
              <ul className="mcp-list">
                {servers.map((server) => (
                  <McpServerItem
                    key={server.id}
                    server={server}
                    mask={data.mask}
                    onChanged={applyServer}
                    onDeleted={removeServer}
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
