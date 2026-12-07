/**
 * 本地 llama.cpp 的 Qwen4 模板只接受 text/image/audio 等内容块；
 * Claude Agent SDK 的工具搜索会发送 `tool_reference`，直接透传会让
 * llama-server 的 Jinja 模板报 500。这里在转发前把它换成一段文本。
 */
function toolReferenceText(block: Record<string, unknown>): string {
  const name = typeof block.tool_name === "string" ? block.tool_name.trim() : "";
  return name ? `[tool reference: ${name}]` : "[tool reference]";
}

function sanitizeBlock(block: unknown): unknown {
  if (!block || typeof block !== "object" || Array.isArray(block)) return block;
  const record = block as Record<string, unknown>;
  if (record.type === "tool_reference") {
    return { type: "text", text: toolReferenceText(record) };
  }
  if (record.type === "tool_result" && Array.isArray(record.content)) {
    return { ...record, content: record.content.map(sanitizeBlock) };
  }
  return record;
}

function sanitizeContent(value: unknown): unknown {
  return Array.isArray(value) ? value.map(sanitizeBlock) : value;
}

/**
 * 就地清理请求体里的 tool_reference。返回是否发生了替换，便于测试和日志；
 * 调用方即使不做变化判断，也可以直接重新序列化转发。
 */
export function sanitizeToolReferences(body: Record<string, unknown>): boolean {
  let changed = false;
  if (Array.isArray(body.system)) {
    const next = sanitizeContent(body.system) as unknown[];
    if (JSON.stringify(next) !== JSON.stringify(body.system)) changed = true;
    body.system = next;
  }
  if (!Array.isArray(body.messages)) return changed;
  for (const message of body.messages) {
    if (!message || typeof message !== "object" || Array.isArray(message)) continue;
    const record = message as Record<string, unknown>;
    if (!Array.isArray(record.content)) continue;
    const next = sanitizeContent(record.content) as unknown[];
    if (JSON.stringify(next) !== JSON.stringify(record.content)) changed = true;
    record.content = next;
  }
  return changed;
}
