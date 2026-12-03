/**
 * 读取剪贴板文本。安全上下文里用 navigator.clipboard；局域网 HTTP、
 * 权限被拒或浏览器不支持读取时返回 null，由调用方让用户手动粘贴。
 */
export async function readClipboard(): Promise<string | null> {
  try {
    if (navigator.clipboard?.readText) {
      return await navigator.clipboard.readText();
    }
  } catch {
    // 非安全上下文或用户拒绝权限，交给调用方的兜底方案。
  }
  return null;
}

/**
 * 复制文本到剪贴板；局域网是 HTTP，navigator.clipboard 在非安全上下文
 * 不可用时回退到 textarea + execCommand。返回是否复制成功。
 */
export async function writeClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 继续走回退方案。
  }
  let area: HTMLTextAreaElement | undefined;
  try {
    area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.top = "-9999px";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    area?.remove();
  }
}
