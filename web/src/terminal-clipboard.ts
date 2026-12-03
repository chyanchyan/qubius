/**
 * 命令行页的复制/粘贴辅助。
 *
 * xterm 的选中主要面向鼠标；iPhone 等触屏设备很难选中终端里的文本，
 * 所以工具栏的「复制」在没有选中内容时退回复制当前可见屏幕。
 * 粘贴优先读剪贴板，读不到时（局域网 HTTP 或权限被拒）由页面弹出
 * 输入框让用户手动粘贴。
 */

export interface TerminalBufferLineLike {
  translateToString(trimRight?: boolean): string;
}

export interface TerminalBufferLike {
  readonly viewportY: number;
  readonly length: number;
  getLine(index: number): TerminalBufferLineLike | undefined;
}

/** 当前可见屏幕的文本；右侧空白和末尾空行去掉，滚动区不计入。 */
export function visibleScreenText(buffer: TerminalBufferLike, rows: number): string {
  const height = Number.isFinite(rows) ? Math.max(0, Math.trunc(rows)) : 0;
  const start = Math.max(0, buffer.viewportY);
  const end = Math.min(buffer.length, start + height);
  const lines: string[] = [];
  for (let index = start; index < end; index++) {
    lines.push(buffer.getLine(index)?.translateToString(true) ?? "");
  }
  while (lines.length > 0 && !lines[lines.length - 1].trim()) lines.pop();
  return lines.join("\n");
}

/** 「复制」按钮要写进剪贴板的文本：有选中内容时用选中内容，否则用当前屏幕。 */
export function textToCopy(selection: string, screen: string): string {
  return selection || screen;
}
