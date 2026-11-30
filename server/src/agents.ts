import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "./atomic-file.js";
import { isEffort, type Effort, type SessionCore } from "./types.js";

export const MAX_AGENTS = 100;
export const MAX_NAME_LENGTH = 64;
export const MAX_DESCRIPTION_LENGTH = 500;
export const MAX_INSTRUCTIONS_LENGTH = 8_000;
/** providerId / model 只做格式校验；它们是否真的存在留到新建会话时再查。 */
const MAX_REF_LENGTH = 200;

/** 可复用的 agent 身份：指令会在运行时注入系统提示，其余字段是新建会话的默认配置。 */
export interface AgentProfile {
  id: string;
  name: string;
  description?: string;
  instructions: string;
  providerId?: string;
  model?: string;
  effort?: Effort;
  createdAt: string;
  updatedAt: string;
}

/** 请求体里的原始字段：JSON 不可信，所有类型检查都放在校验函数里。 */
export type AgentInput = Partial<
  Record<"name" | "description" | "instructions" | "providerId" | "model" | "effort", unknown>
>;

interface AgentFields {
  name: string;
  description?: string;
  instructions: string;
  providerId?: string;
  model?: string;
  effort?: Effort;
}

/** 自带状态码的错误：路由模块不依赖 http.ts 的 HttpError，避免循环引用。 */
export class AgentError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "AgentError";
  }
}

/** 按字符（而不是 UTF-16 单元）计长，中文和 emoji 的上限才符合直觉。 */
function charLength(text: string): number {
  return Array.from(text).length;
}

function requiredText(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || !value.trim()) throw new AgentError(400, `${field}不能为空`);
  const text = value.trim();
  if (charLength(text) > max) throw new AgentError(400, `${field}太长（最多 ${max} 字）`);
  return text;
}

/** 可选文本：缺省、null、空串都表示「没有」，PATCH 时也借此清除字段。 */
function optionalText(value: unknown, field: string, max: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new AgentError(400, `${field}必须是字符串`);
  const text = value.trim();
  if (!text) return undefined;
  if (charLength(text) > max) throw new AgentError(400, `${field}太长（最多 ${max} 字）`);
  return text;
}

function optionalRef(value: unknown, field: string): string | undefined {
  const text = optionalText(value, field, MAX_REF_LENGTH);
  if (text !== undefined && Array.from(text).some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)) {
    throw new AgentError(400, `${field}含有不允许的字符`);
  }
  return text;
}

function optionalEffort(value: unknown): Effort | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (!isEffort(value)) throw new AgentError(400, "effort 必须是 low、medium、high、xhigh 或 max");
  return value;
}

/** 创建、更新和读盘共用同一套规则，保证落盘的数据一定能被重新读回。 */
export function normalizeAgentFields(input: AgentInput): AgentFields {
  const name = requiredText(input.name, "名称", MAX_NAME_LENGTH);
  const description = optionalText(input.description, "描述", MAX_DESCRIPTION_LENGTH);
  const instructions = requiredText(input.instructions, "指令", MAX_INSTRUCTIONS_LENGTH);
  const providerId = optionalRef(input.providerId, "providerId");
  const model = optionalRef(input.model, "model");
  // 模型名只在某个接口下才有意义；单独存着会在套用默认值时产生歧义。
  if (model !== undefined && providerId === undefined) {
    throw new AgentError(400, "设置默认模型前要先选择接口");
  }
  const effort = optionalEffort(input.effort);
  return {
    name,
    ...(description === undefined ? {} : { description }),
    instructions,
    ...(providerId === undefined ? {} : { providerId }),
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
  };
}

function normalizeTimestamp(value: unknown): string {
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) throw new Error("时间格式不对");
  return new Date(value).toISOString();
}

function readStored(value: unknown): AgentProfile {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("agent 格式不对");
  const record = value as Record<string, unknown>;
  if (typeof record.id !== "string" || !record.id.trim()) throw new Error("id 无效");
  return {
    id: record.id.trim(),
    ...normalizeAgentFields(record),
    createdAt: normalizeTimestamp(record.createdAt),
    updatedAt: normalizeTimestamp(record.updatedAt),
  };
}

const AGENT_KEYS = ["name", "description", "instructions", "providerId", "model", "effort"] as const;

/** 列表与持久化顺序：创建时间升序，同一时刻按 id。 */
function compareAgents(a: AgentProfile, b: AgentProfile): number {
  const byCreated = a.createdAt.localeCompare(b.createdAt);
  return byCreated !== 0 ? byCreated : a.id.localeCompare(b.id);
}

/** agents.json 的读写。所有写操作立即原子落盘，落盘失败时回滚内存。 */
export class AgentStore {
  private agents = new Map<string, AgentProfile>();
  private revision = 0;
  private readonly file: string;

  constructor(dataDir: string, private readonly now: () => Date = () => new Date()) {
    this.file = path.join(dataDir, "agents.json");
    this.load();
  }

  /** 每次增删改后递增，运行时据此让进行中的会话在下一轮重启 query、读到新指令。 */
  version(): number {
    return this.revision;
  }

  private load(): void {
    if (!fs.existsSync(this.file)) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(this.file, "utf8"));
    } catch {
      throw new Error(`无法读取 agent 档案文件 ${this.file}`);
    }
    if (!Array.isArray(parsed)) throw new Error(`无法读取 agent 档案文件 ${this.file}`);
    // 单条坏数据只跳过并告警（不打印内容）；整份文件坏掉才报错，由 index.ts 降级。
    for (const item of parsed) {
      try {
        const agent = readStored(item);
        if (this.agents.size >= MAX_AGENTS) throw new Error("超过 agent 数量上限");
        this.agents.set(agent.id, agent);
      } catch (error) {
        console.warn(
          `跳过无法读取的 agent 条目 ${this.file}: ${error instanceof Error ? error.message : "格式不对"}`,
        );
      }
    }
  }

  private persist(): void {
    writeFileAtomic(this.file, JSON.stringify(this.list(), null, 2), { mode: 0o600 });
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

  list(): AgentProfile[] {
    return [...this.agents.values()].sort(compareAgents).map((agent) => ({ ...agent }));
  }

  get(id: string): AgentProfile | undefined {
    const agent = this.agents.get(id);
    return agent ? { ...agent } : undefined;
  }

  create(input: AgentInput): AgentProfile {
    const fields = normalizeAgentFields(input);
    if (this.agents.size >= MAX_AGENTS) {
      throw new AgentError(400, `agent 最多 ${MAX_AGENTS} 个，请先删除不用的`);
    }
    const at = this.now().toISOString();
    const agent: AgentProfile = { id: randomUUID(), ...fields, createdAt: at, updatedAt: at };
    this.commit(
      () => {
        this.agents.set(agent.id, agent);
      },
      () => {
        this.agents.delete(agent.id);
      },
    );
    return { ...agent };
  }

  /** PATCH 语义：没给的字段保持原值；可选字段传 null 或空串表示清除。 */
  update(id: string, patch: AgentInput): AgentProfile {
    const current = this.agents.get(id);
    if (!current) throw new AgentError(404, "找不到 agent");
    const merged: AgentInput = { ...current };
    for (const key of AGENT_KEYS) {
      if (patch[key] !== undefined) merged[key] = patch[key];
    }
    // 合并后整体重新校验，避免「只改 providerId 却留着旧接口的 model」这类半截状态。
    const fields = normalizeAgentFields(merged);
    const next: AgentProfile = {
      id: current.id,
      ...fields,
      createdAt: current.createdAt,
      updatedAt: this.now().toISOString(),
    };
    this.commit(
      () => {
        this.agents.set(id, next);
      },
      () => {
        this.agents.set(id, current);
      },
    );
    return { ...next };
  }

  remove(id: string): boolean {
    const current = this.agents.get(id);
    if (!current) return false;
    this.commit(
      () => {
        this.agents.delete(id);
      },
      () => {
        this.agents.set(id, current);
      },
    );
    return true;
  }
}

/** 注入系统提示的文本；没有描述时省略那一行，避免出现空行夹缝。 */
export function formatAgentPrompt(agent: AgentProfile): string {
  const lines = [`## Agent 档案：${agent.name}`];
  if (agent.description) lines.push(agent.description);
  lines.push("", agent.instructions);
  return lines.join("\n");
}

/**
 * 运行时的 promptContext 依赖。每次都按 id 现查：agent 被删除后会话不报错，
 * 只是不再注入指令（同时 version 变化会让进行中的会话下一轮重启并去掉旧指令）。
 */
export function createAgentPromptContext(store: AgentStore): {
  text(session: SessionCore): string | undefined;
  version(): number;
} {
  return {
    text: (session) => {
      if (!session.agentId) return undefined;
      const agent = store.get(session.agentId);
      return agent ? formatAgentPrompt(agent) : undefined;
    },
    version: () => store.version(),
  };
}
