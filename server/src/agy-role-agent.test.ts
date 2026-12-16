import assert from "node:assert/strict";
import test from "node:test";
import type { AgyRunInput, AgyRunResult, AgyRunner } from "./agy.js";
import type { AgyAgentRunnerInput } from "./agy-agent.js";
import type { CursorAgentRunner } from "./cursor-agent.js";
import type { CursorRunInput, CursorRunResult } from "./cursor.js";
import { parseRoleVerdict } from "./prl-role.js";
import {
  createAgyRoleAgent,
  createRoleAgentDispatcher,
  type RoleAgentRequest,
} from "./role-agent.js";
import type { ProviderKind, RoleBinding, RoleKind } from "./types.js";

function binding(overrides: Partial<RoleBinding> = {}): RoleBinding {
  return {
    providerId: "agy1",
    providerName: "Antigravity",
    model: "antigravity-pro",
    effort: "high",
    ...overrides,
  };
}

function request(overrides: Partial<RoleAgentRequest> = {}): RoleAgentRequest {
  return {
    role: "sub-reviewer",
    binding: binding(),
    cwd: "/tmp/worktree",
    prompt: "请审核改动",
    systemPrompt: "你是子审核者",
    preset: false,
    maxTurns: 8,
    permissionMode: "default",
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

function resultLine(response: string, usage?: unknown): string {
  return `${JSON.stringify({
    event: "result",
    result: { status: "SUCCESS", response, ...(usage ? { usage } : {}) },
  })}\n`;
}

function providerById(kind: ProviderKind) {
  return (id: string) => (id === "missing" ? undefined : { kind });
}

function dispatcher(overrides: {
  kind?: ProviderKind;
  runner?: AgyRunner;
  agyAgent?: (input: AgyAgentRunnerInput) => Promise<{
    stdout: string;
    stderr: string;
    exitCode: number | null;
    timedOut: boolean;
    aborted: boolean;
  }>;
  cursorRunner?: (input: CursorRunInput) => Promise<CursorRunResult>;
  cursorAgent?: CursorAgentRunner;
  providerApiKey?: (providerId: string) => string | undefined;
  credential?: () => { apiKey: string; baseUrl: string };
} = {}) {
  return createRoleAgentDispatcher({
    providerById: providerById(overrides.kind ?? "agy"),
    credential: overrides.credential ?? (() => ({ apiKey: "sk", baseUrl: "https://example.test" })),
    ...(overrides.providerApiKey ? { providerApiKey: overrides.providerApiKey } : {}),
    ...(overrides.runner ? { agy: { runner: overrides.runner, findAgy: () => "/opt/agy" } } : {}),
    ...(overrides.agyAgent
      ? { agyAgent: { runner: overrides.agyAgent, findAgy: () => "/opt/agy" } }
      : {}),
    ...(overrides.cursorRunner
      ? { cursor: { findCursor: () => "/usr/bin/cursor-agent", runner: overrides.cursorRunner } }
      : {}),
    ...(overrides.cursorAgent
      ? { cursorAgent: { runner: overrides.cursorAgent, findCursor: () => "/usr/bin/cursor-agent" } }
      : {}),
  });
}

test("分派器：agy 执行角色走 agent 模式并带回工具名", async () => {
  const calls: AgyAgentRunnerInput[] = [];
  const events: string[] = [];
  const agent = dispatcher({
    agyAgent: async (input) => {
      calls.push(input);
      input.onLine?.(JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 2,
          state: "ACTIVE",
          step_type: "tool",
          tool_name: "run_command",
          tool_info: { name: "run_command", parameters: { CommandLine: "npm test" } },
        },
      }));
      input.onLine?.(JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 2,
          state: "DONE",
          step_type: "tool",
          tool_name: "run_command",
          tool_info: { name: "run_command", parameters: { CommandLine: "npm test" }, output: "ok" },
        },
      }));
      input.onLine?.(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "改好了" } }));
      return { stdout: "", stderr: "", exitCode: 0, timedOut: false, aborted: false };
    },
  });
  const result = await agent(request({
    role: "executor",
    permissionMode: "acceptEdits",
    onProgress: (item) => {
      if (item.toolName) events.push(item.toolName);
    },
  }));
  assert.equal(result.text, "改好了");
  assert.deepEqual(result.tools, ["run_command"]);
  assert.deepEqual(events, ["run_command"]);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.argv.slice(1, 3), ["--mode", "accept-edits"]);
  assert.equal(calls[0]!.cwd, "/tmp/worktree");
  const payload = JSON.parse(calls[0]!.stdin) as { message: { content: string } };
  assert.equal(payload.message.content, "你是子审核者\n\n请审核改动");
});

test("分派器：agy 执行角色只改文件没有正文时不判失败", async () => {
  const agent = dispatcher({
    agyAgent: async (input) => {
      input.onLine?.(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "" } }));
      return { stdout: "", stderr: "", exitCode: 0, timedOut: false, aborted: false };
    },
  });
  const result = await agent(request({ role: "executor" }));
  assert.match(result.text, /未输出文字总结/);
});

test("分派器：编排、子审核、集成审核绑定 agy 都允许", async () => {
  const roles: RoleKind[] = ["orchestrator", "sub-reviewer", "integration-reviewer"];
  for (const role of roles) {
    const agent = dispatcher({ runner: runner({ stdout: resultLine("结论：PASS") }) });
    const result = await agent(request({ role }));
    assert.equal(result.text, "结论：PASS", role);
    assert.deepEqual(result.tools, []);
  }
});

test("分派器：agy 走 CLI（argv 带 --model），非 agy 走 SDK（调用 credential）", async () => {
  let captured: AgyRunInput | undefined;
  const agyAgent = dispatcher({
    kind: "agy",
    runner: runner({ stdout: resultLine("好") }, (value) => {
      captured = value;
    }),
  });
  const text = await agyAgent(request());
  assert.equal(text.text, "好");
  assert.ok(captured);
  assert.ok(captured.argv.includes("--model"));
  assert.ok(captured.argv.includes("antigravity-pro"));

  // 非 agy：SDK 分支会在请求处理一开始就调用 credential。
  const sdkAgent = dispatcher({
    kind: "anthropic",
    credential: () => {
      throw new Error("SDK_CREDENTIAL_CALLED");
    },
  });
  await assert.rejects(sdkAgent(request()), /SDK_CREDENTIAL_CALLED/);
});

test("分派器：cursor 执行角色走 agent 模式并带回工具名", async () => {
  const calls: string[][] = [];
  const events: string[] = [];
  const agent = dispatcher({
    kind: "cursor",
    cursorAgent: async (input) => {
      calls.push(input.argv);
      input.onLine?.(JSON.stringify({
        type: "assistant",
        timestamp_ms: 1,
        message: { role: "assistant", content: [{ type: "text", text: "改好了" }] },
      }));
      input.onLine?.(JSON.stringify({
        type: "tool_call",
        subtype: "started",
        call_id: "t1",
        tool_call: { readToolCall: { toolCallId: "t1", args: { path: "a.txt" } } },
      }));
      input.onLine?.(JSON.stringify({ type: "result", subtype: "success", result: "改好了" }));
      return { stdout: "", stderr: "", exitCode: 0, timedOut: false, aborted: false };
    },
  });
  const result = await agent(request({
    role: "executor",
    onProgress: (item) => {
      if (item.toolName) events.push(item.toolName);
    },
  }));
  assert.equal(result.text, "改好了");
  assert.deepEqual(result.tools, ["Read"]);
  assert.deepEqual(events, ["Read"]);
  assert.equal(calls.length, 1);
  assert.ok(calls[0]!.includes("--trust"));
  assert.ok(!calls[0]!.includes("ask"));
  assert.equal(calls[0]!.at(-1), "你是子审核者\n\n请审核改动");
});

test("分派器：cursor 角色使用设置里保存的 API key，空正文执行不判失败", async () => {
  let textEnv: NodeJS.ProcessEnv | undefined;
  let execEnv: NodeJS.ProcessEnv | undefined;
  const agent = createRoleAgentDispatcher({
    providerById: providerById("cursor"),
    credential: () => ({ apiKey: "sk", baseUrl: "https://example.test" }),
    providerApiKey: () => "saved-cursor-key",
    cursor: {
      findCursor: () => "/usr/bin/cursor-agent",
      runner: async (input) => {
        textEnv = input.env;
        return {
          stdout: `${JSON.stringify({ type: "result", result: "结论：PASS" })}\n`,
          stderr: "",
          exitCode: 0,
          timedOut: false,
          aborted: false,
        };
      },
    },
    cursorAgent: {
      findCursor: () => "/usr/bin/cursor-agent",
      runner: async (input) => {
        execEnv = input.env;
        // 只调工具、没有任何正文的成功结果。
        input.onLine?.(JSON.stringify({ type: "result", subtype: "success", result: "" }));
        return { stdout: "", stderr: "", exitCode: 0, timedOut: false, aborted: false };
      },
    },
  });

  const review = await agent(request({ role: "sub-reviewer" }));
  assert.equal(review.text, "结论：PASS");
  assert.equal(textEnv?.CURSOR_API_KEY, "saved-cursor-key");

  const executed = await agent(request({ role: "executor" }));
  assert.equal(execEnv?.CURSOR_API_KEY, "saved-cursor-key");
  assert.match(executed.text, /未输出文字总结/);
});

test("分派器：接口已删除时给出可定位错误", async () => {
  const agent = dispatcher({ runner: runner({ stdout: resultLine("不应执行") }) });
  await assert.rejects(agent(request({ binding: binding({ providerId: "missing" }) })), /已删除/);
});

test("createAgyRoleAgent：裁定行能被 parseRoleVerdict 解析，usage 与 onProgress 正确", async () => {
  const progress: string[] = [];
  let captured: AgyRunInput | undefined;
  const agent = createAgyRoleAgent({
    findAgy: () => "/opt/agy",
    runner: runner({
      stdout: resultLine("结论：PASS", {
        input_tokens: 11,
        output_tokens: 22,
        cache_read_tokens: 33,
      }),
    }, (value) => {
      captured = value;
    }),
  });

  const result = await agent(request({
    onProgress: (item) => {
      if (item.message) progress.push(item.message);
    },
  }));

  assert.equal(result.text, "结论：PASS");
  assert.equal(parseRoleVerdict(result.text).pass, true);
  assert.deepEqual(result.usage, { input: 11, output: 22, cacheRead: 33, cacheWrite: 0 });
  assert.deepEqual(result.tools, []);
  assert.deepEqual(progress, ["调用 agy 中"]);
  assert.ok(captured);
});

test("createAgyRoleAgent：超时、未登录、空回答的错误路径", async () => {
  const timeouts = createAgyRoleAgent({
    findAgy: () => "/opt/agy",
    runner: runner({ timedOut: true }),
  });
  await assert.rejects(timeouts(request()), /超时/);

  const notLoggedIn = createAgyRoleAgent({
    findAgy: () => "/opt/agy",
    runner: runner({ stderr: "authentication failed or timed out" }),
  });
  await assert.rejects(notLoggedIn(request()), /未登录/);

  const empty = createAgyRoleAgent({
    findAgy: () => "/opt/agy",
    runner: runner({ stdout: resultLine("") }),
  });
  await assert.rejects(empty(request()), /没有返回内容/);
});
