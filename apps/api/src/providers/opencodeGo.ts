import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import type { ChatStreamEvent, LLMProvider, ProviderChatRequest } from '@notebook/shared/providers';
import { config } from '../config.js';
import { subscriptionEvents } from './subscriptionStream.js';
import { OpenAIToolCallAssembler, toOpenAIMessages, toOpenAITools } from './toolCompat.js';

/** Build the tools part of the body once; spreading `{}` keeps a tool-less call unchanged. */
function toolPayload(tools: Parameters<typeof toOpenAITools>[0]): Record<string, unknown> {
  const mapped = toOpenAITools(tools);
  return mapped ? { tools: mapped, tool_choice: 'auto' } : {};
}

const base = 'https://opencode.ai/inference/go';
const agent = 'NotebookLM-Clone/0.1';
const fallback = 'minimax-m3.1-flash';
let catalogue: { at: number; models: string[] } | undefined;

export class OpenCodeGoProvider implements LLMProvider {
  readonly id = 'opencode-go' as const;
  readonly defaultModel = fallback;
  readonly supportsTools = true;

  async listModels() {
    if (catalogue && Date.now() - catalogue.at < 300_000) return catalogue.models;
    const r = await fetch(base + '/v1/models', {
      headers: { 'user-agent': agent }, redirect: 'error', signal: AbortSignal.timeout(6000),
    });
    if (!r.ok) throw new Error('Не удалось получить модели OpenCode Go');
    const data = (await r.json() as { data: { id: string; api: Record<string, unknown> }[] }).data;
    const models = data.filter(x =>
      x.api && ['chat-completions', 'responses', 'messages', 'generate-content'].some(k => k in x.api) &&
      !/(free|contributor)/i.test(x.id)).map(x => x.id);
    catalogue = { at: Date.now(), models };
    return models;
  }

  async *chat(req: ProviderChatRequest): AsyncIterable<ChatStreamEvent> {
    const file = config.OPENCODE_GO_PI_AUTH_FILE;
    if (!file) throw new Error('OpenCode Go не подключён');
    const key = await readFile(file, 'utf8').then(s => JSON.parse(s)['opencode-go']?.key)
      .catch(() => undefined);
    if (typeof key !== 'string' || !key) throw new Error('OpenCode Go: нет ключа подписки');
    if (!(await this.listModels()).includes(req.model)) throw new Error('Выберите модель из списка OpenCode Go');
    const headers = { 'user-agent': agent, authorization: 'Bearer ' + key,
      'x-opencode-session': req.sessionId ?? randomUUID() };
    const limits = await fetch(base + '/v1/usage', { headers, redirect: 'error', signal: AbortSignal.timeout(6000) });
    if (!limits.ok) throw new Error('OpenCode Go: не удалось проверить лимиты подписки');
    const { usage } = await limits.json() as { usage?: Record<string, { status?: string }> };
    if (!['rolling','weekly','monthly'].every(window => usage?.[window]?.status === 'ok')) {
      throw new Error('OpenCode Go: лимит подписки или подписка недоступна');
    }
    const r = await fetch(base + '/openai/v1/chat/completions', {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      redirect: 'error', signal: AbortSignal.timeout(120_000),
      body: JSON.stringify({ model: req.model, messages: toOpenAIMessages(req.messages),
        ...toolPayload(req.tools),
        max_tokens: Math.min(req.maxTokens ?? 1024, 4096), stream: true,
        stream_options: { include_usage: true } }),
    });
    if (!r.ok || !r.body) throw new Error('OpenCode Go: запрос отклонён (HTTP ' + r.status + ')');
    const calls = new OpenAIToolCallAssembler();
    for await (const data of subscriptionEvents(r.body)) {
      if (data === '[DONE]') {
        for (const call of calls.flush()) yield { toolCall: call };
        yield { done: true };
        return;
      }
      const event = JSON.parse(data);
      const billing = event.usage?.opencode?.billing_source;
      if (billing && !['go', 'go-plus'].includes(billing)) {
        throw new Error('OpenCode Go: запрос не прошёл по подписке');
      }
      if (event.error) throw new Error('OpenCode Go: ошибка генерации');
      const text = event.choices?.[0]?.delta?.content;
      if (typeof text === 'string' && text) yield { text };
      calls.feed(event.choices?.[0]?.delta?.tool_calls);
    }
    throw new Error('OpenCode Go: поток завершился без ответа сервиса');
  }
}
