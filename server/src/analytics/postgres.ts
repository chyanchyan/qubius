import { Pool } from "pg";

import { clipText, dsnTarget, redactSecrets, stripNul } from "./sanitize.js";
import type { AnalyticsEvent, AnalyticsSink, PostgresTestResult } from "./types.js";

/**
 * PostgreSQL sink：独立的有界连接池 + 批量写入。
 *
 * 这里只负责「把一批清洗过的事件写进表里」，以及连接探活和建表；重试、
 * 丢弃和状态机都由 AnalyticsService 决定。错误对象原样抛出，保留 pg 的
 * SQLSTATE（error.code），方便上层按 22xxx / 42xxx / 08xxx 分类。
 */

const DDL_LOCK_KEY = "qubius_analytics_ddl";

const CREATE_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS qubius_events (
  event_id text PRIMARY KEY,
  schema_version smallint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL,
  ingested_at timestamptz NOT NULL DEFAULT now(),
  instance text NOT NULL,
  machine text NOT NULL DEFAULT '',
  event_type text NOT NULL,
  session_id text NOT NULL,
  project_id text,
  turn_id text,
  subagent_id text,
  workflow text,
  provider_id text,
  provider_name text,
  model text,
  effort text,
  role text,
  status text,
  tool_name text,
  input_tokens bigint NOT NULL DEFAULT 0,
  output_tokens bigint NOT NULL DEFAULT 0,
  cache_read_tokens bigint NOT NULL DEFAULT 0,
  cache_write_tokens bigint NOT NULL DEFAULT 0,
  duration_ms integer,
  ttft_ms integer,
  prompt_chars integer,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb
)`;

/**
 * 已有库补列：老版本建的表没有 machine。DEFAULT '' 让历史行表示「来源未知」，
 * 并且以后漏填时也不会违反 NOT NULL。
 */
const ADD_MACHINE_COLUMN_SQL = `
ALTER TABLE qubius_events
  ADD COLUMN IF NOT EXISTS machine text NOT NULL DEFAULT ''`;

const CREATE_INDEXES = [
  `CREATE INDEX IF NOT EXISTS qubius_events_created_at_idx ON qubius_events (created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS qubius_events_session_created_idx ON qubius_events (session_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS qubius_events_type_model_created_idx ON qubius_events (event_type, model, created_at DESC)`,
];

/** 单条写入的列定义，与 CREATE TABLE 中的列一一对应。 */
const INSERT_SQL = `
INSERT INTO qubius_events (
  event_id, schema_version, created_at, instance, machine, event_type, session_id,
  project_id, turn_id, subagent_id, workflow, provider_id, provider_name,
  model, effort, role, status, tool_name,
  input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
  duration_ms, ttft_ms, prompt_chars, detail
)
SELECT
  x.event_id, COALESCE(x.schema_version, 1), x.created_at, x.instance, x.machine, x.event_type,
  x.session_id, x.project_id, x.turn_id, x.subagent_id, x.workflow, x.provider_id,
  x.provider_name, x.model, x.effort, x.role, x.status, x.tool_name,
  COALESCE(x.input_tokens, 0), COALESCE(x.output_tokens, 0),
  COALESCE(x.cache_read_tokens, 0), COALESCE(x.cache_write_tokens, 0),
  x.duration_ms, x.ttft_ms, x.prompt_chars, COALESCE(x.detail, '{}'::jsonb)
FROM jsonb_to_recordset($1::jsonb) AS x(
  event_id text, schema_version smallint, created_at timestamptz, instance text,
  machine text, event_type text, session_id text, project_id text, turn_id text, subagent_id text,
  workflow text, provider_id text, provider_name text, model text, effort text,
  role text, status text, tool_name text, input_tokens bigint, output_tokens bigint,
  cache_read_tokens bigint, cache_write_tokens bigint, duration_ms integer,
  ttft_ms integer, prompt_chars integer, detail jsonb
)
ON CONFLICT (event_id) DO NOTHING`;

interface DdlClient {
  query: (text: string, values?: unknown[]) => Promise<unknown>;
}

function isConcurrentCreateError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  const message = error instanceof Error ? error.message : String(error);
  if (code === "42P07") return true; // duplicate table
  if (code === "23505") {
    // 并发建表时 PostgreSQL 可能先在 pg_type / pg_class 的唯一索引上冲突。
    return /pg_type_typname_nsp_index|pg_class_relname_nsp_index|duplicate key value/i.test(
      message,
    );
  }
  return false;
}

/** 事件 -> jsonb_to_recordset 需要的 snake_case 行对象。 */
function toRow(event: AnalyticsEvent): Record<string, unknown> {
  return {
    event_id: event.eventId,
    schema_version: 1,
    created_at: event.createdAt,
    instance: event.instance ?? "",
    machine: event.machine ?? "",
    event_type: event.eventType,
    session_id: event.sessionId,
    project_id: event.projectId ?? null,
    turn_id: event.turnId ?? null,
    subagent_id: event.subagentId ?? null,
    workflow: event.workflow ?? null,
    provider_id: event.providerId ?? null,
    provider_name: event.providerName ?? null,
    model: event.model ?? null,
    effort: event.effort ?? null,
    role: event.role ?? null,
    status: event.status ?? null,
    tool_name: event.toolName ?? null,
    input_tokens: event.inputTokens ?? null,
    output_tokens: event.outputTokens ?? null,
    cache_read_tokens: event.cacheReadTokens ?? null,
    cache_write_tokens: event.cacheWriteTokens ?? null,
    duration_ms: event.durationMs ?? null,
    ttft_ms: event.ttftMs ?? null,
    prompt_chars: event.promptChars ?? null,
    detail: event.detail ?? {},
  };
}

/** 递归删除真实 U+0000，只处理字符串本身，不碰 JSON 转义序列。 */
function stripNulDeep(value: unknown): unknown {
  if (typeof value === "string") return stripNul(value);
  if (Array.isArray(value)) return value.map((item) => stripNulDeep(item));
  if (value !== null && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      result[stripNul(key)] = stripNulDeep(item);
    }
    return result;
  }
  return value;
}

/**
 * 把事件序列化成 jsonb_to_recordset 的 JSON 文本。
 *
 * 只在 stringify 之前对行对象递归删除真实 NUL；不能对序列化结果做
 * `\u0000` 转义序列替换，否则会把用户文本里字面的反斜杠 + u0000 也删掉，
 * 甚至破坏 JSON。导出用于单测。
 */
export function serializeRows(events: AnalyticsEvent[]): string {
  return JSON.stringify(events.map((event) => stripNulDeep(toRow(event))));
}

export class PostgresSink implements AnalyticsSink {
  private readonly pool: Pool;
  private initialized = false;

  constructor(url: string, _secrets: () => readonly string[] = () => []) {
    this.pool = new Pool({
      connectionString: url,
      max: 2,
      connectionTimeoutMillis: 3000,
      idleTimeoutMillis: 30_000,
      statement_timeout: 5000,
      application_name: "qubius-analytics",
    });
    // 空闲连接断开时 Pool 会 emit error；没有人监听会让进程崩溃。
    this.pool.on("error", () => {
      // 真正的写入错误会在 write() 里抛给 service 分类处理。
    });
  }

  /** 建表 + 索引；用 advisory lock 串行化多个实例的 DDL。 */
  async init(): Promise<void> {
    const client = await this.pool.connect();
    let locked = false;
    try {
      await client.query("SELECT pg_advisory_lock(hashtext($1))", [DDL_LOCK_KEY]);
      locked = true;
      await this.runDdl(client, CREATE_TABLE_SQL);
      // 老库可能已有表但没有 machine 列；每次初始化都尝试补列。
      await this.runDdl(client, ADD_MACHINE_COLUMN_SQL);
      for (const sql of CREATE_INDEXES) await this.runDdl(client, sql);
      this.initialized = true;
    } finally {
      if (locked) {
        try {
          await client.query("SELECT pg_advisory_unlock(hashtext($1))", [DDL_LOCK_KEY]);
        } catch {
          // 解锁失败不影响结果；连接释放时锁会自动释放。
        }
      }
      client.release();
    }
  }

  private async runDdl(client: DdlClient, sql: string): Promise<void> {
    try {
      await client.query(sql);
    } catch (error) {
      // 另一个实例抢先建好对象时，视为已存在继续。
      if (isConcurrentCreateError(error)) return;
      throw error;
    }
  }

  async write(events: AnalyticsEvent[]): Promise<void> {
    if (events.length === 0) return;
    await this.pool.query(INSERT_SQL, [serializeRows(events)]);
    this.initialized = true;
  }

  async probe(): Promise<void> {
    const result = await this.pool.query<{ exists: boolean }>(
      "SELECT 1 AS ok, to_regclass('qubius_events') IS NOT NULL AS exists",
    );
    if (result.rows[0]?.exists !== true) {
      // 探活只做轻量检查，不在这里执行 DDL；建表交给 init / 写入路径。
      const error = new Error("qubius_events 表不存在") as Error & { code: string };
      error.code = "QUBIUS_TABLE_MISSING";
      throw error;
    }
    this.initialized = true;
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  /** 仅测试使用：确认是否已经成功建表。 */
  get isInitialized(): boolean {
    return this.initialized;
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

/**
 * 测试候选项 DSN：连接、读取版本、检查事件表与建表权限。
 * 任何情况下都不回显密码；错误信息里的 DSN 会被替换成 ***。
 */
export async function testPostgresConnection(
  url: string,
  timeoutMs = 3000,
): Promise<PostgresTestResult> {
  const target = dsnTarget(url);
  const pool = new Pool({
    connectionString: url,
    max: 1,
    connectionTimeoutMillis: timeoutMs,
    statement_timeout: 5000,
    application_name: "qubius-analytics",
  });
  pool.on("error", () => {
    // 探活期间的连接错误由下面的 await 捕获。
  });

  try {
    const version = await pool.query<{ server_version: string }>("SHOW server_version");
    const serverVersion = version.rows[0]?.server_version?.trim();

    const inspection = await pool.query<{ exists: boolean; can_create: boolean }>(
      `SELECT to_regclass('qubius_events') IS NOT NULL AS exists,
              has_schema_privilege(current_schema(), 'CREATE') AS can_create`,
    );
    const tableExists = inspection.rows[0]?.exists === true;
    const canCreate = inspection.rows[0]?.can_create === true;

    const ok = tableExists || canCreate;
    const detail = tableExists
      ? "连接成功，事件表已存在"
      : canCreate
        ? "连接成功，首次写入时会自动建表"
        : "连接成功，但当前用户没有建表权限";

    return { ok, detail, target, serverVersion, tableExists, canCreate };
  } catch (error) {
    const detail = clipText(
      redactSecrets(errorMessage(error), [url]),
      200,
    ).text;
    return { ok: false, detail: detail || "连接失败", target };
  } finally {
    try {
      await pool.end();
    } catch {
      // 关闭失败不影响探活结果。
    }
  }
}
