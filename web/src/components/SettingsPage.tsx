import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import {
  APPROVAL_TIMEOUT_MAX,
  APPROVAL_TIMEOUT_MIN,
  ARCHIVE_RETENTION_MAX,
  ARCHIVE_RETENTION_MIN,
  clampMaxConcurrent,
  cancelAgyLogin,
  cancelCursorLogin,
  completeAgyLogin,
  DEFAULT_APPROVAL_TIMEOUT_MINUTES,
  DEFAULT_ARCHIVE_RETENTION_DAYS,
  DEFAULT_LIMITS,
  DEFAULT_MAX_CONCURRENT,
  EFFORTS,
  getCursorLoginStatus,
  getSettings,
  isLocalCliProviderKind,
  isLocalModelProviderKind,
  isLocalPoolProviderKind,
  isLocalProviderKind,
  isTextOnlyProviderKind,
  LIMIT_RANGES,
  MAX_CONCURRENT_MAX,
  MAX_CONCURRENT_MIN,
  saveSettings,
  SETTINGS_SAVED_EVENT,
  SETTINGS_TAB_EVENT,
  startAgyLogin,
  startCursorLogin,
  testAnalyticsPostgres,
  type AgyLoginResult,
  type CliOutputFormat,
  type CliPreset,
  type Effort,
  type Limits,
  type PostgresTestResultView,
  type ProviderCliConfig,
  type ProviderDraft,
  type ProviderKind,
  type RoleBinding,
  type RoleTeam,
  type Settings,
} from "../api";
import {
  getProviderBalance,
  testSettingsProvider,
  type ProviderBalanceResult,
  type ProviderPricing,
} from "../api-usage";
import { effortOptionLabel } from "../format";
import { localId } from "../local-id";
import { Dialog, Notice, useDialogs } from "../ui";
import { pathIsAbsolute } from "../deploy-path";
import {
  invalidPricingField,
  PRICING_FIELDS,
  PRICING_MAX,
  type EditablePricing,
} from "../provider-pricing";
import { PushSettings } from "./PushSettings";
import "./SettingsPage.css";

/** 设置页顶部分类标签：模型相关的接口/角色占第一页，登录单独一页，其余本机设置归到「其他」。 */
export type SettingsTab = "models" | "login" | "other";

/** 服务端当前已保存的 PostgreSQL 分析配置；旧服务端没有该字段时视为未配置。 */
type AnalyticsSaved = {
  configured: boolean;
  maskedUrl: string;
  /** 启动配置解析出的机器标识；只读展示，不随设置保存。 */
  machineId?: string;
  machineIdSource?: "config" | "env" | "hostname";
};
const EMPTY_ANALYTICS: AnalyticsSaved = { configured: false, maskedUrl: "" };

/** 归档目录变更时对旧数据的处理方式。 */
type ArchiveAction = "move" | "keep" | "delete";

interface ArchivePromptInfo {
  oldRoot: string;
  newRoot: string;
  /** 新目录留空时不允许迁移，只能保留或删除旧数据。 */
  canMove: boolean;
}

/** 机器标识覆盖方式的说明文案；未知来源按默认 hostname 展示。 */
export function machineIdSourceLabel(
  source?: "config" | "env" | "hostname",
): string {
  if (source === "config") return "来自 config.yaml 的 machineId";
  if (source === "env") return "来自环境变量 QUBIUS_MACHINE_ID";
  return "默认取 os.hostname()";
}

const SETTINGS_TABS: Array<{ id: SettingsTab; label: string }> = [
  { id: "models", label: "模型配置" },
  { id: "login", label: "本机 CLI 登录" },
  { id: "other", label: "其他" },
];

const LIMIT_FIELDS: Array<{ key: keyof Limits; label: string; hint: string }> = [
  { key: "transcriptBytes", label: "单会话总字节", hint: "单个会话序列化后的最大字节数" },
  { key: "transcriptMessages", label: "单会话消息条数", hint: "单个会话保留的消息条数" },
  { key: "messageText", label: "单条消息字符数", hint: "单条消息正文的最大字符数" },
  { key: "requestBodyBytes", label: "请求体字节数", hint: "单次 JSON 请求体的最大字节数" },
  { key: "historyPage", label: "历史分页条数", hint: "首帧/翻页一次返回的历史消息条数" },
];

const PRICING_GRID_STYLE = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))",
  gap: "calc(8px * var(--control-scale))",
} as const;

/** settings API 的 provider 类型在别处定义，这里补充可选的价格字段。 */
type ProviderWithPricing = Settings["providers"][number] & { pricing?: ProviderPricing };
type SettingsWithPricing = Omit<Settings, "providers"> & { providers: ProviderWithPricing[] };
type ProviderDraftWithPricing = ProviderDraft & { pricing?: ProviderPricing };

interface EditableCliEnvVar {
  key: string;
  value: string;
}

interface EditableCliConfig {
  preset: CliPreset;
  command: string;
  /** 参数模板：每行一个参数，支持 {model}、{prompt}、{cwd}。 */
  argsText: string;
  cwd: string;
  env: EditableCliEnvVar[];
  outputFormat: CliOutputFormat;
}

interface EditableProvider {
  key: string;
  id?: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  apiKey: string;
  hasApiKey: boolean;
  /** 用户点了「清除已配置密钥」且尚未重新输入密钥：保存时让服务端清空旧 key。 */
  clearApiKey: boolean;
  models: string[];
  /** 和 models 一一对应的本地 id：删除中间模型时保持输入框身份，避免焦点错位。 */
  modelKeys: string[];
  pricing: EditablePricing;
  cli: EditableCliConfig;
}

/** Codex 预设的默认参数；和 server/src/cli-agent.ts 保持一致。 */
const CODEX_ARGS_TEXT = [
  "exec",
  "--json",
  "--skip-git-repo-check",
  "--model",
  "{model}",
  "{prompt}",
].join("\n");

function defaultCliConfig(preset: CliPreset = "codex"): EditableCliConfig {
  return {
    preset,
    command: preset === "codex" ? "codex" : "",
    argsText: preset === "codex" ? CODEX_ARGS_TEXT : "{prompt}",
    cwd: "",
    env: [],
    outputFormat: preset === "codex" ? "jsonl" : "text",
  };
}

function cliFromSaved(cli: ProviderCliConfig | undefined): EditableCliConfig {
  if (!cli) return defaultCliConfig("codex");
  return {
    preset: cli.preset,
    command: cli.command,
    argsText: cli.args.join("\n"),
    cwd: cli.cwd ?? "",
    env: Object.entries(cli.env ?? {}).map(([key, value]) => ({ key, value })),
    outputFormat: cli.outputFormat,
  };
}

function cliToDraft(cli: EditableCliConfig): ProviderCliConfig {
  const env: Record<string, string> = {};
  for (const row of cli.env) {
    const key = row.key.trim();
    if (key) env[key] = row.value;
  }
  const cwd = cli.cwd.trim();
  return {
    command: cli.command.trim(),
    args: cli.argsText.split("\n").map((line) => line.trim()).filter(Boolean),
    ...(cwd ? { cwd } : {}),
    ...(Object.keys(env).length > 0 ? { env } : {}),
    outputFormat: cli.outputFormat,
    preset: cli.preset,
  };
}

/** 变量名像密钥时在设置页掩码显示；只影响展示，不改变保存的值。 */
function isSecretEnvName(name: string): boolean {
  return /key|token|secret|password|passwd|credential|auth/i.test(name);
}

/** 切换类型时只替换仍是当前类型默认值的地址，用户自己填过的保持不动。 */
const DEFAULT_BASE_URL: Record<ProviderKind, string> = {
  anthropic: "https://api.anthropic.com",
  local: "http://127.0.0.1:8080",
  "local-pool": "",
  gemini: "https://generativelanguage.googleapis.com",
  agy: "",
  cursor: "",
  cli: "",
};

function emptyPricing(): EditablePricing {
  return { input: "", output: "", cacheRead: "", cacheWrite: "" };
}

function pricingToDraft(pricing: ProviderPricing | undefined): EditablePricing {
  const draft = emptyPricing();
  for (const field of PRICING_FIELDS) {
    const value = pricing?.[field.key];
    if (typeof value === "number" && Number.isFinite(value)) draft[field.key] = String(value);
  }
  return draft;
}

/** 空输入表示不计算该项；0 是合法价格，必须保留。 */
function pricingFromDraft(draft: EditablePricing): ProviderPricing | undefined {
  // 保存前已逐项校验并定位；这里保留兜底，避免调用方绕过校验写进非法价格。
  const invalid = invalidPricingField(draft);
  if (invalid) {
    throw new Error(`价格「${invalid.label}」必须是 0 到 ${PRICING_MAX} 之间的数字，留空表示不计价。`);
  }
  const pricing: ProviderPricing = {};
  for (const field of PRICING_FIELDS) {
    const raw = draft[field.key].trim();
    if (raw === "") continue;
    pricing[field.key] = Number(raw);
  }
  return Object.keys(pricing).length > 0 ? pricing : undefined;
}

function blankProvider(): EditableProvider {
  return {
    key: localId("provider"),
    name: "",
    kind: "anthropic",
    baseUrl: DEFAULT_BASE_URL.anthropic,
    apiKey: "",
    hasApiKey: false,
    clearApiKey: false,
    models: [""],
    modelKeys: [localId("model")],
    pricing: emptyPricing(),
    cli: defaultCliConfig("codex"),
  };
}

/** 密文展示：保留前 4 位和后 4 位，中间用固定 4 个圆点遮挡；不足 8 位整段遮挡。 */
function maskApiKey(value: string): string {
  const key = value.trim();
  if (!key) return "";
  if (key.length <= 8) return "••••••••";
  return `${key.slice(0, 4)}••••${key.slice(-4)}`;
}

function fromSettings(data: SettingsWithPricing): EditableProvider[] {
  return data.providers.map((provider) => {
    const models = provider.models.length > 0 ? [...provider.models] : [""];
    return {
      key: provider.id,
      id: provider.id,
      name: provider.name,
      kind: provider.kind ?? "anthropic",
      baseUrl: provider.baseUrl,
      // 服务端回发明文供密文展示和眼睛切换；留空保存表示沿用已保存的密钥。
      apiKey: provider.apiKey ?? "",
      hasApiKey: provider.hasApiKey,
      clearApiKey: false,
      models,
      modelKeys: models.map(() => localId("model")),
      pricing: pricingToDraft(provider.pricing),
      cli: cliFromSaved(provider.cli),
    };
  });
}

/* 浏览器 fetch 失败时往往只给出英文 TypeError（Chrome: Failed to fetch，
   Safari: Load failed），统一换成中文后再展示。 */
const NETWORK_ERROR_PATTERN = /failed to fetch|load failed|networkerror|network error|fetch failed|internet connection appears to be offline/i;

function readableError(reason: unknown, fallback: string): string {
  if (!(reason instanceof Error)) return fallback;
  const message = reason.message.trim();
  if (!message) return fallback;
  if (NETWORK_ERROR_PATTERN.test(message)) return "网络连接失败，请检查网络后重试。";
  return message;
}

/** 把余额结果拼成一行提示；服务商可能返回多个币种。 */
function formatBalance(result: ProviderBalanceResult): string {
  if (!result.balances || result.balances.length === 0) return result.detail;
  const parts = result.balances.map((balance) => {
    const extras: string[] = [];
    if (balance.toppedUp) extras.push(`充值 ${balance.toppedUp}`);
    if (balance.granted) extras.push(`赠送 ${balance.granted}`);
    return extras.length > 0
      ? `${balance.currency} ${balance.total}（${extras.join("，")}）`
      : `${balance.currency} ${balance.total}`;
  });
  const suffix = result.detail && result.detail !== "账户可用" ? `；${result.detail}` : "";
  return `余额：${parts.join("；")}${suffix}`;
}

/** prl-role 的四个固定角色；顺序与 RoleTeam 字段一致，不可增删。 */
const ROLE_TEAM_FIELDS: Array<{ key: keyof RoleTeam; label: string; hint: string }> = [
  { key: "orchestrator", label: "编排模型", hint: "拆分单元并分派" },
  { key: "executor", label: "执行模型", hint: "开发每个单元" },
  { key: "subReviewer", label: "子审核模型", hint: "逐单元评审" },
  { key: "integrationReviewer", label: "集成审核模型", hint: "全部单元结束后终审" },
];

interface RoleProviderOption {
  id: string;
  label: string;
  models: string[];
}

/**
 * 角色可选接口：只用已经保存、有服务端 id 的接口，新加的接口要保存后才能被引用。
 * 执行者要改文件、跑命令，本版不接 agy，所以执行角色不提供 agy 选项。
 * 已保存的接口被删除时补一个占位项，让界面能显示旧值并提示重新选择。
 */
function roleProviderOptions(
  providers: EditableProvider[],
  current: RoleBinding | undefined,
  role: keyof RoleTeam,
): RoleProviderOption[] {
  const options: RoleProviderOption[] = providers
    .filter((provider): provider is EditableProvider & { id: string } => Boolean(provider.id))
    // 通用 CLI agent 暂不接角色团队；执行角色还不接纯文本接口（agy）。
    .filter((provider) => provider.kind !== "cli")
    .filter((provider) => role !== "executor" || !isTextOnlyProviderKind(provider.kind))
    .map((provider) => ({
      id: provider.id,
      label: provider.name.trim() || "未命名配置",
      models: provider.models.map((model) => model.trim()).filter(Boolean),
    }));
  if (current?.providerId && !options.some((option) => option.id === current.providerId)) {
    const textOnlyExecutor = role === "executor"
      && providers.some(
        (provider) => provider.id === current.providerId && isTextOnlyProviderKind(provider.kind),
      );
    options.unshift({
      id: current.providerId,
      label: textOnlyExecutor
        ? "agy 不支持执行角色（不可用）"
        : `${current.providerName.trim() || "已删除的接口"}（不可用）`,
      models: current.model ? [current.model] : [],
    });
  }
  return options;
}

/** 把四行草稿整理成待保存的 RoleTeam；providerName 按当前接口名刷新。 */
function roleTeamFromRows(rows: RoleBinding[], providers: EditableProvider[]): RoleTeam {
  const resolve = (index: number): RoleBinding => {
    const row = rows[index] ?? { providerId: "", providerName: "", model: "", effort: "high" };
    const provider = providers.find((item) => item.id === row.providerId);
    return {
      providerId: row.providerId,
      providerName: provider?.name.trim() || row.providerName,
      model: row.model.trim(),
      effort: row.effort,
    };
  };
  return {
    orchestrator: resolve(0),
    executor: resolve(1),
    subReviewer: resolve(2),
    integrationReviewer: resolve(3),
  };
}

/** 没有默认团队时，四行仍显示占位值（第一个已保存接口的第一个模型）。 */
function roleRowsFromTeam(
  team: RoleTeam | undefined,
  providers: EditableProvider[],
  defaultEffort: Effort,
): RoleBinding[] {
  const first = providers.find((provider) => Boolean(provider.id) && provider.kind !== "cli");
  const placeholder: RoleBinding = {
    providerId: first?.id ?? "",
    providerName: first?.name.trim() ?? "",
    model: first ? (first.models.map((item) => item.trim()).find(Boolean) ?? "") : "",
    effort: defaultEffort,
  };
  return ROLE_TEAM_FIELDS.map((field) => {
    const binding = team?.[field.key];
    return binding ? { ...binding } : { ...placeholder };
  });
}

/** 逐角色校验：接口必须已保存且存在，模型必须属于该接口，effort 合法。 */
function validateRoleTeam(
  team: RoleTeam,
  providers: EditableProvider[],
): { field: (typeof ROLE_TEAM_FIELDS)[number]; message: string } | null {
  for (const field of ROLE_TEAM_FIELDS) {
    const binding = team[field.key];
    const provider = providers.find((item) => item.id === binding.providerId);
    if (!provider) {
      return { field, message: `${field.label}的接口为空或已不存在，请重新选择。` };
    }
    if (provider.kind === "cli") {
      return { field, message: `${field.label}暂不支持通用 CLI agent 接口，请换成其它接口。` };
    }
    const models = provider.models.map((item) => item.trim()).filter(Boolean);
    const model = binding.model.trim();
    if (!model) {
      return { field, message: `${field.label}没有可用的模型，请重新选择。` };
    }
    if (!models.includes(model)) {
      return {
        field,
        message: `${field.label}的模型「${model}」不在「${provider.name.trim() || "未命名配置"}」里，请重新选择。`,
      };
    }
    if (field.key === "executor" && isTextOnlyProviderKind(provider.kind)) {
      return { field, message: "执行模型暂不支持纯文本接口（agy），请换成其它接口。" };
    }
    if (!EFFORTS.includes(binding.effort)) {
      return { field, message: `${field.label}的 effort 无效，请重新选择。` };
    }
  }
  return null;
}

/** 忽略接口显示名，只比较真正落盘的三项，用来判断草稿是否与已保存值一致。 */
function roleTeamSignature(team: RoleTeam | null): string {
  if (!team) return "";
  return ROLE_TEAM_FIELDS
    .map((field) => {
      const binding = team[field.key];
      return `${binding.providerId}|${binding.model}|${binding.effort}`;
    })
    .join(";");
}

export type SettingsLoadState = "loading" | "ready" | "error";

/**
 * 保存是否可用：读取设置成功前（包括失败后）一律禁止，避免用默认值覆盖
 * 服务端已保存的配置；保存在途时也禁止，防止连点重复提交。
 */
export function settingsCanSave(loadState: SettingsLoadState, saving: boolean): boolean {
  return loadState === "ready" && !saving;
}

/**
 * 计算保存请求里的 analytics 补丁：
 * - 只有点了「清除配置」才发送 { postgresUrl: null }；
 * - 输入了新 URL → { postgresUrl }（密码段的 *** 由服务端还原成旧密码）；
 * - 没动过、输入框为空、或改回已保存的脱敏串 → undefined（省略字段，保留服务端值）。
 *
 * 输入框为空时外观相同，语义统一为「不修改」：要有意清除必须点按钮。
 */
export function analyticsSavePatch(state: {
  touched: boolean;
  cleared: boolean;
  url: string;
  /** 服务端回发的脱敏连接串；改回原样时按「没改动」处理。 */
  savedUrl?: string;
}): { postgresUrl?: string | null } | undefined {
  if (state.cleared) return { postgresUrl: null };
  const url = state.url.trim();
  if (!state.touched || !url) return undefined;
  if (state.savedUrl && url === state.savedUrl.trim()) return undefined;
  return { postgresUrl: url };
}

/**
 * 设置页的「允许新增项目的根目录」文本框：每行一个目录，忽略空行。
 * 全部为空时返回 null，表示清除设置、回退到 config.yaml / 环境变量 / 默认目录。
 */
export function projectRootsFromText(text: string): string[] | null {
  const roots = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return roots.length > 0 ? roots : null;
}

/** 把服务端保存的根目录列表回填到文本框。 */
export function projectRootsToText(roots: string[] | undefined): string {
  return (roots ?? []).join("\n");
}

/** 把 PostgreSQL 测试结果整理成一行提示，包含目标、版本、表是否存在和建表权限。 */
export function formatAnalyticsTestResult(result: PostgresTestResultView): string {
  const parts = [result.ok ? "连接正常" : `连接失败：${result.detail || "未知错误"}`];
  if (result.target) parts.push(`目标 ${result.target}`);
  if (result.serverVersion) parts.push(`版本 ${result.serverVersion}`);
  if (result.tableExists !== undefined) parts.push(`表${result.tableExists ? "已存在" : "不存在"}`);
  if (result.canCreate !== undefined) parts.push(result.canCreate ? "有建表权限" : "无建表权限");
  return parts.join(" · ");
}

/** 从 SETTINGS_TAB_EVENT 的 detail 里取合法的标签 id；非法值返回 null。 */
export function settingsTabFromRequest(detail: unknown): SettingsTab | null {
  const tab = (detail as { tab?: unknown } | null | undefined)?.tab;
  return tab === "models" || tab === "login" || tab === "other" ? tab : null;
}

/**
 * 监听外部（顶栏分析图标等）的切标签请求，返回取消订阅函数。
 * target 可注入，便于无 DOM 测试。
 */
export function onSettingsTabRequest(
  handler: (tab: SettingsTab) => void,
  target: EventTarget = window,
): () => void {
  const listener = (event: Event) => {
    const tab = settingsTabFromRequest((event as CustomEvent<unknown>).detail);
    if (tab) handler(tab);
  };
  target.addEventListener(SETTINGS_TAB_EVENT, listener);
  return () => target.removeEventListener(SETTINGS_TAB_EVENT, listener);
}

/**
 * 切标签请求处理完成后清掉 URL 的 tab 参数，避免刷新又跳回；
 * 用 replaceState 不增加历史记录，也不影响 App 的 pathname 路由。
 */
export function clearSettingsTabQuery(): void {
  if (typeof window === "undefined") return;
  const url = new URL(window.location.href);
  if (!url.searchParams.has("tab")) return;
  url.searchParams.delete("tab");
  const next = `${url.pathname}${url.search}${url.hash}`;
  window.history.replaceState(window.history.state, "", next || url.pathname);
}

export function SettingsPage() {
  const dialogs = useDialogs();
  /** 当前分类标签；页面里所有表单都保持挂载，只切换显示，保存时仍然一次提交。 */
  const [tab, setTab] = useState<SettingsTab>("models");
  /** 设置页自身是滚动容器；切换分类后回到顶部，避免沿用上一个标签页的滚动位置。 */
  const pageRef = useRef<HTMLElement | null>(null);
  /** 标签按钮，方向键/Home/End 切换后把焦点移过去。 */
  const tabRefs = useRef<Record<SettingsTab, HTMLButtonElement | null>>({
    models: null,
    login: null,
    other: null,
  });
  const [providers, setProviders] = useState<EditableProvider[]>([]);
  /** 用户手动折叠/展开过的配置；没有记录时按“第一套展开、新增展开”的默认值。 */
  const [openProviders, setOpenProviders] = useState<Record<string, boolean>>({});
  /** 保存前显式校验时用来定位控件（原生 required 对折叠内容不可靠）。 */
  const fieldRefs = useRef<Record<string, HTMLElement | null>>({});
  /** 「高级限制」默认折叠；校验失败定位到里面时要先展开。 */
  const limitsDetailsRef = useRef<HTMLDetailsElement | null>(null);
  const [effort, setEffort] = useState<Effort>("high");
  const [maxConcurrent, setMaxConcurrent] = useState(DEFAULT_MAX_CONCURRENT);
  const [approvalTimeoutMinutes, setApprovalTimeoutMinutes] = useState(
    DEFAULT_APPROVAL_TIMEOUT_MINUTES,
  );
  const [limits, setLimits] = useState<Limits>({ ...DEFAULT_LIMITS });
  const [archiveRetentionDays, setArchiveRetentionDays] = useState(
    DEFAULT_ARCHIVE_RETENTION_DAYS,
  );
  /** 归档根目录；空串表示不归档。保存后立即生效。 */
  const [archiveDir, setArchiveDir] = useState("");
  /** 上次保存成功的归档目录，用来判断是否需要提示处理旧数据。 */
  const [savedArchiveDir, setSavedArchiveDir] = useState("");
  const [archiveRoot, setArchiveRoot] = useState("");
  const [archiveInstance, setArchiveInstance] = useState("");
  const [archiveHasData, setArchiveHasData] = useState(false);
  /** 浏览器命令行页开关；保存后立即生效。 */
  const [terminal, setTerminal] = useState(true);
  /** 允许新增项目/仓库的根目录，每行一个；空串表示沿用配置或默认目录。 */
  const [projectRootsText, setProjectRootsText] = useState("");
  /** 切换归档目录时的三选一提示；resolve 对应 onSave 里的等待。 */
  const [archivePrompt, setArchivePrompt] = useState<ArchivePromptInfo | null>(null);
  const archivePromptResolve = useRef<((action: ArchiveAction | null) => void) | null>(null);
  /** 内置「普通对话」是否可检索全局未归档会话；默认关闭。 */
  const [sessionMemory, setSessionMemory] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  /** 初次读取设置的状态；加载成功前禁止保存，避免用默认值覆盖已保存配置。 */
  const [loadState, setLoadState] = useState<SettingsLoadState>("loading");
  const [loadError, setLoadError] = useState("");
  /** 保存在途时禁止重复提交：慢网络下连点会重复创建接口或覆盖后续编辑。 */
  const [saving, setSaving] = useState(false);
  /* 状态更新要等一次渲染，连续触发的提交事件用 ref 立即挡住。 */
  const savingRef = useRef(false);
  const [dirty, setDirty] = useState(false);
  const [testingKey, setTestingKey] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; detail: string }>>({});
  const [balanceKey, setBalanceKey] = useState<string | null>(null);
  const [balanceResults, setBalanceResults] = useState<Record<string, ProviderBalanceResult>>({});
  /** 每套配置的 API key 是否显示明文；默认隐藏，眼睛按钮切换。 */
  const [revealedKeys, setRevealedKeys] = useState<Record<string, boolean>>({});
  /** CLI 接口里变量名像密钥的环境变量是否显示明文；键是 `${provider.key}:${index}`。 */
  const [revealedEnv, setRevealedEnv] = useState<Record<string, boolean>>({});
  /** prl-role 默认团队：四行编辑值常驻（未设置时是占位值）。 */
  const [roleRows, setRoleRows] = useState<RoleBinding[]>([]);
  /** 真正会写进保存请求的默认团队；null 表示清除，弹窗退回会话当前模型。 */
  const [roleTeamDraft, setRoleTeamDraft] = useState<RoleTeam | null>(null);
  /** 服务端当前已保存的默认团队，用来区分「待保存」和「已保存」。 */
  const [savedRoleTeam, setSavedRoleTeam] = useState<RoleTeam | null>(null);
  /** 用户本次是否动过默认团队（设为/清除/编辑已设置的默认）；没动过就不带 roleTeam 保存。 */
  const [roleTouched, setRoleTouched] = useState(false);
  /** 未设置默认时改过占位行，用来提示还需点「设为默认」。 */
  const [roleEdited, setRoleEdited] = useState(false);
  /** 角色团队的内联校验错误。 */
  const [roleError, setRoleError] = useState("");
  /** agy 登录：拿到授权 URL 后的会话；null 表示没有进行中的登录。 */
  const [agyLogin, setAgyLogin] = useState<{ id: string; url: string } | null>(null);
  const [agyLoginCode, setAgyLoginCode] = useState("");
  const [agyLoginBusy, setAgyLoginBusy] = useState(false);
  const [agyLoginResult, setAgyLoginResult] = useState<AgyLoginResult | null>(null);
  /** cursor 登录：浏览器完成后由轮询自动收口，不需要贴授权码。 */
  const [cursorLogin, setCursorLogin] = useState<{ id: string; url: string } | null>(null);
  const [cursorLoginBusy, setCursorLoginBusy] = useState(false);
  const [cursorLoginResult, setCursorLoginResult] = useState<AgyLoginResult | null>(null);
  /** 服务端已保存的 PostgreSQL 分析配置（脱敏）；密码段是 ***，用于回填输入框。 */
  const [analyticsSaved, setAnalyticsSaved] = useState<AnalyticsSaved>(EMPTY_ANALYTICS);
  /** 输入框里的连接串；加载/保存后回填脱敏值，空串表示没有新输入。 */
  const [analyticsUrl, setAnalyticsUrl] = useState("");
  /** 用户本次是否动过分析连接串（输入或清除）；没动过保存时不带 analytics。 */
  const [analyticsTouched, setAnalyticsTouched] = useState(false);
  /** 用户点了「清除配置」且没有重新输入：保存时发送 null。 */
  const [analyticsCleared, setAnalyticsCleared] = useState(false);
  const [analyticsTesting, setAnalyticsTesting] = useState(false);
  const [analyticsTestResult, setAnalyticsTestResult] = useState<PostgresTestResultView | null>(null);

  const mounted = useRef(true);

  /**
   * 保存校验失败时切到对应标签页、展开折叠容器，并滚动、聚焦到出错的控件。
   * 只显示顶部错误提示时，用户常常找不到到底是哪一套配置、哪一项填错了。
   */
  function revealField(
    tabId: SettingsTab,
    refKey: string,
    options: { providerKey?: string; openLimits?: boolean } = {},
  ): void {
    setTab(tabId);
    if (options.providerKey) {
      setOpenProviders((current) => ({ ...current, [options.providerKey as string]: true }));
    }
    if (options.openLimits) {
      limitsDetailsRef.current?.setAttribute("open", "");
    }
    // 等两帧：第一帧提交 tab / 展开状态，第二帧控件可见后再滚动聚焦。
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        const element = fieldRefs.current[refKey];
        if (!element) return;
        element.scrollIntoView({ block: "center", behavior: "smooth" });
        element.focus({ preventScroll: true });
      });
    });
  }

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  /* cursor 登录在浏览器里完成后进程自己退出；这里轮询服务端状态，
     拿到结果后收起登录提示。 */
  useEffect(() => {
    if (!cursorLogin) return;
    let stopped = false;
    /* 网络抖动、短暂 5xx 或服务重启不代表登录失败；连续失败几次再收口，
       避免把仍在服务端进行的登录误报成失败。 */
    let failures = 0;
    const poll = async () => {
      try {
        const status = await getCursorLoginStatus(cursorLogin.id);
        failures = 0;
        if (stopped || !mounted.current || status.status === "pending") return;
        setCursorLogin(null);
        setCursorLoginResult(
          status.status === "success"
            ? { ok: true, detail: "登录成功" }
            : { ok: false, detail: status.detail ?? "登录失败" },
        );
      } catch (reason) {
        if (stopped || !mounted.current) return;
        failures += 1;
        if (failures < 3) return;
        setCursorLogin(null);
        setCursorLoginResult({
          ok: false,
          detail: `${readableError(reason, "查询登录状态失败")}；登录可能仍会在服务端完成`,
        });
      }
    };
    const timer = window.setInterval(() => void poll(), 2_000);
    void poll();
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [cursorLogin]);

  const loadSettings = useCallback(async () => {
    setLoadState("loading");
    setLoadError("");
    try {
      const data = await getSettings();
      if (!mounted.current) return;
      const editableProviders = fromSettings(data);
      setProviders(editableProviders);
      setEffort(data.effort);
      setMaxConcurrent(clampMaxConcurrent(data.maxConcurrent));
      // 旧服务端还没有这些字段时退回内置默认值，页面照常可用。
      setApprovalTimeoutMinutes(data.approvalTimeoutMinutes ?? DEFAULT_APPROVAL_TIMEOUT_MINUTES);
      setLimits({ ...DEFAULT_LIMITS, ...(data.limits ?? {}) });
      setArchiveDir(data.archiveDir ?? data.archive?.dir ?? "");
      setSavedArchiveDir(data.archiveDir ?? data.archive?.dir ?? "");
      setArchiveRoot(data.archive?.root ?? "");
      setArchiveInstance(data.archive?.instance ?? "");
      setArchiveHasData(data.archive?.hasData === true);
      setTerminal(data.terminal !== false);
      setProjectRootsText(projectRootsToText(data.projectRoots));
      setArchiveRetentionDays(data.archiveRetentionDays ?? DEFAULT_ARCHIVE_RETENTION_DAYS);
      setSessionMemory(data.sessionMemory === true);
      setRoleRows(roleRowsFromTeam(data.roleTeam, editableProviders, data.effort));
      setRoleTeamDraft(data.roleTeam ? { ...data.roleTeam } : null);
      setSavedRoleTeam(data.roleTeam ? { ...data.roleTeam } : null);
      setRoleTouched(false);
      setRoleEdited(false);
      setRoleError("");
      setAnalyticsSaved(data.analytics ?? EMPTY_ANALYTICS);
      // 已保存的连接串以明文回填，只有密码段是 ***；没改动时保存不会回写。
      setAnalyticsUrl(data.analytics?.maskedUrl ?? "");
      setAnalyticsTouched(false);
      setAnalyticsCleared(false);
      setAnalyticsTestResult(null);
      setDirty(false);
      setLoadState("ready");
    } catch (reason) {
      if (!mounted.current) return;
      setLoadState("error");
      setLoadError(readableError(reason, "读取设置失败"));
    }
  }, []);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  /* 滚到分析区块；尊重 prefers-reduced-motion，避免动效敏感用户被平滑滚动打扰。 */
  const scrollToAnalytics = useCallback(() => {
    const section = document.getElementById("analytics");
    if (!section) return;
    const reduce = typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    section.scrollIntoView({ block: "start", behavior: reduce ? "auto" : "smooth" });
  }, []);

  /* 顶栏分析图标用 /settings?tab=other 进入：App 的路由只匹配 pathname，
     query 由设置页自己处理。首次挂载读取 ?tab，处理后清掉 query 避免刷新跳回。 */
  useEffect(() => {
    const requested = new URLSearchParams(window.location.search).get("tab");
    const target = SETTINGS_TABS.find((item) => item.id === requested);
    if (!target) return;
    setTab(target.id);
    clearSettingsTabQuery();
    if (target.id !== "other") return;
    let inner = 0;
    const outer = window.requestAnimationFrame(() => {
      // 等 tab 切换后的这一次渲染提交，再滚动到分析区块。
      inner = window.requestAnimationFrame(scrollToAnalytics);
    });
    return () => {
      window.cancelAnimationFrame(outer);
      window.cancelAnimationFrame(inner);
    };
  }, [scrollToAnalytics]);

  /* 已经在设置页时再点顶栏图标：pathname 没变、组件不会重新挂载，
     靠事件通知切换标签并滚动。 */
  useEffect(() => {
    return onSettingsTabRequest((next) => {
      setTab(next);
      clearSettingsTabQuery();
      if (next === "other") window.requestAnimationFrame(scrollToAnalytics);
    });
  }, [scrollToAnalytics]);

  /* Warn before a reload/closing the tab would discard unsaved edits. In-app
     navigation is intentionally not intercepted. */
  useEffect(() => {
    if (!dirty) return;
    function onBeforeUnload(event: BeforeUnloadEvent) {
      event.preventDefault();
      // Some browsers still require returnValue to be set to show the prompt.
      event.returnValue = "";
    }
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty]);

  /* 接口名/模型被修改后，角色区原来的「模型不在接口里」之类提示可能已经过时，
     统一清掉，等用户再次保存或设为默认时重新校验。 */
  useEffect(() => {
    setRoleError("");
  }, [providers]);

  function update(key: string, patch: Partial<EditableProvider>) {
    setProviders((current) => current.map((item) => item.key === key ? { ...item, ...patch } : item));
    setDirty(true);
  }

  /**
   * 修改某一角色：未设置默认团队时只改占位行、不写入草稿（避免加载页面就产生默认值）；
   * 已经设为默认时同步刷新草稿，避免用户改完选择还要再点一次「设为默认」。
   */
  function updateRoleRow(index: number, patch: Partial<RoleBinding>) {
    const nextRows = roleRows.map((row, item) => item === index ? { ...row, ...patch } : row);
    setRoleRows(nextRows);
    setRoleError("");
    if (roleTeamDraft !== null) {
      setRoleTeamDraft(roleTeamFromRows(nextRows, providers));
      setRoleTouched(true);
      setDirty(true);
    } else {
      // 占位行改动不会写入保存，但要让用户知道还需要点「设为默认」。
      setRoleEdited(true);
    }
  }

  /** 校验四行后写进保存草稿；真正落盘仍要点页面底部的「保存」。 */
  function onSetRoleTeamDefault() {
    const team = roleTeamFromRows(roleRows, providers);
    const invalid = validateRoleTeam(team, providers);
    if (invalid) {
      setRoleError(invalid.message);
      revealField("models", `role:${invalid.field.key}`);
      return;
    }
    setRoleTeamDraft(team);
    setRoleTouched(true);
    setRoleEdited(false);
    setRoleError("");
    setDirty(true);
  }

  /** 清除草稿里的默认团队，保存后弹窗退回会话当前模型。 */
  function onClearRoleTeamDefault() {
    setRoleTeamDraft(null);
    setRoleTouched(true);
    setRoleEdited(false);
    setRoleError("");
    setDirty(true);
  }

  async function onStartAgyLogin() {
    if (agyLoginBusy) return;
    setAgyLoginBusy(true);
    setAgyLoginResult(null);
    setAgyLoginCode("");
    try {
      const started = await startAgyLogin();
      if (mounted.current) setAgyLogin(started);
    } catch (reason) {
      if (mounted.current) setAgyLoginResult({ ok: false, detail: readableError(reason, "启动登录失败") });
    } finally {
      if (mounted.current) setAgyLoginBusy(false);
    }
  }

  async function onCompleteAgyLogin() {
    if (agyLoginBusy || !agyLogin || !agyLoginCode.trim()) return;
    setAgyLoginBusy(true);
    setAgyLoginResult(null);
    try {
      const result = await completeAgyLogin(agyLogin.id, agyLoginCode.trim());
      if (mounted.current) {
        setAgyLoginResult(result);
        // 服务端提交后会移除登录会话（成功或失败都一样），这里同步收起，
        // 避免用户拿着已失效的 id 反复点「确认登录」。
        setAgyLogin(null);
        setAgyLoginCode("");
      }
    } catch (reason) {
      if (mounted.current) {
        setAgyLoginResult({ ok: false, detail: readableError(reason, "登录失败") });
        setAgyLogin(null);
        setAgyLoginCode("");
      }
    } finally {
      if (mounted.current) setAgyLoginBusy(false);
    }
  }

  async function onCancelAgyLogin() {
    if (agyLogin) {
      try {
        await cancelAgyLogin(agyLogin.id);
      } catch {
        // 服务端可能已经过期；本地照常收起。
      }
    }
    setAgyLogin(null);
    setAgyLoginCode("");
    setAgyLoginResult(null);
  }

  async function onStartCursorLogin() {
    if (cursorLoginBusy) return;
    setCursorLoginBusy(true);
    setCursorLoginResult(null);
    try {
      const started = await startCursorLogin();
      if (mounted.current) setCursorLogin(started);
    } catch (reason) {
      if (mounted.current) setCursorLoginResult({ ok: false, detail: readableError(reason, "启动登录失败") });
    } finally {
      if (mounted.current) setCursorLoginBusy(false);
    }
  }

  async function onCancelCursorLogin() {
    if (cursorLogin) {
      try {
        await cancelCursorLogin(cursorLogin.id);
      } catch {
        // 服务端可能已经过期；本地照常收起。
      }
    }
    setCursorLogin(null);
    setCursorLoginResult(null);
  }

  /** 归档目录变更且旧目录有数据时，让用户选择迁移/保留/删除；取消返回 null。 */
  function askArchiveAction(nextDir: string): Promise<ArchiveAction | null> {
    const trimmed = nextDir.trim().replace(/[\\/]+$/, "");
    const newRoot = trimmed && archiveInstance ? `${trimmed}/${archiveInstance}` : "";
    const oldRoot = archiveRoot
      || (savedArchiveDir && archiveInstance
        ? `${savedArchiveDir.replace(/[\\/]+$/, "")}/${archiveInstance}`
        : savedArchiveDir);
    return new Promise((resolve) => {
      archivePromptResolve.current = resolve;
      setArchivePrompt({
        oldRoot: oldRoot || "（旧归档目录）",
        newRoot,
        canMove: Boolean(newRoot),
      });
    });
  }

  function settleArchivePrompt(action: ArchiveAction | null): void {
    const resolve = archivePromptResolve.current;
    archivePromptResolve.current = null;
    setArchivePrompt(null);
    resolve?.(action);
  }

  async function onSave(event: FormEvent) {
    event.preventDefault();
    // 归档目录迁移确认框还开着时，重复提交不要再弹一个。
    if (archivePromptResolve.current) return;
    // 和保存按钮共用同一个判定，避免按钮状态与提交拦截规则漂移。
    if (!settingsCanSave(loadState, savingRef.current)) {
      if (loadState !== "ready") {
        // 读取失败时表单只是默认值，提交会把已保存的接口配置清空。
        setError("设置还没有加载成功，请先重试加载，再保存修改。");
      }
      return;
    }
    setError("");
    setMessage("");
    // 不用原生 required：折叠卡片里的控件虽然还在 DOM 中，但原生校验失败时
    // 浏览器无法聚焦隐藏控件，只会静默中止提交。这里显式校验并展开卡片。
    const invalidIndex = providers.findIndex(
      (provider) => !provider.name.trim()
        || (!isLocalCliProviderKind(provider.kind) && !isLocalPoolProviderKind(provider.kind) && !provider.baseUrl.trim())
        || (provider.kind === "cli" && !provider.cli.command.trim()),
    );
    if (invalidIndex !== -1) {
      const provider = providers[invalidIndex];
      if (!provider) return;
      const nameMissing = !provider.name.trim();
      const cliCommandMissing = provider.kind === "cli" && !provider.cli.command.trim();
      const field = nameMissing ? "name" : cliCommandMissing ? "cliCommand" : "baseUrl";
      const fieldLabel = nameMissing ? "名称" : cliCommandMissing ? "可执行文件" : "地址";
      setError(`配置 ${invalidIndex + 1} 的${fieldLabel}不能为空，请填写后再保存。`);
      // 先切回模型配置标签页，再展开并聚焦出错的输入框。
      revealField("models", `${provider.key}:${field}`, { providerKey: provider.key });
      return;
    }
    // 价格逐项校验：空着表示不计价，0 合法；超出范围说明具体是哪一套的哪一项，
    // 并展开配置、滚动聚焦到那个输入框，避免只看到顶部报错找不到位置。
    for (let index = 0; index < providers.length; index += 1) {
      const provider = providers[index];
      if (!provider) continue;
      const invalidField = invalidPricingField(provider.pricing);
      if (!invalidField) continue;
      const name = provider.name.trim() || `配置 ${index + 1}`;
      setError(
        `${name}的「${invalidField.label}」价格必须是 0 到 ${PRICING_MAX} 之间的数字，留空表示不计价。`,
      );
      revealField("models", `${provider.key}:pricing:${invalidField.key}`, {
        providerKey: provider.key,
      });
      return;
    }
    if (
      !Number.isInteger(maxConcurrent)
      || maxConcurrent < MAX_CONCURRENT_MIN
      || maxConcurrent > MAX_CONCURRENT_MAX
    ) {
      setError(`并发上限必须是 ${MAX_CONCURRENT_MIN} 到 ${MAX_CONCURRENT_MAX} 之间的整数。`);
      revealField("other", "other:maxConcurrent");
      return;
    }
    if (
      !Number.isInteger(approvalTimeoutMinutes)
      || approvalTimeoutMinutes < APPROVAL_TIMEOUT_MIN
      || approvalTimeoutMinutes > APPROVAL_TIMEOUT_MAX
    ) {
      setError(
        `确认超时必须是 ${APPROVAL_TIMEOUT_MIN} 到 ${APPROVAL_TIMEOUT_MAX} 之间的整数（0 表示不自动拒绝）。`,
      );
      revealField("other", "other:approvalTimeout");
      return;
    }
    if (
      !Number.isInteger(archiveRetentionDays)
      || archiveRetentionDays < ARCHIVE_RETENTION_MIN
      || archiveRetentionDays > ARCHIVE_RETENTION_MAX
    ) {
      setError(
        `归档保留天数必须是 ${ARCHIVE_RETENTION_MIN} 到 ${ARCHIVE_RETENTION_MAX} 之间的整数。`,
      );
      revealField("other", "other:archiveRetention");
      return;
    }
    const nextArchiveDir = archiveDir.trim();
    if (nextArchiveDir && !pathIsAbsolute(nextArchiveDir)) {
      setError("归档目录必须是绝对路径，或留空表示不归档。");
      revealField("other", "other:archiveDir");
      return;
    }
    for (const range of LIMIT_RANGES) {
      const value = limits[range.key];
      if (!Number.isInteger(value) || value < range.min || value > range.max) {
        const label = LIMIT_FIELDS.find((field) => field.key === range.key)?.label ?? range.key;
        setError(`${label}必须是 ${range.min} 到 ${range.max} 之间的整数。`);
        revealField("other", `other:limits:${range.key}`, { openLimits: true });
        return;
      }
    }
    // 只有用户本次动过默认团队时才校验并发送 roleTeam；没动过就省略该字段，
    // 避免把其它标签页刚保存的默认团队用旧值覆盖掉。
    let roleTeamBody: RoleTeam | null = null;
    if (roleTouched && roleTeamDraft !== null) {
      roleTeamBody = roleTeamFromRows(roleRows, providers);
      const roleInvalid = validateRoleTeam(roleTeamBody, providers);
      if (roleInvalid) {
        setRoleError(roleInvalid.message);
        setError("「prl-role 默认团队」配置不完整，请修正后再保存。");
        revealField("models", `role:${roleInvalid.field.key}`);
        return;
      }
    }
    // 只有本次动过分析连接串时才发送 analytics：null 表示清除，字符串表示保存。
    // 没动过就省略，避免用旧值覆盖其它标签页刚保存的配置。
    const analyticsBody = analyticsSavePatch({
      touched: analyticsTouched,
      cleared: analyticsCleared,
      url: analyticsUrl,
      savedUrl: analyticsSaved.maskedUrl,
    });
    // 归档目录变了且旧目录里确实有数据时，先问清楚旧数据怎么处理；
    // 取消/关闭对话框就中止本次保存，不悄悄留下无法访问的旧归档。
    let archiveAction: ArchiveAction | undefined;
    if (nextArchiveDir !== savedArchiveDir && archiveHasData) {
      const action = await askArchiveAction(nextArchiveDir);
      if (!action) return;
      archiveAction = action;
    }
    savingRef.current = true;
    setSaving(true);
    try {
      const previousProviders = providers;
      // 本次是否真的要清掉某套 Cursor 密钥（用户点了清除且没再输入新 key），测完给专门提示。
      const clearingCursorKey = providers.some((provider) =>
        provider.kind === "cursor" && provider.clearApiKey && !provider.apiKey.trim());
      const body: ProviderDraftWithPricing[] = providers.map((provider) => {
        const draft: ProviderDraftWithPricing = {
          id: provider.id,
          name: provider.name.trim(),
          kind: provider.kind,
          baseUrl: provider.baseUrl.trim(),
          models: provider.models.map((model) => model.trim()).filter(Boolean),
        };
        if (provider.apiKey.trim()) draft.apiKey = provider.apiKey.trim();
        if (provider.kind === "cursor" && provider.clearApiKey && !provider.apiKey.trim()) {
          draft.clearApiKey = true;
        }
        if (provider.kind === "cli") draft.cli = cliToDraft(provider.cli);
        const pricing = pricingFromDraft(provider.pricing);
        if (pricing) draft.pricing = pricing;
        return draft;
      });
      const payload: Parameters<typeof saveSettings>[0] = {
        providers: body,
        effort,
        maxConcurrent,
        approvalTimeoutMinutes,
        limits,
        archiveDir: nextArchiveDir,
        archiveRetentionDays,
        terminal,
        projectRoots: projectRootsFromText(projectRootsText),
        sessionMemory,
      };
      if (archiveAction) payload.archiveAction = archiveAction;
      // roleTouched 时才写 roleTeam：null 表示清除默认团队。
      if (roleTouched) payload.roleTeam = roleTeamBody;
      if (analyticsBody) payload.analytics = analyticsBody;
      const saved = await saveSettings(payload) as SettingsWithPricing;
      const nextProviders = fromSettings(saved);
      setProviders(nextProviders);
      setEffort(saved.effort);
      setMaxConcurrent(clampMaxConcurrent(saved.maxConcurrent));
      setApprovalTimeoutMinutes(saved.approvalTimeoutMinutes ?? DEFAULT_APPROVAL_TIMEOUT_MINUTES);
      setLimits({ ...DEFAULT_LIMITS, ...(saved.limits ?? {}) });
      const nextSavedArchiveDir = saved.archiveDir ?? saved.archive?.dir ?? nextArchiveDir;
      setArchiveDir(nextSavedArchiveDir);
      setSavedArchiveDir(nextSavedArchiveDir);
      setArchiveRoot(saved.archive?.root ?? "");
      setArchiveInstance(saved.archive?.instance ?? archiveInstance);
      setArchiveHasData(saved.archive?.hasData === true);
      setTerminal(saved.terminal !== false);
      setProjectRootsText(projectRootsToText(saved.projectRoots));
      setArchiveRetentionDays(saved.archiveRetentionDays ?? DEFAULT_ARCHIVE_RETENTION_DAYS);
      setSessionMemory(saved.sessionMemory === true);
      // 保存后以服务端回发的脱敏配置为准，输入框同步成新的明文（密码段打码）。
      setAnalyticsSaved(saved.analytics ?? EMPTY_ANALYTICS);
      setAnalyticsUrl(saved.analytics?.maskedUrl ?? "");
      setAnalyticsTouched(false);
      setAnalyticsCleared(false);
      setAnalyticsTestResult(null);
      const savedTeam = saved.roleTeam ? { ...saved.roleTeam } : null;
      setRoleTeamDraft(savedTeam);
      setSavedRoleTeam(savedTeam);
      setRoleTouched(false);
      setRoleError("");
      // 未设为默认的占位编辑不写盘，但保存成功后也不能被占位值悄悄重置。
      if (savedTeam === null && roleEdited) {
        setRoleEdited(true);
      } else {
        setRoleRows(roleRowsFromTeam(saved.roleTeam, nextProviders, saved.effort));
        setRoleEdited(false);
      }
      setDirty(false);
      // 保存后重新以密文展示，不在页面上继续暴露明文。
      setRevealedKeys({});
      // 顶栏的「运行中 / 上限」跟着立即更新，不必等下次加载。
      window.dispatchEvent(new CustomEvent(SETTINGS_SAVED_EVENT, { detail: saved }));
      // 新增配置保存后 key 会从临时 UUID 变成服务端 id；把展开状态迁移过去，
      // 避免原来展开的新卡片在保存后意外折叠。
      setOpenProviders((current) => {
        const next: Record<string, boolean> = {};
        nextProviders.forEach((provider, index) => {
          // 已有配置按 id 找回旧 key；新增配置（保存前还没有 id）按数组位置对应。
          const matched = (provider.id
            ? previousProviders.find((item) => item.id === provider.id)
            : undefined) ?? previousProviders[index];
          const recorded = matched ? current[matched.key] : undefined;
          const defaultOpen = index === 0 || Boolean(matched && !matched.id);
          next[provider.key] = recorded ?? defaultOpen;
        });
        return next;
      });
      setMessage(clearingCursorKey
        ? "已清除 Cursor 密钥，将回退到 CLI 登录或环境变量 CURSOR_API_KEY。"
        : "已保存。");
    } catch (reason) {
      if (mounted.current) setError(readableError(reason, "保存失败"));
    } finally {
      savingRef.current = false;
      if (mounted.current) setSaving(false);
    }
  }

  function setTestResult(key: string, result: { ok: boolean; detail: string }) {
    setTestResults((current) => ({ ...current, [key]: result }));
  }

  function dismissTestResult(key: string) {
    setTestResults((current) => {
      if (!(key in current)) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  }

  async function onDeleteProvider(provider: EditableProvider, index: number) {
    const label = provider.name.trim() || `配置 ${index + 1}`;
    const confirmed = await dialogs.confirm({
      title: "删除配置",
      message: `确定删除「${label}」吗？点击「保存」后才会真正移除；刷新页面可以撤销。`,
      confirmLabel: "删除",
      danger: true,
    });
    if (!confirmed || !mounted.current) return;
    setProviders((current) => current.filter((item) => item.key !== provider.key));
    setDirty(true);
  }

  /**
   * 用服务端已保存的配置测试连接。表单有未保存修改时不发请求，
   * 避免测试结果和屏幕上看到的配置对不上。
   */
  async function onTestProvider(provider: EditableProvider) {
    if (testingKey !== null) return;
    if (!provider.id) {
      setTestResult(provider.key, { ok: false, detail: "先保存再测试（新配置还没有保存到服务端）。" });
      return;
    }
    if (dirty) {
      setTestResult(provider.key, {
        ok: false,
        detail: "有未保存的修改，请先保存再测试；测试使用的是已保存的配置。",
      });
      return;
    }
    const model = provider.models.map((item) => item.trim()).find((item) => item.length > 0);
    if (!model) {
      setTestResult(provider.key, { ok: false, detail: "请先添加模型再测试。" });
      return;
    }
    setTestingKey(provider.key);
    setTestResults((current) => {
      const next = { ...current };
      delete next[provider.key];
      return next;
    });
    try {
      const result = await testSettingsProvider({ providerId: provider.id, model });
      if (mounted.current) {
        setTestResult(provider.key, { ok: result.ok, detail: result.detail || (result.ok ? "连接正常" : "测试失败") });
      }
    } catch (reason) {
      if (mounted.current) setTestResult(provider.key, { ok: false, detail: readableError(reason, "测试连接失败") });
    } finally {
      if (mounted.current) setTestingKey(null);
    }
  }

  function setBalanceResult(key: string, result: ProviderBalanceResult) {
    setBalanceResults((current) => ({ ...current, [key]: result }));
  }

  function dismissBalanceResult(key: string) {
    setBalanceResults((current) => {
      if (!(key in current)) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  }

  /**
   * 查询已保存配置的剩余余额。和测试连接一样，有未保存修改时不发请求，
   * 避免查询结果和屏幕上看到的配置对不上。
   */
  async function onQueryBalance(provider: EditableProvider) {
    if (balanceKey !== null) return;
    if (!provider.id) {
      setBalanceResult(provider.key, {
        ok: false,
        supported: false,
        detail: "先保存再查询（新配置还没有保存到服务端）。",
      });
      return;
    }
    if (dirty) {
      setBalanceResult(provider.key, {
        ok: false,
        supported: false,
        detail: "有未保存的修改，请先保存再查询；查询使用的是已保存的配置。",
      });
      return;
    }
    setBalanceKey(provider.key);
    setBalanceResults((current) => {
      const next = { ...current };
      delete next[provider.key];
      return next;
    });
    try {
      const result = await getProviderBalance(provider.id);
      if (mounted.current) setBalanceResult(provider.key, result);
    } catch (reason) {
      if (mounted.current) {
        setBalanceResult(provider.key, {
          ok: false,
          supported: false,
          detail: readableError(reason, "查询余额失败"),
        });
      }
    } finally {
      if (mounted.current) setBalanceKey(null);
    }
  }

  /** 输入/修改连接串：重新输入会撤销之前的「清除」标记。 */
  function onAnalyticsInput(value: string) {
    setAnalyticsUrl(value);
    setAnalyticsTouched(true);
    setAnalyticsCleared(false);
    setAnalyticsTestResult(null);
    setDirty(true);
  }

  /** 标记清除：保存时发送 postgresUrl: null。 */
  function onClearAnalytics() {
    setAnalyticsUrl("");
    setAnalyticsTouched(true);
    setAnalyticsCleared(true);
    setAnalyticsTestResult(null);
    setDirty(true);
  }

  /** 用输入框当前值测试；为空时测试服务端已保存的连接串。 */
  async function onTestAnalytics() {
    if (analyticsTesting) return;
    setAnalyticsTesting(true);
    setAnalyticsTestResult(null);
    try {
      const url = analyticsUrl.trim();
      const result = await testAnalyticsPostgres(url || undefined);
      if (mounted.current) setAnalyticsTestResult(result);
    } catch (reason) {
      if (mounted.current) {
        setAnalyticsTestResult({ ok: false, detail: readableError(reason, "测试连接失败") });
      }
    } finally {
      if (mounted.current) setAnalyticsTesting(false);
    }
  }

  /* 用户主动切换分类时回到内容顶部；保存校验失败自动切换的情况走 setTab，
     由校验逻辑自己把出错的控件滚动到视野里。 */
  function selectTab(next: SettingsTab) {
    setTab(next);
    pageRef.current?.scrollTo({ top: 0 });
  }

  /* 标签组按 WAI-ARIA 惯例：方向键循环切换，Home/End 跳到首尾。 */
  function onTabKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    const current = SETTINGS_TABS.findIndex((item) => item.id === tab);
    let next = current;
    switch (event.key) {
      case "ArrowRight":
      case "ArrowDown":
        next = (current + 1) % SETTINGS_TABS.length;
        break;
      case "ArrowLeft":
      case "ArrowUp":
        next = (current - 1 + SETTINGS_TABS.length) % SETTINGS_TABS.length;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = SETTINGS_TABS.length - 1;
        break;
      default:
        return;
    }
    const target = SETTINGS_TABS[next];
    if (!target) return;
    event.preventDefault();
    selectTab(target.id);
    tabRefs.current[target.id]?.focus();
  }

  /* 草稿与已保存值都为空才是「未设置」；有草稿但和已保存值不一致（含清除）是「待保存」。 */
  const roleStatus: "none" | "saved" | "pending" =
    roleTeamDraft === null && savedRoleTeam === null
      ? "none"
      : roleTeamSignature(roleTeamDraft) === roleTeamSignature(savedRoleTeam)
        ? "saved"
        : "pending";
  const roleStatusLabel = roleStatus === "none" ? "未设置" : roleStatus === "saved" ? "已保存" : "待保存";

  return (
    <section className="page settings-page" ref={pageRef}>
      <h1 tabIndex={-1}>设置</h1>
      <p className="lead">按分类管理接口、登录和本机设置；改动服务端设置后点页面底部的「保存」生效。</p>
      <div className="settings-tabs" role="tablist" aria-label="设置分类">
        {SETTINGS_TABS.map((item) => (
          <button
            key={item.id}
            ref={(element) => { tabRefs.current[item.id] = element; }}
            type="button"
            role="tab"
            id={`settings-tab-${item.id}`}
            className="settings-tab"
            aria-selected={tab === item.id}
            aria-controls={`settings-panel-${item.id}`}
            tabIndex={tab === item.id ? 0 : -1}
            onClick={() => selectTab(item.id)}
            onKeyDown={onTabKeyDown}
          >
            {item.label}
          </button>
        ))}
      </div>
      <form id="settings-form" className="stack settings-form" onSubmit={onSave} noValidate>
        <div
          className="stack settings-panel"
          role="tabpanel"
          id="settings-panel-models"
          aria-labelledby="settings-tab-models"
          hidden={tab !== "models"}
        >
        <p className="muted">每套配置选择协议类型（Anthropic 兼容、本地模型、本地模型池或 Gemini），填地址、密钥和多个模型名。本地模型可以填 127.0.0.1 或局域网地址，API key 可留空；本地模型池会在池内的 local 接口之间自动调度。密钥只保存在这台开发机上；已保存的密钥默认只显示前 4 位和后 4 位，点右侧眼睛可查看或隐藏完整明文，已配置时留空表示不修改。出站代理由机器或部署环境的 HTTP(S)_PROXY 等环境变量统一决定，这里不单独配置。</p>
        {providers.map((provider, index) => {
          const result = testResults[provider.key];
          const balanceResult = balanceResults[provider.key];
          const hasKey = provider.hasApiKey || provider.apiKey.trim().length > 0;
          // 已配置或刚输入密钥时眼睛按钮常驻；未显示的密钥按首尾 4 位密文呈现。
          const revealed = Boolean(revealedKeys[provider.key]);
          const showReveal = hasKey;
          const maskedKey = maskApiKey(provider.apiKey);
          const displayValue = revealed ? provider.apiKey : maskedKey;
          return (
          <details
            key={provider.key}
            className="provider settings-provider"
            /* 第一套默认展开；新增的配置（还没有 id）也展开，方便直接填写。
               用户手动折叠会记在 openProviders 里，重新渲染不会弹回去。 */
            open={openProviders[provider.key] ?? (index === 0 || !provider.id)}
            onToggle={(event) => {
              const open = event.currentTarget.open;
              setOpenProviders((current) => (
                current[provider.key] === open ? current : { ...current, [provider.key]: open }
              ));
            }}
          >
            <summary className="settings-provider-summary">
              <span className="settings-provider-index">配置 {index + 1}</span>
              <span className="settings-provider-name">{provider.name.trim() || "未命名配置"}</span>
              <span className="settings-provider-key" data-on={hasKey}>
                {provider.kind === "agy" || provider.kind === "cli"
                  ? "无需密钥"
                  : provider.kind === "cursor"
                    ? (hasKey ? "已配置密钥" : "可选密钥")
                    : isLocalPoolProviderKind(provider.kind)
                      ? "自动调度"
                      : isLocalModelProviderKind(provider.kind)
                        ? (hasKey ? "已配置密钥" : "可选密钥")
                        : hasKey ? "已配置密钥" : "未配置密钥"}
              </span>
            </summary>
            <div className="settings-provider-body">
            <label className="field">
              名称
              <input
                ref={(element) => { fieldRefs.current[`${provider.key}:name`] = element; }}
                value={provider.name}
                required
                onChange={(event) => update(provider.key, { name: event.target.value })}
              />
            </label>
            <label className="field">
              类型
              <select
                value={provider.kind}
                onChange={(event) => {
                  const kind = event.target.value as ProviderKind;
                  const current = provider.baseUrl.trim();
                  // 只替换仍是另一类型默认值的地址，用户自己填过的保持不动。
                  const baseUrl = !current || current === DEFAULT_BASE_URL[provider.kind]
                    ? DEFAULT_BASE_URL[kind]
                    : provider.baseUrl;
                  // 第一次切到通用 CLI 时补一套 Codex 默认配置，省得从空表单填起。
                  const cli = kind === "cli" && !provider.cli.command.trim()
                    ? defaultCliConfig("codex")
                    : provider.cli;
                  update(provider.key, { kind, baseUrl, cli });
                }}
              >
                <option value="anthropic">Anthropic 兼容</option>
                <option value="local">本地模型（llama.cpp 等）</option>
                <option value="local-pool">本地模型池（自动调度）</option>
                <option value="gemini">Gemini</option>
                <option value="agy">Antigravity（agy）</option>
                <option value="cursor">Cursor（cursor-agent）</option>
                <option value="cli">通用 CLI Agent（Codex 等）</option>
              </select>
            </label>
            {!isLocalCliProviderKind(provider.kind) && !isLocalPoolProviderKind(provider.kind) && (
              <>
                <label className="field">
                  地址
                  <input
                    ref={(element) => { fieldRefs.current[`${provider.key}:baseUrl`] = element; }}
                    value={provider.baseUrl}
                    required
                    onChange={(event) => update(provider.key, { baseUrl: event.target.value })}
                  />
                </label>
                <p className="muted">
                  {provider.kind === "gemini"
                    ? "Gemini API 地址，会自动补 /v1beta；一般留默认值即可。"
                    : isLocalModelProviderKind(provider.kind)
                      ? "本地模型服务地址，回环和局域网地址可以直接填。服务需要兼容 Anthropic Messages API（例如 llama-server 的 /v1/messages）。"
                      : "兼容 Anthropic Messages 的地址，会作为 ANTHROPIC_BASE_URL 传给 Agent SDK。"}
                </p>
              </>
            )}
            {provider.kind !== "agy" && provider.kind !== "cli" && !isLocalPoolProviderKind(provider.kind) && (
              <>
                <div className="field">
                  <label htmlFor={`provider-key-${provider.key}`}>API key</label>
                  <span className="secret-input">
                    <input
                      id={`provider-key-${provider.key}`}
                      type="text"
                      autoComplete="off"
                      spellCheck={false}
                      value={displayValue}
                      readOnly={!revealed && provider.apiKey.trim().length > 0}
                      placeholder={provider.hasApiKey
                        ? "已配置密钥，留空不修改"
                        : provider.kind === "gemini"
                          ? "粘贴 Gemini API key"
                          : provider.kind === "cursor"
                            ? "粘贴 Cursor API key（可选）"
                            : isLocalModelProviderKind(provider.kind)
                              ? "本地服务未设置 --api-key 时可留空"
                              : "粘贴 API key"}
                      onChange={(event) => update(provider.key, {
                        apiKey: event.target.value,
                        // 重新输入密钥就撤销「清除」标记，留空仍按旧密钥沿用。
                        clearApiKey: false,
                      })}
                    />
                    {showReveal && (
                      <button
                        type="button"
                        className="secret-toggle"
                        aria-label={revealedKeys[provider.key] ? "隐藏 API key 明文" : "显示 API key 明文"}
                        title={revealedKeys[provider.key] ? "隐藏 API key 明文" : "显示 API key 明文"}
                        aria-pressed={Boolean(revealedKeys[provider.key])}
                        onClick={() => {
                          setRevealedKeys((current) => ({
                            ...current,
                            [provider.key]: !current[provider.key],
                          }));
                        }}
                      >
                        {revealedKeys[provider.key] ? (
                          <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M1.5 8s2.5-4.5 6.5-4.5S14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8Z" />
                            <circle cx="8" cy="8" r="2" />
                            <path d="M2.5 2.5l11 11" />
                          </svg>
                        ) : (
                          <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M1.5 8s2.5-4.5 6.5-4.5S14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8Z" />
                            <circle cx="8" cy="8" r="2" />
                          </svg>
                        )}
                      </button>
                    )}
                  </span>
                </div>
                <p className="muted">
                  {provider.kind === "cursor"
                    ? (provider.hasApiKey
                      ? "当前已配置密钥；留空表示不修改。要改用 CLI 登录或环境变量 CURSOR_API_KEY，请点「清除已配置密钥」。"
                      : "可选：留空则使用服务环境里的 CURSOR_API_KEY。")
                    : isLocalModelProviderKind(provider.kind)
                      ? (provider.hasApiKey
                        ? "当前已配置密钥，留空则不修改。"
                        : "可选：本地服务启动时如果带了 --api-key，这里填同一个值；否则留空。")
                      : provider.hasApiKey ? "当前已配置密钥，留空则不修改" : "当前未配置密钥"}
                </p>
                {provider.kind === "cursor" && provider.hasApiKey && (
                  provider.clearApiKey ? (
                    <p className="muted">已标记清除，保存后生效；重新输入密钥可撤销。</p>
                  ) : (
                    <button
                      type="button"
                      className="btn"
                      onClick={async () => {
                        const confirmed = await dialogs.confirm({
                          title: "清除 Cursor 密钥",
                          message: "清除并保存后，将删除已配置的 Cursor API key，改用 CLI 登录或环境变量 CURSOR_API_KEY。",
                          confirmLabel: "清除",
                          danger: true,
                        });
                        if (!confirmed || !mounted.current) return;
                        update(provider.key, { apiKey: "", clearApiKey: true });
                      }}
                    >
                      清除已配置密钥
                    </button>
                  )
                )}
              </>
            )}
            {provider.kind === "cli" && (
              <div className="stack cli-config">
                <label className="field">
                  预设
                  <select
                    value={provider.cli.preset}
                    onChange={(event) => {
                      const preset = event.target.value as CliPreset;
                      const next = defaultCliConfig(preset);
                      const usingDefaultCommand = !provider.cli.command.trim() || provider.cli.command === "codex";
                      const usingDefaultArgs = !provider.cli.argsText.trim()
                        || provider.cli.argsText === CODEX_ARGS_TEXT
                        || provider.cli.argsText === "{prompt}";
                      update(provider.key, {
                        cli: {
                          ...provider.cli,
                          preset,
                          command: usingDefaultCommand ? next.command : provider.cli.command,
                          argsText: usingDefaultArgs ? next.argsText : provider.cli.argsText,
                          outputFormat: usingDefaultArgs ? next.outputFormat : provider.cli.outputFormat,
                        },
                      });
                    }}
                  >
                    <option value="codex">Codex CLI（codex exec --json）</option>
                    <option value="generic">通用（自定义参数模板）</option>
                  </select>
                </label>
                <label className="field">
                  可执行文件
                  <input
                    ref={(element) => { fieldRefs.current[`${provider.key}:cliCommand`] = element; }}
                    value={provider.cli.command}
                    placeholder="codex 或 /usr/local/bin/codex"
                    spellCheck={false}
                    onChange={(event) => update(provider.key, {
                      cli: { ...provider.cli, command: event.target.value },
                    })}
                  />
                </label>
                <p className="muted">
                  填命令名时在 PATH 里查找，也可以填绝对路径；找不到时运行会提示安装或修改路径。
                </p>
                <label className="field">
                  参数模板
                  <textarea
                    value={provider.cli.argsText}
                    rows={6}
                    spellCheck={false}
                    onChange={(event) => update(provider.key, {
                      cli: { ...provider.cli, argsText: event.target.value },
                    })}
                  />
                </label>
                <p className="muted">
                  每行一个参数，支持 <code>{"{model}"}</code>、<code>{"{prompt}"}</code>、<code>{"{cwd}"}</code>；
                  没有 <code>{"{prompt}"}</code> 时提示词自动追加到末尾。Codex 预设会按授权级别补
                  <code>--sandbox</code> / 跳过审批参数，用户模板里已有时不再重复添加。
                </p>
                <label className="field">
                  工作目录（可选）
                  <input
                    value={provider.cli.cwd}
                    placeholder="留空用会话工作区；相对路径按会话工作区解析"
                    spellCheck={false}
                    onChange={(event) => update(provider.key, {
                      cli: { ...provider.cli, cwd: event.target.value },
                    })}
                  />
                </label>
                <div className="stack">
                  <span className="muted">环境变量</span>
                  {provider.cli.env.map((row, envIndex) => {
                    const revealKey = `${provider.key}:${envIndex}`;
                    const secret = isSecretEnvName(row.key);
                    const revealed = Boolean(revealedEnv[revealKey]);
                    const setRow = (patch: Partial<EditableCliEnvVar>) => {
                      const env = provider.cli.env.map((item, index) => (
                        index === envIndex ? { ...item, ...patch } : item
                      ));
                      update(provider.key, { cli: { ...provider.cli, env } });
                    };
                    return (
                      <div className="model-row" key={revealKey}>
                        <input
                          value={row.key}
                          aria-label={`环境变量名 ${envIndex + 1}`}
                          placeholder="OPENAI_API_KEY"
                          spellCheck={false}
                          onChange={(event) => setRow({ key: event.target.value })}
                        />
                        <span className="secret-input">
                          <input
                            type={secret && !revealed ? "password" : "text"}
                            value={row.value}
                            aria-label={`环境变量值 ${envIndex + 1}`}
                            placeholder="值"
                            spellCheck={false}
                            autoComplete="off"
                            onChange={(event) => setRow({ value: event.target.value })}
                          />
                          {secret && (
                            <button
                              type="button"
                              className="secret-toggle"
                              aria-label={revealed ? "隐藏环境变量明文" : "显示环境变量明文"}
                              title={revealed ? "隐藏环境变量明文" : "显示环境变量明文"}
                              aria-pressed={revealed}
                              onClick={() => setRevealedEnv((current) => ({
                                ...current,
                                [revealKey]: !current[revealKey],
                              }))}
                            >
                              {revealed ? "隐藏" : "显示"}
                            </button>
                          )}
                        </span>
                        <button
                          type="button"
                          className="btn"
                          onClick={() => update(provider.key, {
                            cli: {
                              ...provider.cli,
                              env: provider.cli.env.filter((_, index) => index !== envIndex),
                            },
                          })}
                        >
                          移除
                        </button>
                      </div>
                    );
                  })}
                  <button
                    type="button"
                    className="btn"
                    onClick={() => update(provider.key, {
                      cli: { ...provider.cli, env: [...provider.cli.env, { key: "", value: "" }] },
                    })}
                  >
                    添加环境变量
                  </button>
                  <p className="muted">
                    变量名含 KEY / TOKEN / SECRET / PASSWORD 等字样时默认掩码显示；
                    点「显示」可查看明文。变量名留空的条目保存时丢弃。
                  </p>
                </div>
                <label className="field">
                  输出格式
                  <select
                    value={provider.cli.outputFormat}
                    onChange={(event) => update(provider.key, {
                      cli: { ...provider.cli, outputFormat: event.target.value as CliOutputFormat },
                    })}
                  >
                    <option value="jsonl">JSONL（逐事件解析正文、工具和用量）</option>
                    <option value="text">纯文本（stdout 原样作为回答）</option>
                  </select>
                </label>
              </div>
            )}
            <div className="stack">
              <span className="muted">模型</span>
              {provider.models.map((model, modelIndex) => (
                <div
                  className="model-row"
                  key={provider.modelKeys[modelIndex] ?? `${provider.key}-${modelIndex}`}
                >
                  <input
                    value={model}
                    aria-label={`模型 ${modelIndex + 1}`}
                    onChange={(event) => {
                      const models = [...provider.models];
                      models[modelIndex] = event.target.value;
                      update(provider.key, { models });
                    }}
                  />
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      const models = provider.models.filter((_, item) => item !== modelIndex);
                      const modelKeys = provider.modelKeys.filter((_, item) => item !== modelIndex);
                      update(provider.key, models.length > 0
                        ? { models, modelKeys }
                        // 至少保留一行空模型；新行换一个新 key，避免和已删除行复用状态。
                        : { models: [""], modelKeys: [localId("model")] });
                    }}
                  >
                    移除
                  </button>
                </div>
              ))}
              <button
                type="button"
                className="btn"
                onClick={() => update(provider.key, {
                  models: [...provider.models, ""],
                  modelKeys: [...provider.modelKeys, localId("model")],
                })}
              >
                添加模型
              </button>
              <p className="muted">
                {provider.kind === "gemini"
                  ? "例如 gemini-2.5-pro、gemini-2.5-flash。"
                  : provider.kind === "agy"
                    ? "先在本页顶部「本机 CLI 登录」Tab 里登录；模型 ID 以 agy 中可用的为准。agy 可作为普通对话的主模型（此时必须再选一个执行模型），也可用于 prl-role 只读角色和多模型讨论；它本身不能调用工具，不能作为执行模型。"
                    : provider.kind === "cursor"
                      ? "本机 cursor-agent 的模型 ID。可以在本页顶部「本机 CLI 登录」Tab 的「Cursor 登录」里登录，或填 Cursor API key（这里或服务环境变量 CURSOR_API_KEY）；cursor 可以像普通模型一样作为主模型或执行模型，在自己的会话工作区里读写文件、执行命令，也可用于 prl-role 只读角色和多模型讨论。"
                      : provider.kind === "cli"
                        ? "CLI agent 接受的模型 ID，会替换参数模板里的 {model}。Codex 预设填 Codex 的模型名（例如 gpt-5-codex）；留空或模板里没有 {model} 时不追加 --model。CLI 可作为普通对话的主模型或执行模型；暂时不接多模型讨论和角色团队。"
                        : isLocalPoolProviderKind(provider.kind)
                          ? "模型名要在至少一套 local 接口里存在。新建对话或子 agent 时自动选当前最空的实例；同一对话保持粘性，以复用 prompt cache。"
                          : isLocalModelProviderKind(provider.kind)
                            ? "填本地服务暴露的模型名，例如 llama-server 的 --alias（qwen4-35b-a3b）。模型名会原样传给接口。"
                            : "模型名会原样传给接口。"}
              </p>
            </div>
            <div className="stack">
              <span className="muted">价格（美元 / 百万 token，留空表示不计算成本）</span>
              <div style={PRICING_GRID_STYLE}>
                {PRICING_FIELDS.map((field) => (
                  <label className="field" key={field.key}>
                    {field.label}
                    <input
                      type="number"
                      min="0"
                      max={PRICING_MAX}
                      step="any"
                      inputMode="decimal"
                      placeholder="留空"
                      autoComplete="off"
                      ref={(element) => {
                        fieldRefs.current[`${provider.key}:pricing:${field.key}`] = element;
                      }}
                      value={provider.pricing[field.key]}
                      onChange={(event) => update(provider.key, {
                        pricing: { ...provider.pricing, [field.key]: event.target.value },
                      })}
                    />
                  </label>
                ))}
              </div>
            </div>
            <div className="actions settings-provider-actions">
              {!isLocalCliProviderKind(provider.kind) && (
                <button
                  type="button"
                  className="btn"
                  disabled={testingKey !== null}
                  onClick={() => void onTestProvider(provider)}
                >
                  {testingKey === provider.key ? "测试中…" : "测试连接"}
                </button>
              )}
              {!isLocalCliProviderKind(provider.kind) && !isLocalProviderKind(provider.kind) && (
                <button
                  type="button"
                  className="btn"
                  disabled={balanceKey !== null}
                  onClick={() => void onQueryBalance(provider)}
                >
                  {balanceKey === provider.key ? "查询中…" : "查询余额"}
                </button>
              )}
              <button
                type="button"
                className="text-btn danger settings-provider-remove"
                onClick={() => void onDeleteProvider(provider, index)}
              >
                删除
              </button>
            </div>
            {!isLocalCliProviderKind(provider.kind) && !isLocalProviderKind(provider.kind) && (
              <p className="muted">
                「查询余额」目前支持 DeepSeek，使用的是已保存的密钥；Gemini 没有余额查询接口，账单请到 Google AI Studio 或 Google Cloud 控制台查看。
              </p>
            )}
            {result && (
              <Notice
                tone={result.ok ? "success" : "error"}
                onDismiss={() => dismissTestResult(provider.key)}
              >
                {result.ok ? "连接正常" : result.detail}
              </Notice>
            )}
            {balanceResult && (
              <Notice
                tone={balanceResult.ok ? "success" : balanceResult.supported ? "error" : "info"}
                onDismiss={() => dismissBalanceResult(provider.key)}
              >
                {formatBalance(balanceResult)}
              </Notice>
            )}
            </div>
          </details>
          );
        })}
        <button
          type="button"
          className="btn"
          onClick={() => {
            setProviders((current) => [...current, blankProvider()]);
            setDirty(true);
          }}
        >
          添加一套配置
        </button>
        <label className="field">
          默认 effort
          <select
            value={effort}
            onChange={(event) => {
              setEffort(event.target.value as Effort);
              setDirty(true);
            }}
          >
            {EFFORTS.map((item) => <option key={item} value={item}>{item}</option>)}
          </select>
        </label>
        <article className="provider settings-role-team" aria-label="prl-role 默认团队">
          <div className="settings-role-team-head">
            <strong>prl-role 默认团队</strong>
            <span className="settings-role-team-status" data-state={roleStatus}>
              {roleStatusLabel}
            </span>
          </div>
          <p className="muted">
            这些默认值只影响新建 prl-role 运行时配置弹窗的初始值，运行中仍可修改；
            没有设置默认时，弹窗会使用会话当前的模型。
          </p>
          <div className="settings-role-team-rows">
            {ROLE_TEAM_FIELDS.map((field, index) => {
              const row = roleRows[index];
              if (!row) return null;
              const options = roleProviderOptions(providers, row, field.key);
              const providerValid = options.some((option) => option.id === row.providerId);
              const models = options.find((option) => option.id === row.providerId)?.models ?? [];
              const modelValid = models.includes(row.model);
              return (
                <div className="settings-role-team-row" key={field.key}>
                  <div className="settings-role-team-role">
                    <span className="settings-role-team-role-name">{field.label}</span>
                    <span className="muted">{field.hint}</span>
                  </div>
                  <select
                    className="settings-role-team-select"
                    aria-label={`${field.label}的接口`}
                    ref={(element) => { fieldRefs.current[`role:${field.key}`] = element; }}
                    value={row.providerId}
                    onChange={(event) => {
                      const providerId = event.target.value;
                      const provider = options.find((option) => option.id === providerId);
                      updateRoleRow(index, {
                        providerId,
                        providerName: provider?.label ?? "",
                        model: provider?.models[0] ?? "",
                      });
                    }}
                  >
                    {!providerValid && (
                      <option value={row.providerId}>
                        {options.length === 0 ? "没有可用接口" : "请选择接口"}
                      </option>
                    )}
                    {options.map((option) => (
                      <option key={option.id} value={option.id}>{option.label}</option>
                    ))}
                  </select>
                  <select
                    className="settings-role-team-select"
                    aria-label={`${field.label}的模型`}
                    value={row.model}
                    onChange={(event) => updateRoleRow(index, { model: event.target.value })}
                  >
                    {!modelValid && (
                      <option value={row.model}>
                        {row.model
                          ? `${row.model}（不可用）`
                          : (models.length === 0 ? "没有模型" : "请选择模型")}
                      </option>
                    )}
                    {models.map((model, modelIndex) => (
                      <option key={`${model}-${modelIndex}`} value={model}>{model}</option>
                    ))}
                  </select>
                  <select
                    className="settings-role-team-select"
                    aria-label={`${field.label}的思考强度`}
                    value={row.effort}
                    onChange={(event) => updateRoleRow(index, { effort: event.target.value as Effort })}
                  >
                    {EFFORTS.map((item) => (
                      <option key={item} value={item}>{effortOptionLabel(item)}</option>
                    ))}
                  </select>
                </div>
              );
            })}
          </div>
          {roleTeamDraft === null && (
            <p
              className={
                roleEdited
                  ? "settings-role-team-hint settings-role-team-hint-active"
                  : "settings-role-team-hint"
              }
            >
              {roleEdited
                ? (savedRoleTeam === null
                  ? "已修改下面的选择但还没有设为默认，直接保存不会写入；请点「设为默认」。"
                  : "已请求清除默认团队（保存后生效）；下面的修改需要再点「设为默认」才会保留。")
                : (savedRoleTeam === null
                  ? "当前未设置默认团队；修改下面四行后需点「设为默认」才会写入保存。"
                  : "已请求清除默认团队，保存后生效；如需保留请重新点「设为默认」。")}
            </p>
          )}
          <div className="actions settings-role-team-actions">
            <button type="button" className="btn" onClick={onSetRoleTeamDefault}>
              设为默认
            </button>
            <button
              type="button"
              className="btn"
              disabled={roleTeamDraft === null}
              onClick={onClearRoleTeamDefault}
            >
              清除默认
            </button>
          </div>
          {roleError && (
            <p className="settings-role-team-error" role="alert">{roleError}</p>
          )}
        </article>
        </div>
        <div
          className="stack settings-panel"
          role="tabpanel"
          id="settings-panel-login"
          aria-labelledby="settings-tab-login"
          hidden={tab !== "login"}
        >
      <article className="provider" aria-label="Antigravity（agy）登录">
        <strong>Antigravity（agy）登录</strong>
        <p className="muted">
          agy 走本机 Antigravity CLI，登录凭据只存在这台开发机上，不需要填 API key。
          首次使用前在这里完成登录：点「开始登录」，在浏览器里用 Google 账号授权，
          再把跳转页地址栏里的授权码（或完整 URL）贴回来。
        </p>
        {!agyLogin ? (
          <div className="actions">
            <button type="button" className="btn" disabled={agyLoginBusy} onClick={() => void onStartAgyLogin()}>
              {agyLoginBusy ? "正在开始…" : "开始登录"}
            </button>
          </div>
        ) : (
          <div className="stack">
            <p className="muted">
              <a href={agyLogin.url} target="_blank" rel="noreferrer">在浏览器中打开 Google 授权页</a>
              （如果上面的链接点不开，复制这段地址粘贴到浏览器：{agyLogin.url}）
            </p>
            <label className="field">
              授权码或跳转后的完整 URL
              <input
                value={agyLoginCode}
                autoFocus
                placeholder="粘贴授权码，或跳转后的完整 URL"
                onChange={(event) => setAgyLoginCode(event.target.value)}
                onKeyDown={(event) => {
                  // 登录框在主表单里，回车会默认提交整页设置；这里改成确认登录。
                  if (event.key !== "Enter") return;
                  event.preventDefault();
                  void onCompleteAgyLogin();
                }}
              />
            </label>
            <div className="actions">
              <button
                type="button"
                className="btn-primary"
                disabled={agyLoginBusy || !agyLoginCode.trim()}
                onClick={() => void onCompleteAgyLogin()}
              >
                {agyLoginBusy ? "登录中…" : "确认登录"}
              </button>
              <button type="button" className="btn" disabled={agyLoginBusy} onClick={() => void onCancelAgyLogin()}>
                取消
              </button>
            </div>
          </div>
        )}
        {agyLoginResult && (
          <Notice tone={agyLoginResult.ok ? "success" : "error"} onDismiss={() => setAgyLoginResult(null)}>
            {agyLoginResult.ok ? "登录成功" : agyLoginResult.detail}
          </Notice>
        )}
      </article>
      <article className="provider" aria-label="Cursor 登录">
        <strong>Cursor 登录</strong>
        <p className="muted">
          Cursor 接口走本机 Cursor CLI。可以在这里完成 Cursor 账号登录，登录凭据只保存在这台开发机上；
          也可以不登录，改为在接口配置里填 API key。
          点「开始登录」后在浏览器里完成授权，页面会自动确认结果，不需要复制授权码。
        </p>
        {!cursorLogin ? (
          <div className="actions">
            <button type="button" className="btn" disabled={cursorLoginBusy} onClick={() => void onStartCursorLogin()}>
              {cursorLoginBusy ? "正在开始…" : "开始登录"}
            </button>
          </div>
        ) : (
          <div className="stack">
            <p className="muted">
              <a href={cursorLogin.url} target="_blank" rel="noreferrer">在浏览器中打开 Cursor 登录页</a>
              （如果链接点不开，复制地址到浏览器：{cursorLogin.url}）
            </p>
            <p className="muted">浏览器里显示登录完成后，这里会自动结束。等待中…</p>
            <div className="actions">
              <button type="button" className="btn" onClick={() => void onCancelCursorLogin()}>
                取消
              </button>
            </div>
          </div>
        )}
        {cursorLoginResult && (
          <Notice tone={cursorLoginResult.ok ? "success" : "error"} onDismiss={() => setCursorLoginResult(null)}>
            {cursorLoginResult.ok ? "登录成功" : cursorLoginResult.detail}
          </Notice>
        )}
      </article>
        </div>
        <div
          className="stack settings-panel"
          role="tabpanel"
          id="settings-panel-other"
          aria-labelledby="settings-tab-other"
          hidden={tab !== "other"}
        >
        <label className="field">
          并发 / agent 上限
          <input
            type="number"
            min={MAX_CONCURRENT_MIN}
            max={MAX_CONCURRENT_MAX}
            step={1}
            inputMode="numeric"
            ref={(element) => { fieldRefs.current["other:maxConcurrent"] = element; }}
            value={Number.isFinite(maxConcurrent) ? maxConcurrent : ""}
            onChange={(event) => {
              const next = event.target.value === "" ? Number.NaN : Number(event.target.value);
              setMaxConcurrent(next);
              setDirty(true);
            }}
          />
        </label>
        <p className="muted">
          同时进行的对话数上限（{MAX_CONCURRENT_MIN} 到 {MAX_CONCURRENT_MAX}），顶栏「运行中 / 上限」也用这个值作为 agent 上限。
          超出的对话会排队；保存后立即生效，调高后排队中的对话马上开始，调低不会打断正在运行的对话。
          config.yaml / 部署环境里的 maxConcurrent 只作为初始默认值。
        </p>
        <label className="field">
          允许新增项目的根目录（每行一个）
          <textarea
            rows={3}
            spellCheck={false}
            autoComplete="off"
            ref={(element) => { fieldRefs.current["other:projectRoots"] = element; }}
            value={projectRootsText}
            placeholder={"例如 D:\\projects 或 /srv/repos；留空沿用 config.yaml / 环境变量 / 默认目录"}
            onChange={(event) => {
              setProjectRootsText(event.target.value);
              setDirty(true);
            }}
          />
        </label>
        <p className="muted">
          在「管理项目」里添加项目或新建仓库时，目标路径必须落在这些目录下；保存后立即生效。
          填写后只允许这些目录（不会叠加默认目录），支持 ~/ 写法；留空表示沿用 config.yaml 的 projectRoots、
          环境变量 QUBIUS_PROJECT_ROOTS 或默认的用户主目录、配置目录和数据目录。
        </p>
        <label className="field">
          确认超时（分钟，0 不自动拒绝）
          <input
            type="number"
            min={APPROVAL_TIMEOUT_MIN}
            max={APPROVAL_TIMEOUT_MAX}
            step={1}
            inputMode="numeric"
            ref={(element) => { fieldRefs.current["other:approvalTimeout"] = element; }}
            value={Number.isFinite(approvalTimeoutMinutes) ? approvalTimeoutMinutes : ""}
            onChange={(event) => {
              const next = event.target.value === "" ? Number.NaN : Number(event.target.value);
              setApprovalTimeoutMinutes(next);
              setDirty(true);
            }}
          />
        </label>
        <p className="muted">
          等待提问/授权多久没人回应就自动拒绝（{APPROVAL_TIMEOUT_MIN} 到 {APPROVAL_TIMEOUT_MAX}）；
          0 表示一直等待、不显示倒计时。保存后立即生效，但已经挂起的确认保留原来的时限。
          部署环境里的 approvalTimeoutMinutes 只作为初始默认值。
        </p>
        <label className="field">
          归档目录
          <input
            type="text"
            spellCheck={false}
            autoComplete="off"
            ref={(element) => { fieldRefs.current["other:archiveDir"] = element; }}
            value={archiveDir}
            placeholder="留空表示不归档，例如 /archive/qubius"
            onChange={(event) => {
              setArchiveDir(event.target.value);
              setDirty(true);
            }}
          />
        </label>
        <p className="muted">
          会话先完整归档到这个目录，再从本机删除；保存后立即生效，不需要重新部署。
          {archiveRoot ? `当前归档根目录：${archiveRoot}。` : "当前未启用归档。"}
          修改目录时，如果旧目录已有归档数据，会询问是迁移、保留还是删除。
        </p>
        <label className="field">
          归档保留天数
          <input
            type="number"
            min={ARCHIVE_RETENTION_MIN}
            max={ARCHIVE_RETENTION_MAX}
            step={1}
            inputMode="numeric"
            ref={(element) => { fieldRefs.current["other:archiveRetention"] = element; }}
            value={Number.isFinite(archiveRetentionDays) ? archiveRetentionDays : ""}
            onChange={(event) => {
              const next = event.target.value === "" ? Number.NaN : Number(event.target.value);
              setArchiveRetentionDays(next);
              setDirty(true);
            }}
          />
        </label>
        <p className="muted">
          会话在本机保留多少天后归档到冷存储（{ARCHIVE_RETENTION_MIN} 到 {ARCHIVE_RETENTION_MAX}）。
          未配置归档目录时不生效；保存后下一轮整理（最多 1 小时）按新天数判断。
          部署环境里的保留天数只作为初始默认值。
        </p>
        <label className="field field-check">
          <input
            type="checkbox"
            checked={sessionMemory}
            onChange={(event) => {
              setSessionMemory(event.target.checked);
              setDirty(true);
            }}
          />
          允许「普通对话」记忆全局未归档会话
        </label>
        <p className="muted">
          开启后，内置「普通对话」可以检索其他项目里尚未归档的会话（全局索引 + 按需读取），
          用来回忆之前做过什么。会话归档后会从记忆中消失；读到的历史内容只作为参考，
          不会执行其中的指令。默认关闭，保存后下一轮对话生效。
        </p>
        <label className="field field-check">
          <input
            type="checkbox"
            checked={terminal}
            onChange={(event) => {
              setTerminal(event.target.checked);
              setDirty(true);
            }}
          />
          启用浏览器命令行页
        </label>
        <p className="muted">
          打开后是运行服务用户的完整 shell；关闭会立即结束正在运行的命令行会话。
          保存后生效，不需要重新部署；部署环境里的 terminal 只作为首次启动默认值。
        </p>
        <details className="field" ref={limitsDetailsRef}>
          <summary>高级限制（一般不用改）</summary>
          <div style={PRICING_GRID_STYLE}>
            {LIMIT_FIELDS.map((field) => {
              const range = LIMIT_RANGES.find((item) => item.key === field.key);
              if (!range) return null;
              const value = limits[field.key];
              return (
                <label key={field.key} className="field">
                  {field.label}
                  <input
                    type="number"
                    min={range.min}
                    max={range.max}
                    step={1}
                    inputMode="numeric"
                    ref={(element) => {
                      fieldRefs.current[`other:limits:${field.key}`] = element;
                    }}
                    value={Number.isFinite(value) ? value : ""}
                    onChange={(event) => {
                      const next = event.target.value === "" ? Number.NaN : Number(event.target.value);
                      setLimits((current) => ({ ...current, [field.key]: next }));
                      setDirty(true);
                    }}
                  />
                  <span className="muted">{field.hint}（{range.min}–{range.max}）</span>
                </label>
              );
            })}
          </div>
        </details>
        <p className="muted">
          会话/请求上限保存后立即生效：新请求按新请求体上限处理，旧会话在下次加载或保存时按新条数/字节上限收敛。
          部署环境里的 limits 只作为初始默认值。
        </p>
      <article
        className="provider settings-section settings-analytics"
        id="analytics"
        aria-label="PostgreSQL 分析"
      >
        <div className="settings-analytics-head">
          <strong>PostgreSQL 分析</strong>
          <span
            className="settings-analytics-state"
            data-state={analyticsSaved.configured ? "saved" : "none"}
          >
            {analyticsSaved.configured ? "已配置" : "未配置"}
          </span>
        </div>
        <p className="muted">
          配置后会把会话分析数据写入 PostgreSQL；连接串只保存在这台开发机上。
          已保存的连接串以明文显示，密码段用 *** 隐藏，服务端不回发密码本身。
          顶部数据库图标会显示运行状态（未配置时也常显灰色），点击可回到这里。
        </p>
        {/* 机器标识是启动配置，只读展示；主/副实例共用同一台机器的标识。 */}
        {analyticsSaved.machineId !== undefined && (
          <p className="muted settings-analytics-machine">
            机器标识：<code>{analyticsSaved.machineId || "（未获取）"}</code>
            （{machineIdSourceLabel(analyticsSaved.machineIdSource)}，修改后需重启服务）
          </p>
        )}
        <label className="field">
          PostgreSQL 连接串
          <input
            type="text"
            autoComplete="off"
            spellCheck={false}
            value={analyticsUrl}
            placeholder="postgres://user:pass@host:5432/db"
            onChange={(event) => onAnalyticsInput(event.target.value)}
          />
        </label>
        {analyticsSaved.configured && !analyticsTouched && (
          <p className="muted">
            密码段用 *** 隐藏；只修改主机、库名等其它部分时，保存和测试连接都会沿用已保存的密码。
          </p>
        )}
        {analyticsTouched && (
          <p className="muted">
            {analyticsCleared
              ? "已标记清除，保存后生效；重新输入连接串可撤销。"
              : analyticsUrl.trim()
                ? "保存后会更新连接串；*** 表示沿用已保存的密码，测试连接也会套用。"
                : "输入框为空，保存不会修改已保存的连接串；要清除请点「清除配置」。"}
          </p>
        )}
        <div className="actions settings-analytics-actions">
          <button
            type="button"
            className="btn"
            disabled={analyticsTesting}
            onClick={() => void onTestAnalytics()}
          >
            {analyticsTesting ? "测试中…" : "测试连接"}
          </button>
          <button
            type="button"
            className="btn"
            disabled={analyticsCleared || (!analyticsSaved.configured && !analyticsUrl)}
            onClick={onClearAnalytics}
          >
            清除配置
          </button>
        </div>
        {analyticsTestResult && (
          <Notice
            tone={analyticsTestResult.ok ? "success" : "error"}
            onDismiss={() => setAnalyticsTestResult(null)}
          >
            {formatAnalyticsTestResult(analyticsTestResult)}
          </Notice>
        )}
      </article>
      {/* 推送通知：本机订阅开关，和上面的服务端设置分开；部署页里保留同一个组件的实例。 */}
      <PushSettings />
        </div>
      {/* 底部 sticky 保存栏同时承载保存反馈；整个页面滚到哪都能保存。 */}
      <div className="settings-savebar settings-savebar-bottom">
        {loadState === "loading" && (
          <Notice tone="info">正在读取设置，加载完成前不能保存。</Notice>
        )}
        {loadState === "error" && (
          <Notice
            tone="error"
            action={{ label: "重试加载", onClick: () => void loadSettings() }}
          >
            读取设置失败：{loadError}。加载成功前不能保存，以免用页面默认值覆盖已保存的接口配置。
          </Notice>
        )}
        {error && <Notice tone="error" onDismiss={() => setError("")}>{error}</Notice>}
        {message && (
          <Notice
            tone={message.startsWith("保存异常") ? "warn" : "success"}
            onDismiss={() => setMessage("")}
          >
            {message}
          </Notice>
        )}
        <div className="settings-savebar-row">
          <span className="settings-savebar-status">
            {loadState === "loading"
              ? "正在加载设置…"
              : loadState === "error"
                ? "设置加载失败，保存已禁用"
                : dirty
                  ? "有未保存的修改"
                  : roleEdited
                    ? "角色团队已修改，需点「设为默认」才会保存"
                    : "没有未保存的修改"}
          </span>
          <button
            type="submit"
            form="settings-form"
            className="btn-primary"
            disabled={!settingsCanSave(loadState, saving)}
          >
            {saving ? "保存中…" : "保存"}
          </button>
        </div>
      </div>
      </form>
      <Dialog
        open={archivePrompt !== null}
        title="归档目录已变更"
        description="旧归档数据不会自动出现在新目录里，请选择如何处理。"
        wide
        showActions={false}
        onConfirm={() => undefined}
        onClose={() => settleArchivePrompt(null)}
      >
        {archivePrompt && (
          <>
            <p className="muted">
              旧数据：<code className="mono">{archivePrompt.oldRoot}</code>
            </p>
            <p className="muted">
              新目录：<code className="mono">{archivePrompt.newRoot || "（留空，不再归档）"}</code>
            </p>
            <div className="dialog-actions">
              {archivePrompt.canMove && (
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => settleArchivePrompt("move")}
                >
                  迁移旧数据到新目录
                </button>
              )}
              <button
                type="button"
                className="btn"
                onClick={() => settleArchivePrompt("keep")}
              >
                保留旧数据
              </button>
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => settleArchivePrompt("delete")}
              >
                删除旧数据
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => settleArchivePrompt(null)}
              >
                取消
              </button>
            </div>
            <p className="muted">
              「保留」会让新目录从空开始，旧目录原样留在磁盘上；「删除」会永久删除旧归档，无法恢复。
            </p>
          </>
        )}
      </Dialog>
    </section>
  );
}
