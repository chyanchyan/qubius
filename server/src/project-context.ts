import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "./atomic-file.js";
import type { SessionCore } from "./types.js";

export const MAX_CONTEXT_LENGTH = 20_000;
export const MAX_RESOURCES = 20;
export const MAX_RESOURCE_LENGTH = 500;

/** 某个项目的持久上下文：每次启动 query 时注入系统提示。 */
export interface ProjectContextRecord {
  text: string;
  /** 资料路径或链接，只作为提示交给模型，服务端不读取文件内容。 */
  resources: string[];
  /** 空串表示从未保存过（GET 没有记录时的占位）。 */
  updatedAt: string;
}

/** 请求体里的原始字段：JSON 不可信，类型检查全部放在校验函数里。 */
export type ProjectContextInput = Partial<Record<"text" | "resources", unknown>>;

/** 自带状态码的错误：路由模块不依赖 http.ts 的 HttpError，避免循环引用。 */
export class ProjectContextError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "ProjectContextError";
  }
}

/** 按字符（而不是 UTF-16 单元）计长，中文和 emoji 的上限才符合直觉。 */
function charLength(text: string): number {
  return Array.from(text).length;
}

function hasControlChar(text: string): boolean {
  return Array.from(text).some((ch) => {
    const code = ch.charCodeAt(0);
    return code < 32 || code === 127;
  });
}

/**
 * 校验并规整上下文字段。空文本 + 空数组是合法输入，表示清除这个项目的上下文。
 * 资料逐条 trim、去空、去重（保留首次出现的顺序），并拒绝控制字符：
 * 它们会破坏注入文本里「- <资料>」的行结构。
 */
export function normalizeProjectContext(input: ProjectContextInput): {
  text: string;
  resources: string[];
} {
  const raw = input.text;
  if (raw !== undefined && raw !== null && typeof raw !== "string") {
    throw new ProjectContextError(400, "上下文必须是字符串");
  }
  const text = typeof raw === "string" ? raw.trim() : "";
  if (charLength(text) > MAX_CONTEXT_LENGTH) {
    throw new ProjectContextError(400, `上下文太长（最多 ${MAX_CONTEXT_LENGTH} 字）`);
  }

  const list = input.resources;
  if (list !== undefined && list !== null && !Array.isArray(list)) {
    throw new ProjectContextError(400, "资料必须是数组");
  }
  const resources: string[] = [];
  for (const item of Array.isArray(list) ? list : []) {
    if (typeof item !== "string") throw new ProjectContextError(400, "资料必须是字符串");
    const value = item.trim();
    if (!value) continue;
    if (charLength(value) > MAX_RESOURCE_LENGTH) {
      throw new ProjectContextError(400, `单条资料太长（最多 ${MAX_RESOURCE_LENGTH} 字）`);
    }
    if (hasControlChar(value)) throw new ProjectContextError(400, "资料含有不允许的字符");
    if (resources.includes(value)) continue;
    if (resources.length >= MAX_RESOURCES) {
      throw new ProjectContextError(400, `资料最多 ${MAX_RESOURCES} 条`);
    }
    resources.push(value);
  }
  return { text, resources };
}

/** 没有记录时对外的统一形状：前端不需要区分「没存过」和「存了空的」。 */
export function emptyProjectContext(): ProjectContextRecord {
  return { text: "", resources: [], updatedAt: "" };
}

function normalizeTimestamp(value: unknown): string {
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) throw new Error("时间格式不对");
  return new Date(value).toISOString();
}

function readStored(value: unknown): { text: string; resources: string[]; updatedAt: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("项目上下文格式不对");
  const record = value as Record<string, unknown>;
  const { text, resources } = normalizeProjectContext(record);
  return { text, resources, updatedAt: normalizeTimestamp(record.updatedAt) };
}

/** 项目 id 的格式与 config.yaml 一致；读盘时顺带挡掉被改坏的 key。 */
const PROJECT_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

/**
 * 注入系统提示的文本。两段分别独立：只有上下文、只有资料、两者都有都要正确，
 * 哪一段为空就不输出它的标题，避免给模型留下空标题这种噪声。
 * 资料只给路径或链接，不读取文件内容——是否打开由模型自己用工具决定。
 */
export function formatProjectContextPrompt(
  projectName: string,
  record: { text: string; resources: string[] },
): string | undefined {
  const sections: string[] = [];
  if (record.text) sections.push(`## 项目上下文：${projectName}\n${record.text}`);
  if (record.resources.length > 0) {
    sections.push(["## 项目资料", ...record.resources.map((item) => `- ${item}`)].join("\n"));
  }
  return sections.length > 0 ? sections.join("\n\n") : undefined;
}

/** 多段注入文本的拼接：跳过空段，用空行分隔，全空时返回 undefined（不注入）。 */
export function joinPromptSections(sections: (string | undefined)[]): string | undefined {
  const parts = sections.filter((section): section is string => Boolean(section && section.trim()));
  return parts.length > 0 ? parts.join("\n\n") : undefined;
}

/** project-context.json 的读写：map projectId → 记录，写操作立即原子落盘。 */
export class ProjectContextStore {
  private contexts = new Map<string, ProjectContextRecord>();
  private revision = 0;
  private readonly file: string;

  constructor(dataDir: string, private readonly now: () => Date = () => new Date()) {
    this.file = path.join(dataDir, "project-context.json");
    this.load();
  }

  /** 每次保存后递增，运行时据此让进行中的会话在下一轮重启 query、读到新上下文。 */
  version(): number {
    return this.revision;
  }

  private load(): void {
    if (!fs.existsSync(this.file)) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(this.file, "utf8"));
    } catch {
      throw new Error(`无法读取项目上下文文件 ${this.file}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`无法读取项目上下文文件 ${this.file}`);
    }
    // 单条坏数据只跳过并告警（不打印内容）；整份文件坏掉才报错，由 index.ts 降级。
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      try {
        if (!PROJECT_ID_RE.test(id)) throw new Error("项目 id 无效");
        this.contexts.set(id, readStored(value));
      } catch (error) {
        console.warn(
          `跳过无法读取的项目上下文条目 ${this.file}: ${error instanceof Error ? error.message : "格式不对"}`,
        );
      }
    }
  }

  private persist(): void {
    // 按 id 排序落盘，避免同样的内容因为插入顺序不同产生无意义的文件变化。
    const data: Record<string, ProjectContextRecord> = {};
    for (const id of [...this.contexts.keys()].sort()) {
      data[id] = this.contexts.get(id)!;
    }
    writeFileAtomic(this.file, JSON.stringify(data, null, 2), { mode: 0o600 });
  }

  /** 先改内存再落盘；写盘失败时回滚并重新抛出，成功后才递增版本。 */
  private commit(apply: () => void, rollback: () => void): void {
    apply();
    try {
      this.persist();
    } catch (error) {
      rollback();
      throw error;
    }
    this.revision += 1;
  }

  /** 没有记录时返回 undefined；对外的空形状由路由用 emptyProjectContext() 补。 */
  get(projectId: string): ProjectContextRecord | undefined {
    const record = this.contexts.get(projectId);
    return record ? { ...record, resources: [...record.resources] } : undefined;
  }

  /** 保存（整体替换）。文本和资料都为空时删除记录，等价于清除。 */
  set(projectId: string, input: ProjectContextInput): ProjectContextRecord {
    const { text, resources } = normalizeProjectContext(input);
    const current = this.contexts.get(projectId);
    if (!text && resources.length === 0) {
      // 本来就没有记录时不写盘，也不动版本号：避免空保存白白重启进行中的会话。
      if (!current) return emptyProjectContext();
      this.commit(
        () => {
          this.contexts.delete(projectId);
        },
        () => {
          this.contexts.set(projectId, current);
        },
      );
      return emptyProjectContext();
    }
    const next: ProjectContextRecord = { text, resources, updatedAt: this.now().toISOString() };
    this.commit(
      () => {
        this.contexts.set(projectId, next);
      },
      () => {
        if (current) this.contexts.set(projectId, current);
        else this.contexts.delete(projectId);
      },
    );
    return { ...next, resources: [...next.resources] };
  }
}

/**
 * 运行时的 promptContext 依赖：同时注入 agent 指令和项目上下文。
 * 两个来源都每次现查，被删除后会话不报错，只是不再注入；version 取两个 store 之和，
 * 任一侧变化都会让进行中的会话在下一轮重启 query 并读到新内容。
 */
export function createPromptContext(deps: {
  agentText?: (session: SessionCore) => string | undefined;
  agentVersion?: () => number;
  contexts?: ProjectContextStore;
  projectName: (projectId: string) => string | undefined;
}): { text(session: SessionCore): string | undefined; version(): number } {
  return {
    text: (session) => joinPromptSections([
      deps.agentText?.(session),
      projectSection(deps, session.projectId),
    ]),
    version: () => (deps.agentVersion?.() ?? 0) + (deps.contexts?.version() ?? 0),
  };
}

function projectSection(
  deps: { contexts?: ProjectContextStore; projectName: (projectId: string) => string | undefined },
  projectId: string,
): string | undefined {
  const record = deps.contexts?.get(projectId);
  if (!record) return undefined;
  // 项目可能已从配置里移除；用 id 兜底，标题总比空着好读。
  return formatProjectContextPrompt(deps.projectName(projectId) ?? projectId, record);
}
