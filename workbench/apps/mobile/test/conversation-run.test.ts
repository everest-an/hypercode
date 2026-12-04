import assert from "node:assert/strict";
import { test } from "node:test";
import { repairToolHistory } from "../src/conversation-run.ts";

test("drops an incomplete assistant tool call and orphan tool results", () => {
  const messages = [
    { id: "user-1", role: "user", content: "find a page" },
    {
      id: "assistant-1",
      role: "assistant",
      content: "",
      toolCalls: [{ id: "call-1", type: "function", function: { name: "browse", arguments: "{}" } }],
    },
    { id: "user-2", role: "user", content: "wtf" },
    { id: "tool-orphan", role: "tool", toolCallId: "call-1", content: "late result" },
  ];
  const repaired = repairToolHistory(messages);
  assert.deepEqual(
    repaired.map((message) => message.id),
    ["user-1", "user-2"],
  );
});

test("keeps a complete tool pair", () => {
  const messages = [
    { id: "user-1", role: "user", content: "find a page" },
    {
      id: "assistant-1",
      role: "assistant",
      content: "",
      toolCalls: [{ id: "call-1", type: "function", function: { name: "browse", arguments: "{}" } }],
    },
    { id: "tool-1", role: "tool", toolCallId: "call-1", content: "page result" },
    { id: "assistant-2", role: "assistant", content: "Here is the result." },
  ];
  assert.equal(repairToolHistory(messages).length, 4);
});
