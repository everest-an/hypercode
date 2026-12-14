import type { RunAgentInput } from "@ag-ui/core";

type Messages = RunAgentInput["messages"];
type Message = Messages[number];

const DEFAULT_CONTEXT_CHARS = 120_000;

function textOf(message: Message): string {
  const parts: string[] = [];
  if (typeof message.content === "string") parts.push(message.content);
  else if (Array.isArray(message.content)) {
    parts.push(
      message.content
        .map((part) => {
          if (typeof part === "string") return part;
          if (part && typeof part === "object" && "text" in part) return String(part.text ?? "");
          return JSON.stringify(part);
        })
        .join(" "),
    );
  } else if (message.content) parts.push(JSON.stringify(message.content));
  // Tool arguments are sent back to the model on every step and can be larger
  // than the visible assistant text (a long shell command or file patch).
  const calls = (message as { toolCalls?: unknown }).toolCalls;
  if (calls) parts.push(JSON.stringify(calls));
  return parts.join(" ");
}

function isSystem(message: Message) {
  return message.role === "system" || message.role === "developer";
}

function clip(value: string, max: number) {
  return value.length <= max ? value : `${value.slice(0, max)}\n[truncated]`;
}

/**
 * Keep the model request inside a predictable context budget. CopilotKit sends
 * the whole thread on every run; without this, a long chat eventually fails
 * with a provider context-overflow error. We keep complete recent turns and a
 * compact note about older user/assistant text instead of a hard provider error.
 */
export function compactMessages(
  messages: Messages,
  maxChars = Number(process.env.AGENT_CONTEXT_CHARS ?? DEFAULT_CONTEXT_CHARS),
): Messages {
  const budget = Math.max(20_000, Math.min(400_000, maxChars));
  const total = messages.reduce((sum, message) => sum + textOf(message).length, 0);
  if (total <= budget) return messages;

  const system = messages.filter(isSystem);
  const conversation = messages.filter((message) => !isSystem(message));
  if (!conversation.length) return messages;

  // Start at a user turn so assistant tool calls and their tool results stay
  // together. Walk backwards until the retained window fits the budget.
  let start = conversation.length - 1;
  let used = 0;
  for (let index = conversation.length - 1; index >= 0; index -= 1) {
    const size = textOf(conversation[index]).length;
    if (used + size > budget && index < conversation.length - 1) break;
    used += size;
    start = index;
  }
  while (start > 0 && conversation[start].role !== "user") start -= 1;

  const dropped = conversation.slice(0, start);
  const kept = conversation.slice(start);
  const userNotes = dropped
    .filter((message) => message.role === "user")
    .slice(-4)
    .map((message) => clip(textOf(message).replace(/\s+/g, " ").trim(), 300));
  const assistantNote = dropped
    .filter((message) => message.role === "assistant")
    .slice(-1)
    .map((message) => clip(textOf(message).replace(/\s+/g, " ").trim(), 300));
  const summary = [
    "Earlier conversation was compacted to fit the model context.",
    ...(userNotes.length ? [`Earlier user requests:\n- ${userNotes.join("\n- ")}`] : []),
    ...(assistantNote.length ? [`Last omitted assistant note: ${assistantNote[0]}`] : []),
  ].join("\n\n");
  const note: Message = {
    id: `compacted-${Date.now()}`,
    role: "system",
    content: summary,
  } as Message;

  // A single oversized turn can still exceed the budget. Clip each large
  // message in the retained window; tool cards already cap their own output.
  const perMessage = Math.max(4_000, Math.floor(budget / Math.max(4, kept.length)));
  const bounded = kept.map((message) => {
    const text = textOf(message);
    if (text.length <= perMessage) return message;
    return { ...message, content: clip(text, perMessage) } as Message;
  });

  return [...system, note, ...bounded];
}
