#!/usr/bin/env node
// qubius 配置总览：一处列出部署、运行设置、偏好配置、运行状态和实例数据的实际路径。
//
// 用法：node deploy/config.mjs [--json]
//
// 只做路径计算和 stat，不读取文件内容；含密钥的文件只显示路径并标注。
// 解析规则与 deploy/backup.mjs 共用（QUBIUS_ENV / config.yaml / QUBIUS_DATA_*），
// 因此结果和 backup / restore / 部署页看到的是同一套目录。
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { resolvePath, resolveSettings } from "./backup.mjs";

export const SHARED_CONFIG_FILES = [
  ["agents.json", "Agent 档案", "自定义 agent 的名称、指令和默认模型"],
  ["skills.json", "技能开关", "内置/用户技能的启用状态"],
  ["mcp-servers.json", "MCP 开关", "MCP 服务器的启用/停用状态"],
  ["multi-model-groups.json", "多模型组", "按项目保存的多模型对比分组"],
  ["project-context.json", "项目上下文", "注入每个项目提示词的持久上下文"],
  ["project-permissions.json", "项目权限", "每个项目的权限级别覆盖"],
  ["project-swarm.json", "Swarm 上限", "每个项目的拆解单元并发上限"],
  ["project-order.json", "项目顺序", "「管理项目」里调整的项目排列顺序"],
];

const KINDS = [
  ["config", "部署配置"],
  ["settings", "运行设置"],
  ["preference", "偏好配置"],
  ["secret", "凭据"],
  ["runtime", "运行状态 / 服务"],
  ["data", "实例数据"],
];

function entry(key, label, kind, file, options = {}) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    stat = undefined;
  }
  const isTarget = Boolean(stat)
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
    ...(isTarget && !options.directory ? { size: stat.size, mtimeMs: stat.mtimeMs } : {}),
  };
}

function settingsName(role) {
  return role === "secondary" ? "settings-secondary.json" : "settings.json";
}

export async function buildInventory(env) {
  const s = await resolveSettings(env);
  // 与部署页一致：项目清单以 env 文件为准（空串视为未设置），凭据以进程环境为准。
  const configuredValue = (...values) => {
    for (const value of values) {
      const text = String(value ?? "").trim();
      if (text) return text;
    }
    return "";
  };
  const resolveConfigured = (value) =>
    value ? resolvePath(value, env, s.configDir) : "";
  const projectsFile = resolveConfigured(
    configuredValue(s.fileEnv?.QUBIUS_PROJECTS_FILE, env.QUBIUS_PROJECTS_FILE),
  ) || path.join(s.configDir, "projects.yaml");
  const credentialsFile = resolveConfigured(
    configuredValue(env.LAN_PROXY_CREDENTIALS, s.fileEnv?.LAN_PROXY_CREDENTIALS),
  ) || path.join(s.configDir, "lan-proxy.credentials");
  // 还没有 env 文件时也显示实际会写入的位置，与服务端部署页一致。
  const envFile = s.envFile || path.join(s.configDir, "env");
  const service = s.secondary ? "co-qubius" : "qubius";
  const home = env.HOME || env.USERPROFILE || "";
  const systemdDir = process.platform === "linux" && home
    ? path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "systemd", "user")
    : undefined;

  const entries = [
    entry("config", "实例启动配置", "config", s.configFile, {
      note: s.secondary ? "副实例的 yaml 配置" : "主实例的 yaml 配置",
    }),
    entry("env", "部署变量", "config", envFile, {
      sensitive: true,
      note: "端口、域名、开关；可能含 Gitea token",
    }),
    entry("projects", "项目清单", "config", projectsFile, { note: "页面「管理项目」写入这里" }),
    entry("credentials", "局域网登录密码", "secret", credentialsFile, {
      sensitive: true,
      note: "user:password，0600",
    }),
    entry("settings", "运行设置", "settings", path.join(s.configDir, settingsName(s.role)), {
      sensitive: true,
      note: "并发、超时、归档、模型接口与 API key，0600",
    }),
    entry(
      "settings:peer",
      s.secondary ? "主实例运行设置" : "副实例运行设置",
      "settings",
      path.join(s.configDir, settingsName(s.secondary ? "primary" : "secondary")),
      {
        sensitive: true,
        note: "两个实例共用配置目录，各自一份运行设置",
      },
    ),
    ...SHARED_CONFIG_FILES.map(([name, label, note]) => entry(
      `pref:${name}`,
      label,
      "preference",
      path.join(s.configDir, name),
      { note },
    )),
    entry("runtime:deploy", "部署任务状态", "runtime", path.join(s.configDir, "deploy.json"), {
      generated: true,
      note: "部署页读取；自动生成",
    }),
    entry("runtime:deploy-log", "部署日志", "runtime", path.join(s.configDir, "deploy.log"), {
      generated: true,
    }),
    entry("runtime:edge", "公网入口状态", "runtime", path.join(s.configDir, "edge.json"), {
      generated: true,
    }),
    entry("runtime:edge-plan", "公网入口计划", "runtime", path.join(s.configDir, "edge-plan.json"), {
      generated: true,
    }),
    entry("runtime:edge-log", "公网入口日志", "runtime", path.join(s.configDir, "edge.log"), {
      generated: true,
    }),
    entry("runtime:lock", "运维锁", "runtime", path.join(s.configDir, "ops.lock"), {
      generated: true,
    }),
    entry("data:dir", "会话数据目录", "data", s.dataDir, {
      directory: true,
      note: "会话、图片、worktree、收件箱等；不是配置",
    }),
    entry("data:schedules", "定时任务", "data", path.join(s.dataDir, "schedules.json"), {
      note: "按实例独立执行",
    }),
    entry("data:inbox", "收件箱状态", "data", path.join(s.dataDir, "inbox.json"), {
      generated: true,
    }),
    entry("config:logrotate", "logrotate 配置", "runtime", path.join(s.configDir, "logrotate.d", "qubius"), {
      generated: true,
    }),
  ];
  if (s.archiveDir) {
    entries.push(entry("data:archive", "会话归档", "data", s.archiveDir, {
      directory: true,
      note: "冷存储；实例内容在 <归档目录>/<instance>/",
    }));
  }
  if (systemdDir) {
    entries.push(
      entry("systemd:unit", "systemd 服务", "runtime", path.join(systemdDir, `${service}.service`), {
        note: "用户级 systemd unit",
      }),
      entry("systemd:generated", "生成的 unit 模板", "runtime", path.join(s.configDir, "systemd", `${service}.service`), {
        generated: true,
        note: "install.sh 渲染输出，未安装到 systemd",
      }),
    );
  }
  return { settings: s, entries };
}

function formatLine(item) {
  const mark = item.exists ? "✓" : "·";
  const secret = item.sensitive ? " [含密钥]" : "";
  const generated = item.generated ? " [自动生成]" : "";
  const size = item.exists && item.size !== undefined
    ? `  ${(item.size / 1024).toFixed(item.size < 1024 ? 2 : 1)} KB`
    : "";
  return `  ${mark} ${item.label}${secret}${generated}${size}\n      ${item.path}`
    + (item.note ? `\n      ${item.note}` : "");
}

async function main() {
  const args = process.argv.slice(2);
  const json = args.includes("--json");
  if (args.includes("-h") || args.includes("--help")) {
    console.log([
      "用法：node deploy/config.mjs [--json]",
      "",
      "列出 qubius 的全部配置文件、运行状态和实例数据路径。",
      "含密钥的文件只显示路径，不读取内容。",
    ].join("\n"));
    return;
  }
  const { settings, entries } = await buildInventory(process.env);
  if (json) {
    console.log(JSON.stringify({
      role: settings.role,
      configDir: settings.configDir,
      dataDir: settings.dataDir,
      archiveDir: settings.archiveDir,
      files: entries,
    }, null, 2));
    return;
  }
  console.log("");
  console.log(`qubius 配置总览（${settings.role === "secondary" ? "副实例 co-qubius" : "主实例 qubius"}）`);
  console.log(`  配置目录  ${settings.configDir}`);
  console.log(`  数据目录  ${settings.dataDir}（${settings.dataSource}）`);
  if (settings.archiveDir) console.log(`  归档目录  ${settings.archiveDir}（${settings.archiveSource}）`);
  console.log("  说明      配置都在配置目录；backups/ 是自动备份，data 目录只放会话数据。");
  for (const [kind, title] of KINDS) {
    const items = entries.filter((item) => item.kind === kind);
    if (items.length === 0) continue;
    console.log("");
    console.log(`— ${title} —`);
    for (const item of items) console.log(formatLine(item));
  }
  console.log("");
}

const invokedDirectly =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (invokedDirectly) {
  main().catch((error) => {
    console.error(`qubius-config: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
