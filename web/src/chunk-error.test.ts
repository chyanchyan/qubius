import assert from "node:assert/strict";
import test from "node:test";
import { isStaleChunkError } from "./chunk-error";

test("识别各浏览器动态 import 失败的消息", () => {
  assert.equal(
    isStaleChunkError(new TypeError("Failed to fetch dynamically imported module: https://x/assets/SettingsPage-1.js")),
    true,
  );
  assert.equal(isStaleChunkError(new Error("error loading dynamically imported module")), true);
  assert.equal(isStaleChunkError(new Error("Importing a module script failed.")), true);
  assert.equal(isStaleChunkError(new Error("Unable to preload CSS for /assets/x.css")), true);
});

test("普通渲染异常不算资源更新", () => {
  assert.equal(isStaleChunkError(new TypeError("crypto.randomUUID is not a function")), false);
  assert.equal(isStaleChunkError(new Error("Cannot read properties of undefined")), false);
  assert.equal(isStaleChunkError(undefined), false);
});
