import type { OutgoingImage, Session, Transcript } from "./api";
import { localId } from "./local-id";

/**
 * 发送消息的本地乐观渲染。
 *
 * 网络往返和 SSE 回显都要时间，等它们回来再画会让刚发出的内容“消失一拍”。
 * 这里先在本地记录末尾放一条带 `status: "sending"` 的临时用户消息，POST
 * 返回后由真实条目整体替换；失败则删掉临时条目并恢复输入区。
 */

export function isOptimistic(item: Transcript): boolean {
  return item.status === "sending";
}

/** 构造一条发送中的用户消息；图片用本地 data URL 预览。 */
export function optimisticUserMessage(
  text: string,
  images: OutgoingImage[] = [],
  now: string = new Date().toISOString(),
): Transcript {
  const item: Transcript = {
    id: localId(),
    role: "user",
    text,
    at: now,
    status: "sending",
  };
  if (images.length > 0) item.pendingImages = images.map((image) => ({ ...image }));
  return item;
}

/** 把乐观消息接到本地记录末尾（已有同 id 时不重复追加）。 */
export function appendOptimistic(session: Session, item: Transcript): Session {
  const messages = session.messages ?? [];
  if (messages.some((message) => message.id === item.id)) return session;
  return { ...session, messages: [...messages, item] };
}

/** 移除一条乐观消息；不存在时原样返回，避免无意义的重新渲染。 */
export function dropOptimistic(session: Session, id: string): Session {
  const messages = session.messages;
  if (!messages?.some((message) => message.id === id)) return session;
  return { ...session, messages: messages.filter((message) => message.id !== id) };
}

/**
 * 一次发送期间需要记住的信息：临时条目，以及发送前的消息总数。
 * `baseCount` 是“发送后新增条目”的起始下标：`historyStart + 本地下标 >=
 * baseCount` 的条目才可能是这次发送的回执，用来排除历史里的同文本消息。
 */
export interface OptimisticSend {
  item: Transcript;
  baseCount: number;
}

export function beginOptimisticSend(
  session: Session,
  text: string,
  images: OutgoingImage[] = [],
): OptimisticSend {
  return {
    item: optimisticUserMessage(text, images),
    baseCount: session.messageCount ?? session.messages?.length ?? 0,
  };
}

/**
 * 服务端记录里是否已经出现这次发送的真实用户条目。
 *
 * 不能只看消息总数：运行中插话时，assistant 的流式输出也会让总数增长，
 * 那时临时条目会被提前删掉，POST 返回后真实条目才出现，界面闪一下。
 * 客户端 transcript 不含 sdkUuid，按正文 + 图片数匹配；服务端落库前会把
 * prompt 去掉首尾空白（建会话和发消息都一样），客户端乐观条目保留原始输入，
 * 所以正文要按 trim 后比较。再加上 `historyStart + index >= baseCount`，
 * 只认发送之后新增的条目，避免把历史里同样正文的消息（例如重复发“继续”）
 * 当成回执。
 */
function hasConfirmedOptimistic(session: Session, pending: OptimisticSend): boolean {
  const messages = session.messages ?? [];
  const start = session.historyStart ?? 0;
  return messages.some((message, index) => {
    if (message.role !== "user" || isOptimistic(message)) return false;
    if (message.text !== pending.item.text.trim()) return false;
    if ((message.images?.length ?? 0) !== (pending.item.pendingImages?.length ?? 0)) return false;
    return start + index >= pending.baseCount;
  });
}

/**
 * 把服务端数据与在途的乐观消息对齐。
 *
 * - 服务端记录里已经出现这条用户消息（见 hasConfirmedOptimistic）：删掉本地
 *   临时条目，以服务端条目为准。
 * - 还没出现（帧比 POST 旧，或只是 assistant 输出让计数增长）：重新把临时
 *   条目接回末尾，避免它被旧帧冲掉。
 */
export function reconcileOptimistic(
  session: Session,
  pending: OptimisticSend | null,
): Session {
  if (!pending) return session;
  return hasConfirmedOptimistic(session, pending)
    ? dropOptimistic(session, pending.item.id)
    : appendOptimistic(session, pending.item);
}
