import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { appendProjectToFile, readProjectsFile, removeProjectFromFile } from "./project-source.js";

function tempFile(content: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-project-source-"));
  const file = path.join(dir, "projects.yaml");
  fs.writeFileSync(file, content);
  return file;
}

const SAMPLE = [
  "# 额外项目（部署页维护）",
  "  - id: 'one'",
  "    name: 'One'",
  "    path: '/srv/one'",
  "    permission: acceptEdits",
  "    # one 的说明",
  "",
  "# two 上面的一行注释",
  "  - id: 'two'",
  "    name: 'Two'",
  "    path: '/srv/two'",
  "    permission: auto",
  "    isolated: true",
  "",
].join("\n");

test("removeProjectFromFile 删除目标条目并保留其它项目、顶格注释和空行", () => {
  const file = tempFile(SAMPLE);
  assert.equal(removeProjectFromFile(file, "one"), true);
  const text = fs.readFileSync(file, "utf8");
  assert.doesNotMatch(text, /id: 'one'/);
  assert.doesNotMatch(text, /one 的说明/);
  assert.match(text, /^# 额外项目（部署页维护）$/m);
  assert.match(text, /^# two 上面的一行注释$/m);
  assert.match(text, /^  - id: 'two'$/m);
  assert.match(text, /^    isolated: true$/m);
});

test("removeProjectFromFile 的临时文件名带随机后缀，同 pid 并发也不撞名", () => {
  const file = tempFile(SAMPLE);
  const sources: string[] = [];
  const original = fs.renameSync;
  fs.renameSync = ((from: string | Buffer | URL, to: string | Buffer | URL) => {
    sources.push(String(from));
    original(from, to);
  }) as typeof fs.renameSync;
  try {
    assert.equal(removeProjectFromFile(file, "one"), true);
  } finally {
    fs.renameSync = original;
  }
  assert.equal(sources.length, 1);
  const prefix = `${file}.${process.pid}.`;
  assert.ok(sources[0]!.startsWith(prefix));
  assert.match(
    sources[0]!,
    new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[0-9a-f-]{36}\\.tmp$`),
  );
  assert.equal(fs.existsSync(sources[0]!), false);
});

test("removeProjectFromFile 删除最后一项不会留下条目内容", () => {
  const file = tempFile(SAMPLE);
  assert.equal(removeProjectFromFile(file, "two"), true);
  const text = fs.readFileSync(file, "utf8");
  assert.doesNotMatch(text, /id: 'two'/);
  assert.doesNotMatch(text, /isolated: true/);
  assert.match(text, /^  - id: 'one'$/m);
});

test("removeProjectFromFile 对不存在或无法识别的条目返回 false", () => {
  const file = tempFile(SAMPLE);
  assert.equal(removeProjectFromFile(file, "missing"), false);
  assert.match(fs.readFileSync(file, "utf8"), /id: 'one'/);

  const flow = tempFile("- { id: flow, name: Flow, path: /srv/flow, permission: auto }\n");
  assert.equal(removeProjectFromFile(flow, "flow"), false);
});

test("append/remove 往返后文件仍能被部署校验的缩进规则接受", () => {
  const file = tempFile("");
  appendProjectToFile(file, {
    id: "demo",
    name: "示例",
    path: "/srv/demo",
    permission: "acceptEdits",
    isolated: false,
  });
  appendProjectToFile(file, {
    id: "gone",
    name: "待删",
    path: "/srv/gone",
    permission: "acceptEdits",
    isolated: false,
  });
  assert.equal(removeProjectFromFile(file, "gone"), true);
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    assert.ok(/^  - /.test(line) || /^    [^ ]/.test(line), `缩进不合法：${line}`);
    assert.ok(!line.includes("\t"));
  }
});

test("projects.yaml 解析 worktree 配置，非法配置整体报错", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-project-source-"));
  const file = path.join(dir, "projects.yaml");
  fs.writeFileSync(
    file,
    [
      "  - id: app",
      "    name: App",
      "    path: ./app",
      "    worktree:",
      "      setup: npm ci",
      "      setupTimeoutSeconds: 45",
      "      sharedDirectories: [node_modules]",
      "      include: [.env]",
      "",
    ].join("\n"),
  );
  const result = readProjectsFile(file, dir);
  assert.equal(result.error, undefined);
  assert.deepEqual(result.projects[0]?.worktree, {
    setup: "npm ci",
    setupTimeoutSeconds: 45,
    sharedDirectories: ["node_modules"],
    include: [".env"],
  });

  fs.writeFileSync(
    file,
    ["  - id: app", "    name: App", "    path: ./app", "    worktree:", "      include: ['../x']", ""].join("\n"),
  );
  const invalid = readProjectsFile(file, dir);
  assert.deepEqual(invalid.projects, []);
  assert.match(invalid.error ?? "", /不能包含 \.\./);
});

test("projects.yaml 的 path 展开 ~ 与 ~/，~user 校验失败且不加载", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-project-source-home-"));
  const file = path.join(dir, "projects.yaml");
  const home = path.join(dir, "home");
  const absolute = path.resolve(os.tmpdir(), "qubius-abs-app");
  fs.mkdirSync(home);
  const savedHome = process.env.HOME;
  process.env.HOME = home;
  try {
    fs.writeFileSync(file, [
      "  - id: home-app",
      "    name: Home App",
      "    path: '~/repos/app'",
      "    permission: acceptEdits",
      "  - id: home-root",
      "    name: Home Root",
      "    path: '~'",
      "    permission: auto",
      "  - id: home-backslash",
      "    name: Home Backslash",
      "    path: '~\\'",
      "    permission: default",
      "  - id: relative",
      "    name: Relative",
      "    path: 'repos/rel'",
      "    permission: default",
      "  - id: absolute",
      "    name: Absolute",
      `    path: '${absolute}'`,
      "    permission: plan",
      "",
    ].join("\n"));
    const result = readProjectsFile(file, dir);
    assert.equal(result.error, undefined);
    assert.deepEqual(
      result.projects.map((project) => project.path),
      [
        path.join(home, "repos", "app"),
        home,
        home,
        path.resolve(dir, "repos/rel"),
        path.resolve(absolute),
      ],
    );

    // `~user` 无法可靠展开：整体校验失败，条目不会被加载成配置目录下的字面量。
    fs.writeFileSync(file, [
      "  - id: user-app",
      "    name: User App",
      "    path: '~someone/repos'",
      "    permission: default",
      "",
    ].join("\n"));
    const invalid = readProjectsFile(file, dir);
    assert.deepEqual(invalid.projects, []);
    assert.match(invalid.error ?? "", /~user/);
  } finally {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("appendProjectToFile 渲染 worktree 且仍符合 projects.yaml 的四空格续行规则", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-project-source-"));
  const file = path.join(dir, "projects.yaml");
  appendProjectToFile(file, {
    id: "app",
    name: "App",
    path: "/srv/app",
    permission: "acceptEdits",
    isolated: false,
    worktree: {
      setup: "npm ci && npm run build",
      setupTimeoutSeconds: 120,
      sharedDirectories: ["node_modules"],
      include: [".env", ".env.local"],
    },
  });
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    assert.ok(/^  - /.test(line) || /^    [^ ]/.test(line), `缩进不合法：${line}`);
    assert.ok(!line.includes("\t"));
  }
  const parsed = readProjectsFile(file, dir);
  assert.equal(parsed.error, undefined);
  assert.deepEqual(parsed.projects[0]?.worktree, {
    setup: "npm ci && npm run build",
    setupTimeoutSeconds: 120,
    sharedDirectories: ["node_modules"],
    include: [".env", ".env.local"],
  });
});
