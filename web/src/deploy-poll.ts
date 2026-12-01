/**
 * 部署轮询遇到 401 时的处理决策。
 *
 * 新实例启用鉴权后会换用部署响应里的一次性令牌；页面此刻仍带着旧 Cookie，
 * 状态接口持续 401。等到这一步再登录：旧实例还没重启时登录会失败，继续按
 * 重启逻辑等待；新实例起来后登录成功，立即重试轮询。
 *
 * 远程部署不返回明文新令牌：新实例以新令牌重启后状态接口立即 401，页面
 * 不可能靠自动登录恢复，直接进入「需要重新登录」，不必空转等超时。
 */
export type DeployPollAuthAction =
  | { kind: "switch-token"; token: string }
  | { kind: "auth-required" }
  | { kind: "none" };

export function deployPollAuthAction(input: {
  /** 接口返回的 HTTP 状态；网络错误没有状态码。 */
  status: number | undefined;
  /** 本次部署响应里带回的新令牌；远程隐藏时为空。 */
  pendingToken?: string;
  /** 页面保存的上一次一次性令牌，兼容提前关闭凭据框或刷新后的状态。 */
  storedToken?: string;
  /** 是否已在切换令牌，避免并发重复登录。 */
  switching: boolean;
  /** 远程隐藏了令牌：自动登录不可能恢复，需要用户重新登录。 */
  tokenHidden?: boolean;
}): DeployPollAuthAction {
  if (input.status !== 401) return { kind: "none" };
  const token = input.pendingToken || input.storedToken || "";
  if (token && !input.switching) return { kind: "switch-token", token };
  if (input.tokenHidden) return { kind: "auth-required" };
  return { kind: "none" };
}
