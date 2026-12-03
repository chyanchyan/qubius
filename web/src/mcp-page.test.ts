import assert from "node:assert/strict";
import test from "node:test";
import {
  argsToText,
  envRowsToRecord,
  envToRows,
  MCP_TYPE_LABEL,
  testResultSummary,
  textToArgs,
  type EnvRow,
} from "./mcp-page";

test("args 按行编辑，保留空格并忽略空行", () => {
  const args = ["--flag", "value with space", "", "-x"];
  assert.deepEqual(textToArgs(argsToText(args)), ["--flag", "value with space", "-x"]);
  assert.deepEqual(textToArgs("a\r\nb\n\n"), ["a", "b"]);
});

test("env 行转对象：忽略空行、去 key 空白、拦截重复和非法键", () => {
  let seq = 0;
  const rows = envToRows([
    { key: "TOKEN", value: "********" },
    { key: "LOG", value: "debug" },
  ], () => `row-${++seq}`);
  assert.deepEqual(rows.map((row) => row.id), ["row-1", "row-2"]);

  const ok = envRowsToRecord([
    ...rows,
    { id: "empty", key: "  ", value: "" },
    { id: "spaced", key: "  PADDED  ", value: " value " },
  ]);
  assert.equal(ok.error, undefined);
  assert.deepEqual(ok.env, { TOKEN: "********", LOG: "debug", PADDED: " value " });

  const duplicate = envRowsToRecord([
    { id: "a", key: "A", value: "1" } as EnvRow,
    { id: "b", key: "A", value: "2" } as EnvRow,
  ]);
  assert.match(duplicate.error ?? "", /重复/);

  assert.match(envRowsToRecord([{ id: "a", key: "BAD KEY", value: "1" }]).error ?? "", /空白/);
  assert.match(envRowsToRecord([{ id: "a", key: "", value: "x" }]).error ?? "", /不能为空/);
});

test("连通性测试摘要包含工具数和耗时", () => {
  assert.equal(
    testResultSummary({ ok: true, durationMs: 12, toolCount: 3, serverInfo: { name: "stub" } }),
    "握手成功 · 3 个工具 · stub · 12 ms",
  );
  assert.equal(testResultSummary({ ok: false, durationMs: 5, error: "初始化超时" }), "初始化超时");
  assert.equal(MCP_TYPE_LABEL.http, "HTTP");
});
