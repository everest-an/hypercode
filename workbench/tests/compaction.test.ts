import assert from "node:assert/strict";
import { test } from "node:test";
import type { RunAgentInput } from "@ag-ui/core";
import { compactMessages } from "../apps/server/src/engine/compaction.ts";

type Messages = RunAgentInput["messages"];
type Message = Messages[number];

function user(id: string, content: string): Message {
  return { id, role: "user", content } as Message;
}

function assistant(id: string, content: string): Message {
  return { id, role: "assistant", content } as Message;
}

function system(id: string, content: string): Message {
  return { id, role: "system", content } as Message;
}

test("a short thread is passed through without rewriting it", () => {
  const messages = [system("s", "be helpful"), user("u1", "hello"), assistant("a1", "hi")];
  assert.equal(compactMessages(messages, 20_000), messages);
});

test("a long thread keeps system prompts, recent turns and a compact note", () => {
  const messages: Messages = [system("s", "system prompt")];
  for (let index = 0; index < 60; index += 1) {
    messages.push(user(`u${index}`, `request ${index} ${"x".repeat(4_000)}`));
    messages.push(assistant(`a${index}`, `answer ${index} ${"y".repeat(4_000)}`));
  }

  const compacted = compactMessages(messages, 40_000);
  assert.ok(compacted.length < messages.length);
  assert.equal(compacted[0].id, "s");
  assert.equal(compacted[1].role, "system");
  assert.match(String(compacted[1].content), /Earlier conversation was compacted/);
  assert.equal(compacted[2].role, "user");
  assert.equal(compacted.at(-1)?.id, "a59");
  assert.ok(compacted.reduce((sum, message) => sum + String(message.content).length, 0) < 80_000);
});

test("an oversized single turn is clipped instead of overflowing the provider", () => {
  const messages: Messages = [system("s", "prompt"), user("u1", "z".repeat(500_000))];
  const compacted = compactMessages(messages, 40_000);
  const body = String(compacted.at(-1)?.content);
  assert.ok(body.length < 100_000);
  assert.match(body, /\[truncated\]/);
});

test("the retained window begins at a user turn so tool steps stay together", () => {
  const messages: Messages = [system("s", "prompt")];
  for (let index = 0; index < 30; index += 1) {
    messages.push(user(`u${index}`, `request ${index} ${"x".repeat(3_000)}`));
    messages.push({
      id: `tool-call-${index}`,
      role: "assistant",
      toolCalls: [{ id: `c${index}`, type: "function", function: { name: "f", arguments: "{}" } }],
    } as Message);
    messages.push({
      id: `tool-result-${index}`,
      role: "tool",
      toolCallId: `c${index}`,
      content: "result",
    } as Message);
  }

  const compacted = compactMessages(messages, 30_000);
  assert.equal(compacted[2].role, "user");
  for (let index = 2; index < compacted.length; index += 1) {
    if (compacted[index].role === "tool")
      assert.equal(compacted[index - 1].role, "assistant", "tool result should follow its call");
  }
});
