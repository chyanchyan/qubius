import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_SWARM_MAX_UNITS,
  normalizeSwarmMaxUnits,
  parseSwarmMaxUnitsInput,
} from "./project-swarm";

test("normalizeSwarmMaxUnits：缺失/非法回退 8，合法值原样保留", () => {
  assert.equal(normalizeSwarmMaxUnits(undefined), DEFAULT_SWARM_MAX_UNITS);
  assert.equal(normalizeSwarmMaxUnits(null), 8);
  assert.equal(normalizeSwarmMaxUnits("8"), 8);
  assert.equal(normalizeSwarmMaxUnits(4.5), 8);
  assert.equal(normalizeSwarmMaxUnits(0), 8);
  assert.equal(normalizeSwarmMaxUnits(257), 8);
  assert.equal(normalizeSwarmMaxUnits(1), 1);
  assert.equal(normalizeSwarmMaxUnits(8), 8);
  assert.equal(normalizeSwarmMaxUnits(256), 256);
});

test("parseSwarmMaxUnitsInput：合法输入返回数值，非法输入回退 8 并提示", () => {
  assert.deepEqual(parseSwarmMaxUnitsInput("8"), { value: 8 });
  assert.deepEqual(parseSwarmMaxUnitsInput(" 12 "), { value: 12 });
  assert.deepEqual(parseSwarmMaxUnitsInput("1"), { value: 1 });
  assert.deepEqual(parseSwarmMaxUnitsInput("256"), { value: 256 });
  // 清空输入按默认 8 处理，不额外报错。
  assert.deepEqual(parseSwarmMaxUnitsInput(""), { value: 8 });

  for (const input of ["0", "257", "abc", "4.5", "-1", "1e3"]) {
    const parsed = parseSwarmMaxUnitsInput(input);
    assert.equal(parsed.value, 8, input);
    assert.ok(parsed.error?.includes("1 到 256"), input);
  }
});
