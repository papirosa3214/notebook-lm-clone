import { config } from '../config.js';
import type { ChatStreamEvent, LLMProvider, ProviderChatRequest } from '@notebook/shared/providers';

/** Ollama returns tool arguments as an object; the contract carries JSON text. */
function safeJson(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value || '{}');
    return typeof parsed === 'object' && parsed ? parsed : {};
  } catch {
    return {};
  }
}

/** Match the already loaded Qwen context instead of asking the scheduler to
 * unload/reload it with another context. The shared GPU also serves other apps.
 * /api/ps is a read-only metadata request, not another model call. */
async function residentContext(model: string): Promise<number | undefined> {
  if(!/^qwen3\.5:9b(?::latest)?$/.test(model)) return undefined;
  try {
    const response=await fetch(`${config.OLLAMA_BASE_URL}/api/ps`,{signal:AbortSignal.timeout(1500)});
    if(!response.ok) return undefined;
    const body=await response.json() as {models?:Array<{name?:string;model?:string;context_length?:number}>};
    const normalize=(v:string|undefined)=>v?.replace(/:latest$/,'');
    const active=body.models?.find(x=>normalize(x.name??x.model)===normalize(model));
    const n=active?.context_length;
    return typeof n==='number' && Number.isSafeInteger(n) && n>=1024?n:undefined;
  }catch{return undefined;}
}

export class OllamaProvider implements LLMProvider {
  readonly id = 'ollama' as const;
  readonly defaultModel = 'qwen3.6-27b-iq4-16k:latest';
  readonly supportsTools = true;

  async listModels(): Promise<string[]> {
    const res = await fetch(`${config.OLLAMA_BASE_URL}/api/tags`);
    if (!res.ok) return [this.defaultModel];
    const body = (await res.json()) as { models: Array<{ name: string }> };
    return body.models?.map((m) => m.name) ?? [];
  }

  async *chat(req: ProviderChatRequest): AsyncIterable<ChatStreamEvent> {
    // Map to Ollama chat API; system prompt goes in as a system message.
    // Tool turns follow the OpenAI shape: assistant.tool_calls + role='tool'.
    const messages = req.messages.map((m) =>
      m.role === 'assistant' && m.toolCalls?.length
        ? {
            role: 'assistant',
            content: m.content,
            tool_calls: m.toolCalls.map((c) => ({
              function: { name: c.name, arguments: safeJson(c.arguments) },
            })),
          }
        : m.role === 'tool'
          ? { role: 'tool', content: m.content, tool_name: m.toolName ?? '' }
          : { role: m.role, content: m.content });
    const contextLength=await residentContext(req.model);
    const body = JSON.stringify({
      model: req.model,
      messages,
      ...(req.tools?.length
        ? {
            tools: req.tools.map((tool) => ({
              type: 'function',
              function: { name: tool.name, description: tool.description, parameters: tool.parameters },
            })),
          }
        : {}),
      stream: true,
      // Disable "thinking" chain on qwen3.x models — without it qwen3.6-27b
      // spends ~25s of internal reasoning before any visible token. See
      // /Users/max/.hermes/memory for the user's rule about this.
      think: false,
      // Keep the model in VRAM between requests so the next chat/summary
      // turn isn't a 10-20s cold load from disk. Default Ollama keep_alive
      // is 5m; bump to 30m so a coffee break doesn't drop the model.
      keep_alive: '30m',
      options: {
        temperature: req.temperature ?? 0.2,
        num_predict: req.maxTokens ?? 1024,
        // coder30b-abl advertises a 262144-token native context. Without a
        // cap the KV cache alone would consume ~25 GB at fp16 (head_count 32,
        // head_count_kv 4, key_length 128, 48 layers → 96 KB/token). But
        // Ollama 0.32.4+ auto-quantises KV to Q8 (general.quantization_version=2),
        // so 16k KV costs ~0.8 GB instead of ~1.5 GB. The full chat model is
        // 12.98 GB and bge-m3-embed is 0.88 GB — together ~14.7 GB, fits
        // comfortably in 16 GB with headroom. 16k is plenty for retrieval-
        // augmented chat + summary in this app.
        num_ctx: contextLength ?? 16384,
      },
    });
    const res = await fetch(`${config.OLLAMA_BASE_URL}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      signal: req.signal,
    });
    if (!res.ok || !res.body) {
      throw new Error(`ollama http ${res.status}: ${await res.text()}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const obj = JSON.parse(line);
          const text = obj.message?.content;
          if (text) yield { text };
          const calls = obj.message?.tool_calls;
          if (Array.isArray(calls)) {
            for (const call of calls) {
              const fn = call?.function ?? {};
              if (typeof fn.name === 'string' && fn.name) {
                yield {
                  toolCall: {
                    id: String(call.id ?? `ollama_${fn.name}_${Date.now()}`),
                    name: fn.name,
                    arguments: JSON.stringify(fn.arguments ?? {}),
                  },
                };
              }
            }
          }
          if (obj.done) {
            const usage = Number.isSafeInteger(obj.prompt_eval_count) && Number.isSafeInteger(obj.eval_count)
              && obj.prompt_eval_count >= 0 && obj.eval_count >= 0
              ? {inputTokens:obj.prompt_eval_count, outputTokens:obj.eval_count} : undefined;
            yield { done: true, usage };
            return;
          }
        } catch {
          // skip malformed chunk
        }
      }
    }
  }
}
