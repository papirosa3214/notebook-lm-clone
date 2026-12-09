import type { ChatStreamEvent, LLMProvider, ProviderChatRequest } from '@notebook/shared/providers';
import { accountConnected, planAccessToken } from './chatgptAuth.js';
import { subscriptionEvents } from './subscriptionStream.js';

export class ChatGptPlanProvider implements LLMProvider {
  readonly id = 'chatgpt' as const;
  readonly defaultModel = 'gpt-6.1-sol';
  readonly supportsTools = true;
  private catalogue?: { at: number; models: string[] };

  async listModels() {
    if (!(await accountConnected())) return [];
    if (this.catalogue && Date.now() - this.catalogue.at < 120_000) return this.catalogue.models;
    const token = await planAccessToken();
    const r = await fetch('https://api.openai.com/v1/models', {
      headers: { authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(6000),
    });
    if (!r.ok) throw new Error('Список моделей ChatGPT недоступен (HTTP ' + r.status + ')');
    const data = (await r.json() as { models: { visibility: string; slug: string }[] }).models;
    const models = data.filter(x => x.visibility === 'list' && typeof x.slug === 'string').map(x => x.slug);
    this.catalogue = { at: Date.now(), models };
    return models;
  }

  async *chat(req: ProviderChatRequest): AsyncIterable<ChatStreamEvent> {
    const token = await planAccessToken();
    if (!(await this.listModels()).includes(req.model)) throw new Error('Выберите модель из списка подписки ChatGPT');
    // Responses API: tool calls are `function_call` output items, tool answers
    // go back as `function_call_output` items keyed by call_id.
    const input: unknown[] = [];
    for (const m of req.messages) {
      if (m.role === 'tool') {
        input.push({ type: 'function_call_output', call_id: m.toolCallId, output: m.content });
        continue;
      }
      input.push({ role: m.role === 'system' ? 'developer' : m.role, content: m.content });
      for (const call of m.toolCalls ?? []) {
        input.push({ type: 'function_call', call_id: call.id, name: call.name, arguments: call.arguments });
      }
    }
    const tools = req.tools?.map((tool) => ({
      type: 'function', name: tool.name, description: tool.description, parameters: tool.parameters,
    }));
    const r = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      redirect: 'error', signal: AbortSignal.timeout(120_000),
      body: JSON.stringify({ model: req.model, store: false, stream: true, input,
        ...(tools?.length ? { tools, tool_choice: 'auto' } : {}) }),
    });
    if (!r.ok || !r.body) throw new Error('Подписка ChatGPT: запрос отклонён (HTTP ' + r.status + ')');
    for await (const data of subscriptionEvents(r.body)) {
      if (data === '[DONE]') break;
      const event = JSON.parse(data);
      if (event.type === 'response.completed') { yield { done: true }; return; }
      if (event.type === 'error' || event.type === 'response.failed') throw new Error('ChatGPT не завершил запрос');
      if (event.type === 'response.incomplete' && event.response?.incomplete_details?.reason === 'max_output_tokens') {
        yield { done: true }; return;
      }
      if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') yield { text: event.delta };
      if (event.type === 'response.output_item.done' && event.item?.type === 'function_call') {
        yield {
          toolCall: {
            id: String(event.item.call_id ?? event.item.id ?? ''),
            name: String(event.item.name ?? ''),
            arguments: typeof event.item.arguments === 'string' ? event.item.arguments : '{}',
          },
        };
      }
    }
    throw new Error('Поток ChatGPT прервался до завершения');
  }
}
