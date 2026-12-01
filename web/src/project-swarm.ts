/** 项目级 swarm 单元上限的默认值与输入净化；只影响 swarm，不影响 prl。 */
export const DEFAULT_SWARM_MAX_UNITS = 8;
export const SWARM_MAX_UNITS_MIN = 1;
export const SWARM_MAX_UNITS_MAX = 256;

/** 服务端下发/本地状态里的上限：合法整数原样返回，缺失或非法回退 8。 */
export function normalizeSwarmMaxUnits(value: unknown): number {
  return typeof value === "number"
    && Number.isInteger(value)
    && value >= SWARM_MAX_UNITS_MIN
    && value <= SWARM_MAX_UNITS_MAX
    ? value
    : DEFAULT_SWARM_MAX_UNITS;
}

/**
 * 解析输入框里的上限。非整数或超出 1–256 时回退默认 8，并返回可直接展示的错误；
 * 空输入也按默认 8 处理。
 */
export function parseSwarmMaxUnitsInput(input: string): {
  value: number;
  error?: string;
} {
  const text = input.trim();
  if (!text) return { value: DEFAULT_SWARM_MAX_UNITS };
  if (!/^\d+$/.test(text)) {
    return { value: DEFAULT_SWARM_MAX_UNITS, error: "必须是 1 到 256 的整数，已回退 8" };
  }
  const value = Number(text);
  if (!Number.isInteger(value) || value < SWARM_MAX_UNITS_MIN || value > SWARM_MAX_UNITS_MAX) {
    return { value: DEFAULT_SWARM_MAX_UNITS, error: "必须是 1 到 256 的整数，已回退 8" };
  }
  return { value };
}
