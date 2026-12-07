/** 模型价格字段与校验；保持纯函数，设置页只负责展示和定位出错控件。 */
export type PricingKey = "input" | "output" | "cacheRead" | "cacheWrite";
export type EditablePricing = Record<PricingKey, string>;

export interface PricingField {
  key: PricingKey;
  label: string;
}

/**
 * 与服务端 PRICING_MAX 保持一致：单价按美元/百万 token 计，超过这个数
 * 基本是误填（例如把余额或手机号粘进来），拒绝保存避免成本统计离谱。
 */
export const PRICING_MAX = 10_000;

export const PRICING_FIELDS: ReadonlyArray<PricingField> = [
  { key: "input", label: "输入" },
  { key: "output", label: "输出" },
  { key: "cacheRead", label: "缓存读" },
  { key: "cacheWrite", label: "缓存写" },
];

/** 空输入（或只有空白）表示这一项不计价；0 是合法价格。 */
export function pricingFieldIsBlank(value: string): boolean {
  return value.trim() === "";
}

/**
 * 返回第一个非法价格字段；全部留空或都在 0–PRICING_MAX 之间时返回 null。
 * 调用方据此提示具体是哪一套配置的哪一项，并把焦点移过去。
 */
export function invalidPricingField(draft: EditablePricing): PricingField | null {
  for (const field of PRICING_FIELDS) {
    const raw = draft[field.key].trim();
    if (raw === "") continue;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0 || value > PRICING_MAX) return field;
  }
  return null;
}
