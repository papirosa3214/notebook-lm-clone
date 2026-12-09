import type { ChatMessage, ProviderChatRequest, ToolDefinition } from '@notebook/shared/providers';

/**
 * OpenAI-compatible chat-completions shape for tool turns.
 *
 * OpenAI (and MiniMax's OpenAI path, OpenCode Go) expects:
 *   assistant { content, tool_calls: [{ id, type: 'function', function: { name, arguments } }] }
 *   tool      { tool_call_id, content }
 * Our ChatMessage carries the same facts under flat field names, so every
 * OpenAI-shaped provider maps through here instead of repeating the mapping.
 */
export function toOpenAIMessages(messages: ChatMessage[]): unknown[] {
  return messages.map((m) => {
    if (m.role === 'assistant' && m.toolCalls?.length) {
      return {
        role: 'assistant',
        content: m.content || null,
        tool_calls: m.toolCalls.map((c) => ({
          id: c.id,
          type: 'function',
          function: { name: c.name, arguments: c.arguments || '{}' },
        })),
      };
    }
    if (m.role === 'tool') {
      return { role: 'tool', tool_call_id: m.toolCallId, content: m.content };
    }
    return { role: m.role, content: m.content };
  });
}

/** JSON Schema tools in the OpenAI function-calling shape. */
export function toOpenAITools(tools: ToolDefinition[] | undefined): unknown[] | undefined {
  if (!tools?.length) return undefined;
  return tools.map((tool) => ({
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters: tool.parameters },
  }));
}

/**
 * Accumulates streamed `delta.tool_calls` fragments.
 *
 * Streaming splits one call across many deltas: the first carries `id` and
 * `function.name`, later ones carry `function.arguments` slices. Calls are
 * keyed by `index` so parallel calls do not merge. Finished calls are handed
 * back by `flush()` in request order.
 */
export class OpenAIToolCallAssembler {
  private readonly slots = new Map<number, { id: string; name: string; args: string }>();

  /** Feed one `choices[0].delta.tool_calls` array. Returns nothing: calls finish at end of stream. */
  feed(deltas: unknown): void {
    if (!Array.isArray(deltas)) return;
    for (const raw of deltas) {
      const delta = raw as { index?: number; id?: string; function?: { name?: string; arguments?: string } };
      const index = typeof delta.index === 'number' ? delta.index : 0;
      const slot = this.slots.get(index) ?? { id: '', name: '', args: '' };
      if (typeof delta.id === 'string' && delta.id) slot.id = delta.id;
      if (typeof delta.function?.name === 'string' && delta.function.name) slot.name = delta.function.name;
      if (typeof delta.function?.arguments === 'string') slot.args += delta.function.arguments;
      this.slots.set(index, slot);
    }
  }

  get size(): number {
    return this.slots.size;
  }

  flush(): { id: string; name: string; arguments: string }[] {
    const out = [...this.slots.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([index, slot]) => ({
        id: slot.id || `call_${index}`,
        name: slot.name,
        arguments: slot.args || '{}',
      }))
      .filter((call) => !!call.name);
    this.slots.clear();
    return out;
  }
}

/** True when the request asks for tools and the provider can forward them. */
export function wantsTools(req: ProviderChatRequest): boolean {
  return !!req.tools?.length;
}
