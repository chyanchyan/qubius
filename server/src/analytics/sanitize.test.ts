import assert from "node:assert/strict";
import test from "node:test";

import {
  clipText,
  dsnTarget,
  maskDsn,
  readPostgresUrl,
  redactSecrets,
  sanitizeDetail,
  stripNul,
  toCount,
} from "./sanitize.js";

test("stripNul 删除所有 NUL 字符", () => {
  assert.equal(stripNul("a\u0000b\u0000c"), "abc");
  assert.equal(stripNul("clean"), "clean");
  assert.equal(stripNul("\u0000"), "");
});

test("clipText 按字符截断并报告是否截断", () => {
  assert.deepEqual(clipText("abcdef", 3), { text: "abc", truncated: true });
  assert.deepEqual(clipText("abc", 3), { text: "abc", truncated: false });
  assert.deepEqual(clipText("a\u0000b", 10), { text: "ab", truncated: false });
});

test("redactSecrets 替换密钥并忽略空串", () => {
  const secrets = ["sk-123", "", "dsn-secret"];
  assert.equal(redactSecrets("key=sk-123 dsn=dsn-secret", secrets), "key=*** dsn=***");
  assert.equal(redactSecrets("nothing", secrets), "nothing");
  // 空串不能把每个字符之间都替换成星号。
  assert.equal(redactSecrets("abc", [""]), "abc");
});

test("maskDsn 保留结构但隐藏密码，解析失败不回显原串", () => {
  const masked = maskDsn("postgres://alice:p%40ss@db.example.com:5432/qubius");
  assert.match(masked, /^postgres:\/\/alice:/);
  assert.match(masked, /db\.example\.com:5432\/qubius$/);
  assert.ok(!masked.includes("p%40ss"));
  assert.ok(!masked.includes("p@ss"));
  assert.equal(maskDsn("not a url with password=secret"), "(PostgreSQL 连接串)");
});

test("dsnTarget 只保留 host:port/database", () => {
  assert.equal(
    dsnTarget("postgres://user:pass@db.example.com:5432/qubius"),
    "db.example.com:5432/qubius",
  );
  assert.equal(
    dsnTarget("postgresql://user@localhost/analytics"),
    "localhost/analytics",
  );
  assert.equal(dsnTarget("bogus"), undefined);
});

test("readPostgresUrl 校验协议、主机和长度", () => {
  assert.equal(
    readPostgresUrl("  postgres://u:p@localhost:5432/db  "),
    "postgres://u:p@localhost:5432/db",
  );
  assert.equal(readPostgresUrl(""), undefined);
  assert.equal(readPostgresUrl(undefined), undefined);
  assert.throws(() => readPostgresUrl(42), /必须是字符串/);
  assert.throws(() => readPostgresUrl("mysql://localhost/db"), /开头/);
  assert.throws(() => readPostgresUrl("postgres://"), /缺少主机/);
  assert.throws(() => readPostgresUrl(`postgres://${"a".repeat(5000)}`), /过长/);
});

test("toCount 只接受非负有限数并取整", () => {
  assert.equal(toCount(1.6), 2);
  assert.equal(toCount(0), 0);
  assert.equal(toCount(-1), undefined);
  assert.equal(toCount(Number.POSITIVE_INFINITY), undefined);
  assert.equal(toCount("3"), undefined);
  assert.equal(toCount(undefined), undefined);
});

test("sanitizeDetail 递归清 NUL、截断字符串并丢弃不可序列化值", () => {
  const input = {
    text: "a\u0000b",
    long: "x".repeat(10),
    nested: { deep: ["y\u0000z", 1, true, null] },
    bad: Number.POSITIVE_INFINITY,
    fn: () => {},
    undef: undefined,
  };

  const result = sanitizeDetail(input, 4) as Record<string, unknown>;

  assert.equal(result.text, "ab");
  assert.equal(result.long, "xxxx");
  assert.deepEqual(result.nested, { deep: ["yz", 1, true, null] });
  assert.equal("bad" in result, false);
  assert.equal("fn" in result, false);
  assert.equal("undef" in result, false);
});

test("sanitizeDetail 限制递归深度", () => {
  let deep: unknown = "leaf";
  for (let i = 0; i < 12; i++) deep = { next: deep };
  const result = sanitizeDetail(deep, 16) as Record<string, unknown>;
  // 超过深度上限的分支返回 undefined，被父级删除。
  assert.ok(result);
  assert.equal(JSON.stringify(result).includes("leaf"), false);
});
