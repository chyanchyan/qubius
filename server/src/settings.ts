import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { maskDsn, mergeMaskedDsn, readPostgresUrl } from "./analytics/sanitize.js";
import { writeFileAtomic } from "./atomic-file.js";
import { CODEX_DEFAULT_ARGS, GENERIC_DEFAULT_ARGS } from "./cli-agent.js";
import { LEGACY_SETTINGS_FILE, settingsFile } from "./config-files.js";
import { DEFAULT_LIMITS, LIMIT_RULES, type LimitsConfig, type Role } from "./config.js";
import { isTildeUserPath } from "./home-path.js";
import {
  isCliOutputFormat,
  isCliPreset,
  isEffort,
  isLocalCliProviderKind,
  isLocalModelProviderKind,
  isLocalPoolProviderKind,
  isLocalProviderKind,
  isProviderKind,
  type CliOutputFormat,
  type CliPreset,
  type Effort,
  type ProviderCliConfig,
  type ProviderKind,
  type PublicProvider,
  type PublicSettings,
  type RoleTeam,
} from "./types.js";

/** 每百万 token 的美元价格；缺失表示不计算这一项成本。 */
export interface ProviderPricing {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export interface ProviderConfig {
  id: string;
  name: string;
  /** 缺省表示老配置，按 Anthropic 兼容接口处理。 */
  kind?: ProviderKind;
  baseUrl: string;
  apiKey: string;
  models: string[];
  pricing?: ProviderPricing;
  /** 仅 cli：通用 CLI agent 的执行配置。 */
  cli?: ProviderCliConfig;
}

/** 读取接口类型；老设置文件没有 kind 字段时按 anthropic 处理。 */
export function providerKind(provider: { kind?: ProviderKind }): ProviderKind {
  return provider.kind ?? "anthropic";
}

/** 对外设置里的接口配置：PublicProvider 本身没有价格字段，这里用交叉类型补上。 */
export type PublicProviderWithPricing = PublicProvider & { pricing?: ProviderPricing };

/** 设置页回发的分析库配置：只告诉是否已配置和脱敏后的地址。 */
export interface PublicAnalyticsSettings {
  configured: boolean;
  /** 已脱敏的 DSN（密码为 ***）；未配置时为空串。 */
  maskedUrl: string;
}

/** 与 PublicSettings 兼容，但 provider 上可能带 pricing，并附带分析库配置。 */
export type PublicSettingsView = Omit<PublicSettings, "providers"> & {
  providers: PublicProviderWithPricing[];
  analytics: PublicAnalyticsSettings;
};

/** 价格字段名；顺序也用于前端展示。 */
const PRICING_KEYS = ["input", "output", "cacheRead", "cacheWrite"] as const;

/** 单次模型调用（每百万 token）的合理上限，防止误填离谱数字。 */
const PRICING_MAX = 10_000;

export interface StoredSettings {
  providers: ProviderConfig[];
  effort: Effort;
  /**
   * 同时进行的对话数上限；超出的对话排队，运行中修改立即生效。
   * 顶栏「运行中 / 上限」也用这个值作为 agent 上限，两者共用一个变量。
   */
  maxConcurrent: number;
  /**
   * 等待确认（提问/授权）超时，单位分钟；0 表示不自动拒绝。
   * 老设置文件可能没有这些字段，读取时由 resolveSettings 补默认值。
   */
  approvalTimeoutMinutes?: number;
  /** 会话裁剪与请求体/历史分页上限；可以只写部分字段。 */
  limits?: Partial<LimitsConfig>;
  /**
   * 归档根目录；留空表示不归档。保存后立即生效，不需要重新部署。
   * 旧设置文件没有该字段时，首次加载继承 config.yaml / env 的 archive.dir。
   */
  archiveDir?: string;
  /** 会话在本机保留多少天后归档；只有配置了归档目录时生效。 */
  archiveRetentionDays?: number;
  /** 浏览器命令行页；保存后立即生效。 */
  terminal?: boolean;
  /**
   * 允许运行期新增项目/仓库的根目录；undefined 表示沿用 config.yaml、
   * QUBIUS_PROJECT_ROOTS 或默认目录，空数组表示拒绝所有新增（fail-closed）。
   */
  projectRoots?: string[];
  /**
   * 「普通对话」可以检索全局未归档会话的记忆；默认关闭。
   * 只影响内置普通对话项目，不会给代码项目的 agent 开放跨会话读取。
   */
  sessionMemory?: boolean;
  /** prl-role 的默认四角色团队；没有配置时缺省，配置弹窗退回会话当前模型。 */
  roleTeam?: RoleTeam;
  /** 会话分析库（PostgreSQL）配置；没有配置时不记录分析事件。 */
  analytics?: StoredAnalyticsSettings;
}

/** 分析库配置；连接串含密码，只在服务端内存和 secrets.json 里保存。 */
export interface StoredAnalyticsSettings {
  postgresUrl?: string;
}

/** 补全默认值后的设置：落盘和运行期使用，三个新字段一定存在。 */
export type ResolvedSettings = StoredSettings & {
  approvalTimeoutMinutes: number;
  limits: LimitsConfig;
  archiveDir: string;
  archiveRetentionDays: number;
  terminal: boolean;
  sessionMemory: boolean;
};

export function resolveSettings(settings: StoredSettings): ResolvedSettings {
  return {
    ...settings,
    approvalTimeoutMinutes: settings.approvalTimeoutMinutes ?? DEFAULT_APPROVAL_TIMEOUT_MINUTES,
    limits: { ...DEFAULT_LIMITS, ...(settings.limits ?? {}) },
    archiveDir: settings.archiveDir ?? "",
    archiveRetentionDays: settings.archiveRetentionDays ?? DEFAULT_ARCHIVE_RETENTION_DAYS,
    terminal: settings.terminal !== false,
    sessionMemory: settings.sessionMemory === true,
  };
}

/** 同时进行的对话数范围；与 config.yaml 的 maxConcurrent 校验保持一致。 */
export const MAX_CONCURRENT_MIN = 1;
export const MAX_CONCURRENT_MAX = 256;
export const DEFAULT_MAX_CONCURRENT = 4;

/** 确认超时范围与默认值；与 config.yaml 的 approvalTimeoutMinutes 保持一致。 */
export const APPROVAL_TIMEOUT_MIN = 0;
export const APPROVAL_TIMEOUT_MAX = 1440;
export const DEFAULT_APPROVAL_TIMEOUT_MINUTES = 0;

/** 归档保留天数范围与默认值；与部署页 archiveRetentionDays 保持一致。 */
export const ARCHIVE_RETENTION_MIN = 1;
export const ARCHIVE_RETENTION_MAX = 3650;
export const DEFAULT_ARCHIVE_RETENTION_DAYS = 30;

/** 首次启动时 config.yaml / env 提供的初始默认值；之后以设置文件为准。 */
export interface SettingsDefaults {
  maxConcurrent?: number;
  approvalTimeoutMinutes?: number;
  limits?: Partial<LimitsConfig>;
  archiveDir?: string;
  archiveRetentionDays?: number;
  terminal?: boolean;
  projectRoots?: string[];
}

function defaultSettings(defaults?: SettingsDefaults): ResolvedSettings {
  return {
    providers: [],
    effort: "high",
    maxConcurrent: defaults?.maxConcurrent ?? DEFAULT_MAX_CONCURRENT,
    approvalTimeoutMinutes: defaults?.approvalTimeoutMinutes ?? DEFAULT_APPROVAL_TIMEOUT_MINUTES,
    limits: { ...DEFAULT_LIMITS, ...(defaults?.limits ?? {}) },
    archiveDir: defaults?.archiveDir ?? "",
    archiveRetentionDays: defaults?.archiveRetentionDays ?? DEFAULT_ARCHIVE_RETENTION_DAYS,
    terminal: defaults?.terminal !== false,
    ...(defaults?.projectRoots !== undefined
      ? { projectRoots: [...defaults.projectRoots] }
      : {}),
    sessionMemory: false,
  };
}

/**
 * 运行设置文件：主实例 settings.json，副实例 settings-secondary.json。
 * 两个实例共用同一个配置目录，各自一份文件，互不覆盖。
 */
export function settingsPath(configDir: string, role: Role = "primary"): string {
  return settingsFile(configDir, role);
}

/**
 * 读取运行设置。
 *
 * 新布局把文件放在配置目录（settings.json）；旧版本藏在 dataDir/secrets.json。
 * 升级时 index.ts 会先调用 migrateConfigFiles 搬走旧文件；这里仍保留旧文件名的
 * 只读回退（配置目录优先，其次旧 dataDir），保证手工迁移、备份恢复或测试夹具
 * 不会因为改名或迁移失败而丢配置。
 */
export function loadSettings(
  configDir: string,
  defaults?: SettingsDefaults,
  role: Role = "primary",
  dataDir?: string,
): ResolvedSettings {
  const fallback = defaultSettings(defaults);
  const canonical = settingsPath(configDir, role);
  // 旧版把 secrets.json 放在 dataDir；也兼容手工放到配置目录的情况。
  // 主/副实例共用配置目录时，必须优先读本实例自己的 dataDir/secrets.json，
  // 否则副实例首次启动会误把主实例手工放进共享目录的旧文件当成自己的设置。
  const legacyCandidates = [
    ...(dataDir && path.resolve(dataDir) !== path.resolve(configDir)
      ? [path.join(dataDir, LEGACY_SETTINGS_FILE)]
      : []),
    path.join(configDir, LEGACY_SETTINGS_FILE),
  ];
  const legacy = legacyCandidates.find((candidate) => fs.existsSync(candidate));
  // 旧文件只在目标（新文件或其 backup）不存在时作为回退；两个都存在时以新文件为准。
  // 新文件丢失但 settings.json.bak 仍在时，仍然走新文件的备份恢复，不能回退到可能过期的旧文件。
  const canonicalAvailable = fs.existsSync(canonical) || fs.existsSync(`${canonical}.bak`);
  const file = canonicalAvailable || legacy === undefined ? canonical : legacy;
  const mainExists = fs.existsSync(file);
  const loaded = mainExists ? decodeSettingsFile(file, fallback) : undefined;
  if (loaded) {
    // 从旧文件读到内容时立刻写到新文件名，下一次启动就走新布局。
    if (loaded.migrated || file !== canonical) saveSettings(configDir, loaded.settings, role);
    return loaded.settings;
  }

  // 主文件读不出来（或已被删除）时先试同目录备份，避免把仍有密钥的旧配置直接丢掉。
  const backupFile = `${file}.bak`;
  const backup = decodeSettingsFile(backupFile, fallback);
  if (backup) {
    // 必须先把损坏的主文件隔离掉：否则之后任意 saveSettings 的 backup=true
    // 会把损坏内容复制进 .bak，覆盖掉唯一的好备份。
    const corruptFile = mainExists ? quarantineCorrupt(file) : undefined;
    const quarantined = corruptFile !== undefined;
    // 改名失败（例如 Windows 上文件被占用）时，改用备份内容原子覆盖主文件，
    // 保证主文件不再是坏数据，后续保存也不会污染 .bak。
    const restored = mainExists && !quarantined
      ? restoreFromBackup(file, backupFile)
      : false;
    console.warn(
      `设置文件 ${file} ${mainExists ? "无法读取" : "不存在"}，已改用备份 ${backupFile}`
        + (corruptFile ? `，损坏文件已保留为 ${corruptFile}` : "")
        + (mainExists && !quarantined && restored ? "，损坏文件无法改名，已用备份覆盖" : "")
        + (mainExists && !quarantined && !restored ? "，损坏文件无法隔离也无法覆盖，请手动检查" : ""),
    );
    if (backup.migrated || file !== canonical || !mainExists) saveSettings(configDir, backup.settings, role);
    return backup.settings;
  }

  // 主文件不存在且没有备份：首次启动的正常情况，直接返回默认值。
  if (!mainExists) return fallback;

  // 主文件和备份都不可用：尽力把原文件改名保留作为证据，再退回默认值，不阻止启动。
  const corruptFile = quarantineCorrupt(file);
  console.warn(
    `设置文件 ${file} 和备份都无法读取`
      + (corruptFile ? `，原文件已保留为 ${corruptFile}` : "，原文件未能改名保留")
      + "，使用默认设置",
  );
  return fallback;
}

/** 尽力把损坏的设置文件改名保留作为证据；失败时返回 undefined，不影响启动。 */
function quarantineCorrupt(file: string): string | undefined {
  const corruptFile = `${file}.corrupt.${Date.now()}`;
  try {
    fs.renameSync(file, corruptFile);
    return corruptFile;
  } catch {
    // 改名失败（例如权限不足）时原文件原地保留。
    return undefined;
  }
}

/** 用备份原文原子覆盖损坏的主文件（不动 .bak）；失败时返回 false，由调用方告警。 */
function restoreFromBackup(file: string, backupFile: string): boolean {
  try {
    writeFileAtomic(file, fs.readFileSync(backupFile, "utf8"), { mode: 0o600, backup: false });
    return true;
  } catch {
    return false;
  }
}

/**
 * 读取单个设置文件。
 *
 * 只有 JSON 语法损坏才返回 undefined（交给调用方改用备份/隔离）；
 * 单个字段或单个接口配置不合法时在 parseStored 里按字段/按接口降级，
 * 不能因为一个坏数字就把整份 secrets.json 改名隔离、丢掉所有密钥。
 */
function decodeSettingsFile(
  file: string,
  defaults: ResolvedSettings,
): { settings: ResolvedSettings; migrated: boolean } | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  return parseStored(parsed as Record<string, unknown>, defaults);
}

export function saveSettings(
  configDir: string,
  stored: StoredSettings,
  role: Role = "primary",
): void {
  const file = settingsPath(configDir, role);
  const settings = resolveSettings(stored);
  const body = JSON.stringify(
    {
      effort: settings.effort,
      maxConcurrent: settings.maxConcurrent,
      approvalTimeoutMinutes: settings.approvalTimeoutMinutes,
      limits: { ...settings.limits },
      archiveDir: settings.archiveDir,
      archiveRetentionDays: settings.archiveRetentionDays,
      terminal: settings.terminal,
      ...(settings.projectRoots !== undefined ? { projectRoots: settings.projectRoots } : {}),
      sessionMemory: settings.sessionMemory,
      ...(settings.roleTeam ? { roleTeam: settings.roleTeam } : {}),
      ...(settings.analytics?.postgresUrl
        ? { analytics: { postgresUrl: settings.analytics.postgresUrl } }
        : {}),
      providers: settings.providers.map((provider) => {
        const pricing = cleanPricing(provider.pricing);
        const kind = providerKind(provider);
        return {
          id: provider.id,
          name: provider.name,
          kind,
          baseUrl: provider.baseUrl,
          apiKey: provider.apiKey,
          models: provider.models,
          ...(pricing ? { pricing } : {}),
          ...(kind === "cli" && provider.cli ? { cli: cleanCliConfig(provider.cli) } : {}),
        };
      }),
    },
    null,
    2,
  );
  // 只有现有主文件仍能解析时才生成备份：损坏内容一旦复制进 .bak，
  // 会覆盖掉唯一的好备份。主文件不可解析时直接原子覆盖它，保留旧 .bak。
  const backup = fs.existsSync(file)
    && decodeSettingsFile(file, settings) !== undefined;
  writeFileAtomic(file, body, { mode: 0o600, backup });
}

export function publicSettings(stored: StoredSettings): PublicSettingsView {
  const settings = resolveSettings(stored);
  return {
    effort: settings.effort,
    maxConcurrent: settings.maxConcurrent,
    approvalTimeoutMinutes: settings.approvalTimeoutMinutes,
    limits: { ...settings.limits },
    archiveDir: settings.archiveDir,
    archiveRetentionDays: settings.archiveRetentionDays,
    terminal: settings.terminal,
    ...(settings.projectRoots !== undefined ? { projectRoots: [...settings.projectRoots] } : {}),
    sessionMemory: settings.sessionMemory,
    ...(settings.roleTeam ? { roleTeam: settings.roleTeam } : {}),
    // 分析库连接串只在服务端使用：对外只回发是否已配置和脱敏后的地址。
    analytics: settings.analytics?.postgresUrl
      ? { configured: true, maskedUrl: maskDsn(settings.analytics.postgresUrl) }
      : { configured: false, maskedUrl: "" },
    providers: settings.providers.map((provider) => {
      const pricing = cleanPricing(provider.pricing);
      const kind = providerKind(provider);
      return {
        id: provider.id,
        name: provider.name,
        kind,
        baseUrl: provider.baseUrl,
        // 设置读取接口在通过鉴权的请求中回发明文，供设置页以「前 4 位 + 后 4 位」
        // 的密文展示和眼睛按钮切换；留空保存仍表示沿用旧密钥。
        apiKey: provider.apiKey,
        hasApiKey: provider.apiKey.trim().length > 0,
        models: [...provider.models],
        ...(pricing ? { pricing } : {}),
        // CLI 环境变量同理：值用占位符回传，提交占位符表示沿用已保存的值。
        ...(kind === "cli" && provider.cli
          ? { cli: maskCliConfig(cleanCliConfig(provider.cli)) }
          : {}),
      };
    }),
  };
}

export interface SettingsPatch {
  providers?: unknown;
  effort?: unknown;
  maxConcurrent?: unknown;
  approvalTimeoutMinutes?: unknown;
  limits?: unknown;
  archiveDir?: unknown;
  archiveRetentionDays?: unknown;
  terminal?: unknown;
  /** 路径数组表示只允许这些根目录；null 表示清除设置、回退到 config.yaml / 环境变量 / 默认目录。 */
  projectRoots?: unknown;
  sessionMemory?: unknown;
  roleTeam?: unknown;
  /** { postgresUrl } 或 null（清除）；undefined 表示保留当前值。 */
  analytics?: unknown;
}

export function applySettingsPatch(current: StoredSettings, patch: SettingsPatch): ResolvedSettings {
  const base = resolveSettings(current);
  const next: ResolvedSettings = {
    effort: base.effort,
    maxConcurrent: base.maxConcurrent,
    approvalTimeoutMinutes: base.approvalTimeoutMinutes,
    limits: { ...base.limits },
    archiveDir: base.archiveDir,
    archiveRetentionDays: base.archiveRetentionDays,
    terminal: base.terminal,
    ...(base.projectRoots !== undefined ? { projectRoots: [...base.projectRoots] } : {}),
    sessionMemory: base.sessionMemory,
    ...(base.roleTeam ? { roleTeam: base.roleTeam } : {}),
    ...(base.analytics?.postgresUrl
      ? { analytics: { postgresUrl: base.analytics.postgresUrl } }
      : {}),
    providers: base.providers.map((provider) => ({ ...provider, models: [...provider.models] })),
  };
  if (patch.effort !== undefined) {
    if (!isEffort(patch.effort)) throw new Error("effort 必须是 low、medium、high、xhigh 或 max");
    next.effort = patch.effort;
  }
  if (patch.maxConcurrent !== undefined) {
    next.maxConcurrent = readMaxConcurrent(patch.maxConcurrent);
  }
  if (patch.approvalTimeoutMinutes !== undefined) {
    next.approvalTimeoutMinutes = readApprovalTimeout(patch.approvalTimeoutMinutes);
  }
  if (patch.limits !== undefined) {
    next.limits = readLimits(patch.limits, base.limits);
  }
  if (patch.archiveDir !== undefined) {
    next.archiveDir = readArchiveDir(patch.archiveDir);
  }
  if (patch.archiveRetentionDays !== undefined) {
    next.archiveRetentionDays = readArchiveRetentionDays(patch.archiveRetentionDays);
  }
  if (patch.terminal !== undefined) {
    if (typeof patch.terminal !== "boolean") throw new Error("命令行页开关必须是布尔值");
    next.terminal = patch.terminal;
  }
  if (patch.projectRoots !== undefined) {
    if (patch.projectRoots === null) delete next.projectRoots;
    else next.projectRoots = readProjectRoots(patch.projectRoots);
  }
  if (patch.sessionMemory !== undefined) {
    if (typeof patch.sessionMemory !== "boolean") {
      throw new Error("普通对话记忆开关必须是布尔值");
    }
    next.sessionMemory = patch.sessionMemory;
  }
  if (patch.providers !== undefined) {
    next.providers = readProviderList(patch.providers, current.providers);
    // 接口或模型被删掉后，已保存的默认团队可能引用失效；重新校验，坏了就丢弃，
    // 避免用户没碰角色区时把失效配置继续落盘、下次加载又静默消失。
    if (next.roleTeam) {
      try {
        next.roleTeam = readRoleTeam(next.roleTeam, next.providers);
      } catch {
        delete next.roleTeam;
      }
    }
  }
  // 角色团队引用接口和模型：先应用接口改动，再按最新的接口列表校验。
  if (patch.roleTeam !== undefined) {
    if (patch.roleTeam === null) delete next.roleTeam;
    else next.roleTeam = readRoleTeam(patch.roleTeam, next.providers);
  }
  // 分析库配置：undefined 保留当前值，null 清除；对象里没有 postgresUrl 时
  // 同样保留，null 或空串清除，非空字符串校验后保存。
  if (patch.analytics !== undefined) {
    if (patch.analytics === null) {
      delete next.analytics;
    } else if (typeof patch.analytics === "object" && !Array.isArray(patch.analytics)) {
      const record = patch.analytics as Record<string, unknown>;
      if (record.postgresUrl !== undefined) {
        const edited = readPostgresUrl(record.postgresUrl);
        // 设置页回填的是脱敏连接串：密码段仍是 *** 时沿用已保存的密码，
        // 不能把占位符当成字面量存下去。
        const postgresUrl = edited
          ? readPostgresUrl(mergeMaskedDsn(edited, base.analytics?.postgresUrl))
          : undefined;
        if (postgresUrl) next.analytics = { postgresUrl };
        else delete next.analytics;
      }
    } else {
      throw new Error("analytics 必须是对象或 null");
    }
  }
  return next;
}

export function findProvider(settings: StoredSettings, id: string): ProviderConfig | undefined {
  return settings.providers.find((provider) => provider.id === id);
}

function parseStored(
  record: Record<string, unknown>,
  defaults: ResolvedSettings,
): { settings: ResolvedSettings; migrated: boolean } {
  const effort = isEffort(record.effort) ? record.effort : defaults.effort;
  // 老文件没有这些字段：按调用方给的初始默认值加载，不会因为缺字段而报错。
  // 旧版的 agentLimit 已并入 maxConcurrent，读取时直接忽略。
  // 单个字段不合法时只回退这一项并告警，不能隔离整份设置（否则所有接口和密钥都会消失）。
  const maxConcurrent = record.maxConcurrent === undefined
    ? defaults.maxConcurrent
    : readOrDefault("maxConcurrent", () => readMaxConcurrent(record.maxConcurrent), defaults.maxConcurrent);
  const approvalTimeoutMinutes = record.approvalTimeoutMinutes === undefined
    ? defaults.approvalTimeoutMinutes
    : readOrDefault(
      "approvalTimeoutMinutes",
      () => readApprovalTimeout(record.approvalTimeoutMinutes),
      defaults.approvalTimeoutMinutes,
    );
  const limits = record.limits === undefined
    ? { ...defaults.limits }
    : readLimitsTolerant(record.limits, defaults.limits);
  const archiveRetentionDays = record.archiveRetentionDays === undefined
    ? defaults.archiveRetentionDays
    : readOrDefault(
      "archiveRetentionDays",
      () => readArchiveRetentionDays(record.archiveRetentionDays),
      defaults.archiveRetentionDays,
    );
  const archiveDir = record.archiveDir === undefined
    ? defaults.archiveDir
    : readOrDefault(
      "archiveDir",
      () => readArchiveDir(record.archiveDir),
      defaults.archiveDir,
    );
  // 手改或旧数据里的非布尔值按开启处理，和 config.yaml 的缺省行为一致。
  const terminal = record.terminal === undefined
    ? defaults.terminal
    : record.terminal !== false;
  // projectRoots 是后加的可选字段：缺失时沿用调用方默认值（通常来自 config.yaml），
  // 单个非法条目只丢弃这一项并告警，不能连接口和密钥一起降级。
  const defaultProjectRoots = defaults.projectRoots !== undefined
    ? [...defaults.projectRoots]
    : undefined;
  const projectRoots = record.projectRoots === undefined
    ? defaultProjectRoots
    : readOrDefault(
      "projectRoots",
      () => readProjectRoots(record.projectRoots),
      defaultProjectRoots,
    );
  // 手改或旧数据里的非布尔值按关闭处理，不让整份设置加载失败。
  const sessionMemory = record.sessionMemory === undefined
    ? defaults.sessionMemory
    : record.sessionMemory === true;
  // 分析库是后加的可选字段：旧文件没有 analytics 正常；单个非法 URL 只丢弃
  // 这一项并告警，不能连接口和密钥一起降级。
  const analytics = readAnalyticsOrUndefined(record.analytics);
  const common = {
    effort,
    maxConcurrent,
    approvalTimeoutMinutes,
    limits,
    archiveDir,
    archiveRetentionDays,
    terminal,
    ...(projectRoots !== undefined ? { projectRoots } : {}),
    sessionMemory,
    ...(analytics ? { analytics } : {}),
  };
  let providers: ProviderConfig[];
  let migrated = false;
  if (Array.isArray(record.providers)) {
    providers = [];
    record.providers.forEach((item, index) => {
      try {
        // 价格非法时只丢掉价格，保留这套接口和密钥；其它字段坏了才跳过该接口。
        providers.push(readSavedProvider(item, true));
      } catch (error) {
        warnInvalidSetting(
          `第 ${index + 1} 个接口配置`,
          error,
        );
      }
    });
    // 旧版的 proxy / systemProxy 字段直接忽略：代理路由由机器/部署环境统一决定。
  } else {
    const apiKey = typeof record.apiKey === "string" ? record.apiKey : "";
    const model = typeof record.model === "string" ? record.model.trim() : "";
    if (!apiKey.trim() && !model) {
      providers = [];
    } else {
      migrated = true;
      providers = [{
        id: randomUUID(),
        name: "默认",
        kind: "anthropic",
        baseUrl: "https://api.anthropic.com",
        apiKey: apiKey.trim(),
        models: [model || "sonnet"],
      }];
    }
  }
  // 角色团队引用接口和模型：手改或旧数据里失效时整段丢弃，不影响设置加载。
  const roleTeam = readRoleTeamOrUndefined(record.roleTeam, providers);
  return {
    migrated,
    settings: { ...common, ...(roleTeam ? { roleTeam } : {}), providers },
  };
}

/** 加载时容错：analytics 缺失返回 undefined；URL 非法时告警并丢弃该项。 */
function readAnalyticsOrUndefined(value: unknown): StoredAnalyticsSettings | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    warnInvalidSetting("analytics", new Error("analytics 必须是对象"));
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (record.postgresUrl === undefined || record.postgresUrl === null) return undefined;
  try {
    const postgresUrl = readPostgresUrl(record.postgresUrl);
    return postgresUrl ? { postgresUrl } : undefined;
  } catch (error) {
    warnInvalidSetting("analytics.postgresUrl", error);
    return undefined;
  }
}

/** 加载时单个字段非法：记录告警并使用默认值，不让整份设置加载失败。 */
function readOrDefault<T>(label: string, read: () => T, fallback: T): T {
  try {
    return read();
  } catch (error) {
    warnInvalidSetting(label, error);
    return fallback;
  }
}

function warnInvalidSetting(label: string, error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error);
  console.warn(`设置文件里的 ${label} 无效，已忽略该项：${detail}`);
}

/**
 * 加载时的 limits：逐个字段校验，非法字段保留当前默认值，合法字段照常生效。
 * 设置页提交（applySettingsPatch）仍然走严格的 readLimits，非法值直接 400。
 */
function readLimitsTolerant(value: unknown, base: LimitsConfig): LimitsConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    warnInvalidSetting("limits", new Error("limits 必须是对象"));
    return { ...base };
  }
  const record = value as Record<string, unknown>;
  const result = { ...base };
  for (const rule of LIMIT_RULES) {
    const raw = record[rule.key];
    if (raw === undefined) continue;
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw < rule.min || raw > rule.max) {
      warnInvalidSetting(
        `limits.${rule.key}`,
        new Error(`必须是 ${rule.min} 到 ${rule.max} 的整数${rule.unit ? `（${rule.unit}）` : ""}`),
      );
      continue;
    }
    result[rule.key] = raw;
  }
  return result;
}

/** 技能角色团队字段的展示名与顺序；与 prl-role 的四个角色一一对应。 */
const ROLE_TEAM_FIELDS: Array<{ key: keyof RoleTeam; label: string }> = [
  { key: "orchestrator", label: "编排模型" },
  { key: "executor", label: "执行模型" },
  { key: "subReviewer", label: "子审核模型" },
  { key: "integrationReviewer", label: "集成审核模型" },
];

/** 加载时容错：字段缺失或引用失效都返回 undefined，不让整份设置失败。 */
function readRoleTeamOrUndefined(value: unknown, providers: ProviderConfig[]): RoleTeam | undefined {
  if (value === undefined || value === null) return undefined;
  try {
    return readRoleTeam(value, providers);
  } catch {
    return undefined;
  }
}

/** 校验设置页保存的四角色团队：接口必须存在、模型必须属于该接口、effort 合法。 */
export function readRoleTeam(value: unknown, providers: ProviderConfig[]): RoleTeam {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("roleTeam 必须是对象");
  }
  const record = value as Record<string, unknown>;
  const team: Partial<RoleTeam> = {};
  for (const field of ROLE_TEAM_FIELDS) {
    const raw = record[field.key];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`${field.label}配置无效`);
    }
    const binding = raw as Record<string, unknown>;
    const providerId = typeof binding.providerId === "string" ? binding.providerId.trim() : "";
    if (!providerId) throw new Error(`${field.label}缺少接口`);
    const provider = providers.find((item) => item.id === providerId);
    if (!provider) throw new Error(`${field.label}的接口不存在：${providerId}`);
    // 通用 CLI agent 只接普通对话（主模型/执行模型），还没有接进角色团队的协议。
    if (providerKind(provider) === "cli") {
      throw new Error(`${field.label}暂不支持通用 CLI agent 接口，请换成其它接口`);
    }
    const model = typeof binding.model === "string" ? binding.model.trim() : "";
    if (!model || !provider.models.includes(model)) {
      throw new Error(`${field.label}的模型不在「${provider.name}」里`);
    }
    if (!isEffort(binding.effort)) {
      throw new Error(`${field.label}的 effort 必须是 low、medium、high、xhigh 或 max`);
    }
    team[field.key] = {
      providerId: provider.id,
      providerName: provider.name,
      model,
      effort: binding.effort,
    };
  }
  return team as RoleTeam;
}

/** 并发对话上限必须落在 1..256，与 config.yaml 的 maxConcurrent 保持一致。 */
function readMaxConcurrent(value: unknown): number {
  if (
    typeof value !== "number"
    || !Number.isInteger(value)
    || value < MAX_CONCURRENT_MIN
    || value > MAX_CONCURRENT_MAX
  ) {
    throw new Error(`并发上限必须是 ${MAX_CONCURRENT_MIN} 到 ${MAX_CONCURRENT_MAX} 之间的整数`);
  }
  return value;
}

/** 确认超时与 config.yaml / env 的范围一致：0 表示一直等待。 */
function readApprovalTimeout(value: unknown): number {
  if (
    typeof value !== "number"
    || !Number.isInteger(value)
    || value < APPROVAL_TIMEOUT_MIN
    || value > APPROVAL_TIMEOUT_MAX
  ) {
    throw new Error(
      `确认超时必须是 ${APPROVAL_TIMEOUT_MIN} 到 ${APPROVAL_TIMEOUT_MAX} 之间的整数（0 表示不自动拒绝）`,
    );
  }
  return value;
}

/** 合并式读取上限：只校验出现的字段，其余沿用当前值，方便前端部分提交。 */
function readLimits(value: unknown, base: LimitsConfig): LimitsConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("limits 必须是对象");
  }
  const record = value as Record<string, unknown>;
  const result = { ...base };
  for (const rule of LIMIT_RULES) {
    const raw = record[rule.key];
    if (raw === undefined) continue;
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw < rule.min || raw > rule.max) {
      throw new Error(
        `limits.${rule.key} 必须是 ${rule.min} 到 ${rule.max} 的整数${rule.unit ? `（${rule.unit}）` : ""}`,
      );
    }
    result[rule.key] = raw;
  }
  return result;
}

/** 归档保留天数与部署页一致：1..3650 天。 */
function readArchiveRetentionDays(value: unknown): number {
  if (
    typeof value !== "number"
    || !Number.isInteger(value)
    || value < ARCHIVE_RETENTION_MIN
    || value > ARCHIVE_RETENTION_MAX
  ) {
    throw new Error(`归档保留天数必须是 ${ARCHIVE_RETENTION_MIN} 到 ${ARCHIVE_RETENTION_MAX} 之间的整数`);
  }
  return value;
}

/**
 * 设置里的归档目录：空串表示关闭归档；非空必须是绝对路径。
 * 与 config.yaml 的相对路径不同，设置页要求绝对路径，避免解析基准随配置目录变化。
 */
export function readArchiveDir(value: unknown): string {
  if (typeof value !== "string") throw new Error("归档目录必须是字符串");
  const dir = value.trim();
  if (!dir) return "";
  if (/[\u0000-\u001f\u007f]/.test(dir)) throw new Error("归档目录不能包含控制字符");
  if (!path.isAbsolute(dir)) throw new Error("归档目录必须是绝对路径，或留空");
  return path.normalize(dir);
}

/**
 * 设置页里的项目根目录：路径数组，去掉首尾空白和重复项；空数组合法，
 * 表示拒绝所有新增项目（与 config.yaml 的 fail-closed 语义一致）。
 * 允许 `~` / `~/`，不支持 `~user`；相对路径在使用时按配置目录解析。
 */
export function readProjectRoots(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error("项目根目录必须是路径数组");
  const roots: string[] = [];
  const seen = new Set<string>();
  for (const [index, item] of value.entries()) {
    if (typeof item !== "string" || !item.trim()) {
      throw new Error(`项目根目录第 ${index + 1} 项必须是非空字符串`);
    }
    const raw = item.trim();
    if (/[\u0000-\u001f\u007f]/.test(raw)) {
      throw new Error(`项目根目录第 ${index + 1} 项不能包含控制字符`);
    }
    if (isTildeUserPath(raw)) {
      throw new Error(`项目根目录第 ${index + 1} 项不支持 ~user 写法，请使用 ~/... 或绝对路径`);
    }
    if (seen.has(raw)) continue;
    seen.add(raw);
    roots.push(raw);
  }
  return roots;
}

function readSavedProvider(value: unknown, tolerantPricing = false): ProviderConfig {
  if (!value || typeof value !== "object") throw new Error("接口配置格式不对");
  const record = value as Record<string, unknown>;
  if (typeof record.id !== "string" || !record.id.trim()) throw new Error("接口配置缺少 id");
  if (typeof record.name !== "string" || !record.name.trim()) throw new Error("接口配置缺少名称");
  const kind = readProviderKind(record.kind);
  const localCli = isLocalCliProviderKind(kind);
  // local-pool 没有地址；cursor / cli / 本地模型接口允许没有 apiKey 字段；agy 不需要密钥。
  const addressless = localCli || isLocalPoolProviderKind(kind);
  const keyMayBeMissing = kind === "cursor" || kind === "cli" || isLocalProviderKind(kind);
  const keyOptional = kind === "cursor" || isLocalProviderKind(kind);
  const savedBaseUrl = typeof record.baseUrl === "string" ? record.baseUrl.trim() : "";
  if (!addressless && !savedBaseUrl) {
    throw new Error("接口配置缺少地址");
  }
  if (typeof record.apiKey !== "string" && !keyMayBeMissing) {
    throw new Error("接口配置缺少密钥");
  }
  if (!Array.isArray(record.models) || record.models.length === 0) throw new Error("接口配置缺少模型");
  const models = record.models.map((model) => {
    if (typeof model !== "string" || !model.trim()) throw new Error("接口配置里的模型名称无效");
    return model.trim();
  });
  // cli 的可执行文件/参数模板必须能读回；坏掉的整条接口跳过，由加载降级处理。
  const cli = kind === "cli" ? readCliConfig(record.cli) : undefined;
  let pricing: ProviderPricing | undefined;
  if (tolerantPricing) {
    // 加载旧文件时价格只是可选统计字段：坏了就丢掉这一项，不能连接口和密钥一起丢。
    try {
      pricing = readPricing(record.pricing);
    } catch (error) {
      warnInvalidSetting(`接口「${record.name}」的价格`, error);
      pricing = undefined;
    }
  } else {
    pricing = readPricing(record.pricing);
  }
  return {
    id: record.id.trim(),
    name: record.name.trim(),
    kind,
    baseUrl: addressless ? "" : savedBaseUrl,
    apiKey: kind === "agy" || kind === "cli" || isLocalPoolProviderKind(kind)
      ? ""
      : keyOptional
        ? (typeof record.apiKey === "string" ? record.apiKey : "")
        : record.apiKey as string,
    models,
    ...(pricing ? { pricing } : {}),
    ...(cli ? { cli } : {}),
  };
}

/** 缺省按 anthropic 兼容接口读取；写入时始终落盘明确的类型。 */
function readProviderKind(value: unknown): ProviderKind {
  if (value === undefined) return "anthropic";
  if (!isProviderKind(value)) throw new Error("接口类型无效");
  return value;
}

function readProviderList(value: unknown, current: ProviderConfig[]): ProviderConfig[] {
  if (!Array.isArray(value)) throw new Error("接口配置必须是列表");
  if (value.length > 20) throw new Error("接口配置最多 20 套");
  const names = new Set<string>();
  const ids = new Set<string>();
  return value.map((item) => {
    if (!item || typeof item !== "object") throw new Error("接口配置格式不对");
    const record = item as Record<string, unknown>;
    const name = readName(record.name);
    if (names.has(name)) throw new Error(`配置名称重复：${name}`);
    names.add(name);
    const kind = readProviderKind(record.kind);
    // agy / cli 不需要地址和密钥；cursor 不需要地址、密钥可选。模型 ID 仍手填。
    const baseUrl = isLocalCliProviderKind(kind) || isLocalPoolProviderKind(kind)
      ? ""
      : normalizeBaseUrl(record.baseUrl);
    const models = readModels(record.models);
    const requestedId = typeof record.id === "string" ? record.id.trim() : "";
    const existing = requestedId ? current.find((provider) => provider.id === requestedId) : undefined;
    if (requestedId && !existing) throw new Error("接口配置不存在");
    if (requestedId && ids.has(requestedId)) throw new Error("接口配置重复提交");
    // 留空表示沿用旧密钥；修改地址或类型时也一样沿用，不需要重新填写。
    let apiKey = kind === "agy" || kind === "cli" || isLocalPoolProviderKind(kind)
      ? ""
      : kind === "cursor" || isLocalModelProviderKind(kind)
        ? readOptionalApiKey(record.apiKey, existing)
        : readApiKey(record.apiKey, existing, name);
    // cursor 允许显式清除：clearApiKey:true 时无视「留空沿用旧值」直接置空。
    // 其它类型忽略该字段，保持原有语义。
    if (kind === "cursor" && record.clearApiKey === true) apiKey = "";
    const cli = kind === "cli" ? readCliConfig(record.cli, existing) : undefined;
    const pricing = readPricing(record.pricing);
    const id = existing?.id ?? randomUUID();
    ids.add(id);
    return {
      id,
      name,
      kind,
      baseUrl,
      apiKey,
      models,
      ...(pricing ? { pricing } : {}),
      ...(cli ? { cli } : {}),
    };
  });
}

/**
 * 解析可选价格。缺失（undefined）表示不算成本；一旦出现就必须是
 * 0 到 10000 之间的有限数字，避免误填导致成本离谱。
 */
function readPricing(value: unknown): ProviderPricing | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("价格必须是非负数");
  }
  const record = value as Record<string, unknown>;
  const pricing: ProviderPricing = {};
  for (const key of PRICING_KEYS) {
    const raw = record[key];
    if (raw === undefined) continue;
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw > PRICING_MAX) {
      throw new Error("价格必须是非负数");
    }
    pricing[key] = raw;
  }
  return Object.keys(pricing).length > 0 ? pricing : undefined;
}

/** 写盘/对外展示时只保留明确给出的价格项（0 也要保留）。 */
function cleanPricing(pricing: ProviderPricing | undefined): ProviderPricing | undefined {
  if (!pricing) return undefined;
  const cleaned: ProviderPricing = {};
  for (const key of PRICING_KEYS) {
    const value = pricing[key];
    if (value === undefined) continue;
    cleaned[key] = value;
  }
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

function readName(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("配置名称不能为空");
  const name = value.trim();
  if (name.length > 40) throw new Error("配置名称过长");
  if (/[\r\n]/.test(name)) throw new Error("配置名称不能换行");
  return name;
}

function readModels(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error("每套配置至少要有一个模型");
  if (value.length > 30) throw new Error("一套配置最多 30 个模型");
  const models: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string" || !item.trim()) throw new Error("模型名称不能为空");
    const model = item.trim();
    if (model.length > 120) throw new Error("模型名称过长");
    if (seen.has(model)) throw new Error(`模型名称重复：${model}`);
    seen.add(model);
    models.push(model);
  }
  return models;
}

const CLI_COMMAND_MAX = 300;
const CLI_ARG_MAX = 2_000;
const CLI_ARGS_MAX = 64;
const CLI_CWD_MAX = 500;
const CLI_ENV_MAX = 64;
const CLI_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const CLI_ENV_VALUE_MAX = 4_000;
/**
 * 对外读取 CLI 环境变量时使用的占位符。提交时原样带回表示沿用已保存的值；
 * 这样 GET /api/settings 不再回传可能包含密钥的明文。
 */
export const CLI_ENV_MASK = "••••••";

/** 按预设补默认值；显式填写的字段优先。 */
export function readCliConfig(value: unknown, existing?: ProviderConfig): ProviderCliConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("CLI 接口缺少执行配置");
  }
  const record = value as Record<string, unknown>;
  const preset: CliPreset = record.preset === undefined
    ? "generic"
    : isCliPreset(record.preset)
      ? record.preset
      : (() => { throw new Error("CLI 预设只能是 codex 或 generic"); })();
  const outputFormat: CliOutputFormat = record.outputFormat === undefined
    ? (preset === "codex" ? "jsonl" : "text")
    : isCliOutputFormat(record.outputFormat)
      ? record.outputFormat
      : (() => { throw new Error("CLI 输出格式只能是 jsonl 或 text"); })();
  const defaultCommand = preset === "codex" ? "codex" : "";
  const command = readCliText(record.command, "CLI 可执行文件", CLI_COMMAND_MAX) || defaultCommand;
  if (!command) throw new Error("CLI 可执行文件不能为空");
  const argsRaw = record.args === undefined
    ? (preset === "codex" ? [...CODEX_DEFAULT_ARGS] : [...GENERIC_DEFAULT_ARGS])
    : record.args;
  if (!Array.isArray(argsRaw)) throw new Error("CLI 参数模板必须是字符串列表");
  if (argsRaw.length > CLI_ARGS_MAX) throw new Error(`CLI 参数最多 ${CLI_ARGS_MAX} 个`);
  const args = argsRaw.map((item) => {
    if (typeof item !== "string") throw new Error("CLI 参数模板必须是字符串列表");
    if (item.includes("\0")) throw new Error("CLI 参数含有不允许的字符");
    if (item.length > CLI_ARG_MAX) throw new Error("CLI 参数过长");
    return item;
  });
  const cwd = readCliText(record.cwd, "CLI 工作目录", CLI_CWD_MAX) || undefined;
  const env = mergeCliEnv(record.env, existing);
  return {
    command,
    args,
    ...(cwd === undefined ? {} : { cwd }),
    ...(env ? { env } : {}),
    outputFormat,
    preset,
  };
}

/** 可选文本字段：缺省/空串表示没有；含控制字符时拒绝。 */
function readCliText(value: unknown, label: string, max: number): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw new Error(`${label}必须是字符串`);
  const text = value.trim();
  if (!text) return "";
  if (text.length > max) throw new Error(`${label}太长（最多 ${max} 字）`);
  if (/[\0\r\n]/.test(text)) throw new Error(`${label}不能换行`);
  return text;
}

/** 环境变量对象：变量名必须是合法的 shell 标识符，值按原样保存。 */
function readCliEnv(value: unknown): Record<string, string> | undefined {
  if (value === undefined || value === null) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("CLI 环境变量必须是键值对象");
  }
  const record = value as Record<string, unknown>;
  const entries = Object.entries(record);
  if (entries.length > CLI_ENV_MAX) throw new Error(`CLI 环境变量最多 ${CLI_ENV_MAX} 个`);
  const env: Record<string, string> = {};
  for (const [name, raw] of entries) {
    if (!CLI_ENV_NAME.test(name)) throw new Error(`CLI 环境变量名无效：${name}`);
    if (typeof raw !== "string") throw new Error(`CLI 环境变量 ${name} 的值必须是字符串`);
    if (raw.includes("\0")) throw new Error(`CLI 环境变量 ${name} 的值含有不允许的字符`);
    if (raw.length > CLI_ENV_VALUE_MAX) throw new Error(`CLI 环境变量 ${name} 的值过长`);
    env[name] = raw;
  }
  return Object.keys(env).length > 0 ? env : undefined;
}

/**
 * 合并提交的 CLI 环境变量：占位符沿用已保存的值；字段缺省表示不修改，
 * 显式空对象表示清空（页面删除全部变量时发送）。
 */
function mergeCliEnv(
  value: unknown,
  existing?: ProviderConfig,
): Record<string, string> | undefined {
  if (value === undefined) {
    return existing?.cli?.env ? { ...existing.cli.env } : undefined;
  }
  const parsed = readCliEnv(value);
  if (!parsed) return undefined;
  if (!existing?.cli?.env) return parsed;
  const merged: Record<string, string> = {};
  for (const [name, raw] of Object.entries(parsed)) {
    merged[name] = raw === CLI_ENV_MASK ? (existing.cli.env[name] ?? "") : raw;
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

/** 对外读取时把 CLI 环境变量的值全部替换为占位符。 */
function maskCliConfig(cli: ProviderCliConfig): ProviderCliConfig {
  if (!cli.env) return cli;
  return {
    ...cli,
    env: Object.fromEntries(Object.keys(cli.env).map((name) => [name, CLI_ENV_MASK])),
  };
}

/** 写盘/对外展示前统一清洗：去空白、丢掉空变量名。 */
export function cleanCliConfig(config: ProviderCliConfig): ProviderCliConfig {
  const env = config.env
    ? Object.fromEntries(
      Object.entries(config.env)
        .map(([name, value]) => [name.trim(), value] as const)
        .filter(([name]) => name.length > 0),
    )
    : undefined;
  const cwd = config.cwd?.trim();
  return {
    command: config.command.trim(),
    args: config.args.map((arg) => arg.trim()),
    ...(cwd ? { cwd } : {}),
    ...(env && Object.keys(env).length > 0 ? { env } : {}),
    outputFormat: config.outputFormat,
    preset: config.preset,
  };
}

/** cursor 和本地模型服务的 API key 可选：留空沿用旧值；仍为空表示不配置密钥。 */
function readOptionalApiKey(value: unknown, existing: ProviderConfig | undefined): string {
  if (value === undefined) return existing?.apiKey ?? "";
  if (typeof value !== "string") throw new Error("API key 不能为空");
  return value.trim() || existing?.apiKey || "";
}

function readApiKey(value: unknown, existing: ProviderConfig | undefined, name: string): string {
  if (value === undefined || (typeof value === "string" && !value.trim())) {
    if (existing?.apiKey.trim()) return existing.apiKey;
    throw new Error(`「${name}」还没有 API key`);
  }
  if (typeof value !== "string") throw new Error("API key 不能为空");
  return value.trim();
}

function normalizeBaseUrl(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("接口地址不能为空");
  if (value.trim().length > 300) throw new Error("接口地址过长");
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("接口地址不是有效的 URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("接口地址只支持 http 或 https");
  if (url.username || url.password) throw new Error("不要把密钥写进地址");
  url.hash = "";
  url.search = "";
  return url.toString().replace(/\/$/, "");
}
