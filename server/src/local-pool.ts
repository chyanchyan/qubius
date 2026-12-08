import { createHash } from "node:crypto";
import { providerKind, type ProviderConfig } from "./settings.js";
import type { LocalPoolInfo } from "./local-pool-bridge.js";

/** 一个对话（主会话或子 agent）在池里的粘性分配。 */
export interface PoolAssignment {
  memberId: string;
  lastSeen: number;
}

/** 默认记住对话前缀的时间；超过后允许新的对话复用这个实例槽位。 */
export const POOL_ASSIGNMENT_TTL_MS = 30 * 60 * 1000;

/**
 * 把 Anthropic 的 system / content 统一成用于哈希的文本。
 * 只用于识别「同一个对话」，不参与模型请求。
 */
function contentToText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const block of value) {
      if (!block || typeof block !== "object") continue;
      const record = block as Record<string, unknown>;
      const text = record.text;
      if (typeof text === "string") parts.push(text);
    }
    return parts.join("\n");
  }
  if (value && typeof value === "object") {
    const text = (value as Record<string, unknown>).text;
    if (typeof text === "string") return text;
  }
  return "";
}

/**
 * 纯图片 / tool_result 之类没有文本的 content 也需要区分；
 * 取 JSON 前 2KB 做签名，避免不同的首条消息撞到同一个对话。
 */
function contentSignature(value: unknown): string {
  const text = contentToText(value);
  if (text) return text;
  if (value === undefined || value === null) return "";
  try {
    return JSON.stringify(value).slice(0, 2048);
  } catch {
    return String(value).slice(0, 2048);
  }
}

/**
 * 对话粘性键：provider + 模型 + system + 第一条 user 消息。
 *
 * Anthropic 的每次请求都会带完整 messages；主会话和每个子 agent 的
 * system/首条任务消息不同，因此同一对话的后续轮次哈希稳定，不同对话
 * 会落到不同键上。工具结果追加在后面，不影响前缀。
 *
 * providerId 参与哈希，避免不同池 / 直连接口之间同内容的对话互相抖动
 * 或误判成同一个对话。
 *
 * 已知限制：会话历史被压缩 / 截断后首条 user 消息会变化，从而算出新的
 * 键、可能换到另一个实例并丢失 prompt cache。这是内容哈希方案的固有限制。
 */
export function poolConversationKey(
  providerId: string,
  model: string,
  system: unknown,
  messages: unknown,
): string {
  const list = Array.isArray(messages) ? messages : [];
  const firstUser = list.find((item) => {
    if (!item || typeof item !== "object") return false;
    return (item as Record<string, unknown>).role === "user";
  }) as Record<string, unknown> | undefined;
  const firstMessage = firstUser ?? (list[0] as Record<string, unknown> | undefined);
  const seed = [
    providerId,
    model,
    contentSignature(system),
    firstMessage ? contentSignature(firstMessage.content) : "",
  ].join("\n\u0000\n");
  return createHash("sha256").update(seed).digest("hex");
}

/** 清理长时间没出现过的对话分配；这些槽位可以交给新对话。 */
export function prunePoolAssignments(
  assignments: Map<string, PoolAssignment>,
  now: number,
  ttlMs = POOL_ASSIGNMENT_TTL_MS,
): void {
  for (const [key, value] of assignments) {
    if (now - value.lastSeen <= ttlMs) continue;
    assignments.delete(key);
  }
}

/** 每个成员已缓存多少对话（同一实例上共享一个 KV 槽位）。 */
export function assignmentCounts(
  assignments: ReadonlyMap<string, PoolAssignment>,
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const value of assignments.values()) {
    counts.set(value.memberId, (counts.get(value.memberId) ?? 0) + 1);
  }
  return counts;
}

/**
 * 选一个成员：先看当前负载（进行中会话 + 在途请求），再看缓存的对话数。
 * 正在推理的实例比「只是缓存了一个闲置对话」的实例昂贵得多，所以
 * 有在途请求的卡永远排在空闲卡后面；同分时按成员顺序稳定选择。
 *
 * load 由三部分组成：
 * - cached：该实例上已有粘性分配的对话数（占用 KV 槽位）
 * - active：qubius 里直接指向这个实例的进行中会话数
 * - inflight：代理正在转发的请求数
 */
export function pickPoolMember<T extends { id: string }>(
  members: ReadonlyArray<T>,
  cached: ReadonlyMap<string, number>,
  active: ReadonlyMap<string, number>,
  inflight: ReadonlyMap<string, number>,
): T | undefined {
  let best: T | undefined;
  let bestLive = Number.POSITIVE_INFINITY;
  let bestCached = Number.POSITIVE_INFINITY;
  for (const member of members) {
    const cachedCount = cached.get(member.id) ?? 0;
    const live = (active.get(member.id) ?? 0) + (inflight.get(member.id) ?? 0);
    if (live < bestLive || (live === bestLive && cachedCount < bestCached)) {
      best = member;
      bestLive = live;
      bestCached = cachedCount;
    }
  }
  return best;
}

/**
 * 按 providerId + model 解析出代理要用的池子和候选成员。
 *
 * - 直连 local 接口：返回只含它自己的单成员池（apiKey 已 trim）。
 * - local-pool：汇总所有支持该模型的 local 接口；一个都没有时返回 undefined。
 * - 其它类型 / provider 不存在 / 模型不在该接口里：返回 undefined。
 */
export function resolveLocalPoolInfo(
  providers: ReadonlyArray<ProviderConfig>,
  providerId: string,
  model: string,
): LocalPoolInfo | undefined {
  const provider = providers.find((item) => item.id === providerId);
  if (!provider) return undefined;
  const kind = providerKind(provider);
  if (!provider.models.includes(model)) return undefined;
  // 直连 local 接口也走代理：统一做 tool_reference 清理和内部 token 鉴权。
  if (kind === "local") {
    return {
      id: provider.id,
      name: provider.name,
      members: [{
        id: provider.id,
        name: provider.name,
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey.trim(),
      }],
    };
  }
  if (kind !== "local-pool") return undefined;
  const members = providers
    .filter((item) => providerKind(item) === "local" && item.models.includes(model))
    .map((item) => ({
      id: item.id,
      name: item.name,
      baseUrl: item.baseUrl,
      apiKey: item.apiKey.trim(),
    }));
  if (members.length === 0) return undefined;
  return { id: provider.id, name: provider.name, members };
}
