import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ArchiveStore } from "./archive.js";
import { AnalyticsService } from "./analytics/service.js";
import { writeFileAtomic } from "./atomic-file.js";
import { BatchWatchManager, BatchWatchStore } from "./batch-watch.js";
import {
  bootstrapConfig,
  CHAT_PROJECT_ID,
  DEFAULT_ALLOWED_HOSTS,
  loadConfig,
  type AppConfig,
} from "./config.js";
import { envCompat, envFlag } from "./env.js";
import { migrateConfigFiles } from "./config-files.js";
import { deployConfigDir, parseEnvFile } from "./deploy.js";
import { resolveDeployEnvFile } from "./deploy-env.js";
import { scanLegacyConfigs } from "./legacy-config.js";
import { createAppServer, createSession } from "./http.js";
import { loadProjectPermissions, resolvePermission } from "./project-permissions.js";
import { loadProjectSwarmLimits, resolveSwarmMaxUnits } from "./project-swarm.js";
import { PushService, warnDefaultVapidSubject } from "./push.js";
import { mergeProjectLists, readProjectsFile } from "./project-source.js";
import { ArchiveSweeper } from "./retention.js";
import { Runtime } from "./runtime.js";
import { AgentStore, createAgentPromptContext } from "./agents.js";
import { InboxStore } from "./inbox.js";
import { createPromptContext, ProjectContextStore } from "./project-context.js";
import { ScheduleRunner, ScheduleStore } from "./schedules.js";
import { ScheduleWebhookService } from "./webhooks.js";
import { defaultSdkConfigDir } from "./sdk-files.js";
import {
  collectSessionMemory,
  createSessionMemoryServer,
  formatMemoryIndex,
} from "./session-memory.js";
import { createSdkTitleSummarizer } from "./session-title.js";
import { createDiscussantDispatcher } from "./discussion.js";
import { createRoleAgentDispatcher } from "./role-agent.js";
import { AgyLoginManager } from "./agy-login.js";
import { CursorLoginManager } from "./cursor-login.js";
import { GeminiBridge } from "./gemini-bridge.js";
import { findProvider, loadSettings, providerKind } from "./settings.js";
import type { ProviderKind } from "./types.js";
import { isLocalProviderKind } from "./types.js";
import { LocalPoolBridge } from "./local-pool-bridge.js";
import { resolveLocalPoolInfo } from "./local-pool.js";
import { enabledSkillFilter, SkillSettings } from "./skills.js";
import { McpSettings } from "./mcp-servers.js";
import { configureLimits, isActivePhase } from "./status.js";
import { Store } from "./store.js";
import { TerminalManager } from "./terminal.js";
import { TerminalController } from "./terminal-http.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");

// 手工 `npm start` 时也读取 checkout 内的 <配置目录>/env，让 quickstart、部署页
// 和服务进程看到同一份配置。部署脚本启动时会设置 QUBIUS_ENV，这里不重复读取。
if (!process.env.QUBIUS_ENV) {
  const envFile = path.join(deployConfigDir(process.env, process.platform, repoRoot), "env");
  if (fs.existsSync(envFile)) {
    try {
      const stored = parseEnvFile(fs.readFileSync(envFile, "utf8"), process.env);
      for (const [key, value] of Object.entries(stored)) {
        if (process.env[key] === undefined || process.env[key] === "") process.env[key] = value;
      }
    } catch (error) {
      console.warn(`无法读取部署 env 文件 ${envFile}`, error);
    }
  }
}

// Node 的内置 fetch 只在进程启动时读取 NODE_USE_ENV_PROXY，这里再赋值已经
// 太晚、不会影响本进程；要启用必须由启动脚本/service unit 在进程启动前设置。
// 保留赋值只为兼容旧的手工启动脚本（子进程会继承这个变量）。
if (!process.env.NODE_USE_ENV_PROXY) process.env.NODE_USE_ENV_PROXY = "1";

function configPath(): string {
  const args = process.argv.slice(2);
  const index = args.indexOf("--config");
  const fromArg = index >= 0 ? args[index + 1] : undefined;
  if (fromArg) return path.resolve(fromArg);
  // 新变量优先，旧变量保留兼容。
  const fromEnv = envCompat("QUBIUS_CONFIG");
  if (fromEnv) return path.resolve(fromEnv);
  // 兼容旧布局：仓库根的 config.yaml 优先。
  const local = path.resolve(here, "../../config.yaml");
  if (fs.existsSync(local)) return local;
  // 默认布局：配置在 <checkout>/.qubius/config.yaml，不设 QUBIUS_CONFIG 也能手工重启。
  const secondary = envCompat("QUBIUS_SECONDARY") === "1";
  return path.join(
    deployConfigDir(process.env, process.platform, repoRoot),
    secondary ? "config-secondary.yaml" : "config.yaml",
  );
}

const configFile = configPath();
// 冷启动：配置文件还不存在时用 bootstrap 默认配置启动，保证部署页能打开。
const setupRequired = !fs.existsSync(configFile);
let config: AppConfig;
if (setupRequired) {
  console.warn(`找不到配置文件 ${configFile}，使用启动默认配置（部署页可用）`);
  config = bootstrapConfig(configFile, repoRoot);
} else {
  config = loadConfig(configFile);
}
// 部署页要和当前实际使用的配置目录一致：仓库根有旧 config.yaml 时，
// 页面继续读写那个目录，而不是另算一个 .qubius/。
process.env.QUBIUS_CONFIG_DIR ??= config.configDir;
process.env.QUBIUS_REPO_DIR ??= repoRoot;
// 未配置 allowedHosts 时默认只允许回环主机（失败关闭），公网/局域网访问需显式配置。
const effectiveHosts = config.allowedHosts ?? [...DEFAULT_ALLOWED_HOSTS];
const defaultHosts = effectiveHosts.length === DEFAULT_ALLOWED_HOSTS.length
  && DEFAULT_ALLOWED_HOSTS.every((host) => effectiveHosts.includes(host));
if (defaultHosts) {
  console.log(
    `allowedHosts 未配置：默认只允许回环主机（${DEFAULT_ALLOWED_HOSTS.join("、")}）；`
    + "公网/局域网访问请显式配置 allowedHosts",
  );
}
// 访问入口统一由 lan-proxy 的密码表单登录保护；服务端实例只监听回环地址，
// 不再保留 API 访问令牌 / Basic 等第二套校验。
// 启动时打印一份「实际生效的位置和值」，排查「配置改在哪 / 为什么没生效」时先看这里。
const resolvedEnv = resolveDeployEnvFile(process.env, config.configDir, repoRoot);
const envFileForLog = resolvedEnv.file;
console.log(`[config] 配置文件：${configFile}`);
console.log(
  `[config] 配置目录：${config.configDir}；env：${envFileForLog}`
    + `（来源：${resolvedEnv.source}${resolvedEnv.exists ? "" : "，不存在"}）`,
);
console.log(
  `[config] 数据目录：${config.dataDir}；监听：${config.host}:${config.port}；角色：${config.role}`,
);
console.log(`[config] allowedHosts：${effectiveHosts.join("、")}`);
console.log(`[config] 登录：由局域网入口统一校验；归档：${config.archive ? config.archive.dir : "未启用"}`);
console.log("[config] 配置总览：make config（或 node deploy/config.mjs）");
// 配置收敛：旧版把 settings/agents/skills/mcp 等偏好配置藏在 dataDir，和会话数据混在一起。
// 启动时幂等归拢到配置目录，并把自动备份收进 backups/；失败只告警，不阻止启动。
const configMigration = migrateConfigFiles({
  configDir: config.configDir,
  dataDir: config.dataDir,
  role: config.role,
});
for (const move of configMigration.moved) {
  console.log(`[config] 已归拢 ${move.from} -> ${move.to}`);
}
for (const issue of configMigration.errors) {
  console.warn(`[config] 配置文件归拢失败：${issue.path}：${issue.message}`);
}
if (configMigration.moved.length > 0) {
  console.log(
    `[config] 共归拢 ${configMigration.moved.length} 个文件；配置目录现在同时存放运行设置和偏好配置`,
  );
}
// 旧版默认配置目录（%APPDATA%\qubius、~/.config/qubius 等）只提示，不自动迁移：
// 迁移会删除旧目录里的配置文件，必须由用户在部署页确认。
for (const legacy of scanLegacyConfigs({
  currentConfigDir: deployConfigDir(process.env, process.platform, repoRoot),
})) {
  console.log(
    `[legacy] 检测到旧版配置目录：${legacy.path}（${legacy.files.length} 个配置文件）；可在部署页迁移`,
  );
}
// 隔离项目按对话建子目录，根目录可能还没创建；失败时项目会显示为不可用。
for (const project of config.projects) {
  if (!project.isolated) continue;
  try {
    fs.mkdirSync(project.path, { recursive: true, mode: 0o700 });
  } catch (error) {
    console.warn(`无法创建隔离项目的目录 ${project.path}`, error);
  }
}
/**
 * 额外项目文件（设置页添加/删除或手工编辑）变化后热更新列表，不用重启实例。
 * 以 config.yaml 自带的项目为底稿，文件里的同 id 项目覆盖它。
 */
const projectsFile = config.projectsFile;
const projectsBase = config.projectsBase ?? config.projects;
if (projectsFile) {
  let lastExtras = JSON.stringify(readProjectsFile(projectsFile, config.configDir).projects);
  const reloadProjects = (reason: string): void => {
    const result = readProjectsFile(projectsFile, config.configDir);
    if (result.error) {
      console.warn(`[projects] 热加载失败（${reason}）：${result.error}；保留当前项目列表`);
      return;
    }
    const serialized = JSON.stringify(result.projects);
    if (serialized === lastExtras) return;
    lastExtras = serialized;
    const next = mergeProjectLists(projectsBase, result.projects);
    for (const project of next) {
      if (!project.isolated) continue;
      try {
        fs.mkdirSync(project.path, { recursive: true, mode: 0o700 });
      } catch (error) {
        console.warn(`无法创建隔离项目的目录 ${project.path}`, error);
      }
    }
    config.projects.splice(0, config.projects.length, ...next);
    const moved = store.reconcileProjects(config.projects);
    console.log(`[projects] 已热加载项目列表（${reason}）：${next.length} 个项目`);
    if (moved > 0) console.log(`[store] 已按当前项目配置修正 ${moved} 个会话的项目路径`);
  };
  // watchFile 按 mtime/size 轮询，文件还没创建时也能等到第一次写入。
  fs.watchFile(projectsFile, { interval: 1000, persistent: false }, (curr, prev) => {
    if (curr.mtimeMs === prev.mtimeMs && curr.size === prev.size) return;
    reloadProjects("项目文件变化");
  });
}
// config.yaml / env 的运行参数只作为设置文件的初始默认；之后以设置页保存的值为准。
const settings = {
  current: loadSettings(config.configDir, {
    maxConcurrent: config.maxConcurrent,
    approvalTimeoutMinutes: config.approvalTimeoutMinutes,
    limits: config.limits,
    archiveDir: config.archive?.dir,
    archiveRetentionDays: config.archive?.retentionDays,
    terminal: config.terminal,
    projectRoots: config.projectRoots,
  }, config.role, config.dataDir),
};
// 会话裁剪/截断上限来自设置（首次启动时继承配置）；在加载会话前生效，旧文件也会按新上限收敛。
configureLimits(settings.current.limits);
// 会话分析库：设置页保存后通过 reconfigure 热切换；未配置时服务处于 disabled。
// 日志只说明是否启用，绝不打印 DSN 或密码。
const analytics = new AnalyticsService({
  instance: config.role,
  machineId: config.machineId ?? "",
  url: settings.current.analytics?.postgresUrl,
  secrets: () => [
    ...settings.current.providers.map((provider) => provider.apiKey),
    settings.current.analytics?.postgresUrl ?? "",
  ],
});
console.log(
  settings.current.analytics?.postgresUrl
    ? "[analytics] 已启用 PostgreSQL 会话分析"
    : "[analytics] 未配置 PostgreSQL 会话分析",
);
const permissions = { current: loadProjectPermissions(config.configDir) };
// 项目级 swarm 单元上限；与权限文件同级，独立于全局并发上限。
const swarmLimits = { current: loadProjectSwarmLimits(config.configDir) };
const store = new Store(config.dataDir, analytics);
// 会话记录的是创建时的项目绝对路径；项目改名/搬移后按当前配置重新对齐，
// 否则旧会话会在下一轮因为 `--project-config-root` 不存在而启动失败。
const reconciled = store.reconcileProjects(config.projects);
if (reconciled > 0) console.log(`[store] 已按当前项目配置修正 ${reconciled} 个会话的项目路径`);
// 每 60 秒记录一行内存日志，便于观察长会话/慢连接是否推高堆；unref 不阻止退出。
setInterval(() => {
  const usage = process.memoryUsage();
  const mb = (value: number): number => Math.round(value / (1024 * 1024));
  console.log(
    `[memory] rss=${mb(usage.rss)}MB heapUsed=${mb(usage.heapUsed)}MB sessions=${store.count()}`,
  );
}, 60_000).unref();
// 推送初始化失败不能阻止服务启动：dataDir 不可写等情况下只记录错误，
// 由 HTTP 路由回退到 503「推送未配置」。
let push: PushService | undefined;
try {
  // 占位 VAPID subject 可能被推送服务拒绝；启动时明确提醒一次，不改变默认值。
  warnDefaultVapidSubject();
  push = new PushService(config.dataDir);
} catch (error) {
  console.error("[push] 初始化推送服务失败，推送通知不可用:", error);
}
if (push) {
  const pushService = push;
  // 先于 HTTP server 订阅：启动后产生的事件都能收到。发送失败不应影响
  // 其他 store 订阅者（例如 SSE 连接）。
  store.subscribe((event) => {
    try {
      pushService.onSessionEvent(
        event,
        config.projects.find((project) => project.id === event.projectId)?.name ?? event.projectId,
      );
    } catch (error) {
      console.error("[push] 处理会话事件失败:", error);
    }
  });
}
const fake = envFlag("QUBIUS_FAKE_AGENT");
if (fake) {
  console.warn("QUBIUS_FAKE_AGENT=1（或 REMOTE_CODER_FAKE_AGENT=1），对话不会调用模型");
}
// agent 档案文件损坏时不能拖垮整个服务：记录错误并禁用 agent 功能。
let agentStore: AgentStore | undefined;
try {
  agentStore = new AgentStore(config.configDir);
} catch (error) {
  console.error("[agents] 初始化 agent 档案失败，agent 功能不可用:", error);
}
// 项目上下文文件损坏时同样只禁用这一项功能，不拖垮服务。
let projectContextStore: ProjectContextStore | undefined;
try {
  projectContextStore = new ProjectContextStore(config.configDir);
} catch (error) {
  console.error("[project-context] 初始化项目上下文失败，项目上下文不可用:", error);
}
// 收件箱状态是派生数据（已读/稍后/归档），构造函数内部已对损坏文件降级为空状态。
const inboxStore = new InboxStore(config.dataDir);
// 技能开关与来源域发现共用同一个 store；HTTP 改开关，运行时在下一轮 query 里读过滤列表。
const skillStore = new SkillSettings(config.configDir);
// MCP 管理页的启用/停用状态；运行时在启动 query 时转成 disallowedTools。
const mcpStore = new McpSettings(config.configDir);
const claudeConfigDir = defaultSdkConfigDir();
// Gemini 接口不能让 SDK 直连（协议不同），统一指向本机适配服务。
// 启动失败只影响 Gemini 配置；Anthropic 兼容配置照常可用。
const geminiBridge = new GeminiBridge({
  provider: (providerId) => {
    const provider = findProvider(settings.current, providerId);
    if (!provider || providerKind(provider) !== "gemini") return undefined;
    return {
      baseUrl: provider.baseUrl,
      apiKey: provider.apiKey.trim(),
    };
  },
});
void geminiBridge.start().catch((error) => {
  console.error("[gemini] 本地适配服务启动失败，Gemini 接口配置将不可用:", error);
});
// 本地模型池：同一个对话（主会话或子 agent）按前缀粘到同一个 local 实例，
// 新对话优先去空闲实例，兼顾 prompt cache 和并发利用。
const localPoolBridge = new LocalPoolBridge({
  pool: (providerId, model) => resolveLocalPoolInfo(settings.current.providers, providerId, model),
  activeCounts: () => store.activeCountsByProvider(),
});
void localPoolBridge.start().catch((error) => {
  console.error("[local-pool] 本地模型池代理启动失败，local-pool 接口将不可用:", error);
});
const credential = (providerId: string) => {
  const provider = findProvider(settings.current, providerId);
  if (!provider) throw new Error("这个对话的接口配置已删除，请新开一个对话");
  const kind = providerKind(provider);
  // 本地接口（含池）统一走代理内部 token；代理转发时再换成成员自己的 key。
  const apiKey = isLocalProviderKind(kind)
    ? localPoolBridge.authToken()
    : provider.apiKey.trim();
  if (!apiKey) throw new Error("这个接口配置还没有 API key");
  const baseUrl = kind === "gemini"
    ? geminiBridge.baseUrl(provider.id)
    : isLocalProviderKind(kind)
      ? localPoolBridge.baseUrl(provider.id)
      : provider.baseUrl;
  return { apiKey, baseUrl };
};
// 角色调用和讨论发言按 provider kind 分派到 SDK 或本机 agy CLI。
const providerById = (providerId: string) => findProvider(settings.current, providerId);
const providerKindOf = (providerId: string): ProviderKind => {
  const provider = findProvider(settings.current, providerId);
  return provider ? providerKind(provider) : "anthropic";
};
const providerExists = (providerId: string): boolean => findProvider(settings.current, providerId) !== undefined;
const providerApiKey = (providerId: string): string | undefined => findProvider(settings.current, providerId)?.apiKey;
/** 通用 CLI 接口的执行配置；其它类型没有。 */
const providerCli = (providerId: string) => findProvider(settings.current, providerId)?.cli;
const runtime = new Runtime(store, {
  maxConcurrent: settings.current.maxConcurrent,
  approvalTimeoutMinutes: settings.current.approvalTimeoutMinutes,
  fake,
  /** prl 单元独立工作区和共享决策镜像都落在数据目录下。 */
  dataDir: config.dataDir,
  permission: (projectId) => {
    const project = config.projects.find((item) => item.id === projectId);
    return resolvePermission(projectId, project?.permission ?? "acceptEdits", permissions.current);
  },
  // 只有 swarm 拆解读取；未配置/非法时由运行时回退到默认 8。
  swarmMaxUnits: (projectId) => resolveSwarmMaxUnits(projectId, swarmLimits.current),
  credential,
  // 假运行没有真实模型，标题保持占位；真实模式在首个成功轮次后总结标题。
  ...(fake ? {} : {
    titleSummarizer: createSdkTitleSummarizer({
      credential,
      providerKindOf,
      cursorApiKey: providerApiKey,
      cliConfig: providerCli,
    }),
  }),
  // 多模型讨论的每次发言都是一次独立模型调用；假运行使用运行时内置的假实现。
  ...(fake ? {} : {
    discussant: createDiscussantDispatcher({ providerById, credential, providerApiKey }),
  }),
  // prl-role 的每次角色调用同样是独立模型调用；假运行使用运行时内置的假实现。
  ...(fake ? {} : {
    roleAgent: createRoleAgentDispatcher({ providerById, credential, providerApiKey }),
  }),
  providerKindOf,
  providerExists,
  providerApiKey,
  providerCli,
  secrets: () => settings.current.providers.map((provider) => provider.apiKey),
  skills: {
    filter: (projectId) => enabledSkillFilter({
      config,
      configDir: claudeConfigDir,
      disabled: skillStore.snapshot(),
      projectId,
    }),
    version: () => skillStore.version,
  },
  mcpServers: {
    disabled: (projectId) => mcpStore.disabledNamesForProject(projectId),
  },
  // 系统提示附加内容：agent 档案指令（选过 agent 且档案仍存在时）加上所在项目的
  // 持久上下文。两者任一可用就挂钩子，version 取两者之和。
  ...(agentStore || projectContextStore
    ? {
      promptContext: createPromptContext({
        ...(agentStore
          ? {
            agentText: createAgentPromptContext(agentStore).text,
            agentVersion: () => agentStore!.version(),
          }
          : {}),
        ...(projectContextStore ? { contexts: projectContextStore } : {}),
        projectName: (projectId) => config.projects.find((item) => item.id === projectId)?.name,
      }),
    }
    : {}),
  // 「普通对话」可以回忆其他未归档会话；默认关闭，设置页开启后下一轮生效。
  sessionMemory: {
    enabled: (session) => settings.current.sessionMemory === true
      && session.projectId === CHAT_PROJECT_ID,
    index: (session) => formatMemoryIndex(collectSessionMemory(store, {
      currentSessionId: session.id,
      projectName: (projectId) => config.projects.find((item) => item.id === projectId)?.name,
    })),
    server: (session) => createSessionMemoryServer({
      store,
      currentSessionId: session.id,
      projectName: (projectId) => config.projects.find((item) => item.id === projectId)?.name,
    }),
  },
});
// 归档目录可以在「设置」里运行时切换；首次启动时继承 config.yaml / env。
// 即使未配置也保留 ArchiveStore 实例，设置页保存后立即启用，不需要重启。
const archiveInstance = config.archive?.instance ?? (config.role === "secondary" ? "bak" : "main");
const archive = new ArchiveStore({
  dir: settings.current.archiveDir,
  instance: archiveInstance,
  dataDir: config.dataDir,
  retentionDays: settings.current.archiveRetentionDays,
  projects: config.projects,
});
const sweeper = new ArchiveSweeper({
  archive,
  store,
  runtime,
  retentionDays: settings.current.archiveRetentionDays,
  dataDir: config.dataDir,
  // 在下面的初始化完成前不会真正整理；闭包在首次 sweep 时才读取。
  closeTerminalsUnder: (dir) => terminalController.closeUnder(dir),
});
if (archive.enabled) {
  console.log(`归档目录：${archive.root}（列表保留 ${settings.current.archiveRetentionDays} 天）`);
} else {
  console.log("未配置归档目录：会话不会自动归档；可在「设置」里配置，保存后立即生效");
}
const webDist = path.resolve(here, "../../web/dist");
// 日程文件损坏时不能拖垮整个服务：记录错误并禁用定时任务。
let scheduleStore: ScheduleStore | undefined;
try {
  scheduleStore = new ScheduleStore(config.dataDir);
} catch (error) {
  console.error("[schedules] 初始化定时任务失败，定时任务不可用:", error);
}
const scheduleRunner = scheduleStore
  ? new ScheduleRunner({
    store: scheduleStore,
    // skipIfRunning 用：上一次运行创建的会话仍在排队/执行/等待输入时跳过本次。
    sessionActive: (id) => {
      const session = store.get(id);
      return session !== undefined && isActivePhase(session.phase);
    },
    createSession: async (schedule) => {
      const project = config.projects.find((item) => item.id === schedule.projectId);
      if (!project) throw new Error("定时任务所属项目已从配置移除");
      const session = await createSession(project, {
        prompt: schedule.prompt,
        providerId: schedule.providerId,
        model: schedule.model,
        effort: schedule.effort,
        title: `定时 · ${schedule.prompt.split("\n")[0]?.slice(0, 60) || "任务"}`,
      }, { config, store, runtime, settings });
      return { id: session.id };
    },
  })
  : undefined;
// 定时任务 webhook：投递记录写在 dataDir，幂等记录在重启后仍有效；限流计数只在内存。
const webhookService = scheduleStore && scheduleRunner
  ? new ScheduleWebhookService({
    store: scheduleStore,
    runner: scheduleRunner,
    dataDir: config.dataDir,
  })
  : undefined;
// 批量会话监听与自动整合：等待阶段订阅 Store 事件不消耗模型 token，全部完成后自动启动指定模型的审核会话。
let batchWatchManager: BatchWatchManager | undefined;
try {
  const watchStore = new BatchWatchStore(config.dataDir);
  batchWatchManager = new BatchWatchManager({
    config,
    store,
    runtime,
    settings,
    watchStore,
    createReviewSession: async (input) => {
      const session = await createSession(input.project, {
        prompt: input.prompt,
        providerId: input.providerId,
        model: input.model,
        effort: input.effort,
        title: input.title,
      }, { config, store, runtime, settings });
      return { id: session.id };
    },
  });
} catch (error) {
  console.error("[batch-watch] 初始化批量会话监听失败，该功能暂不可用:", error);
}
// 命令行与 /api 共用同一套 Host/令牌校验；PTY 走普通 HTTP 流。
// 开关放在设置里，保存后运行时生效；关闭时立即结束所有正在运行的终端。
const terminalController = new TerminalController(new TerminalManager(), {
  enabled: settings.current.terminal,
});
if (!terminalController.enabled) console.log("命令行页已关闭（设置里可重新开启）");
// 部署任务用这个令牌让旧进程优雅退出：Windows 上 process.kill 不会触发 SIGTERM
// 处理器，直接硬杀会跳过 store.flush()，最多丢掉一个防抖窗口的会话改动。
// 令牌每次启动重新生成，写到 dataDir 供本机的部署任务读取。
const shutdownToken = randomBytes(32).toString("hex");
const shutdownTokenFile = path.join(config.dataDir, "shutdown-token");
try {
  fs.mkdirSync(config.dataDir, { recursive: true });
  writeFileAtomic(shutdownTokenFile, `${shutdownToken}\n`, { mode: 0o600 });
} catch (error) {
  console.warn(`无法写入 ${shutdownTokenFile}，Windows 部署将退回强制结束进程`, error);
}
const agyLogin = new AgyLoginManager();
const cursorLogin = new CursorLoginManager();
const server = createAppServer({
  config,
  store,
  runtime,
  webDist,
  settings,
  permissions,
  swarmLimits,
  repoRoot,
  analytics,
  archive,
  sweeper,
  push,
  schedules: scheduleStore,
  scheduleRunner,
  ...(webhookService ? { webhookService } : {}),
  agyLogin,
  cursorLogin,
  batchWatches: batchWatchManager,
  inbox: inboxStore,
  ...(agentStore ? { agents: agentStore } : {}),
  ...(projectContextStore ? { projectContexts: projectContextStore } : {}),
  setupRequired,
  configFile,
  skills: { store: skillStore, configDir: claudeConfigDir },
  mcpServers: { store: mcpStore },
  sdkConfigDir: claudeConfigDir,
  shutdownToken,
  shutdown: (reason) => runShutdown(reason, 0),
  ...(terminalController ? { terminal: terminalController } : {}),
});

server.on("error", (error: NodeJS.ErrnoException) => {
  // 端口冲突是首次启动最常见的失败：给一句能直接照做的提示，而不是堆栈。
  if (error.code === "EADDRINUSE") {
    console.error(
      `端口 ${config.host}:${config.port} 已被占用；请停止占用该端口的进程后重试，`
        + "或换一个端口（QUBIUS_PRIMARY_PORT / QUBIUS_SECONDARY_PORT，或 config.yaml 的 listen）。",
    );
    process.exit(1);
  }
  throw error;
});

server.listen(config.port, config.host, () => {
  console.log(`qubius listening on http://${config.host}:${config.port}`);
});
scheduleRunner?.start();
batchWatchManager?.start();

if (sweeper) {
  const tick = () => {
    void sweeper.run().then((result) => {
      if (result.removed > 0 || result.failed.length > 0) {
        console.log(
          `[archive] 整理完成：归档 ${result.archived}，移除 ${result.removed}，失败 ${result.failed.length}`,
        );
      }
    }).catch((error) => {
      console.error("[archive] 定时整理失败:", error);
    });
  };
  // 启动后再跑，避免和加载会话、恢复服务抢磁盘。
  setTimeout(tick, 30_000).unref();
  setInterval(tick, 60 * 60 * 1000).unref();
}

let shuttingDown = false;

async function shutdown(signal: string, exitCode: number): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  // 先停止接收新工作，避免 close 等待期间又开新会话。
  scheduleRunner?.stop();
  batchWatchManager?.stop();
  agyLogin.cancelAll();
  cursorLogin.cancelAll();
  runtime.beginShutdown();
  console.log(`收到 ${signal}，停止接收新请求`);
  // server.close 只停止接收新连接；SSE 这类长连接必须主动断开，否则会等满宽限。
  if (signal === "uncaughtException") {
    // 已经处于异常状态，不再等待连接优雅结束。
    server.close();
    server.closeAllConnections();
  } else {
    let closeTimer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        new Promise<void>((resolve) => server.close(() => resolve())),
        new Promise<void>((resolve) => {
          closeTimer = setTimeout(resolve, 3000);
        }),
      ]);
    } finally {
      if (closeTimer) clearTimeout(closeTimer);
    }
    server.closeAllConnections();
  }
  // SSE 长连接不在 closeAllConnections 的清理里，显式结束 PTY 及其子进程。
  terminalController?.closeAll();
  const force = setTimeout(() => {
    console.error("退出清理超过 10 秒，强制结束进程");
    process.exit(exitCode);
  }, 10_000);
  let cleanupFailed = false;
  try {
    await runtime.shutdown();
  } catch (error) {
    console.error("退出时清理运行时失败", error);
    cleanupFailed = true;
  }
  // 关闭本机适配/池代理，释放端口并中止还在转发的请求。
  try {
    await localPoolBridge.close();
  } catch (error) {
    console.error("退出时关闭本地模型池代理失败", error);
  }
  try {
    await geminiBridge.close();
  } catch (error) {
    console.error("退出时关闭 Gemini 适配服务失败", error);
  }
  // 退出前尽量把分析队列写出去；失败只记录日志，不阻断退出。
  try {
    await analytics.close(3000);
  } catch (error) {
    const code = (error as { code?: unknown } | undefined)?.code;
    console.error(
      "[analytics] 退出时关闭分析服务失败"
        + (typeof code === "string" ? `（${code}）` : ""),
    );
  }
  clearTimeout(force);
  process.exit(cleanupFailed ? 1 : exitCode);
}

function runShutdown(signal: string, exitCode: number): void {
  void shutdown(signal, exitCode).catch((error) => {
    console.error("退出流程失败", error);
    process.exit(1);
  });
}

process.on("SIGTERM", () => {
  runShutdown("SIGTERM", 0);
});
process.on("SIGINT", () => {
  runShutdown("SIGINT", 0);
});
// 未捕获的异常不能静默：先记录，再走一遍收尾流程并以失败码退出。
process.on("uncaughtException", (error) => {
  console.error("uncaughtException", error);
  runShutdown("uncaughtException", 1);
});
process.on("unhandledRejection", (reason) => {
  console.error("unhandledRejection", reason);
});
