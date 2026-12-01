import assert from "node:assert/strict";
import test from "node:test";
import { deployPollAuthAction } from "./deploy-poll";

test("deployPollAuthAction：非 401 不处理", () => {
  assert.deepEqual(
    deployPollAuthAction({ status: undefined, switching: false }),
    { kind: "none" },
  );
  assert.deepEqual(
    deployPollAuthAction({ status: 500, pendingToken: "new", switching: false }),
    { kind: "none" },
  );
  // 401 但既没有可切换的令牌、也没有隐藏令牌标记：交给上层按重启逻辑等待。
  assert.deepEqual(
    deployPollAuthAction({ status: 401, switching: false }),
    { kind: "none" },
  );
});

test("deployPollAuthAction：401 时优先用本次部署的新令牌切换", () => {
  assert.deepEqual(
    deployPollAuthAction({
      status: 401,
      pendingToken: "new-token",
      storedToken: "old-token",
      switching: false,
    }),
    { kind: "switch-token", token: "new-token" },
  );
  // 一次性凭据框被提前关闭后，只能用页面保存的令牌。
  assert.deepEqual(
    deployPollAuthAction({ status: 401, storedToken: "saved-token", switching: false }),
    { kind: "switch-token", token: "saved-token" },
  );
});

test("deployPollAuthAction：正在切换令牌时避免重复登录", () => {
  assert.deepEqual(
    deployPollAuthAction({ status: 401, pendingToken: "new-token", switching: true }),
    { kind: "none" },
  );
});

test("deployPollAuthAction：远程隐藏令牌时直接要求重新登录", () => {
  assert.deepEqual(
    deployPollAuthAction({ status: 401, tokenHidden: true, switching: false }),
    { kind: "auth-required" },
  );
  // 隐藏令牌的部署不会同时下发令牌；即使有残留令牌，切换失败也会落到重登。
  assert.deepEqual(
    deployPollAuthAction({ status: 401, tokenHidden: true, pendingToken: "stale", switching: true }),
    { kind: "auth-required" },
  );
});
