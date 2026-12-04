type RunError = { error: unknown; context?: { agentId?: string } };

type ToolAwareMessage = {
  role?: string;
  toolCalls?: { id?: string }[];
  toolCallId?: string;
};

/**
 * A run can be interrupted after the model emitted a tool call but before the
 * tool result was stored. Sending that history to the next run makes OpenAI
 * reject the whole thread ("assistant message with tool_calls must be followed
 * by tool messages"). Drop the incomplete assistant turn and any orphan tool
 * messages so one failed run does not poison the rest of the conversation.
 */
export function repairToolHistory<T extends ToolAwareMessage>(messages: readonly T[]): T[] {
  const validToolIds = new Set<string>();
  const dropped = new Set<number>();
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message.role !== "assistant" || !message.toolCalls?.length) continue;
    const callIds = new Set(
      message.toolCalls.map((call) => call.id).filter((id): id is string => Boolean(id)),
    );
    const resultIds = new Set<string>();
    let cursor = index + 1;
    while (cursor < messages.length && messages[cursor].role === "tool") {
      const id = messages[cursor].toolCallId;
      if (typeof id === "string") resultIds.add(id);
      cursor += 1;
    }
    if ([...callIds].every((id) => resultIds.has(id))) {
      for (const id of callIds) validToolIds.add(id);
      continue;
    }
    // The tool block is incomplete. Drop the assistant turn and every tool
    // message that belongs to it, not just the missing result.
    dropped.add(index);
    for (let tool = index + 1; tool < cursor; tool += 1) dropped.add(tool);
  }
  return messages.filter((message, index) => {
    if (dropped.has(index)) return false;
    if (message.role === "tool")
      return typeof message.toolCallId === "string" && validToolIds.has(message.toolCallId);
    return true;
  });
}

/** CopilotKit emits run failures through onError even when runAgent resolves. */
export async function runConversationTurn(
  agentId: string,
  execute: () => Promise<unknown>,
  subscribe: (listener: (event: RunError) => void) => { unsubscribe: () => void },
) {
  let failure: Error | undefined;
  const subscription = subscribe((event) => {
    if (event.context?.agentId && event.context.agentId !== agentId) return;
    failure = event.error instanceof Error ? event.error : new Error(String(event.error));
  });
  try {
    await execute();
    if (failure) throw failure;
  } finally {
    subscription.unsubscribe();
  }
}
