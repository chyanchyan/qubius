import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DataDirMigrationError, migrateDataDir } from "./data-migrate.js";

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "qubius-data-migrate-"));
}

function write(file: string, content: string, mode = 0o644): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  fs.chmodSync(file, mode);
}

test("递归复制会话数据，跳过运行期文件和 worktree", async () => {
  const base = tmp();
  const from = path.join(base, "old-data");
  const to = path.join(base, "new-data");
  write(path.join(from, "sessions", "a.json"), "{\"id\":\"a\"}\n");
  write(path.join(from, "sessions", "b.json"), "{\"id\":\"b\"}\n");
  write(path.join(from, "images", "a", "1.png"), "png");
  write(path.join(from, "inbox.json"), "{}\n");
  write(path.join(from, "secrets.json"), "{\"k\":1}\n", 0o600);
  write(path.join(from, "qubius.log"), "log");
  write(path.join(from, "qubius.pid"), "123");
  write(path.join(from, "shutdown-token"), "token");
  write(path.join(from, "secondary.json"), "{}");
  write(path.join(from, "worktrees", "p1", "s1", "file.txt"), "x");
  write(path.join(from, "unit-worktrees", "p1", "s1", "unit-1", "file.txt"), "x");

  const result = await migrateDataDir(from, to);
  assert.equal(result.files, 5);
  assert.equal(result.excluded, 4);
  assert.equal(result.worktrees, 2);
  assert.equal(result.skipped, 0);
  assert.equal(result.bytes, Buffer.byteLength("{\"id\":\"a\"}\n") + Buffer.byteLength("{\"id\":\"b\"}\n") + 3 + 3 + Buffer.byteLength("{\"k\":1}\n"));
  assert.equal(fs.readFileSync(path.join(to, "sessions", "a.json"), "utf8"), "{\"id\":\"a\"}\n");
  assert.equal(fs.readFileSync(path.join(to, "images", "a", "1.png"), "utf8"), "png");
  assert.equal(fs.readFileSync(path.join(to, "inbox.json"), "utf8"), "{}\n");
  assert.equal(fs.statSync(path.join(to, "secrets.json")).mode & 0o777, 0o600);
  for (const name of ["qubius.log", "qubius.pid", "shutdown-token", "secondary.json", "worktrees", "unit-worktrees"]) {
    assert.equal(fs.existsSync(path.join(to, name)), false, `${name} 不应被迁移`);
  }
  // 旧目录保持原样。
  assert.equal(fs.readFileSync(path.join(from, "sessions", "a.json"), "utf8"), "{\"id\":\"a\"}\n");
});

test("includeWorktrees=true 时连 worktree 一起复制", async () => {
  const base = tmp();
  const from = path.join(base, "old");
  const to = path.join(base, "new");
  write(path.join(from, "worktrees", "p1", "s1", "file.txt"), "x");

  const result = await migrateDataDir(from, to, { includeWorktrees: true });
  assert.equal(result.files, 1);
  assert.equal(result.worktrees, 0);
  assert.equal(fs.readFileSync(path.join(to, "worktrees", "p1", "s1", "file.txt"), "utf8"), "x");
});

test("目标同名文件更新时保留，源更新时覆盖", async () => {
  const base = tmp();
  const from = path.join(base, "old");
  const to = path.join(base, "new");
  const older = new Date(Date.now() - 60_000);
  const newer = new Date(Date.now() - 10_000);
  // a：源更旧，目标更新，保留目标。
  write(path.join(from, "sessions", "a.json"), "old\n");
  write(path.join(to, "sessions", "a.json"), "target\n");
  fs.utimesSync(path.join(from, "sessions", "a.json"), older, older);
  fs.utimesSync(path.join(to, "sessions", "a.json"), newer, newer);
  // c：源更新，覆盖目标。
  write(path.join(from, "sessions", "c.json"), "fresh\n");
  write(path.join(to, "sessions", "c.json"), "stale\n");
  fs.utimesSync(path.join(from, "sessions", "c.json"), newer, newer);
  fs.utimesSync(path.join(to, "sessions", "c.json"), older, older);
  // b：目标不存在，直接复制。
  write(path.join(from, "sessions", "b.json"), "new\n");

  const result = await migrateDataDir(from, to);
  assert.equal(result.files, 1);
  assert.equal(result.updated, 1);
  assert.equal(result.skipped, 1);
  assert.equal(fs.readFileSync(path.join(to, "sessions", "a.json"), "utf8"), "target\n");
  assert.equal(fs.readFileSync(path.join(to, "sessions", "b.json"), "utf8"), "new\n");
  assert.equal(fs.readFileSync(path.join(to, "sessions", "c.json"), "utf8"), "fresh\n");
});

test("旧目录不存在时返回零计数且不创建目标", async () => {
  const base = tmp();
  const from = path.join(base, "missing");
  const to = path.join(base, "new");
  const result = await migrateDataDir(from, to);
  assert.equal(result.files, 0);
  assert.equal(result.bytes, 0);
  assert.equal(fs.existsSync(to), false);
});

test("相同、互相包含或非法目录直接拒绝", async () => {
  const base = tmp();
  const dir = path.join(base, "data");
  fs.mkdirSync(dir, { recursive: true });
  await assert.rejects(
    () => migrateDataDir(dir, dir),
    (error: unknown) => error instanceof DataDirMigrationError && /不能相同或互相包含/.test(error.message),
  );
  await assert.rejects(
    () => migrateDataDir(dir, path.join(dir, "nested")),
    (error: unknown) => error instanceof DataDirMigrationError && /不能相同或互相包含/.test(error.message),
  );
  await assert.rejects(
    () => migrateDataDir(path.join(dir, "sub"), dir),
    (error: unknown) => error instanceof DataDirMigrationError && /不能相同或互相包含/.test(error.message),
  );
  await assert.rejects(
    () => migrateDataDir("relative/path", path.join(base, "new")),
    (error: unknown) => error instanceof DataDirMigrationError && /必须是绝对路径/.test(error.message),
  );
  await assert.rejects(
    () => migrateDataDir(path.parse(dir).root, path.join(base, "new")),
    (error: unknown) => error instanceof DataDirMigrationError && /不能是文件系统根目录/.test(error.message),
  );
  const file = path.join(base, "file");
  fs.writeFileSync(file, "x");
  await assert.rejects(
    () => migrateDataDir(file, path.join(base, "new-file")),
    (error: unknown) => error instanceof DataDirMigrationError && /不是目录/.test(error.message),
  );
});

test("目标里的同名路径类型冲突时报错而不是覆盖", async () => {
  const base = tmp();
  // 源是文件、目标是目录。
  const fromFile = path.join(base, "old-file");
  const toDir = path.join(base, "new-dir");
  write(path.join(fromFile, "sessions"), "file");
  write(path.join(toDir, "sessions", "a.json"), "{}");
  await assert.rejects(
    () => migrateDataDir(fromFile, toDir),
    (error: unknown) => error instanceof DataDirMigrationError && /不是文件/.test(error.message),
  );

  // 源是目录、目标是文件。
  const fromDir = path.join(base, "old-dir");
  const toFile = path.join(base, "new-file");
  write(path.join(fromDir, "sessions", "a.json"), "{}");
  write(path.join(toFile, "sessions"), "file");
  await assert.rejects(
    () => migrateDataDir(fromDir, toFile),
    (error: unknown) => error instanceof DataDirMigrationError && /不是目录/.test(error.message),
  );
});
