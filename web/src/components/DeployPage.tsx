import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  INSTANCE_REFRESH_EVENT,
  PERMISSIONS,
  PERMISSION_LABEL,
  type RequestError,
} from "../api";
import {
  applyDeploy,
  deployBusyKind,
  deployResidualPids,
  getDeployState,
  getDeployStatus,
  getGithubVersion,
  githubRepoAddress,
  isDataDirChangeError,
  isDeployBusyError,
  isDeployResidualError,
  migrateLegacyConfig as migrateLegacyConfigApi,
  saveGithubRepo,
  setLanPassword,
  setLegacyConfigIgnored as setLegacyConfigIgnoredApi,
  updateDeploy,
  type DataDirMigrationResult,
  type DeployConfigFile,
  type DeployForm,
  type DeployJob,
  type DeployOneTimeInfo,
  type DeployPermission,
  type DeployProject,
  type DeployState,
  type GithubVersionState,
  type LegacyConfigCandidate,
} from "../api-deploy";
import {
  DEFAULT_PUBLIC_HOST,
  DEFAULT_PUBLIC_HOST_SECONDARY,
  HOST_RE,
  prepareWizardForm,
  type DeployPhase,
  type WizardMode,
} from "../deploy-wizard";
import { pathIsAbsolute } from "../deploy-path";
import { Dialog, Notice, SecretInput, useDialogs } from "../ui";
import { DeployWizard } from "./DeployWizard";
import { EdgePanel } from "./EdgePanel";
import { Hint } from "./FieldHint";
import { PushSettings } from "./PushSettings";
import "./DeployPage.css";

/* 浏览器 fetch 失败时往往只给出英文 TypeError（Chrome: Failed to fetch，
   Safari: Load failed），统一换成中文后再展示。 */
const NETWORK_ERROR_PATTERN = /failed to fetch|load failed|networkerror|network error|fetch failed|internet connection appears to be offline/i;

/** 数据目录迁移要复制整个目录，给请求留出足够时间，避免大目录迁移时误报超时。 */
const DATA_DIR_MIGRATION_TIMEOUT_MS = 10 * 60_000;

function readableError(reason: unknown, fallback: string): string {
  if (!(reason instanceof Error)) return fallback;
  const message = reason.message.trim();
  if (!message) return fallback;
  if (NETWORK_ERROR_PATTERN.test(message)) return "网络连接失败，请检查网络后重试。";
  return message;
}

function migrationNotice(info: DataDirMigrationResult): string {
  const parts = [
    `已迁移 ${info.files} 个文件（${formatBytes(info.bytes)}）到 ${info.to}`,
  ];
  if (info.updated > 0) parts.push(`更新 ${info.updated} 个较旧的同名文件`);
  if (info.skipped > 0) parts.push(`跳过 ${info.skipped} 个不比旧目录旧的文件`);
  if (info.worktrees > 0) parts.push("worktree 仍留在旧目录（可由 git 重建）");
  parts.push("旧目录原样保留");
  return `${parts.join("；")}。`;
}

/** 配置文件和迁移统计的体积展示；只用于提示，不追求精确单位换算。 */
function formatBytes(size: number): string {
  if (!Number.isFinite(size) || size <= 0) return "0 B";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  if (size < 1024 * 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MB`;
  return `${(size / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

const ROLE_LABEL: Record<DeployState["role"], string> = {
  primary: "主实例",
  secondary: "副实例",
};

const JOB_STATE_LABEL: Record<DeployJob["state"], string> = {
  running: "运行中",
  success: "成功",
  failed: "失败",
};

const GITHUB_STATUS_LABEL: Record<GithubVersionState["status"], string> = {
  same: "与当前一致",
  behind: "落后于当前",
  ahead: "比当前新",
  unknown: "无法对照",
};

/** 配置文件清单的分组顺序；与服务端 config-files 的 kind 一致。 */
const CONFIG_FILE_GROUPS: Array<[DeployConfigFile["kind"], string]> = [
  ["config", "部署配置"],
  ["settings", "运行设置"],
  ["preference", "偏好配置"],
  ["secret", "凭据"],
  ["runtime", "运行状态 / 服务"],
  ["data", "实例数据"],
];

/** GitHub 拉取失败时优先显示原因，成功时显示与当前版本的关系。 */
function githubVersionLabel(info: GithubVersionState | null): string {
  if (!info) return "检查中…";
  if (info.error) return info.error;
  return GITHUB_STATUS_LABEL[info.status];
}

function githubVersionStatus(info: GithubVersionState | null): "same" | "different" | "unknown" {
  if (!info || info.error) return "unknown";
  if (info.status === "same") return "same";
  if (info.status === "unknown") return "unknown";
  return "different";
}

/** 一次部署从提交到结束的本地阶段；与服务端 job.state 区分开。 */
type Phase = DeployPhase;

/** 用户选择完整表单后，本标签页内不再自动弹回向导。 */
const WIZARD_SKIP_KEY = "qubius.deploy.skip-wizard";

const POLL_INTERVAL_MS = 2000;
/** 服务端按新配置重启时，持续尝试读取任务状态的时长。 */
const RESTART_WAIT_MS = 90_000;
/** 当前端口不会被新配置继续监听时，连续失败这么多次（约 8 秒）就提示新地址。 */
const RELOCATE_FAILURES = 4;
const RELOAD_DELAY_MS = 1500;

/** 额外项目行的本地 key：删除中间行时保持其它行的输入框状态和焦点。 */
let nextProjectKey = 1;

function cloneForm(form: DeployForm): DeployForm {
  return {
    ...form,
    projects: form.projects.map((project) => ({
      ...project,
      // 兼容还没有 isolated 字段的旧服务端；提交时始终带上布尔值。
      isolated: project.isolated === true,
    })),
  };
}

function blankProject(): DeployProject {
  return { id: "", name: "", path: "", permission: "acceptEdits", isolated: false };
}

function withScheme(host: string): string {
  const trimmed = host.trim();
  if (!trimmed) return "";
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

/** 旧服务端可能没有 state.port：退回页面 origin 的端口做近似判断。 */
function currentOriginPort(): number {
  if (window.location.port) return Number(window.location.port);
  return window.location.protocol === "https:" ? 443 : 80;
}

/** 本次配置里会继续监听的端口。 */
function enabledPortsOf(form: DeployForm | null): number[] {
  const ports: number[] = [];
  if (form?.startPrimary) ports.push(form.primaryPort);
  if (form?.startSecondary) ports.push(form.secondaryPort);
  return ports;
}

/** 启用的实例没填公网域名时用默认值；未启用的实例保持原样。 */
function effectivePublicHosts(form: DeployForm): { publicHost: string; publicHostSecondary: string } {
  return {
    publicHost: form.startPrimary
      ? (form.publicHost.trim() || DEFAULT_PUBLIC_HOST)
      : form.publicHost.trim(),
    publicHostSecondary: form.startSecondary
      ? (form.publicHostSecondary.trim() || DEFAULT_PUBLIC_HOST_SECONDARY)
      : form.publicHostSecondary.trim(),
  };
}

/** 本机入口已经由 127.0.0.1 的链接覆盖，不再重复展示 https://localhost。 */
function isLoopbackHost(host: string): boolean {
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
}

function endpointsFor(form: DeployForm): { label: string; url: string }[] {
  const hosts = effectivePublicHosts(form);
  const links: { label: string; url: string }[] = [];
  if (form.startPrimary) {
    links.push({ label: "本机主实例", url: `http://127.0.0.1:${form.primaryPort}` });
    if (!isLoopbackHost(hosts.publicHost)) {
      links.push({ label: "主实例公网地址", url: withScheme(hosts.publicHost) });
    }
  }
  if (form.startSecondary) {
    links.push({ label: "本机副实例", url: `http://127.0.0.1:${form.secondaryPort}` });
    if (!isLoopbackHost(hosts.publicHostSecondary)) {
      links.push({ label: "副实例公网地址", url: withScheme(hosts.publicHostSecondary) });
    }
  }
  return links;
}

/* 与服务端 validateDeployForm 对齐的基本校验；更细的目录存在性检查交给服务端。
   公网域名默认值和 HOST_RE 与部署向导共用 ../deploy-wizard.ts。 */
const PROJECT_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const REF_RE = /^[A-Za-z0-9._/-]+$/;

/** 表单里可定位的区块；校验失败时滚过去并聚焦第一个输入。 */
type DeploySection = "scope" | "primary" | "secondary" | "repo" | "general" | "projects";

const SECTION_ID: Record<DeploySection, string> = {
  scope: "deploy-section-scope",
  primary: "deploy-section-primary",
  secondary: "deploy-section-secondary",
  repo: "deploy-section-repo",
  general: "deploy-section-general",
  projects: "deploy-section-projects",
};

interface ValidationFailure {
  message: string;
  section: DeploySection;
}

function invalid(message: string, section: DeploySection): ValidationFailure {
  return { message, section };
}

function validate(form: DeployForm): ValidationFailure | null {
  if (!form.startPrimary && !form.startSecondary) return invalid("请至少启动一个实例。", "scope");

  const validPort = (port: number) => Number.isInteger(port) && port >= 1 && port <= 65535;
  if (!validPort(form.primaryPort)) return invalid("主实例端口必须是 1–65535 的整数。", "primary");
  if (!validPort(form.secondaryPort)) return invalid("副实例端口必须是 1–65535 的整数。", "secondary");
  if (form.startPrimary && form.startSecondary && form.primaryPort === form.secondaryPort) {
    return invalid("主实例和副实例的端口不能相同。", "scope");
  }

  const hosts = effectivePublicHosts(form);
  if (form.startPrimary && !HOST_RE.test(hosts.publicHost)) {
    return invalid("主实例公网域名只能包含小写字母、数字、点和连字符。", "primary");
  }
  if (form.startSecondary && !HOST_RE.test(hosts.publicHostSecondary)) {
    return invalid("副实例公网域名只能包含小写字母、数字、点和连字符。", "secondary");
  }
  if (form.startPrimary && form.startSecondary && hosts.publicHost === hosts.publicHostSecondary) {
    return invalid("主实例和副实例不能使用同一个公网域名。", "scope");
  }

  if (!pathIsAbsolute(form.configDir)) return invalid("配置目录必须是绝对路径。", "general");
  if (!pathIsAbsolute(form.primaryDir)) return invalid("主实例 checkout 路径必须是绝对路径。", "primary");
  if (!pathIsAbsolute(form.secondaryDir)) return invalid("副实例 checkout 路径必须是绝对路径。", "secondary");
  if (!pathIsAbsolute(form.dataPrimary)) return invalid("主实例数据目录必须是绝对路径。", "primary");
  if (!pathIsAbsolute(form.dataSecondary)) return invalid("副实例数据目录必须是绝对路径。", "secondary");
  if (form.archiveDir.trim() && !pathIsAbsolute(form.archiveDir)) {
    return invalid("归档目录必须是绝对路径，或留空。", "general");
  }

  // 副实例与主实例共用同一个仓库，界面只保留一个地址。
  if ((form.startPrimary || form.startSecondary) && !/^https?:\/\//.test(form.primaryRepoUrl.trim())) {
    return invalid("仓库 URL 必须以 http:// 或 https:// 开头。", "repo");
  }
  if (!form.primaryRef.trim()) return invalid("同步分支不能为空。", "secondary");
  if (!REF_RE.test(form.primaryRef.trim())) {
    return invalid("同步分支只能包含字母、数字、点、下划线、斜杠和连字符。", "secondary");
  }

  if (!Number.isInteger(form.archiveRetentionDays) || form.archiveRetentionDays < 1 || form.archiveRetentionDays > 3650) {
    return invalid("列表保留天数必须在 1 到 3650 之间；到期后会话归档到冷存储并永久保留。", "general");
  }

  if (form.lanEnabled && form.lanAuthPassword) {
    if (form.lanAuthPassword.length < 8 || form.lanAuthPassword.length > 128) {
      return invalid("局域网登录密码长度需为 8–128 个字符。", "general");
    }
    if (form.lanAuthPassword !== (form.lanAuthPasswordConfirm ?? "")) {
      return invalid("两次输入的局域网登录密码不一致。", "general");
    }
  }

  const ids = new Set<string>();
  for (const project of form.projects) {
    const id = project.id.trim();
    if (!PROJECT_ID_RE.test(id)) return invalid("额外项目的 id 只能用小写字母、数字和连字符。", "projects");
    if (id === "qubius" || id === "co-qubius") {
      return invalid(`额外项目的 id 不能是 ${id}：会和自动加入的对端项目冲突。`, "projects");
    }
    if (ids.has(id)) return invalid(`额外项目的 id 重复：${id}`, "projects");
    ids.add(id);
    if (!project.name.trim()) return invalid(`额外项目 ${id} 的名称不能为空。`, "projects");
    if (!project.path.trim()) return invalid(`额外项目 ${id} 的路径不能为空。`, "projects");
    if (!pathIsAbsolute(project.path)) {
      return invalid(`额外项目 ${id} 的路径必须是绝对路径。`, "projects");
    }
  }
  return null;
}

function CopyIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false"
      fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <rect x="5.2" y="5.2" width="8.3" height="8.3" rx="1.6" />
      <path d="M10.8 5.2V3.6A1.6 1.6 0 0 0 9.2 2H3.6A1.6 1.6 0 0 0 2 3.6v5.6a1.6 1.6 0 0 0 1.6 1.6h1.6" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false"
      fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 8.5 6.4 12 13 4.8" />
    </svg>
  );
}

function CopyButton({ value, label = "" }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  const resetTimer = useRef<number | null>(null);
  // 卸载或连续点击时清掉旧计时器，避免组件卸载后还 setState。
  useEffect(() => () => {
    if (resetTimer.current !== null) window.clearTimeout(resetTimer.current);
  }, []);
  async function onCopy() {
    if (!(await copyToClipboard(value))) return;
    setCopied(true);
    if (resetTimer.current !== null) window.clearTimeout(resetTimer.current);
    resetTimer.current = window.setTimeout(() => {
      resetTimer.current = null;
      setCopied(false);
    }, 1500);
  }
  return (
    <button
      type="button"
      className="icon-btn"
      title={copied ? "已复制" : "复制"}
      aria-label={copied ? "已复制" : `复制${label}`}
      onClick={onCopy}
    >
      {copied ? <CheckIcon /> : <CopyIcon />}
    </button>
  );
}

interface ResetSecret {
  title: string;
  urls?: string[];
  hint: string;
}

function SecretDialog({ secret, onDismiss }: { secret: ResetSecret; onDismiss: () => void }) {
  return (
    <Dialog
      open
      wide
      showActions={false}
      title={secret.title}
      description={secret.hint}
      onConfirm={() => {}}
      onClose={onDismiss}
    >
      {secret.urls && secret.urls.length > 0 && (
        <dl className="deploy-once-list">
          {secret.urls.map((url) => (
            <div key={url}>
              <dt>访问地址</dt>
              <dd>
                <code className="mono">{url}</code>
                <CopyButton value={url} label="访问地址" />
              </dd>
            </div>
          ))}
        </dl>
      )}
      <div className="dialog-actions">
        <button type="button" className="btn" onClick={onDismiss}>关闭</button>
      </div>
    </Dialog>
  );
}

function TextField({ label, value, placeholder, className, type = "text", disabled, hint, action, onChange }: {
  label: string;
  value: string;
  placeholder?: string;
  className?: string;
  type?: "text" | "password";
  disabled?: boolean;
  hint?: string;
  action?: ReactNode;
  onChange: (value: string) => void;
}) {
  const control = type === "password" ? (
    <SecretInput
      revealLabel={label}
      value={value}
      placeholder={placeholder}
      autoComplete="off"
      disabled={disabled}
      onChange={(event) => onChange(event.target.value)}
    />
  ) : (
    <input
      type={type}
      value={value}
      placeholder={placeholder}
      autoComplete="off"
      disabled={disabled}
      onChange={(event) => onChange(event.target.value)}
    />
  );
  return (
    <label className={className ? `field ${className}` : "field"}>
      <span className="field-label">{label}{hint && <Hint text={hint} />}</span>
      {action ? <span className="field-control">{control}{action}</span> : control}
    </label>
  );
}

function NumberField({ label, value, min, hint, onChange }: {
  label: string;
  value: number;
  min?: number;
  hint?: string;
  onChange: (value: number) => void;
}) {
  return (
    <label className="field">
      <span className="field-label">{label}{hint && <Hint text={hint} />}</span>
      <input
        type="number"
        min={min}
        value={value}
        onChange={(event) => onChange(event.target.value === "" ? 0 : Number(event.target.value))}
      />
    </label>
  );
}

const ONE_TIME_STORAGE_KEY = "qubius.deploy.one-time";

/** 一次性凭据跨部署后的自动刷新保留；关闭时清除。 */
function readOneTimeInfo(): DeployOneTimeInfo | null {
  try {
    const raw = window.sessionStorage.getItem(ONE_TIME_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as DeployOneTimeInfo;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function storeOneTimeInfo(info: DeployOneTimeInfo): void {
  try {
    window.sessionStorage.setItem(ONE_TIME_STORAGE_KEY, JSON.stringify(info));
  } catch {
    // 隐私模式/存储禁用时只保留当前页面状态。
  }
}

function clearOneTimeInfo(): void {
  try {
    window.sessionStorage.removeItem(ONE_TIME_STORAGE_KEY);
  } catch {
    // 忽略。
  }
}

/** 局域网是 HTTP，navigator.clipboard 在非安全上下文不可用时回退到 execCommand。 */
async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 继续走回退方案。
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

function OneTimeCredentials({
  info,
  onDismiss,
}: {
  info: DeployOneTimeInfo;
  onDismiss: () => void;
}) {
  const lan = info.lan;
  if (!lan) return null;
  return (
    <Dialog
      open
      wide
      showActions={false}
      title="局域网登录凭据（只显示这一次）"
      description={(
        <>
          部署完成后生效。登录密码不会再次弹出；关闭后如需找回，请查看配置目录的
          <span className="mono"> lan-proxy.credentials</span>。
        </>
      )}
      onConfirm={() => {}}
      onClose={onDismiss}
    >
      <dl className="deploy-once-list">
        {lan.urls.map((url) => (
          <div key={url}>
            <dt>访问地址</dt>
            <dd>
              <code className="mono">{url}</code>
              <CopyButton value={url} label="访问地址" />
            </dd>
          </div>
        ))}
        <div>
          <dt>登录密码</dt>
          <dd>
            <code className="mono">{lan.password}</code>
            <CopyButton value={lan.password} label="登录密码" />
          </dd>
        </div>
      </dl>
      <div className="dialog-actions">
        <button type="button" className="btn" onClick={onDismiss}>
          我已保存，关闭
        </button>
      </div>
    </Dialog>
  );
}

export function DeployPage() {
  const dialogs = useDialogs();
  const [deployState, setDeployState] = useState<DeployState | null>(null);
  /** GitHub 镜像版本与当前版本对照；拉取失败也保留对象，显示失败原因。 */
  const [githubVersion, setGithubVersion] = useState<GithubVersionState | null>(null);
  /** GitHub 仓库输入框里用户正在编辑的内容；未编辑时由解析出的完整地址填充。 */
  const [githubRepoInput, setGithubRepoInput] = useState("");
  /** 用户是否正在编辑 GitHub 仓库输入框；未编辑时显示解析出的完整地址。 */
  const [githubRepoDirty, setGithubRepoDirty] = useState(false);
  const [savingGithubRepo, setSavingGithubRepo] = useState(false);
  const [githubRepoError, setGithubRepoError] = useState("");
  const [githubRepoNotice, setGithubRepoNotice] = useState("");
  /** 正在迁移/忽略的旧配置目录；空串表示没有操作在进行。 */
  const [legacyBusy, setLegacyBusy] = useState("");
  const [legacyError, setLegacyError] = useState("");
  const [legacyNotice, setLegacyNotice] = useState("");
  const [form, setForm] = useState<DeployForm | null>(null);
  /** 与 form.projects 一一对应的稳定 key，不用数组下标当 React key。 */
  const [projectKeys, setProjectKeys] = useState<number[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const [phase, setPhase] = useState<Phase>("idle");
  const [job, setJob] = useState<DeployJob | null>(null);
  const [formError, setFormError] = useState("");
  /** 数据目录迁移结果提示；部署开始后仍显示，方便确认旧数据去向。 */
  const [dataDirNotice, setDataDirNotice] = useState("");
  const [reloading, setReloading] = useState(false);
  /** 部署后服务端口与当前页面端口不同：旧地址已无服务，不能自动刷新。 */
  const [portChanged, setPortChanged] = useState(false);
  /** 本次提交（或加载时正在运行）的表单，用于展示新地址链接。 */
  const [submittedForm, setSubmittedForm] = useState<DeployForm | null>(null);
  /** 首次运行（还没有配置文件）时进入分步向导；之后仍可用完整表单。 */
  const [showWizard, setShowWizard] = useState(false);
  /** 向导文案按入口区分：首次部署，或已有配置时从向导重新部署。 */
  const [wizardMode, setWizardMode] = useState<WizardMode>("setup");
  /** 重新部署成功后再点「重新配置」时换 key，强制向导回到第一步。 */
  const [wizardKey, setWizardKey] = useState(0);
  /** 轮询回调里判断是否向导模式，避免成功后自动刷新丢掉「下一步」提示。 */
  const wizardRef = useRef(false);
  useEffect(() => {
    wizardRef.current = showWizard;
  }, [showWizard]);

  /** 校验失败时按 section 找到 fieldset，滚动并聚焦。 */
  const sectionRefs = useRef<Partial<Record<DeploySection, HTMLElement | null>>>({});

  const mounted = useRef(true);
  const pollTimer = useRef(0);
  /** 轮询循环是否还在进行；页面重新可见时据此决定要不要立刻补一次。 */
  const pollActive = useRef(false);
  const pollAbort = useRef<AbortController | null>(null);
  const submitAbort = useRef<AbortController | null>(null);
  const reloadTimer = useRef(0);
  /** 0 表示当前不在「等待服务恢复」窗口内。 */
  const restartDeadline = useRef(0);
  /** 本次提交（或加载时正在运行）的任务 id；用来忽略 configDir 里的旧任务。 */
  const activeJobId = useRef("");
  /** 上一次提交的入口：忙碌中止后强制重试时沿用同一流程（更新或表单）。 */
  const lastAttempt = useRef<"form" | "update" | null>(null);
  /** 当前服务进程实际监听的端口（来自 DeployState.port）。 */
  const servicePort = useRef(0);
  /** 本次配置会继续监听的端口，用来判断当前页面重启后是否还可用。 */
  const submittedPorts = useRef<number[]>([]);
  /** 轮询连续失败次数，用于「当前端口将不再监听」时提前收尾。 */
  const pollFailures = useRef(0);

  /** 设置密码后的一次性展示；不落盘，关闭即清除。 */
  const [resetSecret, setResetSecret] = useState<ResetSecret | null>(null);
  /** 正在保存局域网密码，用来禁用按钮并显示进度。 */
  const [savingLan, setSavingLan] = useState(false);
  /** 局域网密码保存成功后的行内提示。 */
  const [lanNotice, setLanNotice] = useState("");
  /**
   * 用户是否动过密码框。未动过时把已保存的密码以密文回显；
   * 动过之后按输入值显示，清空即表示沿用已保存的密码。
   */
  const [lanPasswordDirty, setLanPasswordDirty] = useState(false);

  /** 部署响应里的一次性凭据；跨自动刷新保留，关闭后清除。 */
  const [oneTime, setOneTime] = useState<DeployOneTimeInfo | null>(() => readOneTimeInfo());
  /** 供轮询回调读取，避免一次性凭据还没保存完就自动刷新。 */
  const oneTimeRef = useRef<DeployOneTimeInfo | null>(oneTime);
  function dismissOneTime() {
    clearOneTimeInfo();
    oneTimeRef.current = null;
    setOneTime(null);
  }

  function setPhaseSafe(next: Phase) {
    setPhase(next);
  }

  function stopPolling() {
    pollActive.current = false;
    window.clearTimeout(pollTimer.current);
    pollTimer.current = 0;
    pollAbort.current?.abort();
    pollAbort.current = null;
  }

  function schedulePoll(delay = POLL_INTERVAL_MS) {
    pollActive.current = true;
    window.clearTimeout(pollTimer.current);
    pollTimer.current = window.setTimeout(pollStatus, delay);
  }

  function pollStatus() {
    if (!mounted.current) return;
    if (document.visibilityState === "hidden") {
      // 后台不发状态请求，但仍保留轮询；回到前台时 onVisibility 会立刻补一次。
      schedulePoll();
      return;
    }
    const controller = new AbortController();
    pollAbort.current = controller;
    getDeployStatus(controller.signal)
      .then((data) => {
        if (!mounted.current || controller.signal.aborted) return;
        // 能收到响应说明当前端口还活着，重置连续失败计数。
        pollFailures.current = 0;
        const next = data.job;
        const expected = activeJobId.current;
        if (next && expected && next.jobId !== expected) {
          // configDir 里可能是上一次任务的旧状态：忽略它，继续等本次任务出现。
          const now = Date.now();
          if (restartDeadline.current === 0) restartDeadline.current = now + RESTART_WAIT_MS;
          if (now >= restartDeadline.current) {
            setPhaseSafe("unknown");
            stopPolling();
            return;
          }
          schedulePoll();
          return;
        }
        if (!next && expected) {
          // 本次任务的状态文件可能还没写入：在等待窗口内继续轮询，别过早判定失败。
          const now = Date.now();
          if (restartDeadline.current === 0) restartDeadline.current = now + RESTART_WAIT_MS;
          if (now >= restartDeadline.current) {
            setPhaseSafe("unknown");
            stopPolling();
            return;
          }
          schedulePoll();
          return;
        }
        // 能读到本次任务的状态说明服务已经恢复；重置重启等待窗口。
        restartDeadline.current = 0;
        if (!next) {
          // 服务恢复了，但任务状态已丢失（多半是重启后内存里的任务被清空）。
          setJob(null);
          setPhaseSafe("unknown");
          stopPolling();
          return;
        }
        // 409 之后第一次读到任务时认领它，避免后续读到别的任务。
        if (!expected) activeJobId.current = next.jobId;
        setJob(next);
        if (next.state === "success") {
          // 当前服务端口仍在新配置里才允许 reload；否则旧 origin 已无服务。
          const samePort = submittedPorts.current.includes(servicePort.current);
          setPhaseSafe("success");
          stopPolling();
          setPortChanged(!samePort);
          // 这次部署可能刚启用/停用了局域网或公网入口：让顶栏重新读取标记，
          // 不依赖页面自动刷新（向导和一次性凭据场景本来就不会自动刷新）。
          window.dispatchEvent(new Event(INSTANCE_REFRESH_EVENT));
          // 向导模式或还有一次性凭据未保存时不自动刷新：先让用户复制密码。
          const autoReload = samePort && !wizardRef.current && !oneTimeRef.current;
          setReloading(autoReload);
          if (autoReload) {
            reloadTimer.current = window.setTimeout(() => window.location.reload(), RELOAD_DELAY_MS);
          }
          return;
        }
        if (next.state === "failed") {
          setPhaseSafe("failed");
          stopPolling();
          return;
        }
        setPhaseSafe("running");
        schedulePoll();
      })
      .catch((error: unknown) => {
        if (!mounted.current || controller.signal.aborted) return;
        pollFailures.current += 1;
        // 登录失效：api.ts 已经跳转 lan-proxy 登录页，停止轮询避免继续 401。
        if ((error as RequestError | undefined)?.status === 401) {
          stopPolling();
          return;
        }
        // 当前端口不在新配置里：重启后本页面一定连不上，无需等满 90 秒。
        if (
          !submittedPorts.current.includes(servicePort.current) &&
          pollFailures.current >= RELOCATE_FAILURES
        ) {
          setPhaseSafe("relocated");
          stopPolling();
          return;
        }
        const now = Date.now();
        if (restartDeadline.current === 0) restartDeadline.current = now + RESTART_WAIT_MS;
        if (now >= restartDeadline.current) {
          setPhaseSafe("unknown");
          stopPolling();
          return;
        }
        // 部署会重启服务，轮询失败是预期现象：继续等待恢复。
        setPhaseSafe("restarting");
        schedulePoll();
      });
  }

  function onVisibility() {
    // 回到前台且轮询仍在进行：取消排队中的后台计时器，立刻补一次状态。
    if (document.visibilityState !== "visible" || !pollActive.current) return;
    window.clearTimeout(pollTimer.current);
    pollAbort.current?.abort();
    pollStatus();
  }

  useEffect(() => {
    mounted.current = true;
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      mounted.current = false;
      document.removeEventListener("visibilitychange", onVisibility);
      stopPolling();
      window.clearTimeout(reloadTimer.current);
      submitAbort.current?.abort();
    };
    // stopPolling/onVisibility 只操作 refs，引用稳定。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* GitHub 对照是额外的外网请求，和部署状态分开加载：失败不影响整页。 */
  useEffect(() => {
    let cancelled = false;
    setGithubVersion(null);
    getGithubVersion()
      .then((info) => {
        if (!cancelled) setGithubVersion(info);
      })
      .catch(() => {
        if (cancelled) return;
        setGithubVersion({
          status: "unknown",
          checkedAt: new Date().toISOString(),
          error: "无法获取 GitHub 版本",
        });
      });
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  useEffect(() => {
    const controller = new AbortController();
    setLoadError("");
    setLoaded(false);
    getDeployState(controller.signal)
      .then((data) => {
        if (!mounted.current || controller.signal.aborted) return;
        setDeployState(data);
        setGithubRepoInput(data.githubRepo ?? "");
        setGithubRepoDirty(false);
        setGithubRepoError("");
        setGithubRepoNotice("");
        // 首次部署默认使用当前运行的 checkout，并尽量从 origin 补上仓库地址。
        const nextForm = data.setupRequired
          ? prepareWizardForm(
            {
              repoDir: data.repoDir,
              role: data.role,
              detectedRepoUrl: data.detectedRepoUrl,
              browserHost: window.location.hostname,
            },
            cloneForm(data.form),
          )
          : cloneForm(data.form);
        setForm(nextForm);
        setLanPasswordDirty(false);
        setProjectKeys(nextForm.projects.map(() => nextProjectKey++));
        // 用户主动切到完整表单后，本标签页内不再自动弹回向导。
        setShowWizard(
          data.setupRequired && window.sessionStorage.getItem(WIZARD_SKIP_KEY) !== "1",
        );
        setLoaded(true);
        servicePort.current = data.port > 0 ? data.port : currentOriginPort();
        if (data.job) {
          setJob(data.job);
          activeJobId.current = data.job.jobId;
          if (data.job.state === "running") {
            submittedPorts.current = enabledPortsOf(data.form);
            setSubmittedForm(cloneForm(data.form));
            pollFailures.current = 0;
            setPhaseSafe("running");
            schedulePoll();
          } else if (data.job.state === "failed") {
            setPhaseSafe("failed");
          }
          // success 是服务端持久化的历史结果：只作提示，保持 idle，不锁死表单。
        }
      })
      .catch((reason: unknown) => {
        if (!mounted.current || controller.signal.aborted) return;
        setLoaded(true);
        setLoadError(readableError(reason, "读取部署配置失败"));
      });
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reloadKey]);

  /** 滚到校验失败的区块，并聚焦该区块第一个可输入的控件。 */
  function focusSection(section: DeploySection) {
    const target = sectionRefs.current[section];
    if (!target) return;
    target.scrollIntoView({ block: "start", behavior: "smooth" });
    const control = target.querySelector<HTMLElement>(
      "input:not([disabled]), select:not([disabled]), textarea:not([disabled])",
    );
    (control ?? target).focus({ preventScroll: true });
  }

  function update(patch: Partial<DeployForm>) {
    setForm((current) => (current ? { ...current, ...patch } : current));
    setFormError("");
  }

  /** 保存局域网登录密码：客户端先校验两次一致，成功后清空输入并提示。 */
  async function onSaveLanPassword() {
    if (!form || savingLan) return;
    const password = form.lanAuthPassword;
    const confirm = form.lanAuthPasswordConfirm ?? "";
    setLanNotice("");
    if (password.length < 8 || password.length > 128) {
      setFormError("局域网登录密码长度需为 8–128 个字符。");
      return;
    }
    if (password !== confirm) {
      setFormError("两次输入的局域网登录密码不一致。");
      return;
    }
    setSavingLan(true);
    setFormError("");
    try {
      const result = await setLanPassword(password, confirm);
      update({
        lanAuthPassword: "",
        lanAuthPasswordConfirm: "",
        lanAuthPasswordSet: true,
        lanAuthPasswordCurrent: password,
      });
      setLanPasswordDirty(false);
      setLanNotice("局域网登录密码已保存，新密码立即生效。");
      setResetSecret({
        title: "局域网登录密码已更新",
        urls: result.lan.urls,
        hint: result.lan.note || "新密码已保存；关闭后不再自动显示，忘记时可在配置目录的 lan-proxy.credentials 查看。",
      });
    } catch (reason) {
      setFormError(readableError(reason, "保存局域网密码失败"));
    } finally {
      setSavingLan(false);
    }
  }

  /**
   * 打开部署向导。setup 用于首次部署（还没有配置文件），redeploy 用于已有配置时
   * 从第一步重新确认；两种入口都从当前表单值预填，不丢用户已改过的内容。
   */
  function openWizard(mode: WizardMode) {
    window.sessionStorage.removeItem(WIZARD_SKIP_KEY);
    setWizardMode(mode);
    if (mode === "redeploy") {
      // 上一次部署成功后页面停在「部署完成」，要清掉才能回到向导第一步；
      // 失败状态保留，向导里的失败提示和日志仍然有用。
      window.clearTimeout(reloadTimer.current);
      setReloading(false);
      setPortChanged(false);
      setFormError("");
      if (phase === "success") {
        setPhaseSafe("idle");
        setSubmittedForm(null);
      }
    }
    setShowWizard(true);
  }

  /** 重新部署成功后「重新配置」：清掉结束状态，重新挂载向导并回到第一步。 */
  function restartWizard() {
    setPhaseSafe("idle");
    setSubmittedForm(null);
    setPortChanged(false);
    setReloading(false);
    setWizardKey((value) => value + 1);
  }

  function toggleSecondary(checked: boolean) {
    setForm((current) => {
      if (!current) return current;
      // 副实例关闭时 clonePeer 没有意义，顺手复位，避免提交脏状态。
      return { ...current, startSecondary: checked, clonePeer: checked ? current.clonePeer : false };
    });
    setFormError("");
  }

  function updateProject(index: number, patch: Partial<DeployProject>) {
    setForm((current) => {
      if (!current) return current;
      return {
        ...current,
        projects: current.projects.map((project, item) => (item === index ? { ...project, ...patch } : project)),
      };
    });
    setFormError("");
  }

  /* bypassPermissions 会跳过所有确认，切换前先二次确认；其他级别立即生效。 */
  async function selectPermission(index: number, permission: DeployPermission) {
    if (permission === "bypassPermissions") {
      const confirmed = await dialogs.confirm({
        title: "启用全部允许？",
        message: "全部允许会跳过所有确认，agent 可以在运行服务的用户权限下执行任意命令。确定切换到 bypassPermissions？",
        confirmLabel: "启用",
        danger: true,
      });
      if (!confirmed) return;
    }
    updateProject(index, { permission });
  }

  function addProject() {
    setForm((current) => (current ? { ...current, projects: [...current.projects, blankProject()] } : current));
    setProjectKeys((current) => [...current, nextProjectKey++]);
    setFormError("");
  }

  function removeProject(index: number) {
    setForm((current) => {
      if (!current) return current;
      return { ...current, projects: current.projects.filter((_, item) => item !== index) };
    });
    setProjectKeys((current) => current.filter((_, item) => item !== index));
    setFormError("");
  }

  /** 部署入口共用：清掉上一轮状态、记录本次表单并进入「提交中」。 */
  function startDeployTracking(nextForm: DeployForm): AbortController {
    setFormError("");
    setDataDirNotice("");
    setJob(null);
    setReloading(false);
    setPortChanged(false);
    setSubmittedForm(cloneForm(nextForm));
    submittedPorts.current = enabledPortsOf(nextForm);
    pollFailures.current = 0;
    window.clearTimeout(reloadTimer.current);
    restartDeadline.current = 0;
    setPhaseSafe("submitting");
    const controller = new AbortController();
    submitAbort.current = controller;
    activeJobId.current = "";
    return controller;
  }

  /** 服务端已接受部署：保存一次性凭据并开始轮询任务状态。 */
  function acceptDeploy(result: { jobId: string; oneTime?: DeployOneTimeInfo }): void {
    if (result.oneTime) {
      oneTimeRef.current = result.oneTime;
      storeOneTimeInfo(result.oneTime);
      setOneTime(result.oneTime);
    }
    activeJobId.current = result.jobId;
    setPhaseSafe("running");
    schedulePoll();
  }

  /** 提交失败的统一收尾：residual/busy 有各自的状态流转，其它回到 idle 并提示。 */
  function handleDeployError(reason: unknown): void {
    if (!mounted.current) return;
    if (isDeployResidualError(reason)) {
      // 部署锁空闲但有残留进程：不能当作普通失败，也不能去轮询不存在的任务。
      const pids = deployResidualPids(reason);
      setPhaseSafe("idle");
      setFormError(
        `部署锁有残留进程${pids.length > 0 ? `（${pids.join(", ")}）` : ""}，请到公网入口面板回收。`,
      );
      return;
    }
    if (isDeployBusyError(reason)) {
      const kind = deployBusyKind(reason);
      if (!kind || kind === "deploy") {
        // 旧服务端没有 kind，或确实是部署任务：展示并轮询它，不要停在 idle。
        activeJobId.current = "";
        restartDeadline.current = 0;
        setPhaseSafe("running");
        schedulePoll();
        return;
      }
      // 锁被公网入口任务占用：deploy status 里可能是旧的成功任务，
      // 不能认领它并触发自动 reload；保持 idle 让用户稍后重试。
      setPhaseSafe("idle");
      setFormError("公网入口任务在运行，请稍后再部署。");
      return;
    }
    setPhaseSafe("idle");
    setFormError(readableError(reason, "提交部署失败"));
  }

  /** 表单提交载荷：两个实例共用同一仓库，副实例地址始终跟随界面上的仓库输入。 */
  function formPayload(
    base: DeployForm,
    actions: { confirmStopInstance?: boolean; forceRestart?: boolean } = {},
  ): DeployForm {
    const hosts = effectivePublicHosts(base);
    return {
      ...base,
      publicHost: hosts.publicHost,
      publicHostSecondary: hosts.publicHostSecondary,
      secondaryRepoUrl: base.primaryRepoUrl,
      confirmStopInstance: actions.confirmStopInstance === true,
      forceRestart: actions.forceRestart === true,
    };
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (
      !form ||
      phase === "submitting" ||
      phase === "running" ||
      phase === "restarting" ||
      phase === "relocated" ||
      reloading
    ) return;

    const failure = validate(form);
    if (failure) {
      setFormError(failure.message);
      // 等错误提示渲染后再滚动，避免布局变化把目标区块顶走。
      window.requestAnimationFrame(() => focusSection(failure.section));
      return;
    }

    /* Windows 页面部署会在宿主机弹出控制台窗口询问「是否停止当前实例」；
       手机远程访问时看不到也点不到那个窗口，改到页面上确认。 */
    const needsStopConfirm = deployState?.platform === "win32";
    if (needsStopConfirm) {
      const running = (deployState?.instances ?? []).filter((item) => item.running);
      const ports = running.length > 0
        ? running.map((item) => `${ROLE_LABEL[item.role]}端口 ${item.port}`).join("、")
        : `端口 ${deployState?.port ?? ""}`;
      const confirmed = await dialogs.confirm({
        title: "停止当前实例并部署？",
        message: `部署会先停止正在运行的实例（${ports}），构建完成后重新启动，页面会短暂断开。继续吗？`,
        confirmLabel: "停止并部署",
      });
      if (!confirmed) return;
    }

    lastAttempt.current = "form";
    const controller = startDeployTracking(form);
    try {
      const payload = formPayload(form, { confirmStopInstance: needsStopConfirm });
      let result;
      try {
        result = await applyDeploy(payload, controller.signal);
      } catch (reason) {
        if (!isDataDirChangeError(reason) || controller.signal.aborted) throw reason;
        // 数据目录变化且旧目录有会话：让用户选择先迁移旧数据，还是只切换。
        const choice = await dialogs.confirmChoice({
          title: "切换数据目录？",
          message: (
            <>
              <p>{reason.message}</p>
              <p>
                推荐先迁移：把旧目录的会话、图片、收件箱等数据复制到新目录，再切换实例。
                旧目录会原样保留，不会被删除；目标里较新的同名文件不会被覆盖。
              </p>
            </>
          ),
          confirmLabel: "继续部署",
          checkbox: {
            label: "部署前迁移旧目录数据到新目录（推荐）",
            checked: true,
            description: "不迁移 worktree（体积大、可由 git 重建）和 pid/日志等运行期文件。",
          },
          danger: true,
        });
        if (!choice.confirmed) throw reason;
        const migrate = choice.checked;
        // 迁移可能复制大量文件，放宽本次请求的超时；失败时旧目录仍然完整。
        result = await applyDeploy(
          { ...payload, dataDirAction: migrate ? "migrate" : "keep" },
          controller.signal,
          migrate ? DATA_DIR_MIGRATION_TIMEOUT_MS : undefined,
        );
        if (migrate && result.dataDirMigration) {
          setDataDirNotice(migrationNotice(result.dataDirMigration));
        }
      }
      if (!mounted.current || controller.signal.aborted) return;
      acceptDeploy(result);
    } catch (reason) {
      if (!mounted.current || controller.signal.aborted) return;
      handleDeployError(reason);
    } finally {
      if (submitAbort.current === controller) submitAbort.current = null;
    }
  }

  /**
   * 一键更新：不提交表单，服务端按当前已保存的配置重新部署，并在构建前从
   * GitHub 远端拉取最新代码。更新前的确认只提示影响，不再逐项确认配置。
   */
  async function onUpdateDeploy() {
    if (
      !form ||
      !deployState ||
      phase === "submitting" ||
      phase === "running" ||
      phase === "restarting" ||
      phase === "relocated" ||
      reloading
    ) return;

    const version = githubVersion && !githubVersion.error && githubVersion.version
      ? githubVersion.status === "ahead"
        ? `GitHub 上是 v${githubVersion.version}。`
        : githubVersion.status === "same"
          ? "GitHub 版本号与当前一致，但可能还有未发版的提交。"
          : ""
      : "";
    // Windows 部署会先停止当前实例；这里一并确认，部署任务不再在宿主机
    // 控制台窗口里追问（手机远程部署无法操作那个窗口）。
    const needsStopConfirm = deployState.platform === "win32";
    const confirmed = await dialogs.confirm({
      title: "拉取最新代码并更新部署？",
      message:
        `${version}将从 GitHub 远端（没有时用配置的 GitHub 仓库或 origin）快进拉取当前分支，`
        + "按当前已保存的配置重新构建并重启服务。"
        + (needsStopConfirm ? "部署会先停止当前实例，页面会短暂断开。" : "")
        + "有进行中的会话、工作区有未提交改动或与远端分叉时会中止更新（不会打断会话）。",
      confirmLabel: "更新并部署",
    });
    if (!confirmed) return;

    // 服务端用的是已保存配置；跟踪状态也用同一份，避免把表单里未保存的
    // 端口/域名当成部署结果，导致错误的“端口已变化”提示和访问地址。
    lastAttempt.current = "update";
    const controller = startDeployTracking(deployState.form);
    try {
      const result = await updateDeploy(controller.signal, {
        confirmStopInstance: needsStopConfirm,
      });
      if (!mounted.current || controller.signal.aborted) return;
      acceptDeploy(result);
    } catch (reason) {
      if (!mounted.current || controller.signal.aborted) return;
      handleDeployError(reason);
    } finally {
      if (submitAbort.current === controller) submitAbort.current = null;
    }
  }

  /**
   * 页面强制重启：忽略“无变化”判定并跳过忙碌保护，会中断进行中的会话。
   * 这是本次任务的一次性选择，不写回 env 文件。
   * retry 为 true 表示忙碌中止后的原样重试：上一次是「更新」时继续走更新流程，
   * 否则按最近一次提交的表单重新部署（不带强制重启的普通按钮不会额外拉取代码）。
   */
  async function onForceRestart(retry = false) {
    if (
      !form ||
      !deployState ||
      phase === "submitting" ||
      phase === "running" ||
      phase === "restarting" ||
      phase === "relocated" ||
      reloading
    ) return;

    const confirmed = await dialogs.confirm({
      title: "强制重启服务？",
      message:
        "强制重启会中断当前进行中的会话，并忽略「无变化」检查直接重启。"
        + "这个选择只作用于本次部署，不需要修改环境变量。",
      confirmLabel: "强制重启",
      danger: true,
    });
    if (!confirmed || !mounted.current) return;

    /* 一键更新失败后重试：沿用更新流程，继续从 GitHub 拉取最新代码；
       其它情况按最近一次提交的表单（没有时用当前已保存的配置）重新部署。 */
    const redoUpdate = retry && lastAttempt.current === "update";
    const base = submittedForm ?? deployState.form;
    const controller = startDeployTracking(base);
    try {
      const result = redoUpdate
        ? await updateDeploy(controller.signal, {
          confirmStopInstance: deployState.platform === "win32",
          forceRestart: true,
        })
        : await applyDeploy(
          formPayload(base, {
            confirmStopInstance: deployState.platform === "win32",
            forceRestart: true,
          }),
          controller.signal,
        );
      if (!mounted.current || controller.signal.aborted) return;
      acceptDeploy(result);
    } catch (reason) {
      if (!mounted.current || controller.signal.aborted) return;
      handleDeployError(reason);
    } finally {
      if (submitAbort.current === controller) submitAbort.current = null;
    }
  }

  /** 保存 GitHub 镜像地址；只改 env 里的一个键，保存后立刻重新检查版本。 */
  async function onSaveGithubRepo() {
    if (savingGithubRepo) return;
    setSavingGithubRepo(true);
    setGithubRepoError("");
    setGithubRepoNotice("");
    try {
      // 未编辑时输入框里是解析出的完整地址，直接按它保存。
      const result = await saveGithubRepo(githubRepoFieldValue.trim());
      if (!mounted.current) return;
      setGithubRepoInput(result.repo ? githubRepoAddress(result.repo) : "");
      setGithubRepoDirty(false);
      setDeployState((current) => (current ? { ...current, githubRepo: result.repo } : current));
      // 先用保存结果更新对照里的仓库，避免外网检查失败时输入框还显示旧地址。
      setGithubVersion((current) => {
        if (!result.repo) return current ? { ...current, repo: undefined } : current;
        return current
          ? { ...current, repo: result.repo }
          : { status: "unknown", checkedAt: new Date().toISOString(), repo: result.repo };
      });
      setGithubRepoNotice(result.repo ? "已保存，并重新检查了 GitHub 版本。" : "已清除，改为自动从远端识别。");
      try {
        const info = await getGithubVersion();
        if (mounted.current) setGithubVersion(info);
      } catch {
        // 版本对照失败不影响保存结果，保留原来的展示。
      }
    } catch (reason) {
      if (!mounted.current) return;
      setGithubRepoError(readableError(reason, "保存 GitHub 仓库失败"));
    } finally {
      if (mounted.current) setSavingGithubRepo(false);
    }
  }

  /** 迁移旧版默认配置目录：复制、校验，再删除旧目录里的配置文件。 */
  async function onMigrateLegacy(item: LegacyConfigCandidate) {
    if (legacyBusy || !deployState) return;
    const names = item.files.map((file) => file.name).join("、");
    const overwrite = item.conflicts.length > 0;
    const confirmed = await dialogs.confirm({
      title: overwrite ? "覆盖并迁移旧配置" : "迁移旧配置",
      message: (
        <>
          <p>
            把 <span className="mono">{item.path}</span> 里的 {names} 复制到
            {" "}<span className="mono">{deployState.configDir}</span>，
            逐个校验内容后再删除旧目录里的这些文件。
          </p>
          {overwrite && (
            <p>
              当前配置目录里的 {item.conflicts.join("、")} 内容不同，将用旧配置覆盖；
              覆盖前会把当前文件备份为 <span className="mono">*.bak.&lt;时间戳&gt;</span>，
              需要时可以手工恢复。
            </p>
          )}
          <p>数据目录和归档不会被移动；迁移完成后需要重新部署或重启服务才会生效，页面会重新加载。</p>
        </>
      ),
      confirmLabel: overwrite ? "覆盖并迁移" : "迁移并清理",
      danger: true,
    });
    if (!confirmed) return;
    setLegacyBusy(item.path);
    setLegacyError("");
    setLegacyNotice("");
    try {
      const { result } = await migrateLegacyConfigApi(item.path, { overwrite });
      if (!mounted.current) return;
      const moved = [...result.copied, ...result.unchanged, ...result.overwritten];
      const overwriteNote = result.overwritten.length > 0
        ? `；覆盖 ${result.overwritten.join("、")}（已备份为 ${result.backups.join("、")}）`
        : "";
      const cleanup = result.removedDir
        ? "旧目录已清空并删除"
        : `旧目录里保留：${result.leftovers.join("、") || "（空）"}`;
      setLegacyNotice(
        `已迁移 ${moved.join("、") || "（无）"}${overwriteNote}；${cleanup}。重新部署或重启服务后生效。`,
      );
      setLegacyBusy("");
      setReloadKey((key) => key + 1);
    } catch (reason) {
      if (!mounted.current) return;
      setLegacyError(readableError(reason, "迁移旧配置失败"));
      setLegacyBusy("");
    }
  }

  /** 忽略/重新显示一个旧配置目录的迁移提示。 */
  async function onIgnoreLegacy(path: string, ignored: boolean) {
    if (legacyBusy) return;
    setLegacyBusy(path);
    setLegacyError("");
    try {
      await setLegacyConfigIgnoredApi(path, ignored);
      if (!mounted.current) return;
      setLegacyBusy("");
      if (ignored) {
        // 只更新本地列表，避免重新加载把未保存的表单改动冲掉。
        setDeployState((current) => current
          ? {
            ...current,
            legacyConfigs: (current.legacyConfigs ?? []).filter((item) => item.path !== path),
            legacyConfigsIgnored: [...(current.legacyConfigsIgnored ?? []), path],
          }
          : current);
      } else {
        // 恢复提示需要重新扫描，直接刷新页面状态。
        setReloadKey((key) => key + 1);
      }
    } catch (reason) {
      if (!mounted.current) return;
      setLegacyError(readableError(reason, "更新旧配置提示失败"));
      setLegacyBusy("");
    }
  }

  if (!loaded) {
    return (
      <section className="page">
        <h1 tabIndex={-1}>部署</h1>
        {oneTime && <OneTimeCredentials info={oneTime} onDismiss={dismissOneTime} />}
        <p className="muted">正在读取部署配置…</p>
      </section>
    );
  }

  if (!deployState || !form) {
    return (
      <section className="page">
        <h1 tabIndex={-1}>部署</h1>
        {/* 登录失效时刷新可能先拿到 401；一次性凭据仍要能看见。 */}
        {oneTime && <OneTimeCredentials info={oneTime} onDismiss={dismissOneTime} />}
        <Notice
          tone="error"
          action={{ label: "重试", onClick: () => setReloadKey((value) => value + 1) }}
        >
          {loadError || "读取部署配置失败"}
        </Notice>
      </section>
    );
  }

  const primaryInstance = deployState.instances.find((instance) => instance.role === "primary");
  const secondaryInstance = deployState.instances.find((instance) => instance.role === "secondary");
  const busy = phase === "submitting" || phase === "running" || phase === "restarting";
  const links = endpointsFor(submittedForm ?? form);
  const isWindows = deployState.platform === "win32";
  /** 已配置或自动识别出的 GitHub 仓库；没有配置 GitHub 连接时为空串。 */
  const resolvedGithubRepo = githubVersion?.repo || deployState.githubRepo || "";
  /** 输入框未编辑时以完整 HTTPS 地址常驻显示当前生效的仓库；编辑时显示输入内容。 */
  const githubRepoFieldValue = githubRepoDirty
    ? githubRepoInput
    : githubRepoAddress(resolvedGithubRepo);
  // Windows 与 Linux 的默认目录习惯不同，占位符跟着平台走。
  const placeholders = {
    primaryDir: isWindows ? String.raw`C:\src\qubius` : "/srv/qubius",
    secondaryDir: isWindows ? String.raw`C:\src\co-qubius` : "/srv/co-qubius",
    dataPrimary: isWindows ? String.raw`C:\src\qubius\.qubius\data` : "<checkout>/.qubius/data",
    dataSecondary: isWindows ? String.raw`C:\src\co-qubius\.qubius\data` : "<副 checkout>/.qubius/data",
    publicHost: isWindows ? "仅本机使用可填 localhost" : "例如 code.example.com",
    publicHostSecondary: isWindows ? "仅本机使用可填 localhost" : "例如 code-bak.example.com",
    nodeBin: isWindows ? String.raw`C:\Program Files\nodejs\node.exe` : "留空时从 PATH / nvm 查找",
  };
  // 没动过密码框时回显已保存的密码（浏览器按 type=password 显示密文）；
  // 用户清空后保持空值，提交时留空表示沿用已保存的密码。
  const lanPasswordDisplay = form.lanAuthPassword
    || (lanPasswordDirty ? "" : (form.lanAuthPasswordCurrent ?? ""));

  if (showWizard) {
    return (
      <>
        {resetSecret && (
          <SecretDialog secret={resetSecret} onDismiss={() => setResetSecret(null)} />
        )}
      <DeployWizard
        key={wizardKey}
        state={deployState}
        mode={wizardMode}
        form={form}
        phase={phase}
        job={job}
        formError={formError}
        status={renderStatus()}
        moved={portChanged}
        onUpdate={update}
        onSubmit={onSubmit}
        onSwitchToAdvanced={() => {
          // 只有首次部署需要记住「本标签页别再自动弹回向导」；
          // 重新部署本来就不会自动进入向导。
          if (deployState.setupRequired) window.sessionStorage.setItem(WIZARD_SKIP_KEY, "1");
          setShowWizard(false);
        }}
        onRestart={restartWizard}
      />
      </>
    );
  }

  function statusTitle(): string {
    switch (phase) {
      case "submitting": return "正在提交部署…";
      case "running": return "正在部署";
      case "restarting": return "服务正在重启";
      case "success": return "部署成功";
      case "failed": return "部署失败";
      case "unknown": return "部署状态未知";
      case "relocated": return "部署已提交";
      default: return job ? "上次部署结果" : "部署";
    }
  }

  function renderStatus() {
    if (phase === "idle" && !job) {
      return oneTime ? <OneTimeCredentials info={oneTime} onDismiss={dismissOneTime} /> : null;
    }
    // 服务端会保留上一次成功记录；加载到它时只提示，不进入忙碌状态。
    const historicalSuccess = phase === "idle" && job?.state === "success";
    /* 忙碌保护中止：不再让用户去改 QUBIUS_DEPLOY_FORCE，直接在页面上给强制重启入口。 */
    const busyAborted = phase === "failed" && job?.step === "busy";
    return (
      <>
        {oneTime && <OneTimeCredentials info={oneTime} onDismiss={dismissOneTime} />}
      <section
        className="deploy-status"
        data-state={phase}
        role={phase === "failed" ? "alert" : "status"}
        aria-live={phase === "failed" ? "assertive" : "polite"}
      >
        <div className="deploy-status-head">
          <strong>{statusTitle()}</strong>
          {job && (
            <span className="deploy-badge" data-on={job.state === "success"}>
              {JOB_STATE_LABEL[job.state]}
            </span>
          )}
        </div>
        {job?.step && <p className="deploy-step mono">{job.step}</p>}
        {job?.message && !busyAborted && (
          <p className={phase === "failed" ? "error" : "deploy-message"}>{job.message}</p>
        )}
        {busyAborted && (
          <p className="deploy-message">
            有进行中的会话，部署已中止。可以直接在页面强制重启（会中断这些会话），
            或等会话结束后再部署。
          </p>
        )}
        {busyAborted && (
          <div className="deploy-status-actions">
            <button
              type="button"
              className="btn"
              onClick={() => onForceRestart(true)}
              disabled={busy || reloading}
            >
              强制重启并继续部署
            </button>
          </div>
        )}
        {phase === "restarting" && <p className="deploy-message">服务正在重启，等待恢复…</p>}
        {phase === "success" && (
          <p className="note">
            {reloading
              ? "部署成功，页面将在 1.5 秒后自动刷新。"
              : portChanged
                ? "部署成功，服务已在新端口启动，请使用下面的地址访问。"
                : "部署成功。"}
          </p>
        )}
        {historicalSuccess && (
          <p className="note">上次部署已成功；修改配置后可以再次提交。</p>
        )}
        {phase === "failed" && !busyAborted && (
          <p className="deploy-message">可以修改上面的配置后再次点击「保存并部署」。</p>
        )}
        {phase === "unknown" && (
          <p className="deploy-message">暂时读不到部署任务状态，请稍后刷新页面确认。可以用下面的地址访问：</p>
        )}
        {phase === "relocated" && (
          <p className="deploy-message">
            部署已提交，服务将不再监听当前端口，请用以下地址访问：
          </p>
        )}
        {(phase === "success" || phase === "unknown" || phase === "relocated" || historicalSuccess) &&
          links.length > 0 && (
          <ul className="deploy-links">
            {links.map((link) => (
              <li key={link.url}>
                <a href={link.url} target="_blank" rel="noreferrer">
                  {link.label}：{link.url}
                </a>
              </li>
            ))}
          </ul>
        )}
        {job?.logTail && (
          <pre className="deploy-log" aria-label="部署日志">{job.logTail}</pre>
        )}
      </section>
      </>
    );
  }

  return (
    <section className="page">
      <h1 tabIndex={-1}>部署</h1>
      {resetSecret && (
        <SecretDialog secret={resetSecret} onDismiss={() => setResetSecret(null)} />
      )}
      <p className="lead">
        填写实例和目录信息后保存，服务端会自动生成配置、构建并重启。标注「留空自动」的项可以交给服务端推导；每个字段旁的问号可以查看详细说明。
      </p>

      {!deployState.setupRequired && (
        <div className="deploy-redeploy">
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || reloading || phase === "relocated"}
            onClick={onUpdateDeploy}
          >
            {githubVersion?.status === "ahead" && githubVersion.version
              ? `更新到 v${githubVersion.version} 并部署`
              : "从 GitHub 更新并部署"}
          </button>
          <button
            type="button"
            className="btn"
            disabled={busy || reloading || phase === "relocated"}
            onClick={() => openWizard("redeploy")}
          >
            重新部署…
          </button>
          <button
            type="button"
            className="btn"
            disabled={busy || reloading || phase === "relocated"}
            onClick={() => onForceRestart()}
          >
            强制重启…
          </button>
          <p className="deploy-inline-hint">
            「更新」从 GitHub 远端拉取最新代码（依次尝试 github 远端、下面配置的 GitHub 仓库、origin），
            按当前已保存的配置重新构建并重启，不用逐项确认；「重新部署」从向导第一步开始，可以修改任意配置后再提交。
            「强制重启」忽略「无变化」检查直接重启，有进行中的会话时也会中断它们；只作用于本次部署，不需要修改环境变量。
          </p>
        </div>
      )}

      {!deployState.setupRequired && (
        <div className="deploy-github-repo">
          <TextField
            label="GitHub 仓库"
            value={githubRepoFieldValue}
            placeholder="owner/repo 或 https://github.com/owner/repo"
            hint="用于 GitHub 版本对照；一键更新在本地没有 github 远端时会从这个地址拉取。当前生效地址会以完整 HTTPS 形式常驻显示；清空并保存表示改回自动识别。"
            disabled={savingGithubRepo}
            action={(
              <button
                type="button"
                className="btn"
                disabled={savingGithubRepo || busy}
                onClick={onSaveGithubRepo}
              >
                {savingGithubRepo ? "保存中…" : "保存"}
              </button>
            )}
            onChange={(value) => {
              setGithubRepoDirty(true);
              setGithubRepoInput(value);
              setGithubRepoError("");
              setGithubRepoNotice("");
            }}
          />
          {githubRepoError && (
            <Notice tone="error" onDismiss={() => setGithubRepoError("")}>{githubRepoError}</Notice>
          )}
          {githubRepoNotice && <p className="deploy-inline-hint">{githubRepoNotice}</p>}
        </div>
      )}

      {deployState.setupRequired && (
        <div className="deploy-setup" role="status">
          <span>当前实例还没有配置文件，填写并部署后会自动构建并重启。</span>
          <button type="button" className="text-btn" onClick={() => openWizard("setup")}>
            返回部署向导
          </button>
        </div>
      )}

      {isWindows && (
        <div className="deploy-setup deploy-setup-note" role="status">
          {"点「保存并部署」会在新终端窗口中执行（"}
          <span className="mono">deploy/deploy-job.mjs</span>
          {"）：先检查端口，被占用时会询问是否停止占用进程；部署完成后服务在该窗口前台运行（页面切换时会短暂断开），关闭窗口或按 Ctrl+C 即停止。不需要 bash 或 systemd。实例日志在数据目录的 "}
          <span className="mono">qubius.log</span>
          {"，部署日志在配置目录的 "}
          <span className="mono">deploy.log</span>
          {"，同时也会打到窗口里。开机自启请用「任务计划程序」自行登记。"}
        </div>
      )}

      {((deployState.legacyConfigs?.length ?? 0) > 0
        || (deployState.legacyConfigsIgnored?.length ?? 0) > 0) && (
        <section className="deploy-section deploy-legacy" aria-labelledby="deploy-legacy-title">
          <h2 id="deploy-legacy-title">旧版配置目录</h2>
          <p className="deploy-inline-hint">
            检测到旧版本使用过的默认配置目录。可以把配置、env 和凭据迁移到当前配置目录
            {" "}<span className="mono">{deployState.configDir}</span>，校验通过后删除旧目录里的这些文件；
            数据目录和归档保持原位。
          </p>
          {legacyNotice && (
            <Notice tone="success" onDismiss={() => setLegacyNotice("")}>{legacyNotice}</Notice>
          )}
          {legacyError && (
            <Notice tone="error" onDismiss={() => setLegacyError("")}>{legacyError}</Notice>
          )}
          {(deployState.legacyConfigs ?? []).map((item) => (
            <article className="deploy-card deploy-legacy-card" key={item.path}>
              <div className="deploy-card-head">
                <strong className="mono">{item.path}</strong>
                <span className="deploy-legacy-origin">{item.origin}</span>
              </div>
              <dl className="deploy-card-info">
                <div>
                  <dt>可迁移文件</dt>
                  <dd>
                    {item.files.map((file) => `${file.name}（${formatBytes(file.size)}）`).join("、")}
                  </dd>
                </div>
                {!item.hasConfig && (
                  <div>
                    <dt>提示</dt>
                    <dd>没有 config.yaml，只迁移 env 和凭据；配置文件可以在部署后重新生成。</dd>
                  </div>
                )}
                {item.conflicts.length > 0 && (
                  <div>
                    <dt>冲突</dt>
                    <dd className="deploy-legacy-warn">
                      当前配置目录已有内容不同的同名文件：{item.conflicts.join("、")}。
                      可以确认覆盖（覆盖前自动备份当前文件），或先手工合并。
                    </dd>
                  </div>
                )}
              </dl>
              <div className="deploy-legacy-actions">
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={busy || legacyBusy !== ""}
                  onClick={() => void onMigrateLegacy(item)}
                >
                  {legacyBusy === item.path
                    ? "迁移中…"
                    : item.conflicts.length > 0
                      ? "覆盖并迁移"
                      : "迁移并清理"}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={busy || legacyBusy !== ""}
                  onClick={() => void onIgnoreLegacy(item.path, true)}
                >
                  忽略
                </button>
              </div>
            </article>
          ))}
          {(deployState.legacyConfigsIgnored ?? []).length > 0 && (
            <p className="deploy-inline-hint">
              已忽略：
              {(deployState.legacyConfigsIgnored ?? []).map((item) => (
                <span key={item} className="deploy-legacy-ignored">
                  <span className="mono">{item}</span>
                  <button
                    type="button"
                    className="text-btn"
                    disabled={legacyBusy !== ""}
                    onClick={() => void onIgnoreLegacy(item, false)}
                  >
                    重新提示
                  </button>
                </span>
              ))}
            </p>
          )}
        </section>
      )}

      <section className="deploy-section" aria-labelledby="deploy-env-title">
        <h2 id="deploy-env-title">当前环境</h2>
        <dl className="deploy-info">
          <div>
            <dt>当前角色</dt>
            <dd>{ROLE_LABEL[deployState.role]}</dd>
          </div>
          <div>
            <dt>Node 版本</dt>
            <dd>{deployState.nodeVersion || "—"}</dd>
          </div>
          <div>
            <dt>当前版本</dt>
            <dd className="mono">{githubVersion?.current ? `v${githubVersion.current}` : "—"}</dd>
          </div>
          {resolvedGithubRepo && (
            <div>
              <dt>GitHub 仓库</dt>
              <dd className="mono">{resolvedGithubRepo}</dd>
            </div>
          )}
          <div>
            <dt>GitHub 版本</dt>
            <dd
              title={
                githubVersion?.repo
                  ? `${githubVersion.repo} · 检查于 ${new Date(githubVersion.checkedAt).toLocaleString("zh-CN")}`
                  : undefined
              }
            >
              <span className="mono">{githubVersion?.version ? `v${githubVersion.version}` : "—"}</span>
              {" · "}
              <span className="deploy-version-note" data-status={githubVersionStatus(githubVersion)}>
                {githubVersionLabel(githubVersion)}
              </span>
            </dd>
          </div>
          <div>
            <dt>仓库目录</dt>
            <dd className="mono">{deployState.repoDir}</dd>
          </div>
          <div>
            <dt>配置文件</dt>
            <dd className="mono">{deployState.configFile}</dd>
          </div>
          <div>
            <dt>env 文件</dt>
            <dd className="mono">{deployState.envFile}</dd>
          </div>
          {deployState.current && (
            <>
              <div>
                <dt>数据目录</dt>
                <dd className="mono">{deployState.current.dataDir}</dd>
              </div>
              <div>
                <dt>allowedHosts</dt>
                <dd className="mono">{deployState.current.allowedHosts.join("、")}</dd>
              </div>
              <div>
                <dt>归档</dt>
                <dd className="mono">
                  {deployState.current.archive
                    ? `${deployState.current.archive.dir}（保留 ${deployState.current.archive.retentionDays} 天）`
                    : "未启用"}
                </dd>
              </div>
              <div>
                <dt>命令行页</dt>
                <dd>{deployState.current.terminal ? "开启" : "关闭"}</dd>
              </div>
              {deployState.current.lan && (
                <div>
                  <dt>局域网入口</dt>
                  <dd>
                    {deployState.current.lan.enabled
                      ? `已启用（${deployState.current.lan.passwordSet ? "密码已设置" : "密码未设置"}）`
                      : "未启用"}
                  </dd>
                </div>
              )}
            </>
          )}
        </dl>

        {deployState.configFiles && deployState.configFiles.length > 0 && (
          <div className="deploy-config-files">
            <div className="deploy-config-files-head">
              <h3>配置文件</h3>
              <p>
                配置都在配置目录；<code className="mono">data</code> 目录只放会话数据。
                含密钥的文件只显示路径，不展示内容。
              </p>
            </div>
            {CONFIG_FILE_GROUPS.map(([kind, title]) => {
              const items = deployState.configFiles?.filter((item) => item.kind === kind) ?? [];
              if (items.length === 0) return null;
              return (
                <div key={kind} className="deploy-config-group">
                  <h4>{title}</h4>
                  <ul>
                    {items.map((item) => (
                      <li key={item.key} data-exists={item.exists}>
                        <div className="deploy-config-file-line">
                          <span className="deploy-config-file-label">{item.label}</span>
                          {item.sensitive && (
                            <span className="deploy-config-tag" data-kind="secret">含密钥</span>
                          )}
                          {item.generated && (
                            <span className="deploy-config-tag">自动生成</span>
                          )}
                          <span className="deploy-config-exists">
                            {item.exists ? "存在" : "未创建"}
                          </span>
                        </div>
                        <code className="mono">{item.path}</code>
                        {item.note && <span className="deploy-config-note">{item.note}</span>}
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })}
          </div>
        )}

        <div className="deploy-cards">
          <article className="deploy-card">
            <div className="deploy-card-head">
              <strong>主实例</strong>
              <span className="deploy-badge" data-on={Boolean(primaryInstance?.running)}>
                {primaryInstance?.running ? "运行中" : "未运行"}
              </span>
            </div>
            {primaryInstance ? (
              <dl className="deploy-card-info">
                <div>
                  <dt>端口</dt>
                  <dd className="mono">{primaryInstance.port}</dd>
                </div>
                <div>
                  <dt>Checkout</dt>
                  <dd className="mono">{primaryInstance.repoDir}</dd>
                </div>
                <div>
                  <dt>数据目录</dt>
                  <dd className="mono">{primaryInstance.dataDir}</dd>
                </div>
                <div>
                  <dt>版本</dt>
                  <dd className="mono">{primaryInstance.version ? `v${primaryInstance.version}` : "—"}</dd>
                </div>
                <div>
                  <dt>HEAD</dt>
                  <dd className="mono" title={primaryInstance.head || undefined}>
                    {primaryInstance.head ? primaryInstance.head.slice(0, 7) : "—"}
                  </dd>
                </div>
              </dl>
            ) : (
              <p className="muted">服务端未报告该实例。</p>
            )}
          </article>

          <article className="deploy-card">
            <div className="deploy-card-head">
              <strong>副实例</strong>
              <span className="deploy-badge" data-on={Boolean(secondaryInstance?.running)}>
                {secondaryInstance?.running ? "运行中" : "未运行"}
              </span>
            </div>
            {secondaryInstance ? (
              <dl className="deploy-card-info">
                <div>
                  <dt>端口</dt>
                  <dd className="mono">{secondaryInstance.port}</dd>
                </div>
                <div>
                  <dt>Checkout</dt>
                  <dd className="mono">{secondaryInstance.repoDir}</dd>
                </div>
                <div>
                  <dt>数据目录</dt>
                  <dd className="mono">{secondaryInstance.dataDir}</dd>
                </div>
                <div>
                  <dt>版本</dt>
                  <dd className="mono">{secondaryInstance.version ? `v${secondaryInstance.version}` : "—"}</dd>
                </div>
                <div>
                  <dt>HEAD</dt>
                  <dd className="mono" title={secondaryInstance.head || undefined}>
                    {secondaryInstance.head ? secondaryInstance.head.slice(0, 7) : "—"}
                  </dd>
                </div>
              </dl>
            ) : (
              <p className="muted">服务端未报告该实例。</p>
            )}
          </article>
        </div>
      </section>

      {renderStatus()}

      <form className="deploy-form stack" onSubmit={onSubmit} noValidate>
        <fieldset
          id={SECTION_ID.scope}
          ref={(element) => { sectionRefs.current.scope = element; }}
          className="deploy-section"
          tabIndex={-1}
        >
          <legend>实例范围</legend>
          <div className="deploy-checks">
            <label className="field field-check">
              <input
                type="checkbox"
                checked={form.startPrimary}
                onChange={(event) => update({ startPrimary: event.target.checked })}
              />
              启动主实例
              <Hint text="运行主实例 qubius；至少需要启用一个实例。" />
            </label>
            <label className="field field-check">
              <input
                type="checkbox"
                checked={form.startSecondary}
                onChange={(event) => toggleSecondary(event.target.checked)}
              />
              启动副实例
              <Hint text="同时运行副实例 co-qubius；需要另一份 checkout。" />
            </label>
            <label className="field field-check" data-disabled={!form.startSecondary}>
              <input
                type="checkbox"
                disabled={!form.startSecondary}
                checked={form.clonePeer}
                onChange={(event) => update({ clonePeer: event.target.checked })}
              />
              缺少副实例 checkout 时自动克隆
              <Hint text="副实例 checkout 不存在时，部署任务会按仓库地址自动克隆。" />
            </label>
          </div>
          {!form.startSecondary && <p className="deploy-inline-hint">勾选「启动副实例」后，自动克隆选项才会生效。</p>}
        </fieldset>

        <fieldset
          id={SECTION_ID.primary}
          ref={(element) => { sectionRefs.current.primary = element; }}
          className="deploy-section"
          tabIndex={-1}
        >
          <legend>主实例</legend>
          <div className="deploy-grid deploy-grid-instance">
            <TextField
              label="Checkout 路径"
              value={form.primaryDir}
              placeholder={placeholders.primaryDir}
              hint="qubius checkout 目录，必须包含 deploy/ 脚本和 package.json；默认当前仓库。"
              onChange={(value) => update({ primaryDir: value })}
            />
            <TextField
              label="数据目录"
              value={form.dataPrimary}
              placeholder={placeholders.dataPrimary}
              hint="会话、worktree、密钥和日志；默认 <checkout>/.qubius/data，重新部署一般不要改。"
              onChange={(value) => update({ dataPrimary: value })}
            />
            <NumberField
              label="端口"
              min={1}
              hint="只监听 127.0.0.1；默认 8787。主副实例不能相同。"
              value={form.primaryPort}
              onChange={(value) => update({ primaryPort: value })}
            />
            <TextField
              label="公网域名"
              value={form.publicHost}
              placeholder={placeholders.publicHost}
              hint="浏览器实际访问的域名，会写进 allowedHosts；仅本机使用可填 localhost。"
              onChange={(value) => update({ publicHost: value })}
            />
          </div>
        </fieldset>

        <fieldset
          id={SECTION_ID.secondary}
          ref={(element) => { sectionRefs.current.secondary = element; }}
          className="deploy-section"
          tabIndex={-1}
        >
          <legend>副实例</legend>
          <div className="deploy-grid deploy-grid-instance">
            <TextField
              label="Checkout 路径"
              value={form.secondaryDir}
              placeholder={placeholders.secondaryDir}
              hint="副实例 co-qubius 的 checkout；默认 ~/co-qubius，必须是另一份仓库。"
              onChange={(value) => update({ secondaryDir: value })}
            />
            <TextField
              label="数据目录"
              value={form.dataSecondary}
              placeholder={placeholders.dataSecondary}
              hint="副实例的会话和数据；默认 <副 checkout>/.qubius/data，不能和主实例相同。"
              onChange={(value) => update({ dataSecondary: value })}
            />
            <NumberField
              label="端口"
              min={1}
              hint="副实例只监听 127.0.0.1；默认 8788，不能和主实例相同。"
              value={form.secondaryPort}
              onChange={(value) => update({ secondaryPort: value })}
            />
            <TextField
              label="公网域名"
              value={form.publicHostSecondary}
              placeholder={placeholders.publicHostSecondary}
              hint="副实例的访问域名；会写进它的 allowedHosts。仅本机可填 localhost。"
              onChange={(value) => update({ publicHostSecondary: value })}
            />
            <div className="field deploy-readonly deploy-span-2">
              <span className="field-label">
                主实例 checkout（同步用）
                <Hint text="副实例的同步/回滚会把结果推回主实例 checkout 的 origin。" />
              </span>
              <span className="mono deploy-readonly-value">{form.primaryDir || "—"}</span>
            </div>
            <TextField
              className="deploy-span-2"
              label="同步分支"
              value={form.primaryRef}
              placeholder="例如 main"
              hint="副实例同步主实例时使用的 git 分支，默认 main。"
              onChange={(value) => update({ primaryRef: value })}
            />
          </div>
        </fieldset>

        <fieldset
          id={SECTION_ID.repo}
          ref={(element) => { sectionRefs.current.repo = element; }}
          className="deploy-section"
          tabIndex={-1}
        >
          <legend>仓库</legend>
          <div className="deploy-grid">
            <TextField
              label="qubius 仓库，用于自己开发迭代自己"
              value={form.primaryRepoUrl}
              placeholder="http://git.example.com/example/qubius.git"
              hint="qubius 自己的仓库地址，用于部署前拉取和自动克隆；单实例本机使用可保持默认。"
              onChange={(value) => update({ primaryRepoUrl: value })}
            />
          </div>
          <div className="deploy-checks">
            <label className="field field-check">
              <input
                type="checkbox"
                checked={form.pullLatest}
                onChange={(event) => update({ pullLatest: event.target.checked })}
              />
              部署前从远端拉取最新代码
              <Hint text="构建前从各 checkout 的 origin 快进拉取当前分支；有未提交改动或分叉时中止部署。" />
            </label>
          </div>
          <p className="deploy-inline-hint">
            副实例与主实例共用这个仓库，只是另一份 checkout。勾选后，部署任务会在构建前对每个启用的
            checkout 从 <span className="mono">origin</span> 拉取当前分支并快进合并；工作区有未提交改动、
            与远端分叉或拉取失败时会中止部署，不会覆盖本地内容。
          </p>
        </fieldset>

        <fieldset
          id={SECTION_ID.general}
          ref={(element) => { sectionRefs.current.general = element; }}
          className="deploy-section"
          tabIndex={-1}
        >
          <legend>通用</legend>
          {/* 固定 4 列：每行条目按 1/2 列组合正好铺满，标签保持一行，
              同一行的输入框才会横向和纵向都对齐；窄屏依次降为 2 列、1 列。 */}
          <div className="deploy-grid deploy-grid-general">
            <div className="field deploy-readonly deploy-span-2">
              <span className="field-label">
                配置目录
                <Hint text="由服务端启动时的 QUBIUS_CONFIG_DIR 决定，运行中不能修改；默认 .qubius/。" />
              </span>
              <span className="mono deploy-readonly-value">{form.configDir || "—"}</span>
            </div>
            <TextField
              label="LAN 监听地址"
              value={form.lanHost}
              placeholder="留空时自动选择"
              hint="局域网入口绑定的 IPv4；留空自动选择第一个非回环地址。"
              onChange={(value) => update({ lanHost: value })}
            />
            <TextField
              label="Node 路径"
              value={form.nodeBin}
              placeholder={placeholders.nodeBin}
              hint="Node.js 22+ 可执行文件；留空从 PATH 和 ~/.nvm 查找。"
              onChange={(value) => update({ nodeBin: value })}
            />
            <TextField
              className="deploy-span-2"
              label="额外允许的访问域名"
              value={form.allowedHostsExtra}
              placeholder="例如 qa.example.com, [2001:db8::1]"
              hint="额外的 Host 白名单（逗号分隔），和公网域名一起合并；局域网经 lan-proxy 不需要填。"
              onChange={(value) => update({ allowedHostsExtra: value })}
            />
            <NumberField
              label="并发上限"
              min={1}
              hint="只在首次启动、设置文件还没有该字段时生效（1-256）；之后以「设置」页保存的值为准，改这里不会覆盖已有设置。"
              value={form.maxConcurrent}
              onChange={(value) => update({ maxConcurrent: value })}
            />
            <NumberField
              label="确认超时"
              min={0}
              hint="首次启动的默认值（0-1440）；之后请在「设置」页修改，保存后立即生效。0 表示一直等待，不显示倒计时。"
              value={form.approvalTimeoutMinutes}
              onChange={(value) => update({ approvalTimeoutMinutes: value })}
            />
            <div className="deploy-checks deploy-span-2">
              <label className="field field-check">
                <input
                  type="checkbox"
                  checked={form.terminal}
                  onChange={(event) => update({ terminal: event.target.checked })}
                />
                启用浏览器命令行页（首次启动默认值）
                <Hint text="之后请在「设置 → 其他」修改，保存后立即生效，不需要重新部署。打开后是运行服务用户的完整 shell；不需要时关闭。" />
              </label>
              <label className="field field-check">
                <input
                  type="checkbox"
                  checked={form.lanEnabled}
                  onChange={(event) => update({ lanEnabled: event.target.checked })}
                />
                启用局域网入口（登录页 + 30 天免密）
                <Hint text="启用后启动 lan-proxy；浏览器首次访问显示登录页，登录后默认 30 天免密。部署成功会一次性显示访问地址和登录密码。" />
              </label>
            </div>
            <TextField
              type="password"
              label="局域网登录密码"
              value={lanPasswordDisplay}
              placeholder={form.lanAuthPasswordSet ? "已设置，留空保持不变" : "8–128 位，留空自动生成"}
              disabled={!form.lanEnabled}
              hint="已保存的密码以密文回显，点右侧眼睛可查看明文；要修改请直接输入新密码，留空表示沿用已保存密码。"
              onChange={(value) => {
                setLanNotice("");
                setLanPasswordDirty(true);
                update({
                  lanAuthPassword: value,
                  lanAuthPasswordConfirm: value === "" ? "" : form.lanAuthPasswordConfirm,
                });
              }}
            />
            <TextField
              type="password"
              label="确认新密码"
              value={form.lanAuthPasswordConfirm ?? ""}
              placeholder="再次输入新密码"
              disabled={!form.lanEnabled || !form.lanAuthPassword}
              hint="和上面的新密码保持一致；保存密码时校验。"
              onChange={(value) => {
                setLanNotice("");
                update({ lanAuthPasswordConfirm: value });
              }}
            />
            <div className="deploy-actions deploy-span-2">
              <button
                type="button"
                className="btn"
                disabled={
                  !form.lanEnabled
                  || savingLan
                  || !form.lanAuthPassword
                  || form.lanAuthPassword !== (form.lanAuthPasswordConfirm ?? "")
                }
                onClick={onSaveLanPassword}
              >
                {savingLan ? "保存中…" : "保存密码"}
              </button>
              <p className="deploy-inline-hint">
                只更新局域网登录密码，保存后立即生效，不需要重新部署。
              </p>
            </div>
            {lanNotice && (
              <p className="deploy-inline-hint deploy-span-2" role="status">{lanNotice}</p>
            )}
            <p className="deploy-inline-hint deploy-span-2">
              启用后部署任务会写入配置目录的 <span className="mono">lan-proxy.credentials</span>（0600），
              并在部署响应里一次性显示局域网访问地址和登录密码。
              关闭本页后不再显示；忘记时可在配置目录查看凭据文件。
            </p>
            <details className="field deploy-span-2 deploy-advanced">
              <summary>高级限制（首次启动默认值，之后在设置页修改）</summary>
              <p className="deploy-inline-hint deploy-span-2">
                这些值只在首次启动、设置文件还没有该字段时生效；之后请到「设置 → 高级限制」修改，保存后立即生效，不需要重新部署。
              </p>
              <div className="deploy-grid">
                <NumberField
                  label="单会话总字节"
                  min={65536}
                  hint="单个会话序列化后的最大字节数，默认 8MB；范围 64KB-64MB。"
                  value={form.limits.transcriptBytes}
                  onChange={(value) => update({ limits: { ...form.limits, transcriptBytes: value } })}
                />
                <NumberField
                  label="单会话消息条数"
                  min={50}
                  hint="单个会话保留的消息条数，默认 5000；范围 50-20000。"
                  value={form.limits.transcriptMessages}
                  onChange={(value) => update({ limits: { ...form.limits, transcriptMessages: value } })}
                />
                <NumberField
                  label="单条消息字符数"
                  min={1024}
                  hint="单条消息正文的最大字符数，默认 200000；范围 1024-1048576。"
                  value={form.limits.messageText}
                  onChange={(value) => update({ limits: { ...form.limits, messageText: value } })}
                />
                <NumberField
                  label="请求体字节数"
                  min={1048576}
                  hint="单次 JSON 请求体的最大字节数，默认 28MB；范围 1MB-64MB。"
                  value={form.limits.requestBodyBytes}
                  onChange={(value) => update({ limits: { ...form.limits, requestBodyBytes: value } })}
                />
                <NumberField
                  label="历史分页条数"
                  min={50}
                  hint="首帧/翻页一次返回的历史消息条数，默认 200；范围 50-2000。"
                  value={form.limits.historyPage}
                  onChange={(value) => update({ limits: { ...form.limits, historyPage: value } })}
                />
              </div>
            </details>
            <TextField
              label="归档目录（首次启动默认值）"
              value={form.archiveDir}
              placeholder="留空表示不归档"
              hint="之后请在「设置 → 其他」修改，保存后立即生效，不需要重新部署；目录变更时可以选择迁移、保留或删除旧数据。"
              onChange={(value) => update({ archiveDir: value })}
            />
            <NumberField
              label="列表保留天数"
              min={1}
              hint="首次启动的默认天数（1-3650）；之后请在「设置」页修改，下一轮整理即按新值生效。"
              value={form.archiveRetentionDays}
              onChange={(value) => update({ archiveRetentionDays: value })}
            />
          </div>
          <p className="deploy-inline-hint">
            配置目录由服务端启动时的 QUBIUS_CONFIG_DIR 决定，运行中不能修改。
            默认目录是当前 checkout 内的 <span className="mono">.qubius/</span>（配置、env、数据和日志），
            已加入 <span className="mono">.gitignore</span>；需要换目录时先停止服务，再用
            <span className="mono"> npm run quickstart</span> 重新启动并选择。
          </p>
        </fieldset>

        <fieldset
          id={SECTION_ID.projects}
          ref={(element) => { sectionRefs.current.projects = element; }}
          className="deploy-section"
          tabIndex={-1}
        >
          <legend>额外项目</legend>
          <p className="deploy-inline-hint">这些目录会出现在项目列表里；内置的「普通对话」入口不需要填写。</p>
          {deployState.projectsError && (
            <p className="error" role="alert">
              项目配置文件无法读取：{deployState.projectsError}。请先修复配置目录（{deployState.configDir}）
              里的项目文件；也可以保持项目列表为空并保存部署，服务会备份并清除该文件后继续。
              当前列表不代表文件里的真实内容。
            </p>
          )}
          {!deployState.projectsError && form.projects.length === 0 && (
            <p className="muted">还没有额外项目。</p>
          )}
          <div className="deploy-projects">
            {form.projects.map((project, index) => (
              <div className="deploy-project" key={projectKeys[index] ?? index}>
                <TextField
                  label={`项目 ${index + 1} id`}
                  value={project.id}
                  placeholder="例如 sample"
                  hint="小写字母、数字和连字符；用于 worktree 路径和 URL。"
                  onChange={(value) => updateProject(index, { id: value })}
                />
                <TextField
                  label="名称"
                  value={project.name}
                  placeholder="显示名称"
                  hint="项目列表里显示的名称。"
                  onChange={(value) => updateProject(index, { name: value })}
                />
                <TextField
                  label="路径"
                  value={project.path}
                  placeholder="绝对路径"
                  hint="项目主检出的绝对路径；agent 只能在这个白名单目录里工作。"
                  onChange={(value) => updateProject(index, { path: value })}
                />
                <div className="field">
                  <span className="field-label">
                    权限
                    <Hint text="default 改动/命令需确认；acceptEdits 工作区内自动放行；plan 只规划；auto 模型判断；bypassPermissions 全部放行（不建议）。" />
                  </span>
                  <select
                    value={project.permission}
                    onChange={(event) => {
                      const permission = event.target.value as DeployPermission;
                      if (permission === project.permission) return;
                      if (permission === "bypassPermissions") {
                        /* 弹窗期间受控 select 不会重渲染，先手动回到原值；取消时保持不动。 */
                        event.target.value = project.permission;
                      }
                      void selectPermission(index, permission);
                    }}
                  >
                    {PERMISSIONS.map((permission) => (
                      <option key={permission} value={permission}>{PERMISSION_LABEL[permission]}</option>
                    ))}
                  </select>
                  {project.permission === "bypassPermissions" && (
                    <p className="deploy-inline-hint deploy-permission-warning">
                      全部允许：agent 会跳过确认，在运行服务的用户权限下执行任意命令，请仅在受控环境使用。
                    </p>
                  )}
                </div>
                <label className="field field-check">
                  <input
                    type="checkbox"
                    checked={project.isolated}
                    onChange={(event) => updateProject(index, { isolated: event.target.checked })}
                  />
                  独立目录
                  <Hint text="只对非 git 目录生效：每个对话使用独立子目录，可并行。" />
                </label>
                <button
                  type="button"
                  className="btn deploy-project-remove"
                  onClick={() => removeProject(index)}
                  aria-label={`删除项目 ${index + 1}`}
                >
                  删除
                </button>
              </div>
            ))}
          </div>
          <div className="deploy-actions">
            <button type="button" className="btn" onClick={addProject}>添加项目</button>
          </div>
        </fieldset>

        {/* sticky 提交栏：长表单中途也能看到校验/提交错误并直接提交。 */}
        <div className="deploy-submit">
          {formError && (
            <Notice tone="error" onDismiss={() => setFormError("")}>{formError}</Notice>
          )}
          {dataDirNotice && (
            <Notice tone="success" onDismiss={() => setDataDirNotice("")}>{dataDirNotice}</Notice>
          )}
          <div className="deploy-submit-row">
            <button
              type="submit"
              className="btn btn-primary"
              disabled={busy || reloading || phase === "relocated"}
            >
              {phase === "submitting"
                ? "正在提交…"
                : phase === "running" || phase === "restarting"
                  ? "部署进行中…"
                  : phase === "relocated"
                    ? "部署已提交"
                    : form.pullLatest
                      ? "拉取最新代码并部署"
                      : "保存并部署"}
            </button>
            {form.pullLatest && (
              <p className="deploy-inline-hint">
                会先从各 checkout 已配置的 <span className="mono">origin</span> 快进拉取当前分支；
                工作区有改动或无法快进时中止部署。
              </p>
            )}
          </div>
        </div>
      </form>

      {/* 公网入口依赖 edgectl 和 shell ops lock，Windows 部署不支持。 */}
      {!isWindows && <EdgePanel configDir={deployState.configDir} />}

      <PushSettings />
    </section>
  );
}
