import assert from "node:assert/strict";
import test from "node:test";
import { isTouchPointer, shouldAutoFocusComposer } from "./pointer";

test("只有 touch 指针触发隐藏手势", () => {
  assert.equal(isTouchPointer({ pointerType: "touch" }), true);
  assert.equal(isTouchPointer({ pointerType: "mouse" }), false);
  assert.equal(isTouchPointer({ pointerType: "pen" }), false);
});

test("只有桌面键鼠环境才自动聚焦输入框", () => {
  /* Node 里没有 window：不聚焦。 */
  assert.equal(shouldAutoFocusComposer(), false);

  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  const setWindow = (value: unknown) => Object.defineProperty(globalThis, "window", {
    configurable: true,
    value,
  });
  try {
    setWindow({
      matchMedia: (query: string) => ({ matches: query === "(hover: hover) and (pointer: fine)" }),
    });
    assert.equal(shouldAutoFocusComposer(), true);

    setWindow({ matchMedia: () => ({ matches: false }) });
    assert.equal(shouldAutoFocusComposer(), false);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "window", descriptor);
    else Reflect.deleteProperty(globalThis, "window");
  }
});
