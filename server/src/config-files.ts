import fs from "node:fs";
import path from "node:path";
import type { Role } from "./config.js";

/**
 * qubius 的配置布局：所有「人手可能需要打开/修改」的配置都放在配置目录
 * （QUBIUS_CONFIG_DIR，默认 <checkout>/.qubius）里，和会话数据（dataDir）分开。
 *
 * 这里的模块只负责路径、自动归拢和清单，不读取具体配置内容：
 * - 启动配置：config.yaml / config-secondary.yaml / env / projects.yaml / 登录凭据；
 * - 运行设置：settings[-secondary].json（含模型密钥，0600）；
 * - 偏好配置：agents / skills / MCP / 多模型组 / 项目权限 / 项目上下文 / swarm 上限；
 * - 自动备份统一放进 <configDir>/backups/；
 * - 运行状态（deploy/edge/lock 等）和实例数据仍留在它们原来的位置，
 *   清单里会标注为「自动生成」，避免用户再去 dataDir 里翻。
 *
 * 旧版本的偏好配置藏在 dataDir 下，启动时由 migrateConfigFiles 原子搬到配置目录；
 * 目标已存在时保留目标、不覆盖。
 */

/** 自动备份子目录；时间戳备份、迁移前备份都放这里。 */
export const BACKUP_DIR_NAME = "backups";

/** 迁移后的旧文件标记；放在 backups/ 里，便于回滚。 */
export const MIGRATED_SUFFIX = "migrated";

export interface SharedConfigFile {
  /** 配置目录里的文件名。 */
  name: string;
  /** 设置页/部署页展示的中文名。 */
  label: string;
  /** 一句话说明文件里有什么。 */
  note: string;
}

/**
 * 与实例无关、两个实例共享的偏好配置。
 * 这些文件过去放在各自的 dataDir，导致主/副实例各有一份；归拢后只保留一份。
 */
export const SHARED_CONFIG_FILES: readonly SharedConfigFile[] = [
  { name: "agents.json", label: "Agent 档案", note: "自定义 agent 的名称、指令和默认模型" },
  { name: "skills.json", label: "技能开关", note: "内置/用户技能的启用状态" },
  { name: "mcp-servers.json", label: "MCP 开关", note: "MCP 服务器的启用/停用状态" },
  { name: "multi-model-groups.json", label: "多模型组", note: "按项目保存的多模型对比分组" },
  { name: "project-context.json", label: "项目上下文", note: "注入每个项目提示词的持久上下文" },
  { name: "project-permissions.json", label: "项目权限", note: "每个项目的权限级别覆盖" },
  { name: "project-swarm.json", label: "Swarm 上限", note: "每个项目的拆解单元并发上限" },
];

/** settings 文件的角色后缀：主实例用 settings.json，副实例用 settings-secondary.json。 */
export function settingsFileName(role: Role): string {
  return role === "secondary" ? "settings-secondary.json" : "settings.json";
}

/** 旧版设置文件名（内容与 settings.json 相同，只是藏在 dataDir 里）。 */
export const LEGACY_SETTINGS_FILE = "secrets.json";

export function settingsFile(configDir: string, role: Role): string {
  return path.join(configDir, settingsFileName(role));
}

export function backupDir(configDir: string): string {
  return path.join(configDir, BACKUP_DIR_NAME);
}

/** 配置目录和备份目录不存在时创建；权限交给调用方的 umask（配置目录通常 0700）。 */
export function ensureConfigDirs(configDir: string): void {
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(backupDir(configDir), { recursive: true, mode: 0o700 });
}

export interface ConfigMigrationMove {
  from: string;
  to: string;
  /** settings 这类敏感文件迁移后强制 0600。 */
  mode?: number;
}

export interface ConfigMigrationIssue {
  path: string;
  message: string;
}

export interface ConfigMigrationReport {
  moved: ConfigMigrationMove[];
  /** 目标已存在、旧文件保留原处的情况。 */
  skipped: ConfigMigrationIssue[];
  errors: ConfigMigrationIssue[];
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRegularFile(file: string): boolean {
  try {
    // 用 lstat：符号链接不迁移、也不当作配置，避免把链接目标带进配置目录。
    return fs.lstatSync(file).isFile();
  } catch {
    return false;
  }
}

function exists(file: string): boolean {
  try {
    fs.lstatSync(file);
    return true;
  } catch {
    return false;
  }
}

/** 迁移时间戳：和部署备份使用同一套可排序格式。 */
function migrationStamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

/**
 * 把 from 搬到 to；to 已存在时不覆盖。
 * 同一文件系统用 rename（原子）；跨文件系统（例如配置在 SSD、数据在 HDD）时
 * 先复制并校验大小，再把旧文件改名进 backups/ 留底。任何一步失败都不删旧文件。
 */
function moveIfMissing(
  from: string,
  to: string,
  configDir: string,
  mode: number | undefined,
  report: ConfigMigrationReport,
): void {
  if (!isRegularFile(from)) return;
  if (exists(to)) {
    report.skipped.push({ path: from, message: `目标已存在，保留 ${to}` });
    return;
  }
  fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
  try {
    fs.renameSync(from, to);
  } catch (error) {
    // 主/副实例同时启动时，另一方可能刚把同一个文件搬走；目标已存在就视为完成。
    if (exists(to)) {
      report.skipped.push({ path: from, message: `目标已存在，保留 ${to}` });
      return;
    }
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EXDEV") {
      report.errors.push({ path: from, message: errorText(error) });
      return;
    }
    // 跨盘：复制到目标，校验字节数后再把源文件移进 backups/，避免中途断电丢配置。
    try {
      fs.copyFileSync(from, to);
      const sourceSize = fs.statSync(from).size;
      const targetSize = fs.statSync(to).size;
      if (sourceSize !== targetSize) {
        throw new Error(`复制后大小不一致（${sourceSize} -> ${targetSize}）`);
      }
      const archive = path.join(
        backupDir(configDir),
        `${path.basename(from)}.${MIGRATED_SUFFIX}-${migrationStamp()}`,
      );
      fs.renameSync(from, archive);
    } catch (copyError) {
      try {
        fs.rmSync(to, { force: true });
      } catch {
        // 清理失败时保留目标文件，下次迁移会因目标已存在而跳过。
      }
      report.errors.push({ path: from, message: errorText(copyError) });
      return;
    }
  }
  if (mode !== undefined) {
    try {
      fs.chmodSync(to, mode);
    } catch {
      // Windows 等平台可能不支持 chmod；文件已经在配置目录里。
    }
  }
  report.moved.push({ from, to, ...(mode !== undefined ? { mode } : {}) });
}

/**
 * 把配置目录根下自动生成的备份/隔离文件收进 backups/，让 `ls <configDir>`
 * 只看到真正的配置。所有 `*.bak.*`（含 `*.bak.<时间戳>`、`*.bak.<标签>.<时间戳>`）
 * 和 `*.corrupt.*`、`*.migrated-*` 都收走；`settings.json.bak` 这类固定名
 * （没有第二个点）是恢复逻辑的固定位置，保持不动。
 */
function tidyBackups(configDir: string, report: ConfigMigrationReport): void {
  const dir = backupDir(configDir);
  let names: string[];
  try {
    names = fs.readdirSync(configDir);
  } catch {
    return;
  }
  const backupLike = /\.(?:bak|corrupt)\.|\.migrated-/;
  for (const name of names) {
    if (!backupLike.test(name)) continue;
    const from = path.join(configDir, name);
    if (!isRegularFile(from)) continue;
    const to = path.join(dir, name);
    if (exists(to)) continue;
    try {
      fs.renameSync(from, to);
      report.moved.push({ from, to });
    } catch (error) {
      report.errors.push({ path: from, message: errorText(error) });
    }
  }
}

/**
 * 启动时一次性归拢旧布局的配置文件。幂等：目标存在或旧文件不存在时什么都不做。
 *
 * 只搬「配置」，不搬会话/图片/worktree/收件箱/定时任务等实例数据；
 * dataDir 里的 secrets.json 是旧版设置文件，按角色搬到 settings[-secondary].json。
 */
export function migrateConfigFiles(options: {
  configDir: string;
  dataDir: string;
  role: Role;
}): ConfigMigrationReport {
  const report: ConfigMigrationReport = { moved: [], skipped: [], errors: [] };
  const { configDir, dataDir, role } = options;
  try {
    ensureConfigDirs(configDir);
  } catch (error) {
    report.errors.push({ path: configDir, message: errorText(error) });
    return report;
  }

  moveIfMissing(
    path.join(dataDir, LEGACY_SETTINGS_FILE),
    settingsFile(configDir, role),
    configDir,
    0o600,
    report,
  );
  // 旧设置文件的 .bak 也一起搬，否则主文件损坏时恢复逻辑找不到旧备份。
  moveIfMissing(
    path.join(dataDir, `${LEGACY_SETTINGS_FILE}.bak`),
    `${settingsFile(configDir, role)}.bak`,
    configDir,
    0o600,
    report,
  );
  for (const file of SHARED_CONFIG_FILES) {
    moveIfMissing(
      path.join(dataDir, file.name),
      path.join(configDir, file.name),
      configDir,
      undefined,
      report,
    );
  }
  tidyBackups(configDir, report);
  return report;
}

export type ConfigFileKind = "config" | "settings" | "preference" | "secret" | "runtime" | "data";

export interface ConfigFileEntry {
  /** 稳定键，前端据此分组/去重。 */
  key: string;
  label: string;
  /** 这个文件属于什么。 */
  kind: ConfigFileKind;
  /** 绝对路径。 */
  path: string;
  /** 文件是否存在（只 stat，不读内容）。 */
  exists: boolean;
  /** 是否含密钥/令牌；界面只显示路径，不展示内容。 */
  sensitive: boolean;
  /** 自动生成、不需要手工编辑的说明。 */
  generated?: boolean;
  /** 补充说明，例如「旧版位置」或「按项目写入」。 */
  note?: string;
  size?: number;
  mtimeMs?: number;
}

function entry(
  key: string,
  label: string,
  kind: ConfigFileKind,
  file: string,
  options: { sensitive?: boolean; generated?: boolean; note?: string; directory?: boolean } = {},
): ConfigFileEntry {
  let stat: fs.Stats | undefined;
  try {
    stat = fs.statSync(file);
  } catch {
    stat = undefined;
  }
  const isTarget = stat !== undefined
    && (options.directory ? stat.isDirectory() : stat.isFile());
  return {
    key,
    label,
    kind,
    path: file,
    exists: isTarget,
    sensitive: options.sensitive === true,
    ...(options.generated ? { generated: true } : {}),
    ...(options.note ? { note: options.note } : {}),
    ...(stat && isTarget && !options.directory ? { size: stat.size, mtimeMs: stat.mtimeMs } : {}),
  };
}

export interface ConfigInventoryOptions {
  configDir: string;
  dataDir: string;
  role: Role;
  /** 当前角色实际使用的配置文件（config.yaml / config-secondary.yaml）。 */
  configFile: string;
  /** 实际生效的 env 文件（可能来自 QUBIUS_ENV 或 deploy/env）。 */
  envFile: string;
  /** 额外项目文件（默认 <configDir>/projects.yaml）。 */
  projectsFile: string;
  /** 局域网登录凭据文件。 */
  credentialsFile: string;
  /** systemd user unit 目录（仅 Linux 有意义）。 */
  systemdDir?: string;
  /** 生成/安装的 unit 名，用于显示路径。 */
  serviceName?: string;
  archiveDir?: string;
}

/**
 * 配置清单：把「想找配置时该去哪里」一次性列全。
 *
 * 只做路径计算和 stat，不读取文件内容；含密钥的文件只标记 sensitive，
 * 由调用方在界面上显示为路径 + 锁。
 */
export function buildConfigInventory(options: ConfigInventoryOptions): ConfigFileEntry[] {
  const {
    configDir,
    dataDir,
    role,
    configFile,
    envFile,
    projectsFile,
    credentialsFile,
    systemdDir,
    serviceName,
    archiveDir,
  } = options;
  const entries: ConfigFileEntry[] = [
    entry("config", "实例启动配置", "config", configFile, {
      note: role === "secondary" ? "副实例的 yaml 配置" : "主实例的 yaml 配置",
    }),
    entry("env", "部署变量", "config", envFile, {
      sensitive: true,
      note: "端口、域名、开关；可能含 Gitea token",
    }),
    entry("projects", "项目清单", "config", projectsFile, {
      note: "页面「管理项目」写入这里",
    }),
    entry("credentials", "局域网登录密码", "secret", credentialsFile, {
      sensitive: true,
      note: "user:password，0600",
    }),
    entry("settings", "运行设置", "settings", settingsFile(configDir, role), {
      sensitive: true,
      note: "并发、超时、归档、模型接口与 API key，0600",
    }),
    entry(
      "settings:peer",
      role === "secondary" ? "主实例运行设置" : "副实例运行设置",
      "settings",
      settingsFile(configDir, role === "secondary" ? "primary" : "secondary"),
      {
        sensitive: true,
        note: "两个实例共用配置目录，各自一份运行设置",
      },
    ),
  ];
  for (const file of SHARED_CONFIG_FILES) {
    entries.push(entry(`pref:${file.name}`, file.label, "preference", path.join(configDir, file.name), {
      note: file.note,
    }));
  }
  entries.push(
    entry("runtime:deploy", "部署任务状态", "runtime", path.join(configDir, "deploy.json"), {
      generated: true,
      note: "部署页读取；自动生成",
    }),
    entry("runtime:deploy-log", "部署日志", "runtime", path.join(configDir, "deploy.log"), {
      generated: true,
    }),
    entry("runtime:edge", "公网入口状态", "runtime", path.join(configDir, "edge.json"), {
      generated: true,
    }),
    entry("runtime:edge-plan", "公网入口计划", "runtime", path.join(configDir, "edge-plan.json"), {
      generated: true,
    }),
    entry("runtime:edge-log", "公网入口日志", "runtime", path.join(configDir, "edge.log"), {
      generated: true,
    }),
    entry("runtime:lock", "运维锁", "runtime", path.join(configDir, "ops.lock"), {
      generated: true,
    }),
    entry("data:dir", "会话数据目录", "data", dataDir, {
      directory: true,
      note: "会话、图片、worktree、收件箱等；不是配置",
    }),
    entry("data:schedules", "定时任务", "data", path.join(dataDir, "schedules.json"), {
      note: "按实例独立执行",
    }),
    entry("data:inbox", "收件箱状态", "data", path.join(dataDir, "inbox.json"), {
      generated: true,
    }),
  );
  if (archiveDir) {
    entries.push(entry("data:archive", "会话归档", "data", archiveDir, {
      directory: true,
      note: "冷存储；实例内容在 <归档目录>/<instance>/",
    }));
  }
  if (systemdDir && serviceName) {
    entries.push(
      entry("systemd:unit", "systemd 服务", "runtime", path.join(systemdDir, `${serviceName}.service`), {
        note: "用户级 systemd unit",
      }),
      entry("systemd:generated", "生成的 unit 模板", "runtime", path.join(configDir, "systemd", `${serviceName}.service`), {
        generated: true,
        note: "install.sh 渲染输出，未安装到 systemd",
      }),
    );
  }
  entries.push(entry("config:logrotate", "logrotate 配置", "runtime", path.join(configDir, "logrotate.d", "qubius"), {
    generated: true,
  }));
  return entries;
}

/** 把清单按 kind 分组，供 CLI/页面直接渲染；顺序固定。 */
export function groupConfigInventory(entries: readonly ConfigFileEntry[]): Array<{
  kind: ConfigFileKind;
  title: string;
  entries: ConfigFileEntry[];
}> {
  const titles: Array<[ConfigFileKind, string]> = [
    ["config", "部署配置"],
    ["settings", "运行设置"],
    ["preference", "偏好配置"],
    ["secret", "凭据"],
    ["runtime", "运行状态 / 服务"],
    ["data", "实例数据"],
  ];
  return titles.map(([kind, title]) => ({
    kind,
    title,
    entries: entries.filter((item) => item.kind === kind),
  }));
}
