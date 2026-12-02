import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { parseRegistryText, readRegistry } from "./registry.js";
import {
  findConflictingSiteBlocks,
  MANAGED_END,
  MANAGED_START,
  re2Escape,
  redact,
  renderLocalCaddyfile,
  renderVpsBlock,
  renderVpsCaddyfile,
  secretValues,
  spliceManaged,
} from "./render.js";
import { loadEdgeSecrets } from "./secrets.js";
import { EdgeError, type EdgeSecrets } from "./types.js";

const FIXTURES = path.join(import.meta.dirname, "fixtures");
const REGISTRY = path.join(FIXTURES, "registry", "edgectl.yaml");
const GOLDEN = path.join(FIXTURES, "golden");
const CADDYFILES = path.join(FIXTURES, "caddyfiles");

function read(name: string): string {
  return fs.readFileSync(path.join(CADDYFILES, name), "utf8");
}

function fixture() {
  const registry = readRegistry(REGISTRY);
  const secrets = loadEdgeSecrets({ registry, env: {} });
  return { registry, secrets };
}

test("VPS 托管块与仓库 golden 一致", () => {
  const { registry, secrets } = fixture();
  const actual = renderVpsCaddyfile(registry, secrets);
  const golden = fs.readFileSync(path.join(GOLDEN, "vps.managed.Caddyfile"), "utf8");
  assert.equal(actual, golden);
});

test("VPS 托管块做 Cookie 边界匹配、短 Cookie 与 HSTS 硬化", () => {
  const { registry, secrets } = fixture();
  const actual = renderVpsBlock(registry, secrets);
  // 不再用子串通配。
  assert.equal(actual.includes("*edgectl_dev="), false);
  assert.equal(actual.includes("header Cookie"), false);
  // 只匹配完整 cookie 键值对边界。
  const pattern =
    "@auth header_regexp Cookie `(^|;\\s*)edgectl_dev=fedcba9876543210fedcba9876543210(\\s*;|$)`";
  assert.equal(actual.split(pattern).length - 1, 3);
  // Max-Age 缩短到一天，不再是一周。
  assert.equal(actual.split("Max-Age=86400").length - 1, 3);
  assert.equal(actual.includes("Max-Age=604800"), false);
  // 每个 reverse_proxy 都覆盖真实客户端 XFF 并写入可信代理标记。
  // dev 站点各有两个 reverse_proxy（@auth + route），共 7 个。
  assert.equal(actual.split("header_up X-Forwarded-For {remote_host}").length - 1, 7);
  assert.equal(actual.split("header_up X-Forwarded-Proto https").length - 1, 7);
  assert.equal(
    actual.split("header_up X-Qubius-Public-Host {http.request.host}").length - 1,
    7,
  );
  assert.equal(actual.split('header_up X-Qubius-Proxied "1"').length - 1, 7);
  // 每个站点块（含非 dev 站点）都有 HSTS。
  assert.equal(actual.split('header Strict-Transport-Security "max-age=31536000"').length - 1, 4);
});

test("本地网关透传 VPS 写入的 XFF 并补可信代理标记", () => {
  const { registry } = fixture();
  const actual = renderLocalCaddyfile(registry);
  // 4 个站点各一个 reverse_proxy。
  assert.equal(
    actual.split("header_up X-Forwarded-For {http.request.header.X-Forwarded-For}").length - 1,
    4,
  );
  assert.equal(actual.split('header_up X-Qubius-Proxied "1"').length - 1, 4);
  // 本地网关不能把 VPS 写入的真实 XFF 换成隧道地址。
  assert.equal(actual.includes("{remote_host}"), false);
  // 原有的 Host/XFP/XFH 覆盖仍在。
  assert.equal(actual.split("header_up Host {host}").length - 1, 4);
  assert.equal(
    actual.split("header_up X-Forwarded-Proto {http.request.header.X-Forwarded-Proto}").length - 1,
    4,
  );
});

test("re2Escape 转义 RE2 元字符", () => {
  assert.equal(
    re2Escape("a.b+c*(d)[e]{f}|g^h$i\\j"),
    "a\\.b\\+c\\*\\(d\\)\\[e\\]\\{f\\}\\|g\\^h\\$i\\\\j",
  );
  assert.equal(re2Escape("plain_name-1~x"), "plain_name-1~x");
});

test("Cookie 名/secret 里的正则元字符会被转义", () => {
  const { registry } = fixture();
  const secrets: EdgeSecrets = {
    passwordHash: "$2a$14$FakeSaltValue123456789FakeHashValue1234567890ABCDEFGH",
    cookieSecret: "s3cr.et+tok*en",
    secretsSha: "",
    passwordHashSource: "process",
    cookieSecretSource: "process",
  };
  const block = renderVpsBlock(registry, secrets);
  assert.ok(
    block.includes(
      "@auth header_regexp Cookie `(^|;\\s*)edgectl_dev=s3cr\\.et\\+tok\\*en(\\s*;|$)`",
    ),
  );
});

test("本地网关 Caddyfile 与仓库 golden 一致", () => {
  const { registry } = fixture();
  const actual = renderLocalCaddyfile(registry);
  const golden = fs.readFileSync(path.join(GOLDEN, "local.Caddyfile"), "utf8");
  assert.equal(actual, golden);
});

test("没有站点时 VPS 块为空，完整文件退化为注释", () => {
  const registry = parseRegistryText(
    ["version: 1", "edge:", "  vps:", "    ssh: a@b", "    caddyfile: /opt/x/Caddyfile", "sites: []", ""].join(
      "\n",
    ),
  );
  assert.equal(renderVpsBlock(registry), "");
  assert.equal(renderVpsCaddyfile(registry), "# No sites configured.\n");
});

test("dev 站点缺少密钥时报中文错误", () => {
  const registry = readRegistry(REGISTRY);
  assert.throws(() => renderVpsBlock(registry), /缺少 dev 认证密钥/);
});

test("splice：无 marker 时追加到末尾", () => {
  const { registry, secrets } = fixture();
  const block = renderVpsBlock(registry, secrets);
  const existing = read("no-markers.txt");
  const out = spliceManaged(existing, block);
  assert.ok(out.startsWith("# a hand-written Caddyfile"));
  assert.match(out, /example\.org \{/);
  assert.ok(out.includes(MANAGED_START));
  assert.ok(out.includes(MANAGED_END));
  assert.ok(out.endsWith("\n"));
  assert.equal(out.match(/\n\n\n/g), null);
});

test("splice：替换托管块，保留 marker 外内容", () => {
  const { registry, secrets } = fixture();
  const block = renderVpsBlock(registry, secrets);
  const out = spliceManaged(read("with-markers.txt"), block);
  assert.ok(out.includes("# keep this comment"));
  assert.ok(out.includes("legacy.example.net"));
  assert.ok(out.includes("# footer stays"));
  assert.ok(out.includes("tail.example.org"));
  assert.ok(out.includes("qubius.example.com"));
  assert.ok(!out.includes("old.example.com"));
  assert.equal(out.indexOf(MANAGED_START) < out.indexOf(MANAGED_END), true);
});

test("splice：空块删除托管段", () => {
  const out = spliceManaged(read("with-markers.txt"), "");
  assert.ok(!out.includes(MANAGED_START));
  assert.ok(!out.includes(MANAGED_END));
  assert.ok(!out.includes("old.example.com"));
  assert.ok(out.includes("legacy.example.net"));
  assert.ok(out.includes("# footer stays"));
});

test("splice：空文件直接写入托管块（无前导空行）", () => {
  const { registry, secrets } = fixture();
  const block = renderVpsBlock(registry, secrets);
  const out = spliceManaged(read("empty.txt"), block);
  assert.equal(out.startsWith(MANAGED_START), true);
  assert.equal(out, block);
  assert.equal(spliceManaged(read("empty.txt"), ""), "");
});

test("splice：尾部多空行时保持紧凑，空块不变", () => {
  const { registry, secrets } = fixture();
  const existing = read("trailing-blank.txt");
  assert.equal(spliceManaged(existing, ""), existing);
  const out = spliceManaged(existing, renderVpsBlock(registry, secrets));
  assert.equal(out.match(/\n{3,}/), null);
  assert.ok(out.includes("example.org"));
  assert.ok(out.includes(MANAGED_END));
});

test("splice：CRLF 归一化为 LF", () => {
  const { registry, secrets } = fixture();
  const out = spliceManaged(read("crlf.txt"), renderVpsBlock(registry, secrets));
  assert.equal(out.includes("\r"), false);
  assert.ok(out.includes("legacy.example.net"));
  assert.ok(out.includes("qubius.example.com"));
});

test("splice：marker 不完整时报错", () => {
  assert.throws(() => spliceManaged(`${MANAGED_START}\nx {}\n`, "y {}\n"), EdgeError);
  assert.throws(() => spliceManaged(`x {}\n${MANAGED_END}\n`, "y {}\n"), EdgeError);
});

test("冲突检测：忽略托管块内部与嵌套指令", () => {
  const managed = read("with-markers.txt");
  assert.deepEqual(findConflictingSiteBlocks(managed, new Set(["old.example.com"])), []);
  assert.deepEqual(findConflictingSiteBlocks(read("nested.txt"), new Set(["qubius.example.com"])), []);
  assert.deepEqual(findConflictingSiteBlocks(read("comments.txt"), new Set(["qubius.example.com"])), []);
});

test("冲突检测：找到托管块之外的顶层站点", () => {
  const hits = findConflictingSiteBlocks(read("conflicting.txt"), new Set(["qubius.example.com"]));
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.[0], 2);
  assert.match(hits[0]?.[1] ?? "", /qubius\.example\.com/);
});

test("冲突检测：支持多域名/端口/协议/引号/大小写/尾点", () => {
  const existing = 'https://A.Example.com:443, "b.example.com" {\n}\n';
  const hits = findConflictingSiteBlocks(existing, new Set(["a.example.com", "b.example.com"]));
  assert.equal(hits.length, 1);
});

test("redact 替换所有非空密钥", () => {
  const { secrets } = fixture();
  const text = `hash=${secrets.passwordHash} cookie=${secrets.cookieSecret}`;
  const out = redact(text, secretValues(secrets));
  assert.equal(out.includes(secrets.passwordHash), false);
  assert.equal(out.includes(secrets.cookieSecret), false);
  assert.equal(out.match(/<redacted>/g)?.length, 2);
});

test("secret 含正则元字符时原始值与 RE2 转义值都被脱敏", () => {
  const secrets: EdgeSecrets = {
    passwordHash: "$2a$14$FakeSaltValue123456789FakeHashValue1234567890ABCDEFGH",
    cookieSecret: "s3cr.et+tok*en",
    secretsSha: "",
    passwordHashSource: "process",
    cookieSecretSource: "process",
  };
  const escaped = re2Escape(secrets.cookieSecret);
  assert.notEqual(escaped, secrets.cookieSecret);
  const values = secretValues(secrets);
  assert.ok(values.includes(secrets.cookieSecret));
  assert.ok(values.includes(escaped));
  // 转义值更长，必须排在原始值之前替换。
  assert.ok(values.indexOf(escaped) < values.indexOf(secrets.cookieSecret));

  const text = `raw=${secrets.cookieSecret} regex=${escaped}`;
  const out = redact(text, values);
  assert.equal(out.includes(secrets.cookieSecret), false);
  assert.equal(out.includes(escaped), false);
  assert.equal(out.match(/<redacted>/g)?.length, 2);
});
