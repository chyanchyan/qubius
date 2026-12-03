import assert from "node:assert/strict";
import test from "node:test";
import { textToCopy, visibleScreenText, type TerminalBufferLike } from "./terminal-clipboard";

function buffer(lines: string[], viewportY = 0): TerminalBufferLike {
  return {
    viewportY,
    length: lines.length,
    getLine: (index) => {
      const text = lines[index];
      if (text === undefined) return undefined;
      return {
        translateToString: (trimRight?: boolean) => (trimRight ? text.replace(/\s+$/, "") : text),
      };
    },
  };
}

test("复制当前可见屏幕，去掉右侧空白和末尾空行", () => {
  const view = buffer(["$ ls   ", "file-a", "", "   "]);
  assert.equal(visibleScreenText(view, 4), "$ ls\nfile-a");
});

test("只取视口范围，滚动区不算", () => {
  const view = buffer(["old-1", "old-2", "now-1", "now-2", "below"], 2);
  assert.equal(visibleScreenText(view, 2), "now-1\nnow-2");
  assert.equal(visibleScreenText(view, 99), "now-1\nnow-2\nbelow");
});

test("空屏幕和越界视口返回空串", () => {
  assert.equal(visibleScreenText(buffer([]), 24), "");
  assert.equal(visibleScreenText(buffer(["only"], 5), 24), "");
  assert.equal(visibleScreenText(buffer(["only"], 5), Number.NaN), "");
});

test("有选中内容时复制选中，没有时复制屏幕", () => {
  assert.equal(textToCopy("selected", "screen"), "selected");
  assert.equal(textToCopy("", "screen"), "screen");
  assert.equal(textToCopy("", ""), "");
});
