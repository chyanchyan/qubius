// deploy/config-pointer.mjs：checkout 根 .qubius-root 指针的统一解析规则。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  readConfigPointer,
  stripPointerComment,
} from "./config-pointer.mjs";

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qubius-pointer-"));
  return {
    dir,
    write(text) {
      fs.writeFileSync(path.join(dir, ".qubius-root"), text);
    },
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("注释只在行首或空白后开始；路径里的 # 保留", () => {
  assert.equal(stripPointerComment("  # comment"), "");
  assert.equal(stripPointerComment("/srv/cfg # 说明"), "/srv/cfg");
  assert.equal(stripPointerComment("/srv/c#cfg"), "/srv/c#cfg");
});

test("没有指针、空文件或只有注释时回退为空串", () => {
  const r = repo();
  try {
    assert.equal(readConfigPointer(r.dir, { HOME: "/home/me" }), "");
    r.write("\n# comment\n\n");
    assert.equal(readConfigPointer(r.dir, { HOME: "/home/me" }), "");
  } finally {
    r.cleanup();
  }
});

test("绝对路径、相对路径和 ~ 都按 checkout 根解析", () => {
  const r = repo();
  const env = { HOME: "/home/me" };
  try {
    r.write("/srv/qubius-config\n");
    assert.equal(readConfigPointer(r.dir, env), "/srv/qubius-config");
    r.write("rel-config\n");
    assert.equal(readConfigPointer(r.dir, env), path.join(r.dir, "rel-config"));
    r.write("~/qubius-config\n");
    assert.equal(readConfigPointer(r.dir, env), "/home/me/qubius-config");
  } finally {
    r.cleanup();
  }
});

test("$HOME 不展开（与 lib.sh / server 一致），~user 跳过", () => {
  const r = repo();
  const env = { HOME: "/home/me" };
  try {
    r.write("$HOME/.config/qubius\n");
    assert.equal(
      readConfigPointer(r.dir, env),
      path.join(r.dir, "$HOME/.config/qubius"),
    );
    r.write("~other/qubius\nabsolute/path\n");
    assert.equal(readConfigPointer(r.dir, env), path.join(r.dir, "absolute/path"));
  } finally {
    r.cleanup();
  }
});

test("符号链接指针不跟随", () => {
  const r = repo();
  try {
    const target = path.join(r.dir, "real-pointer");
    fs.writeFileSync(target, "/srv/real\n");
    fs.symlinkSync(target, path.join(r.dir, ".qubius-root"));
    assert.equal(readConfigPointer(r.dir, { HOME: "/home/me" }), "");
  } finally {
    r.cleanup();
  }
});
