import assert from "node:assert/strict";
import test from "node:test";
import type { AgyRunInput, AgyRunResult, AgyRunner } from "./agy.js";
import {
  createAgyDiscussant,
  createDiscussantDispatcher,
  discussantText,
  DISCUSSION_KIND_LABEL,
  type DiscussantRequest,
} from "./discussion.js";
import type { CursorRunInput, CursorRunResult } from "./cursor.js";
import type { DiscussionKind, DiscussionParticipant, ProviderKind } from "./types.js";

function participant(providerId: string, model: string, overrides: Partial<DiscussionParticipant> = {}): DiscussionParticipant {
  return {
    name: "参与者",
    providerId,
    providerName: "接口",
    model,
    effort: "high",
    ...overrides,
  };
}

function request(overrides: Partial<DiscussantRequest> = {}): DiscussantRequest {
  return {
    participant: participant("agy1", "antigravity-pro"),
    kind: "answer",
    round: 1,
    systemPrompt: "你是参与者",
    prompt: "请回答",
    cwd: "/tmp/worktree",
    signal: new AbortController().signal,
    ...overrides,
  };
}

function runner(
  result: Partial<AgyRunResult>,
  onCall?: (value: AgyRunInput) => void,
): AgyRunner {
  return async (value) => {
    onCall?.(value);
    return {
      stdout: "",
      stderr: "",
      exitCode: 0,
      timedOut: false,
      aborted: false,
      ...result,
    };
  };
}

function resultLine(response: string): string {
  return `${JSON.stringify({ event: "result", result: { status: "SUCCESS", response } })}\n`;
}

function providerById(kind: ProviderKind) {
  return (id: string) => (id === "missing" ? undefined : { kind });
}

function dispatcher(overrides: {
  kind?: ProviderKind;
  runner?: AgyRunner;
  cursorRunner?: (input: CursorRunInput) => Promise<CursorRunResult>;
  providerApiKey?: (providerId: string) => string | undefined;
  credential?: () => { apiKey: string; baseUrl: string };
} = {}) {
  return createDiscussantDispatcher({
    providerById: providerById(overrides.kind ?? "agy"),
    credential: overrides.credential ?? (() => ({ apiKey: "sk", baseUrl: "https://example.test" })),
    ...(overrides.providerApiKey ? { providerApiKey: overrides.providerApiKey } : {}),
    ...(overrides.runner ? { agy: { runner: overrides.runner, findAgy: () => "/opt/agy" } } : {}),
    ...(overrides.cursorRunner
      ? { cursor: { findCursor: () => "/usr/bin/cursor-agent", runner: overrides.cursorRunner } }
      : {}),
  });
}

test("分派器：cursor 参与者使用设置里保存的 API key", async () => {
  let env: NodeJS.ProcessEnv | undefined;
  const agent = dispatcher({
    kind: "cursor",
    providerApiKey: () => "saved-cursor-key",
    cursorRunner: async (input) => {
      env = input.env;
      return {
        stdout: `${JSON.stringify({ type: "result", result: "回答" })}\n`,
        stderr: "",
        exitCode: 0,
        timedOut: false,
        aborted: false,
      };
    },
  });
  assert.equal(discussantText(await agent(request())), "回答");
  assert.equal(env?.CURSOR_API_KEY, "saved-cursor-key");
});

test("分派器：agy 参与者走 CLI，非 agy 参与者走 SDK", async () => {
  let captured: AgyRunInput | undefined;
  const agy = dispatcher({
    kind: "agy",
    runner: runner({ stdout: resultLine("好") }, (value) => {
      captured = value;
    }),
  });
  assert.equal(discussantText(await agy(request())), "好");
  assert.ok(captured);
  assert.ok(captured.argv.includes("antigravity-pro"));

  const sdk = dispatcher({
    kind: "anthropic",
    credential: () => {
      throw new Error("SDK_CREDENTIAL_CALLED");
    },
  });
  await assert.rejects(sdk(request()), /SDK_CREDENTIAL_CALLED/);
});

test("分派器：参与者接口已删除时报错", async () => {
  const discussant = dispatcher({ runner: runner({ stdout: resultLine("不应执行") }) });
  await assert.rejects(
    discussant(request({ participant: participant("missing", "antigravity-pro") })),
    /已删除/,
  );
});

test("createAgyDiscussant：拆分、回答、审阅、答辩、最终结论都能拿到文本", async () => {
  const kinds: DiscussionKind[] = ["decompose", "answer", "review", "rebuttal", "final"];
  for (const kind of kinds) {
    const discussant = createAgyDiscussant({
      findAgy: () => "/opt/agy",
      runner: runner({ stdout: resultLine(`结论（${DISCUSSION_KIND_LABEL[kind]}）`) }),
    });
    const text = discussantText(await discussant(request({ kind })));
    assert.equal(text, `结论（${DISCUSSION_KIND_LABEL[kind]}）`, kind);
  }
});

test("createAgyDiscussant：空回答、未登录、超时正确报错", async () => {
  const empty = createAgyDiscussant({
    findAgy: () => "/opt/agy",
    runner: runner({ stdout: resultLine("") }),
  });
  await assert.rejects(empty(request()), /没有返回内容/);

  const notLoggedIn = createAgyDiscussant({
    findAgy: () => "/opt/agy",
    runner: runner({ stderr: "authentication failed or timed out" }),
  });
  await assert.rejects(notLoggedIn(request()), /未登录/);

  const timeout = createAgyDiscussant({
    findAgy: () => "/opt/agy",
    runner: runner({ timedOut: true }),
  });
  await assert.rejects(timeout(request()), /超时/);
});
