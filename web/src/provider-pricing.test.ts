import assert from "node:assert/strict";
import test from "node:test";
import { invalidPricingField, type EditablePricing } from "./provider-pricing";

function draft(overrides: Partial<EditablePricing> = {}): EditablePricing {
  return { input: "", output: "", cacheRead: "", cacheWrite: "", ...overrides };
}

test("价格全部留空表示不计价", () => {
  assert.equal(invalidPricingField(draft()), null);
  // 只有空白字符也按留空处理。
  assert.equal(invalidPricingField(draft({ input: "  ", cacheWrite: "\t" })), null);
});

test("0 和范围内的价格可以保存", () => {
  assert.equal(invalidPricingField(draft({ input: "0" })), null);
  assert.equal(invalidPricingField(draft({ output: "0.5", cacheRead: "3" })), null);
  assert.equal(invalidPricingField(draft({ cacheWrite: "10000" })), null);
});

test("负数、超范围和无法解析的价格会定位到具体字段", () => {
  assert.equal(invalidPricingField(draft({ input: "-1" }))?.key, "input");
  assert.equal(invalidPricingField(draft({ output: "10001" }))?.key, "output");
  assert.equal(invalidPricingField(draft({ cacheRead: "abc" }))?.key, "cacheRead");
  assert.equal(invalidPricingField(draft({ cacheWrite: "Infinity" }))?.key, "cacheWrite");
});

test("多个非法字段时按展示顺序返回第一个", () => {
  const invalid = invalidPricingField(draft({ input: "-1", output: "-2" }));
  assert.equal(invalid?.key, "input");
  assert.equal(invalid?.label, "输入");
});
