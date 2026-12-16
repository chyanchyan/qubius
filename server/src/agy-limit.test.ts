import assert from "node:assert/strict";
import test from "node:test";
import { acquireAgySlot, agyMaxConcurrent, DEFAULT_AGY_MAX_CONCURRENT } from "./agy-limit.js";
import { callAgyText } from "./agy.js";

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

test("agyMaxConcurrent：默认值与非法环境变量回退", () => {
  assert.equal(agyMaxConcurrent({}), DEFAULT_AGY_MAX_CONCURRENT);
  assert.equal(agyMaxConcurrent({ QUBIUS_AGY_MAX_CONCURRENT: "0" }), DEFAULT_AGY_MAX_CONCURRENT);
  assert.equal(agyMaxConcurrent({ QUBIUS_AGY_MAX_CONCURRENT: "abc" }), DEFAULT_AGY_MAX_CONCURRENT);
  assert.equal(agyMaxConcurrent({ QUBIUS_AGY_MAX_CONCURRENT: "2" }), 2);
  assert.equal(agyMaxConcurrent({ QUBIUS_AGY_MAX_CONCURRENT: "999" }), 64);
});

test("acquireAgySlot：超过上限排队，等待时可中止，释放后继续放行", async () => {
  const previous = process.env.QUBIUS_AGY_MAX_CONCURRENT;
  process.env.QUBIUS_AGY_MAX_CONCURRENT = "2";
  try {
    const signal = new AbortController().signal;
    const first = await acquireAgySlot(signal);
    const second = await acquireAgySlot(signal);
    assert.ok(first);
    assert.ok(second);

    const abort = new AbortController();
    let thirdSettled = false;
    const third = acquireAgySlot(abort.signal).then((release) => {
      thirdSettled = true;
      return release;
    });
    await tick();
    assert.equal(thirdSettled, false);
    abort.abort();
    assert.equal(await third, undefined);

    let fourthSettled = false;
    const fourth = acquireAgySlot(signal).then((release) => {
      fourthSettled = true;
      return release;
    });
    await tick();
    assert.equal(fourthSettled, false);
    first!();
    const fourthRelease = await fourth;
    assert.ok(fourthRelease);
    // 重复释放是幂等的，不会把名额多退一次：此时名额仍是满的，第五个要排队。
    first!();
    let fifthSettled = false;
    const fifth = acquireAgySlot(signal).then((release) => {
      fifthSettled = true;
      return release;
    });
    await tick();
    assert.equal(fifthSettled, false);
    second!();
    const fifthRelease = await fifth;
    assert.ok(fifthRelease);
    fourthRelease!();
    fifthRelease!();
  } finally {
    if (previous === undefined) delete process.env.QUBIUS_AGY_MAX_CONCURRENT;
    else process.env.QUBIUS_AGY_MAX_CONCURRENT = previous;
  }
});

test("callAgyText 受全局并发上限约束", async () => {
  const previous = process.env.QUBIUS_AGY_MAX_CONCURRENT;
  process.env.QUBIUS_AGY_MAX_CONCURRENT = "1";
  try {
    let active = 0;
    let maxActive = 0;
    let started = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const runner = async () => {
      active += 1;
      started += 1;
      maxActive = Math.max(maxActive, active);
      if (started === 1) await firstGate;
      active -= 1;
      return {
        stdout: `${JSON.stringify({
          event: "result",
          result: { status: "SUCCESS", response: "ok" },
        })}\n`,
        stderr: "",
        exitCode: 0,
        timedOut: false,
        aborted: false,
      };
    };
    const deps = { runner, findAgy: () => "/opt/agy", env: {} };
    const signal = new AbortController().signal;
    const first = callAgyText(deps, {
      model: "m", systemPrompt: "", prompt: "一", timeoutMs: 2000, signal,
    });
    const second = callAgyText(deps, {
      model: "m", systemPrompt: "", prompt: "二", timeoutMs: 2000, signal,
    });
    await tick();
    assert.equal(started, 1);
    releaseFirst();
    await Promise.all([first, second]);
    assert.equal(started, 2);
    assert.equal(maxActive, 1);
  } finally {
    if (previous === undefined) delete process.env.QUBIUS_AGY_MAX_CONCURRENT;
    else process.env.QUBIUS_AGY_MAX_CONCURRENT = previous;
  }
});
