import { describe, expect, it } from 'vitest';
import { runAgentToResult, type AgentTool } from '../loop.js';
import type { ChatMessage, ToolCall } from '@notebook/shared/providers';

/**
 * The loop is the part everything else hangs on, so it is tested without a
 * network: a fake provider replays scripted turns and a fake tool records
 * what it was asked to do.
 */
function fakeProvider(turns: { text?: string; calls?: { name: string; args: string }[] }[]) {
  let index = 0;
  return {
    chat(): AsyncIterable<{ text?: string; toolCall?: ToolCall; done?: boolean }> {
      const turn = turns[Math.min(index, turns.length - 1)];
      index += 1;
      return (async function* () {
        if (turn?.text) yield { text: turn.text };
        for (const call of turn?.calls ?? []) {
          yield { toolCall: { id: `call_${call.name}`, name: call.name, arguments: call.args } };
        }
        yield { done: true };
      })();
    },
  };
}

function tool(name: string, output = 'ok'): AgentTool & { calls: Record<string, unknown>[] } {
  const calls: Record<string, unknown>[] = [];
  return {
    calls,
    definition: { name, description: name, parameters: { type: 'object', properties: {} } },
    async run(args) {
      calls.push(args);
      return { content: output };
    },
  };
}

describe('агентный цикл', () => {
  it('без tool_call завершает за один шаг', async () => {
    const result = await runAgentToResult({
      provider: fakeProvider([{ text: 'ответ' }]),
      messages: [{ role: 'user', content: 'вопрос' }],
      tools: [],
    });
    expect(result.text).toBe('ответ');
    expect(result.steps).toBe(1);
    expect(result.calls).toHaveLength(0);
  });

  it('вызывает инструмент, отдаёт результат обратно и отвечает', async () => {
    const search = tool('web_search', 'найдено 2');
    const result = await runAgentToResult({
      provider: fakeProvider([
        { calls: [{ name: 'web_search', args: '{"query":"dgm"}' }] },
        { text: 'вывод [1]' },
      ]),
      messages: [{ role: 'user', content: 'вопрос' }],
      tools: [search],
    });
    expect(search.calls).toEqual([{ query: 'dgm' }]);
    expect(result.text).toBe('вывод [1]');
    expect(result.steps).toBe(2);
    // transcript: user, assistant(tool call), tool result, assistant(answer)
    const roles = result.messages.map((message: ChatMessage) => message.role);
    expect(roles).toEqual(['user', 'assistant', 'tool', 'assistant']);
  });

  it('неизвестный инструмент не роняет ход', async () => {
    const result = await runAgentToResult({
      provider: fakeProvider([
        { calls: [{ name: 'nope', args: '{}' }] },
        { text: 'готово' },
      ]),
      messages: [{ role: 'user', content: 'вопрос' }],
      tools: [],
    });
    expect(result.text).toBe('готово');
    expect(result.calls[0]?.result.ok).toBe(false);
    expect(result.calls[0]?.result.content).toContain('unknown tool');
  });

  it('битые аргументы возвращаются модели как ошибка инструмента', async () => {
    const search = tool('web_search');
    const result = await runAgentToResult({
      provider: fakeProvider([
        { calls: [{ name: 'web_search', args: '{не json' }] },
        { text: 'ладно' },
      ]),
      messages: [{ role: 'user', content: 'вопрос' }],
      tools: [search],
    });
    expect(search.calls).toHaveLength(0);
    expect(result.calls[0]?.result.ok).toBe(false);
  });

  it('бюджет шагов останавливает зацикленный вызов', async () => {
    const search = tool('web_search');
    const result = await runAgentToResult({
      provider: fakeProvider([{ calls: [{ name: 'web_search', args: '{}' }] }]),
      messages: [{ role: 'user', content: 'вопрос' }],
      tools: [search],
      maxSteps: 3,
    });
    expect(result.steps).toBe(3);
    expect(result.truncated).toBe(true);
    expect(search.calls).toHaveLength(3);
  });
});


describe('сохранение при исчерпании бюджета', () => {
  it('после поиска оставляет отдельный ход для записи', async () => {
    const read = tool('web_get', 'Прочитанный источник');
    const write = tool('write_document');
    const result = await runAgentToResult({
      provider: fakeProvider([
        { calls: [{ name: 'web_get', args: '{}' }] },
        { calls: [{ name: 'write_document', args: '{"title":"Частичный отчёт","markdown":"Найденное [1]"}' }] },
      ]), messages: [], tools: [read, write], maxSteps: 1,
    });
    expect(write.calls).toHaveLength(1);
    expect(result.truncated).toBe(true);
  });

  it('сохраняет дословные находки, если модель не вызвала запись', async () => {
    const read = tool('web_get', 'Материал источника');
    const write = tool('write_document');
    const result = await runAgentToResult({
      provider: fakeProvider([
        { calls: [{ name: 'web_get', args: '{}' }] }, { text: 'Не завершено' },
      ]), messages: [], tools: [read, write], maxSteps: 1,
    });
    expect(write.calls).toHaveLength(1);
    expect(String(write.calls[0].markdown)).toContain('Материал источника');
    expect(result.text).toContain('Частичное исследование');
  });
});
