import assert from "node:assert/strict";
import test from "node:test";
import type { Session } from "./api";
import { applyLampSessionEvent, mergeLampSessionSnapshot } from "./lamp-sessions";

function session(patch: Partial<Session> & Pick<Session, "id">): Session {
  return {
    projectId: "p1",
    title: "",
    providerId: "prov",
    providerName: "prov",
    model: "m",
    effort: "high",
    phase: "completed",
    summary: "",
    git: true,
    cwd: "/tmp",
    isolated: false,
    subagentDone: 0,
    subagentTotal: 0,
    subagents: [],
    pending: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...patch,
  };
}

test("applyLampSessionEvent：流式字段变化不更新灯数据", () => {
  const list = [session({ id: "s1", phase: "running", summary: "old" })];
  const result = applyLampSessionEvent(
    list,
    session({ id: "s1", phase: "running", summary: "new", updatedAt: "2026-01-01T00:00:01.000Z" }),
  );
  assert.equal(result.changed, false);
  assert.equal(result.probe, false);
  assert.equal(result.sessions, list);
});

test("applyLampSessionEvent：阶段从活跃落定时要求立即探测", () => {
  const list = [session({ id: "s1", phase: "running", branch: "qubius/1" })];
  const result = applyLampSessionEvent(
    list,
    session({ id: "s1", phase: "completed", branch: "qubius/1", updatedAt: "2026-01-01T00:00:01.000Z" }),
  );
  assert.equal(result.changed, true);
  assert.equal(result.probe, true);
  assert.equal(result.urgent, true);
  assert.equal(result.sessions[0]?.phase, "completed");
});

test("applyLampSessionEvent：新会话和删除都触发立即探测", () => {
  const list = [session({ id: "s1", phase: "completed" })];
  const added = applyLampSessionEvent(list, session({ id: "s2", phase: "queued", branch: "qubius/2" }));
  assert.equal(added.changed, true);
  assert.equal(added.urgent, true);
  assert.equal(added.sessions.length, 2);

  const removed = applyLampSessionEvent(list, session({ id: "s1", removed: true }));
  assert.equal(removed.changed, true);
  assert.equal(removed.urgent, true);
  assert.deepEqual(removed.sessions, []);
});

test("applyLampSessionEvent：本轮开始时间或阶段变化都会触发探测", () => {
  const list = [session({ id: "s1", phase: "completed", runStartedAt: "2026-01-01T00:00:00.000Z" })];
  const result = applyLampSessionEvent(
    list,
    session({
      id: "s1",
      phase: "running",
      runStartedAt: "2026-01-01T00:01:00.000Z",
      updatedAt: "2026-01-01T00:01:00.000Z",
    }),
  );
  assert.equal(result.probe, true);
  assert.equal(result.urgent, true);
});

test("mergeLampSessionSnapshot：重放请求期间的事件且不让旧事件覆盖新快照", () => {
  const snapshot = [
    session({ id: "a", phase: "completed", updatedAt: "2026-01-01T00:00:05.000Z" }),
    session({ id: "b", phase: "running", updatedAt: "2026-01-01T00:00:05.000Z" }),
  ];
  const merged = mergeLampSessionSnapshot(snapshot, [
    session({ id: "a", phase: "stopped", updatedAt: "2026-01-01T00:00:04.000Z" }),
    session({ id: "b", phase: "failed", updatedAt: "2026-01-01T00:00:06.000Z" }),
    session({ id: "c", phase: "queued" }),
    session({ id: "a", removed: true, updatedAt: "2026-01-01T00:00:09.000Z" }),
  ]);
  assert.deepEqual(merged.map((item) => item.id).sort(), ["b", "c"]);
  assert.equal(merged.find((item) => item.id === "b")?.phase, "failed");
});
