import assert from "node:assert/strict";
import test from "node:test";

import {
  clipText,
  dsnEquivalent,
  dsnTarget,
  maskDsn,
  mergeMaskedDsn,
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

test("maskDsn 保留明文结构，只给密码和密码类 query 打码", () => {
  const masked = maskDsn(
    "postgres://alice:p%40ss@db.example.com:5432/qubius"
      + "?sslmode=require&password=querysecret&sslpassword=hunter2",
  );
  assert.equal(
    masked,
    "postgres://alice:***@db.example.com:5432/qubius"
      + "?sslmode=require&password=***&sslpassword=***",
  );
  assert.ok(!masked.includes("p%40ss"));
  assert.ok(!masked.includes("p@ss"));
  assert.ok(!masked.includes("querysecret"));
  assert.ok(!masked.includes("hunter2"));
  assert.equal(maskDsn("not a url with password=secret"), "(PostgreSQL 连接串)");
});

test("mergeMaskedDsn 用旧密码还原 ***，其它编辑保留", () => {
  const previous = "postgres://alice:p%40ss@db.example.com:5432/qubius"
    + "?sslmode=require&password=querysecret";
  const edited = "postgres://alice:***@db2.example.com:5432/qubius2"
    + "?sslmode=require&password=***";
  assert.equal(
    mergeMaskedDsn(edited, previous),
    "postgres://alice:p%40ss@db2.example.com:5432/qubius2"
      + "?sslmode=require&password=querysecret",
  );
  // 用户新输入的密码不能被旧值覆盖。
  assert.equal(
    mergeMaskedDsn("postgres://alice:newpass@db2.example.com/db2", previous),
    "postgres://alice:newpass@db2.example.com/db2",
  );
  // 没有旧值或连接串里没有占位符时原样返回。
  assert.equal(mergeMaskedDsn(edited, undefined), edited);
});

test("dsnEquivalent 按连接语义比较，忽略 fragment 与等价写法", () => {
  const base = "postgres://user:pass@db.example.com:5432/qubius?sslmode=require";
  // fragment 不参与连接，被忽略。
  assert.equal(dsnEquivalent(`${base}#frag`, base), true);
  assert.equal(dsnEquivalent(base, `${base}#frag`), true);
  // 非特殊 scheme 的 host 不会自动小写，手动归一后相等。
  assert.equal(
    dsnEquivalent(
      "postgres://user:pass@DB.Example.COM:5432/qubius?sslmode=require",
      base,
    ),
    true,
  );
  // 空 pathname 与 `/` 相同。
  assert.equal(
    dsnEquivalent("postgres://user:pass@db.example.com:5432", "postgres://user:pass@db.example.com:5432/"),
    true,
  );
  // 省略端口与显式 5432 相同。
  assert.equal(
    dsnEquivalent(
      "postgres://user:pass@db.example.com/qubius?sslmode=require",
      base,
    ),
    true,
  );
  // 密码、路径、端口不同都指向不同连接。
  assert.equal(
    dsnEquivalent("postgres://user:other@db.example.com:5432/qubius?sslmode=require", base),
    false,
  );
  assert.equal(
    dsnEquivalent("postgres://user:pass@db.example.com:5432/other?sslmode=require", base),
    false,
  );
  assert.equal(
    dsnEquivalent("postgres://user:pass@db.example.com:5433/qubius?sslmode=require", base),
    false,
  );
  // protocol、用户名、主机、query 也必须区分，避免只比较部分字段。
  assert.equal(
    dsnEquivalent("postgresql://user:pass@db.example.com:5432/qubius?sslmode=require", base),
    false,
  );
  assert.equal(
    dsnEquivalent("postgres://other:pass@db.example.com:5432/qubius?sslmode=require", base),
    false,
  );
  assert.equal(
    dsnEquivalent("postgres://user:pass@other.example.com:5432/qubius?sslmode=require", base),
    false,
  );
  assert.equal(
    dsnEquivalent("postgres://user:pass@db.example.com:5432/qubius?sslmode=disable", base),
    false,
  );
  // 不可解析或缺失时返回 false。
  assert.equal(dsnEquivalent("bogus", base), false);
  assert.equal(dsnEquivalent(undefined, base), false);
  assert.equal(dsnEquivalent(base, undefined), false);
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
