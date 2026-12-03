import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { childEnv } from "./child-env.js";
import { isInside } from "./permissions.js";
import {
  parseFrontmatter,
  readSkill,
  SKILL_DIR_RE,
  skillKey,
  SkillError,
  validateSkillContent,
  writableSkillDomain,
  type SkillOptions,
  type SkillSummary,
} from "./skills.js";

/**
 * 技能仓库安装 / 更新 / 卸载。
 *
 * 设计约束：
 * - 只从 HTTPS Git 仓库或本机目录复制文件；不执行仓库里的任何内容，也不跑
 *   安装脚本、submodule 或 git hook。
 * - 下载先落在临时目录，校验通过后才复制进技能目录；复制时拒绝符号链接、
 *   非普通文件，并限制文件数和总大小。
 * - 只有本模块写入过安装记录的目录才允许更新/卸载，避免误删用户手写技能。
 * - 覆盖前把旧目录备份到 `<dataDir>/skill-backups/<域>/<技能名>/<时间戳>`；
 *   不写技能目录，避免不可信项目里的符号链接把备份引到域根之外。
 */

const RECORD_FILE = "skills-installed.json";
const BACKUP_DIR = "skill-backups";
const DEFAULT_DOMAIN = "user";
const MAX_FILES = 200;
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_CLONE_BYTES = 64 * 1024 * 1024;
const MAX_TREE_DEPTH = 8;
const MAX_SCAN_ENTRIES = 5000;
const MAX_REPO_SCAN_ENTRIES = 100_000;
const MAX_FIND_DEPTH = 3;
const CLONE_TIMEOUT_MS = 120_000;
const GIT_TIMEOUT_MS = 15_000;

const execFileAsync = promisify(execFile);

export interface GitSkillSource {
  type: "git";
  /** 规范化后的 HTTPS 地址；测试允许本地路径。 */
  url: string;
  /** 分支、标签或 commit；未指定时用远端默认分支。 */
  ref?: string;
  /** 仓库内包含 SKILL.md 的子目录；空表示仓库根。 */
  subdir?: string;
}

export interface LocalSkillSource {
  type: "local";
  /** 解析后的绝对路径。 */
  path: string;
  subdir?: string;
}

export type SkillInstallSource = GitSkillSource | LocalSkillSource;

export interface SkillChangeSummary {
  added: string[];
  modified: string[];
  removed: string[];
  unchanged: number;
  bytesBefore: number;
  bytesAfter: number;
  commitBefore?: string;
  commitAfter?: string;
}

export interface SkillInstallRecord {
  /** `<域 id>/<技能目录名>`，与 SkillSummary.id 一致。 */
  id: string;
  domain: string;
  dir: string;
  /** 安装时的 frontmatter name；改名安装时会被改写成目录名。 */
  name: string;
  source: SkillInstallSource;
  commit?: string;
  installedAt: string;
  updatedAt: string;
  /** 最近一次安装/更新时技能目录内容的摘要，用于发现本地修改。 */
  digest: string;
  fileCount: number;
  bytes: number;
  lastChanges?: SkillChangeSummary;
}

export interface SkillRegistryOptions {
  /** 安装记录和乐观锁都在这里。 */
  dataDir: string;
  /** 技能来源域配置。 */
  skills: SkillOptions;
  /** 仅测试：允许把本地路径当作 git 仓库克隆。HTTP 层永远不会打开它。 */
  allowLocalGitSources?: boolean;
  gitBin?: string;
  cloneTimeoutMs?: number;
  maxFiles?: number;
  maxBytes?: number;
  now?: () => Date;
}

export interface InstallSkillRequest {
  /** HTTPS 地址、owner/repo 或本地目录路径。 */
  source: string;
  sourceType?: "git" | "local";
  domain?: string;
  /** 目标目录名；用于冲突时改名。省略时用 SKILL.md 的 frontmatter name。 */
  name?: string;
  subdir?: string;
  ref?: string;
  overwrite?: boolean;
}

export interface InstallSkillResult {
  skill: SkillSummary;
  record: SkillInstallRecord;
  /** 安装目录名与上游 frontmatter name 不同（用户改名或冲突改名）。 */
  renamed: boolean;
  backup?: string;
}

export interface UpdateSkillRequest {
  domain: string;
  dir: string;
  /** 本地有修改时仍然覆盖；本地修改会先备份。 */
  force?: boolean;
}

export interface UpdateSkillResult {
  skill: SkillSummary;
  record: SkillInstallRecord;
  changed: boolean;
  changes: SkillChangeSummary;
  backup?: string;
}

export interface UninstallSkillResult {
  removed: boolean;
  record: SkillInstallRecord;
}

export interface UninstallSkillRequest {
  domain: string;
  dir: string;
  /** 目录内容与安装记录不一致时仍然删除；用于用户确认过的本地修改。 */
  force?: boolean;
}

interface ManifestEntry {
  hash: string;
  size: number;
}

interface TreeManifest {
  files: Map<string, ManifestEntry>;
  bytes: number;
  fileCount: number;
}

interface FetchedSource {
  skillRoot: string;
  commit?: string;
  subdir?: string;
}

interface Limits {
  maxFiles: number;
  maxBytes: number;
}

/** 同一进程同时只允许一个安装/更新，避免两个请求争抢同一技能目录。 */
let registryBusy = false;

async function withRegistryBusy<T>(fn: () => Promise<T>): Promise<T> {
  if (registryBusy) {
    throw new SkillError(409, "已有技能安装或更新在进行，请稍后再试", { code: "busy" });
  }
  registryBusy = true;
  try {
    return await fn();
  } finally {
    registryBusy = false;
  }
}

function limitsOf(options: SkillRegistryOptions): Limits {
  return {
    maxFiles: options.maxFiles ?? MAX_FILES,
    maxBytes: options.maxBytes ?? MAX_BYTES,
  };
}

function nowIso(options: SkillRegistryOptions): string {
  return (options.now?.() ?? new Date()).toISOString();
}

/* -------------------------------------------------------------------------- */
/* 来源解析                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * 规范化 Git 地址：支持完整的 HTTPS URL 和 `owner/repo` 简写（按 GitHub 展开）。
 *
 * 只允许 HTTPS；拒绝其它协议、URL 里的用户名/密码（避免安装记录泄漏凭据）
 * 以及看起来像命令行选项的输入。私有地址不在这里拦截：本功能由已登录的
 * 管理员使用，且用户本来就能通过终端执行命令；支持局域网自建 Git 服务。
 */
export function normalizeGitUrl(raw: string): string {
  const text = raw.trim();
  if (!text || /[\s\0]/.test(text)) throw new SkillError(400, "Git 地址不合法");
  if (text.startsWith("-")) throw new SkillError(400, "Git 地址不合法");
  // owner/repo 简写；repo 可以带 .git 后缀。
  if (/^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(text)) {
    const repo = text.endsWith(".git") ? text : `${text}.git`;
    return `https://github.com/${repo}`;
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new SkillError(400, "只支持 HTTPS Git 地址，或 owner/repo 简写");
  }
  if (url.protocol !== "https:") {
    throw new SkillError(400, "只支持 HTTPS Git 地址（本地目录请用本地导入）");
  }
  if (url.username || url.password) {
    throw new SkillError(400, "Git 地址不能包含用户名或密码");
  }
  if (!url.hostname) throw new SkillError(400, "Git 地址缺少主机名");
  return url.toString();
}

/** 子目录只允许仓库内的相对路径；拒绝绝对路径、盘符和 `..`。 */
export function normalizeSubdir(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const text = raw.trim();
  if (!text) return undefined;
  if (text.startsWith("/") || text.startsWith("\\") || /^[A-Za-z]:/.test(text)) {
    throw new SkillError(400, "子目录必须是仓库内的相对路径");
  }
  if (/\0/.test(text)) throw new SkillError(400, "子目录不合法");
  const segments = text.split(/[\\/]+/);
  if (segments.some((segment) => segment === "..")) {
    throw new SkillError(400, "子目录不能包含 ..");
  }
  const clean = segments.filter((segment) => segment && segment !== ".").join("/");
  return clean || undefined;
}

/** 分支/标签名：不允许前导 `-`、`..`、`@{` 和 Git 的保留字符。 */
export function normalizeRef(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const text = raw.trim();
  if (!text) return undefined;
  if (
    text.startsWith("-")
    || !/^[A-Za-z0-9._/-]{1,200}$/.test(text)
    || text.includes("..")
    || text.includes("@{")
    || text.includes("//")
    || text.endsWith("/")
    || text.endsWith(".")
  ) {
    throw new SkillError(400, "分支或标签名不合法");
  }
  return text;
}

function resolveLocalDirectory(raw: string): string {
  let real: string;
  try {
    real = fs.realpathSync(path.resolve(raw));
  } catch {
    throw new SkillError(400, "本地目录不存在");
  }
  if (!isRealDirectory(real)) throw new SkillError(400, "本地目录不存在");
  return real;
}

function parseInstallSource(
  options: SkillRegistryOptions,
  request: InstallSkillRequest,
): SkillInstallSource {
  const raw = request.source.trim();
  if (!raw) throw new SkillError(400, "请填写 Git 地址、owner/repo 或本地目录");
  const subdir = normalizeSubdir(request.subdir);
  const ref = normalizeRef(request.ref);
  const type = request.sourceType;
  if (type !== undefined && type !== "git" && type !== "local") {
    throw new SkillError(400, "sourceType 只能是 git 或 local");
  }
  const looksLocal = path.isAbsolute(raw) || raw.startsWith("./") || raw.startsWith("../");
  const local = type === "local" || (type === undefined && looksLocal);
  if (local) {
    return {
      type: "local",
      path: resolveLocalDirectory(raw),
      ...(subdir ? { subdir } : {}),
    };
  }
  if (type === "git" && options.allowLocalGitSources && looksLocal && isRealDirectory(raw)) {
    // 测试夹具：本地仓库路径当作 git 来源，不经过网络。
    return { type: "git", url: path.resolve(raw), ...(ref ? { ref } : {}), ...(subdir ? { subdir } : {}) };
  }
  const url = normalizeGitUrl(raw);
  return { type: "git", url, ...(ref ? { ref } : {}), ...(subdir ? { subdir } : {}) };
}

function sourceFromRecord(record: SkillInstallRecord): SkillInstallSource {
  if (record.source.type === "git") {
    return {
      type: "git",
      url: record.source.url,
      ...(record.source.ref ? { ref: record.source.ref } : {}),
      ...(record.source.subdir ? { subdir: record.source.subdir } : {}),
    };
  }
  return {
    type: "local",
    path: record.source.path,
    ...(record.source.subdir ? { subdir: record.source.subdir } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* 拉取与技能目录定位                                                          */
/* -------------------------------------------------------------------------- */

async function cloneRepository(
  options: SkillRegistryOptions,
  source: GitSkillSource,
  dest: string,
): Promise<void> {
  const args = [
    "-c", "protocol.allow=never",
    "-c", "protocol.https.allow=always",
    "-c", "core.symlinks=false",
    "-c", "core.autocrlf=false",
    "-c", "advice.detachedHead=false",
  ];
  if (options.allowLocalGitSources) args.push("-c", "protocol.file.allow=always");
  args.push("clone", "--depth", "1", "--single-branch", "--no-tags", "--quiet");
  if (source.ref) args.push("--branch", source.ref);
  args.push("--", source.url, dest);
  try {
    await execFileAsync(options.gitBin ?? "git", args, {
      timeout: options.cloneTimeoutMs ?? CLONE_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
      env: { ...childEnv(process.env), GIT_TERMINAL_PROMPT: "0" },
    });
  } catch (error) {
    throw new SkillError(400, `拉取仓库失败：${gitFailureText(error)}`);
  }
}

async function gitHead(options: SkillRegistryOptions, repo: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(
      options.gitBin ?? "git",
      ["-C", repo, "rev-parse", "HEAD"],
      { timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024, windowsHide: true },
    );
    const head = stdout.trim();
    return /^[0-9a-f]{7,64}$/i.test(head) ? head : undefined;
  } catch {
    return undefined;
  }
}

function gitFailureText(error: unknown): string {
  const record = error as { stderr?: string | Buffer; message?: string; killed?: boolean; signal?: string | null };
  if (record?.killed || record?.signal) return "git 拉取超时";
  const raw = typeof record?.stderr === "string"
    ? record.stderr
    : Buffer.isBuffer(record?.stderr)
      ? record.stderr.toString("utf8")
      : record?.message ?? "";
  // 只保留最后几行，避免把整段 git 输出塞进响应；不包含完整 URL。
  const text = raw.split("\n").map((line) => line.trim()).filter(Boolean).slice(-3).join(" ");
  const clean = text.replace(/[\u0000-\u001f]/g, " ").slice(0, 300);
  return clean || "git clone 失败";
}

async function fetchSource(
  options: SkillRegistryOptions,
  source: SkillInstallSource,
  workDir: string,
): Promise<FetchedSource> {
  if (source.type === "local") {
    if (!isRealDirectory(source.path)) {
      throw new SkillError(404, "本地来源目录不存在");
    }
    const skillRoot = findSkillRoot(source.path, source.subdir);
    return { skillRoot, subdir: relativeSubdir(source.path, skillRoot) };
  }
  const repo = path.join(workDir, "repo");
  await cloneRepository(options, source, repo);
  measureDownloadedTree(repo, MAX_CLONE_BYTES);
  const commit = await gitHead(options, repo);
  const skillRoot = findSkillRoot(repo, source.subdir);
  return { skillRoot, commit, subdir: relativeSubdir(repo, skillRoot) };
}

/** 克隆后粗查整个仓库（含 .git）的体积，避免超大仓库继续占用磁盘。 */
function measureDownloadedTree(root: string, cap: number): void {
  let bytes = 0;
  let entries = 0;
  const walk = (dir: string): void => {
    let list: fs.Dirent[];
    try {
      list = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of list) {
      entries += 1;
      if (entries > MAX_REPO_SCAN_ENTRIES) {
        throw new SkillError(400, "仓库内容过多，已拒绝");
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      try {
        bytes += fs.lstatSync(full).size;
      } catch {
        continue;
      }
      if (bytes > cap) {
        throw new SkillError(400, `仓库下载内容超过 ${Math.round(cap / 1024 / 1024)} MB 限制`);
      }
    }
  };
  walk(root);
}

/**
 * 找到包含 SKILL.md 的目录。
 * 指定 subdir 时只接受该目录；否则优先仓库根，再在有界深度内自动发现。
 * 发现多个时拒绝并列出候选，避免随机装错技能。
 */
function findSkillRoot(root: string, subdir: string | undefined): string {
  if (subdir) {
    const full = path.join(root, ...subdir.split("/"));
    if (!isInside(root, full)) throw new SkillError(400, "子目录越界");
    if (!isRealDirectory(full)) throw new SkillError(400, "子目录不存在");
    if (!hasSkillMd(full)) throw new SkillError(400, "子目录里没有 SKILL.md");
    return full;
  }
  if (hasSkillMd(root)) return root;
  const hits: string[] = [];
  let visited = 0;
  const walk = (dir: string, depth: number): void => {
    if (depth > MAX_FIND_DEPTH || visited > MAX_SCAN_ENTRIES || hits.length > 20) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      visited += 1;
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      if (!entry.isDirectory()) continue;
      const child = path.join(dir, entry.name);
      if (hasSkillMd(child)) {
        hits.push(child);
        continue; // 技能内部不再继续找嵌套技能。
      }
      walk(child, depth + 1);
    }
  };
  walk(root, 0);
  if (hits.length === 0) {
    throw new SkillError(404, "没有找到包含 SKILL.md 的目录");
  }
  if (hits.length > 1) {
    const candidates = hits.map((hit) => relativeSubdir(root, hit) ?? ".").slice(0, 10);
    throw new SkillError(
      409,
      `仓库里有多个技能目录，请指定子目录：${candidates.join("、")}`,
      { code: "multiple-skills", candidates },
    );
  }
  return hits[0]!;
}

function hasSkillMd(dir: string): boolean {
  try {
    return fs.lstatSync(path.join(dir, "SKILL.md")).isFile();
  } catch {
    return false;
  }
}

function relativeSubdir(root: string, target: string): string | undefined {
  const rel = path.relative(root, target);
  if (!rel) return undefined;
  return rel.split(path.sep).join("/");
}

function isRealDirectory(target: string): boolean {
  try {
    return fs.lstatSync(target).isDirectory();
  } catch {
    return false;
  }
}

/* -------------------------------------------------------------------------- */
/* 复制与摘要                                                                  */
/* -------------------------------------------------------------------------- */

function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function formatLimit(bytes: number): string {
  return bytes >= 1024 * 1024
    ? `${Math.round(bytes / 1024 / 1024)} MB`
    : `${Math.round(bytes / 1024)} KB`;
}

function copySkillTree(
  source: string,
  dest: string,
  limits: Limits,
  rewriteSkillMd?: (content: string) => string,
): TreeManifest {
  const files = new Map<string, ManifestEntry>();
  let bytes = 0;
  let fileCount = 0;

  const walk = (srcDir: string, dstDir: string, depth: number, prefix: string): void => {
    if (depth > MAX_TREE_DEPTH) {
      throw new SkillError(400, "技能目录层级过深");
    }
    fs.mkdirSync(dstDir, { recursive: true, mode: 0o755 });
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(srcDir, { withFileTypes: true });
    } catch {
      throw new SkillError(400, "读取技能目录失败");
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === ".git") continue;
      const full = path.join(srcDir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        throw new SkillError(400, `技能目录里不能包含符号链接：${rel}`, { code: "symlink", path: rel });
      }
      if (entry.isDirectory()) {
        walk(full, path.join(dstDir, entry.name), depth + 1, rel);
        continue;
      }
      if (!entry.isFile()) {
        throw new SkillError(400, `技能目录里包含不支持的文件类型：${rel}`);
      }
      fileCount += 1;
      if (fileCount > limits.maxFiles) {
        throw new SkillError(400, `技能最多包含 ${limits.maxFiles} 个文件`);
      }
      let size: number;
      try {
        size = fs.lstatSync(full).size;
      } catch {
        throw new SkillError(400, `读取技能文件失败：${rel}`);
      }
      bytes += size;
      if (bytes > limits.maxBytes) {
        throw new SkillError(400, `技能内容超过 ${formatLimit(limits.maxBytes)} 限制`);
      }
      let content = fs.readFileSync(full);
      if (rewriteSkillMd && rel === "SKILL.md") {
        content = Buffer.from(rewriteSkillMd(content.toString("utf8")), "utf8");
        // 改写后内容可能变长，再按实际字节更新累计值。
        bytes += content.length - size;
      }
      fs.writeFileSync(path.join(dstDir, entry.name), content, { mode: 0o644 });
      files.set(rel, { hash: sha256(content), size: content.length });
    }
  };

  walk(source, dest, 0, "");
  return { files, bytes, fileCount };
}

/** 只扫描已安装目录，用于发现本地修改；遇到符号链接直接拒绝。 */
function scanInstalledTree(root: string, limits: Limits): TreeManifest {
  const files = new Map<string, ManifestEntry>();
  let bytes = 0;
  let fileCount = 0;

  const walk = (dir: string, depth: number, prefix: string): void => {
    if (depth > MAX_TREE_DEPTH) throw new SkillError(400, "技能目录层级过深");
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === ".git") continue;
      const full = path.join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        throw new SkillError(400, `技能目录里包含符号链接，拒绝操作：${rel}`, { code: "symlink", path: rel });
      }
      if (entry.isDirectory()) {
        walk(full, depth + 1, rel);
        continue;
      }
      if (!entry.isFile()) continue;
      fileCount += 1;
      if (fileCount > limits.maxFiles * 4) {
        throw new SkillError(400, "技能目录文件过多，拒绝更新");
      }
      const content = fs.readFileSync(full);
      bytes += content.length;
      files.set(rel, { hash: sha256(content), size: content.length });
    }
  };

  walk(root, 0, "");
  return { files, bytes, fileCount };
}

function manifestDigest(manifest: TreeManifest): string {
  const hash = createHash("sha256");
  const entries = [...manifest.files.entries()].sort(([a], [b]) => a.localeCompare(b));
  for (const [rel, info] of entries) {
    hash.update(rel);
    hash.update("\0");
    hash.update(info.hash);
    hash.update("\n");
  }
  return `sha256:${hash.digest("hex")}`;
}

function diffManifests(
  before: TreeManifest,
  after: TreeManifest,
  commitBefore?: string,
  commitAfter?: string,
): SkillChangeSummary {
  const added: string[] = [];
  const modified: string[] = [];
  const removed: string[] = [];
  let unchanged = 0;
  for (const [rel, info] of after.files) {
    const prev = before.files.get(rel);
    if (!prev) added.push(rel);
    else if (prev.hash !== info.hash) modified.push(rel);
    else unchanged += 1;
  }
  for (const rel of before.files.keys()) {
    if (!after.files.has(rel)) removed.push(rel);
  }
  const sort = (items: string[]): string[] => items.sort((a, b) => a.localeCompare(b));
  const summary: SkillChangeSummary = {
    added: sort(added),
    modified: sort(modified),
    removed: sort(removed),
    unchanged,
    bytesBefore: before.bytes,
    bytesAfter: after.bytes,
  };
  if (commitBefore) summary.commitBefore = commitBefore;
  if (commitAfter) summary.commitAfter = commitAfter;
  return summary;
}

/** 把 frontmatter 的 name 改写成目标目录名，保持页面显示和目录一致。 */
function rewriteSkillName(content: string, name: string): string {
  const match = /^(---\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$))/.exec(content);
  if (!match) return content;
  const head = match[1] ?? "";
  const body = match[2] ?? "";
  const tail = match[3] ?? "";
  const renamed = /^(\s*name\s*:\s*).*$/m.test(body)
    ? body.replace(/^(\s*name\s*:\s*).*$/m, `$1${name}`)
    : `name: ${name}\n${body}`;
  return `${head}${renamed}${tail}${content.slice(match[0].length)}`;
}

/* -------------------------------------------------------------------------- */
/* 技能目录替换与备份                                                          */
/* -------------------------------------------------------------------------- */

function stagedPath(root: string): string {
  return path.join(root, `.qubius-install-${process.pid}-${randomUUID()}`);
}

/** dataDir 是可信目录；域 id 里的冒号等字符在路径里换成下划线。 */
function skillBackupBase(dataDir: string, domainId: string, dir: string): string {
  const domainSegment = domainId.replace(/[^A-Za-z0-9._-]/g, "_");
  return path.join(dataDir, BACKUP_DIR, domainSegment, dir);
}

function nextBackupPath(base: string, now: Date): string {
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  let candidate = path.join(base, stamp);
  let index = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(base, `${stamp}-${index}`);
    index += 1;
  }
  return candidate;
}

/** 跨文件系统时 rename 会 EXDEV；退化为复制 + 删除，失败时清理半成品。 */
function movePath(from: string, to: string): void {
  try {
    fs.renameSync(from, to);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
  }
  fs.cpSync(from, to, { recursive: true, force: false, errorOnExist: true });
  try {
    fs.rmSync(from, { recursive: true });
  } catch (error) {
    fs.rmSync(to, { recursive: true, force: true });
    throw error;
  }
}

/**
 * 把暂存目录原子地换到目标位置。已有目录先移到备份位置；
 * 第二次 rename 失败时把备份移回去，避免技能目录突然消失。
 */
function commitStaged(
  root: string,
  dir: string,
  staged: string,
  now: Date,
  backupBase: string,
): { backup?: string } {
  const target = path.join(root, dir);
  let existing: fs.Stats | null = null;
  try {
    existing = fs.lstatSync(target);
  } catch {
    existing = null;
  }
  if (existing?.isSymbolicLink()) {
    throw new SkillError(400, "目标技能目录是符号链接，拒绝覆盖");
  }
  if (existing && !existing.isDirectory()) {
    throw new SkillError(409, `目标位置已存在同名文件：${dir}`);
  }
  let backup: string | undefined;
  if (existing) {
    backup = nextBackupPath(backupBase, now);
    movePath(target, backup);
  }
  try {
    fs.renameSync(staged, target);
  } catch (error) {
    if (backup) {
      try {
        movePath(backup, target);
      } catch {
        // 恢复失败时保留原始错误，备份目录还在磁盘上。
      }
    }
    throw error;
  }
  return backup ? { backup } : {};
}

function removeIfExists(target: string): void {
  try {
    fs.rmSync(target, { recursive: true, force: true });
  } catch {
    // 清理临时目录失败不影响主流程。
  }
}

/* -------------------------------------------------------------------------- */
/* 安装记录                                                                    */
/* -------------------------------------------------------------------------- */

interface RecordsFile {
  version: 1;
  installs: Record<string, SkillInstallRecord>;
}

function recordsFile(dataDir: string): string {
  return path.join(dataDir, RECORD_FILE);
}

export function loadInstalledSkills(options: SkillRegistryOptions): Record<string, SkillInstallRecord> {
  const file = recordsFile(options.dataDir);
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const raw = (parsed as Record<string, unknown>).installs;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, SkillInstallRecord> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const record = validRecord(key, value);
    if (record) out[record.id] = record;
  }
  return out;
}

function validRecord(key: string, value: unknown): SkillInstallRecord | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const item = value as Record<string, unknown>;
  const domain = item.domain;
  const dir = item.dir;
  if (typeof domain !== "string" || typeof dir !== "string" || !SKILL_DIR_RE.test(dir)) return undefined;
  if (key !== skillKey(domain, dir)) return undefined;
  const source = item.source;
  if (!source || typeof source !== "object" || Array.isArray(source)) return undefined;
  const sourceRecord = source as Record<string, unknown>;
  let parsedSource: SkillInstallSource;
  const subdir = typeof sourceRecord.subdir === "string" ? normalizeSubdirSafe(sourceRecord.subdir) : undefined;
  if (sourceRecord.type === "git" && typeof sourceRecord.url === "string" && sourceRecord.url) {
    const ref = typeof sourceRecord.ref === "string" ? normalizeRefSafe(sourceRecord.ref) : undefined;
    parsedSource = {
      type: "git",
      url: sourceRecord.url,
      ...(ref ? { ref } : {}),
      ...(subdir ? { subdir } : {}),
    };
  } else if (sourceRecord.type === "local" && typeof sourceRecord.path === "string" && sourceRecord.path) {
    parsedSource = { type: "local", path: sourceRecord.path, ...(subdir ? { subdir } : {}) };
  } else {
    return undefined;
  }
  const installedAt = typeof item.installedAt === "string" ? item.installedAt : "";
  const updatedAt = typeof item.updatedAt === "string" ? item.updatedAt : "";
  const digest = typeof item.digest === "string" ? item.digest : "";
  if (!installedAt || !updatedAt || !digest) return undefined;
  const name = typeof item.name === "string" && item.name ? item.name : dir;
  const record: SkillInstallRecord = {
    id: skillKey(domain, dir),
    domain,
    dir,
    name,
    source: parsedSource,
    installedAt,
    updatedAt,
    digest,
    fileCount: numberOr(item.fileCount, 0),
    bytes: numberOr(item.bytes, 0),
  };
  if (typeof item.commit === "string" && item.commit) record.commit = item.commit;
  const changes = validChanges(item.lastChanges);
  if (changes) record.lastChanges = changes;
  return record;
}

function normalizeSubdirSafe(raw: string): string | undefined {
  try {
    return normalizeSubdir(raw);
  } catch {
    return undefined;
  }
}

function normalizeRefSafe(raw: string): string | undefined {
  try {
    return normalizeRef(raw);
  } catch {
    return undefined;
  }
}

function validChanges(value: unknown): SkillChangeSummary | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const item = value as Record<string, unknown>;
  const strings = (input: unknown): string[] | undefined =>
    Array.isArray(input) && input.every((entry) => typeof entry === "string")
      ? input as string[]
      : undefined;
  const added = strings(item.added);
  const modified = strings(item.modified);
  const removed = strings(item.removed);
  if (!added || !modified || !removed) return undefined;
  const summary: SkillChangeSummary = {
    added,
    modified,
    removed,
    unchanged: numberOr(item.unchanged, 0),
    bytesBefore: numberOr(item.bytesBefore, 0),
    bytesAfter: numberOr(item.bytesAfter, 0),
  };
  if (typeof item.commitBefore === "string") summary.commitBefore = item.commitBefore;
  if (typeof item.commitAfter === "string") summary.commitAfter = item.commitAfter;
  return summary;
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function saveInstalledSkills(
  dataDir: string,
  records: Record<string, SkillInstallRecord>,
): void {
  fs.mkdirSync(dataDir, { recursive: true });
  const body: RecordsFile = { version: 1, installs: records };
  const file = recordsFile(dataDir);
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(body, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    fs.chmodSync(temp, 0o600);
  } catch {
    // Windows 上 chmod 可能无效，文件仍只在 dataDir 里。
  }
  fs.renameSync(temp, file);
}

export function listInstalledSkills(options: SkillRegistryOptions): SkillInstallRecord[] {
  return Object.values(loadInstalledSkills(options)).sort((a, b) => a.id.localeCompare(b.id));
}

/* -------------------------------------------------------------------------- */
/* 安装 / 更新 / 卸载                                                          */
/* -------------------------------------------------------------------------- */

function targetDirName(explicit: string | undefined, frontmatterName: string): string {
  const name = (explicit ?? "").trim() || frontmatterName;
  if (!SKILL_DIR_RE.test(name)) {
    throw new SkillError(400, "技能目录名只能包含字母、数字、点、下划线和连字符，且不超过 64 个字符");
  }
  return name;
}

function uniqueDirName(root: string, dir: string): string {
  for (let index = 2; index < 1000; index += 1) {
    const candidate = `${dir.slice(0, 60)}-${index}`;
    try {
      fs.lstatSync(path.join(root, candidate));
    } catch {
      return candidate;
    }
  }
  return `${dir.slice(0, 50)}-${Date.now()}`;
}

/**
 * 从 Git 仓库或本地目录安装技能。
 *
 * 冲突处理：目标目录已存在时默认 409，并给出 suggestedName；调用方可以带
 * `overwrite: true` 覆盖（覆盖前同样会备份），或带新的 `name` 改名安装。
 */
export async function installSkill(
  options: SkillRegistryOptions,
  request: InstallSkillRequest,
): Promise<InstallSkillResult> {
  return withRegistryBusy(async () => {
    const source = parseInstallSource(options, request);
    const { domain, root } = writableSkillDomain(options.skills, request.domain ?? DEFAULT_DOMAIN);
    const limits = limitsOf(options);
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "qubius-skill-fetch-"));
    let staged: string | undefined;
    try {
      const fetched = await fetchSource(options, source, workDir);
      const skillMd = readSkillMd(fetched.skillRoot);
      validateSkillContent(skillMd);
      const meta = parseFrontmatter(skillMd);
      const frontmatterName = meta.name!;
      const dir = targetDirName(request.name, frontmatterName);
      const target = path.join(root, dir);

      let existing: fs.Stats | null = null;
      try {
        existing = fs.lstatSync(target);
      } catch {
        existing = null;
      }
      if (existing && !request.overwrite) {
        throw new SkillError(409, `技能目录 ${dir} 已存在；可以改名安装，或选择覆盖。`, {
          code: "skill-exists",
          existingDir: dir,
          suggestedName: uniqueDirName(root, dir),
        });
      }
      if (existing && existing.isSymbolicLink()) {
        throw new SkillError(400, "目标技能目录是符号链接，拒绝安装");
      }
      if (existing && !existing.isDirectory()) {
        throw new SkillError(409, `目标位置已存在同名文件：${dir}`);
      }

      fs.mkdirSync(root, { recursive: true });
      staged = stagedPath(root);
      const renamed = frontmatterName !== dir;
      const manifest = copySkillTree(
        fetched.skillRoot,
        staged,
        limits,
        renamed ? (content) => rewriteSkillName(content, dir) : undefined,
      );
      const { backup } = commitStaged(
        root,
        dir,
        staged,
        options.now?.() ?? new Date(),
        skillBackupBase(options.dataDir, domain.id, dir),
      );
      staged = undefined;

      const timestamp = nowIso(options);
      const record: SkillInstallRecord = {
        id: skillKey(domain.id, dir),
        domain: domain.id,
        dir,
        name: dir,
        source: {
          ...source,
          ...(fetched.subdir ? { subdir: fetched.subdir } : {}),
        } as SkillInstallSource,
        ...(fetched.commit ? { commit: fetched.commit } : {}),
        installedAt: timestamp,
        updatedAt: timestamp,
        digest: manifestDigest(manifest),
        fileCount: manifest.fileCount,
        bytes: manifest.bytes,
      };
      const records = loadInstalledSkills(options);
      records[record.id] = record;
      saveInstalledSkills(options.dataDir, records);

      const skill = readSkill(options.skills, domain.id, dir).skill;
      return { skill, record, renamed, ...(backup ? { backup } : {}) };
    } finally {
      removeIfExists(workDir);
      if (staged) removeIfExists(staged);
    }
  });
}

function readSkillMd(skillRoot: string): string {
  const file = path.join(skillRoot, "SKILL.md");
  try {
    if (!fs.lstatSync(file).isFile()) throw new Error("not a file");
    return fs.readFileSync(file, "utf8");
  } catch {
    throw new SkillError(400, "技能目录里没有可读的 SKILL.md");
  }
}

/**
 * 重新拉取上游并覆盖已安装技能。
 *
 * - 本地目录内容与安装记录里的摘要不一致时，默认 409（code=local-modified）；
 *   调用方确认后带 `force: true` 覆盖，本地修改会先进备份。
 * - 上游内容没有变化时不重写目录，只返回 changed=false。
 */
export async function updateInstalledSkill(
  options: SkillRegistryOptions,
  request: UpdateSkillRequest,
): Promise<UpdateSkillResult> {
  return withRegistryBusy(async () => {
    if (!SKILL_DIR_RE.test(request.dir)) throw new SkillError(400, "技能名不合法");
    const records = loadInstalledSkills(options);
    const id = skillKey(request.domain, request.dir);
    const record = records[id];
    if (!record) {
      throw new SkillError(404, "这个技能不是由 qubius 安装的，不能自动更新", { code: "not-installed" });
    }
    const { domain, root } = writableSkillDomain(options.skills, request.domain);
    const target = path.join(root, request.dir);
    let existing: fs.Stats | null = null;
    try {
      existing = fs.lstatSync(target);
    } catch {
      existing = null;
    }
    if (!existing || !existing.isDirectory() || existing.isSymbolicLink()) {
      throw new SkillError(404, "已安装的技能目录不存在，请重新安装", { code: "missing" });
    }
    const limits = limitsOf(options);
    const current = scanInstalledTree(target, limits);
    const currentDigest = manifestDigest(current);
    const localModified = currentDigest !== record.digest;
    if (localModified && !request.force) {
      throw new SkillError(409, "技能目录里有本地修改；继续更新会覆盖这些修改（覆盖前会备份）。", {
        code: "local-modified",
      });
    }

    const source = sourceFromRecord(record);
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "qubius-skill-fetch-"));
    let staged: string | undefined;
    try {
      const fetched = await fetchSource(options, source, workDir);
      const skillMd = readSkillMd(fetched.skillRoot);
      validateSkillContent(skillMd);
      const meta = parseFrontmatter(skillMd);
      // 安装时目录名是权威值；上游改了 frontmatter name 也保持目录稳定。
      const dir = request.dir;
      const renamed = meta.name !== dir;

      staged = stagedPath(root);
      const manifest = copySkillTree(
        fetched.skillRoot,
        staged,
        limits,
        renamed ? (content) => rewriteSkillName(content, dir) : undefined,
      );
      const changes = diffManifests(current, manifest, record.commit, fetched.commit);
      const digest = manifestDigest(manifest);
      // 与“当前磁盘内容”比较：只有内容确实一致才跳过重写。
      // 本地改过又 force 时即使上游没变，也会恢复成上游版本（先备份）。
      const sameContent = digest === currentDigest;
      const timestamp = nowIso(options);

      if (sameContent) {
        // 内容没变：只更新记录里的 commit/检查时间，不重写目录也不备份。
        const next: SkillInstallRecord = {
          ...record,
          source: {
            ...source,
            ...(fetched.subdir ? { subdir: fetched.subdir } : {}),
          } as SkillInstallSource,
          ...(fetched.commit ? { commit: fetched.commit } : {}),
          updatedAt: timestamp,
        };
        records[id] = next;
        saveInstalledSkills(options.dataDir, records);
        return {
          skill: readSkill(options.skills, domain.id, dir).skill,
          record: next,
          changed: false,
          changes,
        };
      }

      const { backup } = commitStaged(
        root,
        dir,
        staged,
        options.now?.() ?? new Date(),
        skillBackupBase(options.dataDir, domain.id, dir),
      );
      staged = undefined;
      const next: SkillInstallRecord = {
        ...record,
        source: {
          ...source,
          ...(fetched.subdir ? { subdir: fetched.subdir } : {}),
        } as SkillInstallSource,
        ...(fetched.commit ? { commit: fetched.commit } : {}),
        name: dir,
        updatedAt: timestamp,
        digest,
        fileCount: manifest.fileCount,
        bytes: manifest.bytes,
        lastChanges: changes,
      };
      records[id] = next;
      saveInstalledSkills(options.dataDir, records);
      return {
        skill: readSkill(options.skills, domain.id, dir).skill,
        record: next,
        changed: true,
        changes,
        ...(backup ? { backup } : {}),
      };
    } finally {
      removeIfExists(workDir);
      if (staged) removeIfExists(staged);
    }
  });
}

/**
 * 卸载由 qubius 安装的技能。
 *
 * 只删除安装记录里登记过的 `<域>/<目录>`；目录是符号链接或记录不匹配时拒绝，
 * 防止把用户手写技能或链接目标删掉。目录已经不存在时只清理记录。
 */
export function uninstallInstalledSkill(
  options: SkillRegistryOptions,
  request: UninstallSkillRequest,
): UninstallSkillResult {
  if (registryBusy) throw new SkillError(409, "已有技能安装或更新在进行，请稍后再试", { code: "busy" });
  const { domain, dir } = request;
  if (!SKILL_DIR_RE.test(dir)) throw new SkillError(400, "技能名不合法");
  const records = loadInstalledSkills(options);
  const id = skillKey(domain, dir);
  const record = records[id];
  if (!record) {
    throw new SkillError(404, "这个技能不是由 qubius 安装的，不能卸载", { code: "not-installed" });
  }
  const { root } = writableSkillDomain(options.skills, domain);
  const target = path.join(root, dir);
  if (!isInside(root, target)) throw new SkillError(400, "技能路径越界");
  let existing: fs.Stats | null = null;
  try {
    existing = fs.lstatSync(target);
  } catch {
    existing = null;
  }
  if (existing?.isSymbolicLink()) {
    throw new SkillError(400, "技能目录是符号链接，拒绝卸载");
  }
  if (existing && !existing.isDirectory()) {
    throw new SkillError(409, "技能路径不是目录，拒绝卸载");
  }
  if (existing) {
    // “记录匹配”不只要求 key 一致，还要求内容仍是 qubius 安装的那一份；
    // 用户可能已经删掉安装内容、在原目录放了手写技能，不能直接误删。
    const current = scanInstalledTree(target, limitsOf(options));
    if (manifestDigest(current) !== record.digest && !request.force) {
      throw new SkillError(
        409,
        "技能目录内容与安装记录不一致（可能有本地修改）；确认后可以强制卸载。",
        { code: "local-modified" },
      );
    }
    fs.rmSync(target, { recursive: true, force: true });
  }
  delete records[id];
  saveInstalledSkills(options.dataDir, records);
  return { removed: existing !== null, record };
}
