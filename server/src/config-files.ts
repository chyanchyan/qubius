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
  { name: "project-order.json", label: "项目顺序", note: "「管理项目」里调整的项目排列顺序" },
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

/** 配置目录和备份目录不存在时创建；已存在时也收紧到 0700。 */
export function ensureConfigDirs(configDir: string): void {
  for (const dir of [configDir, backupDir(configDir)]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      // mkdir 的 mode 只影响新建目录；旧版本留下的 0755 目录也收紧，
      // 避免备份目录里的 env.bak（可能含 token）被其他用户列出。
      fs.chmodSync(dir, 0o700);
    } catch {
      // Windows 或只读挂载可能不支持 chmod；继续使用现有权限。
    }
  }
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

/** 独占复制：目标已存在时返回 false，绝不覆盖（rename 会静默替换目标）。 */
function copyFileExclusive(from: string, to: string): boolean {
  try {
    fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

/** 复制后校验字节数；不一致说明复制中断或磁盘异常。 */
function sameSize(a: string, b: string): boolean {
  return fs.statSync(a).size === fs.statSync(b).size;
}

/** 不支持硬链接的常见错误码：跨盘、权限或文件系统能力限制。 */
function copyOnlyError(code: string | undefined): boolean {
  return code === "EXDEV" || code === "EPERM" || code === "ENOTSUP" || code === "EOPNOTSUPP";
}

/** 目标同目录下的唯一临时名；复制完成后用 link 原子发布，避免别人读到半截文件。 */
function tempSibling(to: string): string {
  return `${to}.tmp.${process.pid}.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** 把已经写完、权限也设好的临时文件原子发布到 to；目标已存在时返回 false。 */
function publishTemp(tmp: string, to: string): boolean {
  try {
    fs.linkSync(tmp, to);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return false;
    if (code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "EPERM" || code === "EXDEV") {
      // 不支持硬链接（FAT/exFAT、部分网络盘）时退回 rename；rename 前再确认一次，
      // 尽最大努力不覆盖并发启动的另一实例刚写好的目标。
      if (exists(to)) return false;
      fs.renameSync(tmp, to);
      return true;
    }
    throw error;
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // rename 成功后 tmp 已不存在；清理失败不影响迁移结果。
    }
  }
}

/**
 * 跨盘/不支持硬链接时：先复制到同目录临时文件并校验大小，权限也紧收到目标值，
 * 再用 link 原子发布。这样并发启动的另一实例要么看到完整文件，要么看到目标
 * 已存在而跳过，不会读到半截配置，也不会出现短暂宽权限窗口。
 */
function copyPublish(from: string, to: string, targetMode: number): boolean {
  const tmp = tempSibling(to);
  try {
    fs.copyFileSync(from, tmp, fs.constants.COPYFILE_EXCL);
    if (!sameSize(from, tmp)) {
      throw new Error(`复制后大小不一致（${fs.statSync(from).size} -> ${fs.statSync(tmp).size}）`);
    }
    try {
      fs.chmodSync(tmp, targetMode);
    } catch {
      // Windows 等平台可能不支持 chmod；文件已经按 umask 创建。
    }
    return publishTemp(tmp, to);
  } catch (error) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // 清理失败时保留临时文件，不影响报告的错误信息。
    }
    throw error;
  }
}

/**
 * 把 from 搬到 to；to 已存在时不覆盖。
 *
 * 同盘用 link + unlink：目标存在时 link 原子失败（rename 会静默替换，主/副
 * 实例同时启动会互相覆盖）。跨盘或文件系统不支持硬链接时先复制到临时文件、
 * 校验后再原子发布；任何一步失败都不删旧文件。目标权限在发布时就已是最终值，
 * 后续删源/归档失败也不会留下宽权限的目标文件。
 */
function moveIfMissing(
  from: string,
  to: string,
  configDir: string,
  mode: number | undefined,
  report: ConfigMigrationReport,
): void {
  if (!isRegularFile(from)) return;
  // dataDir 与 configDir 相同等极端布局下 from 可能就等于 to：无需迁移。
  if (path.resolve(from) === path.resolve(to)) return;
  if (exists(to)) {
    report.skipped.push({ path: from, message: `目标已存在，保留 ${to}` });
    return;
  }
  fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
  const sourceMode = fs.statSync(from).mode & 0o777;
  const targetMode = mode ?? sourceMode;
  let copied = false;
  try {
    try {
      fs.linkSync(from, to);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") {
        report.skipped.push({ path: from, message: `目标已存在，保留 ${to}` });
        return;
      }
      if (!copyOnlyError(code)) throw error;
      if (!copyPublish(from, to, targetMode)) {
        report.skipped.push({ path: from, message: `目标已存在，保留 ${to}` });
        return;
      }
      copied = true;
    }
  } catch (error) {
    // 只清理本次新建的目标；另一方刚写好的目标不能删。
    if (copied) {
      try {
        fs.rmSync(to, { force: true });
      } catch {
        // 清理失败时保留目标文件，下次迁移会因目标已存在而跳过。
      }
    }
    report.errors.push({ path: from, message: errorText(error) });
    return;
  }

  // 目标先收紧到最终权限：后面归档/删源失败时会提前返回，也不能留下 0644 的密钥文件。
  if (mode !== undefined) {
    try {
      fs.chmodSync(to, mode);
    } catch {
      // Windows 等平台可能不支持 chmod；文件已经在配置目录里。
    }
  }

  if (copied) {
    // 跨盘时源文件无法 rename 进配置目录的 backups/：复制一份留底并校验，
    // 成功后再删除源文件；失败则保留源文件（目标已经可用，不会丢配置）。
    const archiveBase = path.join(
      backupDir(configDir),
      `${path.basename(from)}.${MIGRATED_SUFFIX}-${migrationStamp()}`,
    );
    let archive: string | undefined;
    try {
      for (let attempt = 0; attempt < 100 && archive === undefined; attempt += 1) {
        const candidate = attempt === 0 ? archiveBase : `${archiveBase}-${attempt}`;
        if (!copyFileExclusive(from, candidate)) continue;
        try {
          fs.chmodSync(candidate, mode ?? sourceMode);
        } catch {
          // 同上，权限位不影响迁移结果。
        }
        if (!sameSize(from, candidate)) {
          fs.rmSync(candidate, { force: true });
          throw new Error(`迁移备份大小不一致：${candidate}`);
        }
        archive = candidate;
      }
      if (!archive) throw new Error(`迁移备份已存在：${archiveBase}`);
      fs.unlinkSync(from);
    } catch (archiveError) {
      report.errors.push({
        path: from,
        message: `已迁移到 ${to}，但归档旧文件失败：${errorText(archiveError)}`,
      });
      return;
    }
  } else {
    try {
      fs.unlinkSync(from);
    } catch (error) {
      // 目标已经就绪；源文件删不掉时保留两份，下次启动会因目标存在而跳过。
      report.errors.push({ path: from, message: errorText(error) });
      return;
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
    try {
      // 用 link + unlink 而不是「exists 再 rename」：主/副实例同时启动时，
      // rename 会静默覆盖或因另一实例先搬走而报 ENOENT 假错误。
      try {
        fs.linkSync(from, to);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "EEXIST" || code === "ENOENT") continue;
        if (!copyOnlyError(code)) throw error;
        // backups/ 与配置目录不在同一文件系统（极少见）：复制发布后再删源。
        const sourceMode = fs.statSync(from).mode & 0o777;
        if (!copyPublish(from, to, sourceMode)) continue;
      }
      try {
        fs.unlinkSync(from);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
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
