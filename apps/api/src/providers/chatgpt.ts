import type { ChatStreamEvent, LLMProvider, ProviderChatRequest } from '@notebook/shared/providers';
import { accountConnected, planAccessToken } from './chatgptAuth.js';
import { subscriptionEvents } from './subscriptionStream.js';

export class ChatGptPlanProvider implements LLMProvider {
  readonly id = 'chatgpt' as const;
  readonly defaultModel = 'gpt-6.1-sol';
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
    const r = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      redirect: 'error', signal: AbortSignal.timeout(120_000),
      body: JSON.stringify({ model: req.model, store: false, stream: true,
        input: req.messages.map(({ role, content }) => ({
          role: role === 'system' ? 'developer' : role, content,
        })) }),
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
    }
    throw new Error('Поток ChatGPT прервался до завершения');
  }
}
