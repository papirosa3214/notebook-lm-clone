import { config } from '../config.js';
import type {
  ChatMessage,
  ChatStreamEvent,
  LLMProvider,
  ProviderChatRequest,
} from '@notebook/shared/providers';

/** Tool arguments arrive as JSON text; a broken payload must not crash the request. */
function parseArguments(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || '{}');
    return typeof parsed === 'object' && parsed ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Anthropic expects tool results as a user turn with tool_result blocks, and
 *  assistant tool calls as tool_use blocks — not as flat `content: string`. */
function toAnthropicMessages(messages: ChatMessage[]): unknown[] {
  const out: unknown[] = [];
  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'tool') {
      const block = {
        type: 'tool_result',
        tool_use_id: m.toolCallId,
        content: m.content,
      };
      const last = out[out.length - 1] as { role?: string; content?: unknown[] } | undefined;
      if (last?.role === 'user' && Array.isArray(last.content)) last.content.push(block);
      else out.push({ role: 'user', content: [block] });
      continue;
    }
    if (m.role === 'assistant' && m.toolCalls?.length) {
      out.push({
        role: 'assistant',
        content: [
          ...(m.content ? [{ type: 'text', text: m.content }] : []),
          ...m.toolCalls.map((c) => ({
            type: 'tool_use',
            id: c.id,
            name: c.name,
            input: parseArguments(c.arguments),
          })),
        ],
      });
      continue;
    }
    out.push({ role: m.role, content: m.content });
  }
  return out;
}

function toAnthropicTools(tools: ProviderChatRequest['tools']) {
  return tools?.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.parameters,
  }));
}

export class AnthropicProvider implements LLMProvider {
  readonly id = 'anthropic' as const;
  readonly defaultModel = 'claude-sonnet-4-5';
  readonly supportsTools = true;

  async listModels(): Promise<string[]> {
    return [
      'claude-sonnet-4-5',
      'claude-opus-4-1',
      'claude-haiku-4-5',
    ];
  }

  async *chat(req: ProviderChatRequest): AsyncIterable<ChatStreamEvent> {
    if (!config.ANTHROPIC_API_KEY) {
      throw new Error('ANTHROPIC_API_KEY not set');
    }
    // Extract system message (Anthropic takes it as a separate field)
    const systemMsg = req.messages.find((m) => m.role === 'system');
    const restMessages = req.messages.filter((m) => m.role !== 'system');

    const body = JSON.stringify({
      model: req.model,
      max_tokens: req.maxTokens ?? 1024,
      temperature: req.temperature ?? 0.2,
      system: systemMsg?.content,
      messages: toAnthropicMessages(restMessages),
      stream: true,
      ...(req.tools?.length ? { tools: toAnthropicTools(req.tools) } : {}),
    });
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': config.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body,
    });
    if (!res.ok || !res.body) {
      throw new Error(`anthropic http ${res.status}: ${await res.text()}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    // Tool call assembly: Anthropic streams input as input_json_delta fragments.
    const pending = new Map<number, { id: string; name: string; json: string }>();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let ev: number;
      while ((ev = buf.indexOf('\n\n')) !== -1) {
        const block = buf.slice(0, ev);
        buf = buf.slice(ev + 2);
        const eventMatch = block.match(/^event:\s*(\S+)/m);
        const dataLines = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim());
        if (!dataLines.length) continue;
        const dataStr = dataLines.join('\n');
        try {
          const data = JSON.parse(dataStr);
          if (eventMatch?.[1] === 'content_block_start') {
            const block = data.content_block;
            if (block?.type === 'tool_use') {
              pending.set(data.index ?? 0, { id: String(block.id ?? ''), name: String(block.name ?? ''), json: '' });
            }
          } else if (eventMatch?.[1] === 'content_block_delta') {
            const text = data.delta?.text;
            if (text) yield { text };
            const partial = data.delta?.partial_json;
            if (typeof partial === 'string') {
              const slot = pending.get(data.index ?? 0);
              if (slot) slot.json += partial;
            }
          } else if (eventMatch?.[1] === 'content_block_stop') {
            const slot = pending.get(data.index ?? 0);
            if (slot) {
              pending.delete(data.index ?? 0);
              yield { toolCall: { id: slot.id, name: slot.name, arguments: slot.json || '{}' } };
            }
          } else if (eventMatch?.[1] === 'message_stop') {
            yield { done: true };
            return;
          }
        } catch {
          // skip
        }
      }
    }
  }
}
