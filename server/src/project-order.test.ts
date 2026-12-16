import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  loadProjectOrder,
  orderProjects,
  PROJECT_ORDER_FILE,
  saveProjectOrder,
} from "./project-order.js";

test("项目顺序：保存后可读回，损坏文件按空顺序降级", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-project-order-"));
  try {
    assert.deepEqual(loadProjectOrder(dir), []);
    saveProjectOrder(dir, ["chat", "b", "a"]);
    assert.deepEqual(loadProjectOrder(dir), ["chat", "b", "a"]);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(dir, PROJECT_ORDER_FILE), "utf8")),
      ["chat", "b", "a"],
    );

    fs.writeFileSync(path.join(dir, PROJECT_ORDER_FILE), "not json");
    assert.deepEqual(loadProjectOrder(dir), []);

    fs.writeFileSync(path.join(dir, PROJECT_ORDER_FILE), JSON.stringify(["a", "a", 1, " ", "b"]));
    assert.deepEqual(loadProjectOrder(dir), ["a", "b"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("项目排序：内置项目固定最前，未知项目按原顺序追加", () => {
  const projects = [
    { id: "a", name: "A", builtin: false },
    { id: "b", name: "B", builtin: false },
    { id: "c", name: "C", builtin: false },
    { id: "chat", name: "普通对话", builtin: true },
  ];
  assert.deepEqual(
    orderProjects(projects, ["c", "chat", "a"]).map((project) => project.id),
    ["chat", "c", "a", "b"],
  );
  assert.deepEqual(
    orderProjects(projects, []).map((project) => project.id),
    ["chat", "a", "b", "c"],
  );
  assert.deepEqual(
    orderProjects(projects, ["gone", "b", "c"]).map((project) => project.id),
    ["chat", "b", "c", "a"],
  );
});
