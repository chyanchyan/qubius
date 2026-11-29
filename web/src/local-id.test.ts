import assert from "node:assert/strict";
import test from "node:test";
import { localId } from "./local-id";

const CRYPTO_DESCRIPTOR = Object.getOwnPropertyDescriptor(globalThis, "crypto");

/** 模拟局域网 http 的非安全上下文：浏览器不提供 crypto.randomUUID。 */
function withoutRandomUuid(): void {
  Object.defineProperty(globalThis, "crypto", {
    value: {},
    configurable: true,
  });
}

test.afterEach(() => {
  if (CRYPTO_DESCRIPTOR) Object.defineProperty(globalThis, "crypto", CRYPTO_DESCRIPTOR);
});

test("localId 在安全上下文里带前缀并使用 randomUUID", () => {
  const id = localId("provider");
  assert.match(id, /^provider-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
});

test("localId 在没有 crypto.randomUUID 时仍然生成唯一 id", () => {
  withoutRandomUuid();
  const ids = new Set(Array.from({ length: 50 }, () => localId("provider")));
  assert.equal(ids.size, 50);
  for (const id of ids) assert.match(id, /^provider-\d+-[a-z0-9]+$/);
});

test("localId 省略前缀时用 local，兼容占位会话和乐观消息", () => {
  withoutRandomUuid();
  assert.match(localId(), /^local-\d+-[a-z0-9]+$/);
});
