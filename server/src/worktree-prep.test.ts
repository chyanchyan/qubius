import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { childEnv, redactEnvValues } from "./child-env.js";
import type { ProjectConfig, WorktreeConfig } from "./config.js";
import {
  normalizeRelativeWorktreePath,
  normalizeWorktreeConfig,
  prepareWorktree,
} from "./worktree-prep.js";

// 测试不依赖本机 git 全局配置；prepareWorktree 内部的 git 查询继承 process.env。
Object.assign(process.env, {
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
});

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });
}

function initRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qubius-worktree-prep-"));
  execFileSync("git", ["init", "-q", "-b", "main", dir], { encoding: "utf8" });
  return dir;
}

function commitAll(dir: string): void {
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
}

function makeWorktree(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "qubius-worktree-"));
}

function project(repo: string, worktree?: Partial<WorktreeConfig>): ProjectConfig {
  const config: WorktreeConfig = {
    setupTimeoutSeconds: 30,
    sharedDirectories: [],
    include: [],
    ...worktree,
  };
  return {
    id: "app",
    name: "App",
    path: repo,
    permission: "acceptEdits",
    isolated: false,
    worktree: config,
  };
}

test("include 复制 gitignored 文件和目录，并自动创建目标父目录", async () => {
  const repo = initRepo();
  fs.writeFileSync(path.join(repo, ".gitignore"), ".env\nsecrets/\nconfig/local.yaml\n");
  fs.writeFileSync(path.join(repo, "README.md"), "readme\n");
  fs.writeFileSync(path.join(repo, ".env"), "TOKEN=1\n");
  fs.mkdirSync(path.join(repo, "secrets", "nested"), { recursive: true });
  fs.writeFileSync(path.join(repo, "secrets", "nested", "key.txt"), "key\n");
  fs.mkdirSync(path.join(repo, "config"));
  fs.writeFileSync(path.join(repo, "config", "local.yaml"), "local: true\n");
  commitAll(repo);

  const worktree = makeWorktree();
  const result = await prepareWorktree({
    project: project(repo, { include: [".env", "secrets", "config/local.yaml"] }),
    worktreePath: worktree,
  });

  assert.deepEqual(result.warnings, []);
  assert.equal(fs.readFileSync(path.join(worktree, ".env"), "utf8"), "TOKEN=1\n");
  assert.equal(fs.readFileSync(path.join(worktree, "secrets", "nested", "key.txt"), "utf8"), "key\n");
  assert.equal(fs.readFileSync(path.join(worktree, "config", "local.yaml"), "utf8"), "local: true\n");
});

test("tracked 文件跳过并产生 warning", async () => {
  const repo = initRepo();
  fs.writeFileSync(path.join(repo, ".gitignore"), "*.log\n");
  fs.writeFileSync(path.join(repo, "app.log"), "tracked log\n");
  git(repo, "add", "-f", "app.log");
  commitAll(repo);

  const worktree = makeWorktree();
  const result = await prepareWorktree({
    project: project(repo, { include: ["app.log"] }),
    worktreePath: worktree,
  });

  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0] ?? "", /app\.log/);
  assert.match(result.warnings[0] ?? "", /已被 git 跟踪/);
  assert.equal(fs.existsSync(path.join(worktree, "app.log")), false);
});

test(".worktreeinclude 忽略空行和注释，跳过不存在、逃逸和未忽略的路径", async () => {
  const repo = initRepo();
  fs.writeFileSync(path.join(repo, ".gitignore"), ".env\n");
  fs.writeFileSync(path.join(repo, ".env"), "TOKEN=2\n");
  commitAll(repo);
  // 提交之后再创建，保持未跟踪且没有被忽略。
  fs.writeFileSync(path.join(repo, "plain.txt"), "plain\n");
  fs.writeFileSync(
    path.join(repo, ".worktreeinclude"),
    ["# 说明注释", "", "  .env  ", "missing.txt", "../escape", "plain.txt", ""].join("\n"),
  );

  const worktree = makeWorktree();
  const result = await prepareWorktree({ project: project(repo), worktreePath: worktree });

  assert.equal(fs.readFileSync(path.join(worktree, ".env"), "utf8"), "TOKEN=2\n");
  assert.equal(result.warnings.some((warning) => warning.includes("说明注释")), false);
  assert.equal(result.warnings.some((warning) => warning.includes("missing.txt")), true);
  assert.equal(result.warnings.some((warning) => warning.includes("../escape")), true);
  assert.equal(result.warnings.some((warning) => warning.includes("plain.txt") && warning.includes("gitignore")), true);
  assert.equal(fs.existsSync(path.join(worktree, "plain.txt")), false);
});

test("sharedDirectories 为 gitignored 目录建立符号链接，目标已存在时跳过", async () => {
  const repo = initRepo();
  fs.writeFileSync(path.join(repo, ".gitignore"), "node_modules/\n.cache/\n");
  fs.mkdirSync(path.join(repo, "node_modules", "pkg"), { recursive: true });
  fs.writeFileSync(path.join(repo, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
  commitAll(repo);

  const worktree = makeWorktree();
  const result = await prepareWorktree({
    project: project(repo, { sharedDirectories: ["node_modules"] }),
    worktreePath: worktree,
  });

  assert.deepEqual(result.warnings, []);
  const link = path.join(worktree, "node_modules");
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.equal(
    fs.readFileSync(path.join(link, "pkg", "index.js"), "utf8"),
    "module.exports = 1;\n",
  );
  assert.equal(fs.realpathSync(link), fs.realpathSync(path.join(repo, "node_modules")));

  const occupied = makeWorktree();
  fs.mkdirSync(path.join(occupied, "node_modules"));
  const skipped = await prepareWorktree({
    project: project(repo, { sharedDirectories: ["node_modules"] }),
    worktreePath: occupied,
  });
  assert.equal(skipped.warnings.length, 1);
  assert.match(skipped.warnings[0] ?? "", /worktree 目标已存在/);
  assert.equal(fs.lstatSync(path.join(occupied, "node_modules")).isSymbolicLink(), false);
});

test("sharedDirectories 要求源目录存在、是目录且被 gitignore", async () => {
  const repo = initRepo();
  fs.writeFileSync(path.join(repo, ".gitignore"), "ignored-dir/\n");
  fs.mkdirSync(path.join(repo, "ignored-dir"));
  fs.mkdirSync(path.join(repo, "not-ignored"));
  fs.writeFileSync(path.join(repo, "file.txt"), "file\n");
  commitAll(repo);

  const worktree = makeWorktree();
  const result = await prepareWorktree({
    project: project(repo, { sharedDirectories: ["missing", "file.txt", "not-ignored"] }),
    worktreePath: worktree,
  });

  assert.equal(result.warnings.length, 3);
  assert.equal(result.warnings.some((warning) => warning.includes("源目录不存在")), true);
  assert.equal(result.warnings.some((warning) => warning.includes("不是目录")), true);
  assert.equal(result.warnings.some((warning) => warning.includes("没有被 .gitignore 忽略")), true);
  assert.equal(fs.existsSync(path.join(worktree, "not-ignored")), false);
});

test("setup 在 worktree 中执行；失败时错误包含命令、退出码和输出尾部", async () => {
  const repo = initRepo();
  fs.writeFileSync(path.join(repo, "README.md"), "readme\n");
  commitAll(repo);

  const worktree = makeWorktree();
  const success = await prepareWorktree({
    project: project(repo, {
      setup: "node -e \"require('fs').writeFileSync('setup-ran.txt','ok')\"",
      setupTimeoutSeconds: 30,
    }),
    worktreePath: worktree,
  });
  assert.deepEqual(success.warnings, []);
  assert.equal(fs.readFileSync(path.join(worktree, "setup-ran.txt"), "utf8"), "ok");

  const failing = makeWorktree();
  await assert.rejects(
    prepareWorktree({
      project: project(repo, {
        setup: "node -e \"console.error('boom'); process.exit(3)\"",
        setupTimeoutSeconds: 30,
      }),
      worktreePath: failing,
    }),
    (error: Error) => {
      assert.match(error.message, /worktree setup 命令失败/);
      assert.match(error.message, /node -e/);
      assert.match(error.message, /退出码 3/);
      assert.match(error.message, /boom/);
      return true;
    },
  );
});

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function waitForProcessGone(pid: number, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`进程 ${pid} 在超时后仍在运行`);
}

test("setup 超时会结束整棵进程树，不留下孙进程", { skip: process.platform === "win32" ? "POSIX 进程组断言" : false }, async () => {
  const repo = initRepo();
  const worktree = makeWorktree();
  // setup 脚本再派生一个长睡眠孙进程，把两个 pid 写进 worktree。
  // 只杀 shell / 直接子进程时，孙进程会继续存活。
  fs.writeFileSync(
    path.join(worktree, "spawn-child.js"),
    [
      'const { spawn } = require("node:child_process");',
      'const fs = require("node:fs");',
      'const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });',
      'fs.writeFileSync("setup.pids.json", JSON.stringify({ parent: process.pid, child: child.pid }));',
      "setTimeout(() => {}, 60000);",
      "",
    ].join("\n"),
  );
  let pids: { parent: number; child: number } | undefined;
  try {
    const started = Date.now();
    await assert.rejects(
      prepareWorktree({
        project: project(repo, { setup: "node spawn-child.js", setupTimeoutSeconds: 1 }),
        worktreePath: worktree,
      }),
      /超时（1 秒）/,
    );
    assert.ok(Date.now() - started < 5_000, "超时应在 1 秒左右结束");
    pids = JSON.parse(fs.readFileSync(path.join(worktree, "setup.pids.json"), "utf8")) as {
      parent: number;
      child: number;
    };
    // 孙进程和 setup 的直接子进程都必须在 reject 前/后真正退出。
    await waitForProcessGone(pids.child);
    await waitForProcessGone(pids.parent);
  } finally {
    for (const pid of pids ? [pids.parent, pids.child] : []) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // 已经退出。
      }
    }
  }
});

test(".worktreeinclude 是目录时降级为 warning", async () => {
  const repo = initRepo();
  fs.mkdirSync(path.join(repo, ".worktreeinclude"));
  const worktree = makeWorktree();
  const result = await prepareWorktree({ project: project(repo), worktreePath: worktree });
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0] ?? "", /目录/);
});

test("只读 git 查询统一带 -c core.fsmonitor=false", {
  skip: process.platform === "win32" ? "需要 POSIX shell 包装脚本" : false,
}, async () => {
  const repo = initRepo();
  fs.writeFileSync(path.join(repo, ".gitignore"), ".env\n");
  fs.writeFileSync(path.join(repo, ".env"), "TOKEN=3\n");
  commitAll(repo);

  // 用一个 PATH 上的 git 包装脚本记录每次调用的参数，再转交给真实 git。
  // prepareWorktree 继承 process.env，所以 PATH 前缀对 spawn("git", ...) 生效。
  const log = path.join(makeWorktree(), "git-args.log");
  const bin = makeWorktree();
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  assert.ok(path.isAbsolute(realGit), `找不到绝对路径的 git：${realGit}`);
  const wrapper = path.join(bin, "git");
  fs.writeFileSync(wrapper, [
    "#!/bin/sh",
    `printf '%s\\n' "$*" >> ${JSON.stringify(log)}`,
    `exec ${JSON.stringify(realGit)} "$@"`,
    "",
  ].join("\n"));
  fs.chmodSync(wrapper, 0o755);

  const savedPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${savedPath ?? ""}`;
  try {
    const worktree = makeWorktree();
    const result = await prepareWorktree({
      project: project(repo, { include: [".env"] }),
      worktreePath: worktree,
    });
    assert.deepEqual(result.warnings, []);
    assert.equal(fs.readFileSync(path.join(worktree, ".env"), "utf8"), "TOKEN=3\n");

    const lines = fs.readFileSync(log, "utf8").split("\n").filter(Boolean);
    assert.ok(lines.some((line) => line.includes("ls-files")), "应执行 ls-files");
    assert.ok(lines.some((line) => line.includes("check-ignore")), "应执行 check-ignore");
    for (const line of lines) {
      assert.match(line, /-c core\.fsmonitor=false/, `只读查询缺少 fsmonitor 关闭：${line}`);
    }
  } finally {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
  }
});

test("childEnv 去掉凭据、保留 PATH/HOME 等基础变量", () => {
  const env = childEnv({
    PATH: "/usr/bin",
    HOME: "/home/test",
    SSH_AUTH_SOCK: "/tmp/agent.sock",
    GIT_TERMINAL_PROMPT: "0",
    PWD: "/work",
    QUBIUS_AUTH_TOKEN: "qubius-token-value",
    ANTHROPIC_API_KEY: "anthropic-key-value",
    GITEA_TOKEN: "gitea-token-value",
    DATABASE_URL: "postgres://user:pass@localhost/db",
    HTTPS_PROXY: "http://proxy-user:proxy-pass@proxy.local:3128",
    NO_PROXY: "localhost,127.0.0.1",
  });
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.HOME, "/home/test");
  assert.equal(env.SSH_AUTH_SOCK, "/tmp/agent.sock");
  assert.equal(env.GIT_TERMINAL_PROMPT, "0");
  assert.equal(env.PWD, "/work");
  // 代理凭据是子进程出网必需的配置，保留；服务令牌仍然剔除。
  assert.equal(env.HTTPS_PROXY, "http://proxy-user:proxy-pass@proxy.local:3128");
  assert.equal(env.NO_PROXY, "localhost,127.0.0.1");
  for (const name of ["QUBIUS_AUTH_TOKEN", "ANTHROPIC_API_KEY", "GITEA_TOKEN", "DATABASE_URL"]) {
    assert.equal(env[name], undefined, name);
  }
});

test("redactEnvValues 替换敏感值，跳过短值且按长度降序", () => {
  const env: NodeJS.ProcessEnv = {
    QUBIUS_AUTH_TOKEN: "qubius-token-value",
    ANTHROPIC_API_KEY: "anthropic-key-value",
    // 长度 < 8 的敏感值不参与替换，避免误伤普通文本。
    SHORT_TOKEN: "short",
    PATH: "/usr/bin",
  };
  assert.equal(
    redactEnvValues(
      "token=qubius-token-value key=anthropic-key-value short=short path=/usr/bin",
      env,
    ),
    "token=*** key=*** short=short path=/usr/bin",
  );
});

test("setup 子进程不继承凭据，失败输出里的令牌值被脱敏", async () => {
  const repo = initRepo();
  fs.writeFileSync(path.join(repo, "README.md"), "readme\n");
  commitAll(repo);
  const names = ["QUBIUS_AUTH_TOKEN", "ANTHROPIC_API_KEY"] as const;
  const saved = names.map((name) => [name, process.env[name]] as const);
  process.env.QUBIUS_AUTH_TOKEN = "qubius-token-value-xyz";
  process.env.ANTHROPIC_API_KEY = "anthropic-key-value-xyz";
  try {
    const probe = makeWorktree();
    await prepareWorktree({
      project: project(repo, {
        setup: "node -e \"require('fs').writeFileSync('seen-env.json', JSON.stringify({token: process.env.QUBIUS_AUTH_TOKEN || null, key: process.env.ANTHROPIC_API_KEY || null, path: process.env.PATH || null}))\"",
        setupTimeoutSeconds: 30,
      }),
      worktreePath: probe,
    });
    const seen = JSON.parse(fs.readFileSync(path.join(probe, "seen-env.json"), "utf8")) as {
      token: string | null;
      key: string | null;
      path: string | null;
    };
    assert.equal(seen.token, null);
    assert.equal(seen.key, null);
    assert.ok(seen.path, "PATH 应保留");

    const failing = makeWorktree();
    await assert.rejects(
      prepareWorktree({
        project: project(repo, {
          // 输出里打印与敏感环境变量相同的值，必须替换成 ***。
          setup: "node -e \"console.error('qubius-token-value-xyz'); process.exit(2)\"",
          setupTimeoutSeconds: 30,
        }),
        worktreePath: failing,
      }),
      (error: Error) => {
        assert.match(error.message, /退出码 2/);
        assert.ok(!error.message.includes("qubius-token-value-xyz"));
        assert.match(error.message, /\*\*\*/);
        return true;
      },
    );
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("setup 失败输出里的 git 凭据 URL 会被脱敏", async () => {
  const repo = initRepo();
  fs.writeFileSync(path.join(repo, "README.md"), "readme\n");
  commitAll(repo);
  const worktree = makeWorktree();
  await assert.rejects(
    prepareWorktree({
      project: project(repo, {
        // 模拟 npm ci / git clone 失败时 stderr 打印带 userinfo 的远端 URL。
        setup: "node -e \"console.error('fatal: could not read https://user:secret-token-value@github.com/o/r.git'); process.exit(1)\"",
        setupTimeoutSeconds: 30,
      }),
      worktreePath: worktree,
    }),
    (error: Error) => {
      assert.match(error.message, /退出码 1/);
      assert.ok(!error.message.includes("secret-token-value"));
      assert.match(error.message, /\*\*\*@github\.com/);
      return true;
    },
  );
});

test("setup 超时输出里的令牌值也被脱敏", async () => {
  const repo = initRepo();
  fs.writeFileSync(path.join(repo, "README.md"), "readme\n");
  commitAll(repo);
  const saved = process.env.QUBIUS_AUTH_TOKEN;
  process.env.QUBIUS_AUTH_TOKEN = "qubius-timeout-secret-xyz";
  try {
    const worktree = makeWorktree();
    await assert.rejects(
      prepareWorktree({
        project: project(repo, {
          setup: "node -e \"console.error('qubius-timeout-secret-xyz'); setTimeout(() => {}, 60000)\"",
          setupTimeoutSeconds: 1,
        }),
        worktreePath: worktree,
      }),
      (error: Error) => {
        assert.match(error.message, /超时（1 秒）/);
        assert.ok(!error.message.includes("qubius-timeout-secret-xyz"));
        assert.match(error.message, /\*\*\*/);
        return true;
      },
    );
  } finally {
    if (saved === undefined) delete process.env.QUBIUS_AUTH_TOKEN;
    else process.env.QUBIUS_AUTH_TOKEN = saved;
  }
});

test("worktree 配置校验和相对路径规范化", () => {
  assert.equal(normalizeRelativeWorktreePath(".env", "x"), ".env");
  assert.equal(normalizeRelativeWorktreePath("./config/local.yaml", "x"), "config/local.yaml");
  assert.equal(normalizeRelativeWorktreePath("config\\local.yaml", "x"), "config/local.yaml");
  for (const invalid of ["/etc/passwd", "../.env", "a/../../b", "C:\\env", "C:env", "\\\\server\\share", "", "."]) {
    assert.throws(() => normalizeRelativeWorktreePath(invalid, "x"), /x/);
  }

  assert.deepEqual(normalizeWorktreeConfig(undefined, "w"), undefined);
  assert.deepEqual(normalizeWorktreeConfig({}, "w"), {
    setup: undefined,
    setupTimeoutSeconds: 300,
    sharedDirectories: [],
    include: [],
  });
  assert.throws(() => normalizeWorktreeConfig([], "w"), /w 必须是映射/);
  assert.throws(() => normalizeWorktreeConfig({ setup: "" }, "w"), /w\.setup 不能为空/);
  assert.throws(() => normalizeWorktreeConfig({ setupTimeoutSeconds: 3601 }, "w"), /w\.setupTimeoutSeconds/);
  assert.throws(() => normalizeWorktreeConfig({ include: ["/abs"] }, "w"), /w\.include\[0\] 必须是仓库内的相对路径/);
});
