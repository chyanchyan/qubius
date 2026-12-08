/**
 * 本地 llama.cpp 的 Qwen4 模板只接受 text/image/audio 等内容块；
 * Claude Agent SDK 的工具搜索会发送 `tool_reference`，直接透传会让
 * llama-server 的 Jinja 模板报 500。这里在转发前把它换成一段文本。
 */
function toolReferenceText(block: Record<string, unknown>): string {
  const name = typeof block.tool_name === "string" ? block.tool_name.trim() : "";
  return name ? `[tool reference: ${name}]` : "[tool reference]";
}

/** 清理结果：变化判断走标志位，避免对整段内容反复做 JSON.stringify 比较。 */
interface SanitizeResult {
  value: unknown;
  changed: boolean;
}

function sanitizeBlock(block: unknown): SanitizeResult {
  if (!block || typeof block !== "object" || Array.isArray(block)) {
    return { value: block, changed: false };
  }
  const record = block as Record<string, unknown>;
  if (record.type === "tool_reference") {
    return { value: { type: "text", text: toolReferenceText(record) }, changed: true };
  }
  if (record.type === "tool_result" && Array.isArray(record.content)) {
    let changed = false;
    const content = record.content.map((item) => {
      const result = sanitizeBlock(item);
      if (result.changed) changed = true;
      return result.value;
    });
    return changed ? { value: { ...record, content }, changed: true } : { value: record, changed: false };
  }
  return { value: record, changed: false };
}

function sanitizeContent(value: unknown): SanitizeResult {
  if (!Array.isArray(value)) return { value, changed: false };
  let changed = false;
  const next = value.map((item) => {
    const result = sanitizeBlock(item);
    if (result.changed) changed = true;
    return result.value;
  });
  return changed ? { value: next, changed: true } : { value, changed: false };
}

/**
 * 就地清理请求体里的 tool_reference。返回是否发生了替换，便于测试和日志；
 * 调用方即使不做变化判断，也可以直接重新序列化转发。
 */
export function sanitizeToolReferences(body: Record<string, unknown>): boolean {
  let changed = false;
  const system = sanitizeContent(body.system);
  if (system.changed) {
    body.system = system.value;
    changed = true;
  }
  if (!Array.isArray(body.messages)) return changed;
  for (const message of body.messages) {
    if (!message || typeof message !== "object" || Array.isArray(message)) continue;
    const record = message as Record<string, unknown>;
    const content = sanitizeContent(record.content);
    if (content.changed) {
      record.content = content.value;
      changed = true;
    }
  }
  return changed;
}
