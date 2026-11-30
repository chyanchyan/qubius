import type { IncomingMessage } from "node:http";
import {
  WEBHOOK_MAX_BODY_BYTES,
  type ScheduleWebhookService,
  type WebhookHttpResult,
} from "./webhooks.js";

class WebhookBodyTooLargeError extends Error {}

function firstHeader(value: string | string[] | undefined): string | undefined {
  const result = Array.isArray(value) ? value[0] : value;
  return result === undefined ? undefined : result;
}

/**
 * 读取 webhook 请求体。上限固定 256 KiB，不受通用 requestBodyBytes 设置影响。
 * 读取失败只把「过大」映射成 413；其它异常继续抛出，交给外层统一处理，
 * 不会被当成成功响应吞掉。
 */
async function readWebhookBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > WEBHOOK_MAX_BODY_BYTES) throw new WebhookBodyTooLargeError();
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * /api/hooks/schedules/<token> 的 HTTP 适配层：只负责方法、请求体和状态码，
 * 业务（查找、幂等、限流、触发运行）都在 ScheduleWebhookService 里。
 */
export async function handleScheduleWebhookHttp(
  service: ScheduleWebhookService,
  token: string,
  req: IncomingMessage,
  method: string,
): Promise<WebhookHttpResult> {
  if (method !== "POST") {
    return { status: 405, body: { error: "不支持的方法" } };
  }
  let rawBody: string;
  try {
    rawBody = await readWebhookBody(req);
  } catch (error) {
    if (error instanceof WebhookBodyTooLargeError) {
      return { status: 413, body: { error: "请求过大" } };
    }
    throw error;
  }
  let json: unknown;
  if (rawBody.length > 0) {
    try {
      json = JSON.parse(rawBody);
    } catch {
      return { status: 400, body: { error: "请求不是 JSON" } };
    }
  }
  const idempotencyKey = firstHeader(req.headers["idempotency-key"]);
  const githubDelivery = firstHeader(req.headers["x-github-delivery"]);
  return service.deliver(token, {
    rawBody,
    json,
    headers: {
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      ...(githubDelivery === undefined ? {} : { githubDelivery }),
    },
  });
}
