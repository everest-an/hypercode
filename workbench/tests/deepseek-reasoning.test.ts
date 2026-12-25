import assert from "node:assert/strict";
import { test } from "node:test";
import { preserveDeepSeekReasoning } from "../apps/server/src/engine/tanstack-agent.ts";

test("DeepSeek reasoning adapter captures reasoning_content and echoes it on tool-call messages", () => {
  const fake = {
    extractReasoning(_chunk: unknown): { text: string } | undefined {
      return undefined;
    },
    convertMessage(message: unknown) {
      const m = message as { content?: string | null; toolCalls?: unknown[] };
      return {
        role: "assistant",
        content: m.toolCalls?.length ? null : (m.content ?? null),
        ...(m.toolCalls?.length ? { tool_calls: m.toolCalls } : {}),
      };
    },
  };
  const patched = preserveDeepSeekReasoning(fake);
  assert.deepEqual(
    patched.extractReasoning({ choices: [{ delta: { reasoning_content: "step 1" } }] }),
    { text: "step 1" },
  );
  assert.deepEqual(patched.extractReasoning({ choices: [{ delta: { reasoning: "alt" } }] }), {
    text: "alt",
  });
  assert.equal(patched.extractReasoning({ choices: [{ delta: { content: "hi" } }] }), undefined);

  const withThinking = patched.convertMessage({
    role: "assistant",
    content: null,
    toolCalls: [{ id: "call_1", function: { name: "read_workspace", arguments: "{}" } }],
    thinking: "I should inspect the workspace first.",
  }) as Record<string, unknown>;
  assert.equal(withThinking.reasoning_content, "I should inspect the workspace first.");
  assert.equal(withThinking.role, "assistant");

  const withoutThinking = patched.convertMessage({
    role: "assistant",
    content: null,
    toolCalls: [{ id: "call_1", function: { name: "read_workspace", arguments: "{}" } }],
  }) as Record<string, unknown>;
  assert.equal("reasoning_content" in withoutThinking, false);

  const textOnly = patched.convertMessage({
    role: "assistant",
    content: "final text",
    thinking: "some thoughts",
  }) as Record<string, unknown>;
  assert.equal(textOnly.content, "final text");
  assert.equal("reasoning_content" in textOnly, false);
});
