import assert from "node:assert/strict";
import test from "node:test";

import { Pool } from "pg";

import { PostgresSink, serializeRows, testPostgresConnection } from "./postgres.js";
import type { AnalyticsEvent } from "./types.js";

const postgresUrl = process.env.QUBIUS_TEST_POSTGRES_URL;

test("serializeRows 只删除真实 NUL，保留字面 \\u0000 且 JSON 合法", () => {
  const literal = "a\\u0000b"; // 字面的反斜杠 + u0000
  const trailing = "tail\\u0000"; // 末尾也带字面序列
  const realNul = "a\u0000b";

  const events: AnalyticsEvent[] = [
    {
      eventId: "e1",
      eventType: "prompt",
      sessionId: "se\u0000ssion",
      createdAt: "2026-12-01T00:00:00.000Z",
      instance: "primary",
      machine: "host-a",
      detail: {
        literal,
        trailing,
        real: realNul,
        nested: [literal],
        deep: { literal },
      },
    },
  ];

  let json = "";
  assert.doesNotThrow(() => {
    json = serializeRows(events);
  });

  const parsed = JSON.parse(json) as Array<{
    session_id: string;
    machine: string;
    detail: Record<string, unknown>;
  }>;
  assert.equal(parsed[0].session_id, "session");
  assert.equal(parsed[0].machine, "host-a");
  assert.equal(parsed[0].detail.literal, literal);
  assert.equal(parsed[0].detail.trailing, trailing);
  assert.equal(parsed[0].detail.real, "ab");
  assert.deepEqual(parsed[0].detail.nested, [literal]);
  assert.deepEqual(parsed[0].detail.deep, { literal });
  // 字面序列在 JSON 文本里应表现为 \\u0000（两个反斜杠），不能被删掉。
  assert.ok(json.includes("\\\\u0000"));
});

test(
  "PostgresSink 真实建表、批量写入、幂等与关闭",
  { skip: !postgresUrl ? "未设置 QUBIUS_TEST_POSTGRES_URL" : false },
  async () => {
    const url = postgresUrl as string;
    const eventId = `it-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const event: AnalyticsEvent = {
      eventId,
      eventType: "model_call",
      sessionId: `session-${eventId}`,
      createdAt: new Date().toISOString(),
      instance: "primary",
      machine: "test-host",
      model: "test-model",
      inputTokens: 12,
      outputTokens: 3,
      detail: { note: "hello\u0000world", nested: { ok: true } },
    };

    const sink = new PostgresSink(url);
    const verifier = new Pool({ connectionString: url, max: 1 });

    try {
      await sink.init();
      assert.equal(sink.isInitialized, true);

      await sink.write([event]);
      // 同一 eventId 再写一次，ON CONFLICT DO NOTHING 应保持幂等。
      await sink.write([event]);

      const count = await verifier.query<{ total: string }>(
        "SELECT count(*)::text AS total FROM qubius_events WHERE event_id = $1",
        [eventId],
      );
      assert.equal(count.rows[0]?.total, "1");

      const stored = await verifier.query<{ detail: unknown; input_tokens: string; machine: string }>(
        "SELECT detail, input_tokens::text, machine FROM qubius_events WHERE event_id = $1",
        [eventId],
      );
      assert.equal(stored.rows[0]?.input_tokens, "12");
      assert.equal(stored.rows[0]?.machine, "test-host");
      assert.deepEqual(stored.rows[0]?.detail, {
        note: "helloworld",
        nested: { ok: true },
      });

      await sink.probe();

      const result = await testPostgresConnection(url);
      assert.equal(result.ok, true);
      assert.equal(result.tableExists, true);
      assert.equal(typeof result.canCreate, "boolean");
      assert.ok(result.serverVersion);
      assert.ok(result.target);
    } finally {
      await verifier.query("DELETE FROM qubius_events WHERE event_id = $1", [eventId]);
      await verifier.end();
      await sink.close();
    }
  },
);
