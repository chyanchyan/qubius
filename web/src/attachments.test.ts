import assert from "node:assert/strict";
import test from "node:test";
import type { OutgoingImage } from "./api";
import { prepareAll } from "./Attachments";

function fakeFile(name: string): File {
  return { name } as File;
}

test("一张图片失败不丢弃同批其它图片，并汇总错误", async () => {
  const files = [fakeFile("a.png"), fakeFile("b.png"), fakeFile("c.png")];
  const { images, errors } = await prepareAll(files, async (file) => {
    if (file.name === "b.png") throw new Error("b.png 无法读取");
    return { mediaType: "image/png", data: file.name, name: file.name };
  });
  assert.deepEqual(images.map((image) => image.name), ["a.png", "c.png"]);
  assert.deepEqual(errors, ["b.png 无法读取"]);
});

test("非 Error 的失败也给出带文件名的提示", async () => {
  const files = [fakeFile("bad.png")];
  const { images, errors } = await prepareAll(files, async () => {
    throw "not-an-error";
  });
  assert.deepEqual(images, []);
  assert.deepEqual(errors, ["bad.png 无法读取"]);
});

test("同时解码的图片不超过 2 张", async () => {
  const files = Array.from({ length: 6 }, (_, index) => fakeFile(`${index}.png`));
  let active = 0;
  let peak = 0;
  const { images, errors } = await prepareAll(files, async (file) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active -= 1;
    return { mediaType: "image/png", data: file.name, name: file.name };
  });
  assert.equal(peak, 2, `并发峰值应为 2，实际 ${peak}`);
  assert.equal(images.length, 6);
  assert.deepEqual(errors, []);
});

test("全部成功时按输入顺序返回图片且没有错误", async () => {
  const files = [fakeFile("a.png"), fakeFile("b.png"), fakeFile("c.png")];
  const prepared = new Map<string, OutgoingImage>([
    ["a.png", { mediaType: "image/png", data: "a", name: "a.png" }],
    ["b.png", { mediaType: "image/jpeg", data: "b", name: "b.png" }],
    ["c.png", { mediaType: "image/webp", data: "c", name: "c.png" }],
  ]);
  const { images, errors } = await prepareAll(files, async (file) => {
    // 让后两张先完成，验证结果仍按输入顺序排列。
    await new Promise((resolve) => setTimeout(resolve, file.name === "a.png" ? 5 : 0));
    return prepared.get(file.name)!;
  });
  assert.deepEqual(images.map((image) => image.name), ["a.png", "b.png", "c.png"]);
  assert.deepEqual(errors, []);
});
