import { describe, expect, it } from 'vitest';
import { checkAnswer } from '../gates.js';
import { checkCitations } from '../tools.js';
import { researchMessages, RESEARCH_SYSTEM_PROMPT } from '../prompts.js';
import { parseMcpServers } from '../../mcp/client.js';

const withSources = [
  { call: { name: 'read_source' }, result: { content: 'фрагмент' } },
];

describe('гейты ответа', () => {
  it('ответ со ссылками и источником проходит', () => {
    const report = checkAnswer('SWE-bench вырос с 20,0% до 50,0% [1].\n\nВывод: рост втрое.', withSources);
    expect(report.ok).toBe(true);
    expect(report.coverage).toBe(100);
  });

  it('процент без ссылки не проходит', () => {
    const report = checkAnswer('Точность 87,5% на Polyglot.', withSources);
    expect(report.ok).toBe(false);
    expect(report.unsupportedNumbers[0]?.no).toBe(1);
    expect(report.problems.join(' ')).toContain('без источника');
  });

  it('ответ без единого прочитанного источника не проходит', () => {
    const report = checkAnswer('Точность 50,0% [1].', []);
    expect(report.ok).toBe(false);
    expect(report.problems.join(' ')).toContain('ни один инструмент не прочитал источник');
  });

  it('заголовки и блоки кода не считаются утверждениями', () => {
    const { unsupportedNumbers, coverage } = checkCitations('# Отчёт\n\n```\n50%\n```\n');
    expect(unsupportedNumbers).toHaveLength(0);
    expect(coverage).toBe(100);
  });
});

describe('гейт: любое число требует источника', () => {
  it('сумма без ссылки не проходит', () => {
    const report = checkAnswer('Выручка составила 500 рублей.', withSources);
    expect(report.ok).toBe(false);
    expect(report.unsupportedNumbers[0]?.text).toContain('500');
  });

  it('год, количество и версия тоже считаются числами', () => {
    const report = checkAnswer('В 2024 году вышло 3 релиза версии 2.1 [1].', withSources);
    expect(report.ok).toBe(true);
    expect(report.unsupportedNumbers).toHaveLength(0);
  });

  it('ссылка в другом предложении той же строки не покрывает число', () => {
    const report = checkAnswer('Точность 42%. Рост подтверждён отчётом [1].', withSources);
    expect(report.ok).toBe(false);
    expect(report.unsupportedNumbers[0]?.text).toContain('42');
  });

  it('код, ссылки, URL и нумерация списка — не утверждения', () => {
    const { unsupportedNumbers, coverage } = checkCitations(
      '1. Смотри `v1.2` и https://example.com/2024/page\n2. Вывод без чисел.\n',
    );
    expect(unsupportedNumbers).toHaveLength(0);
    expect(coverage).toBe(100);
  });

  it('число в заголовке или таблице тоже требует ссылки', () => {
    const heading = checkCitations('## Рост на 40%\n');
    expect(heading.unsupportedNumbers).toHaveLength(1);
    const table = checkCitations('| метрика | 77 |\n');
    expect(table.unsupportedNumbers).toHaveLength(1);
  });

  it('покрытие считается по тезисам, а не по строкам', () => {
    const { coverage } = checkCitations('Рост 20% [1]. Падение 10%.');
    expect(coverage).toBe(50);
  });
});

describe('промпт исследования', () => {
  it('требует источник у каждого числа и сохранение документа', () => {
    expect(RESEARCH_SYSTEM_PROMPT).toContain('Нет источника — нет числа');
    expect(RESEARCH_SYSTEM_PROMPT).toContain('write_document');
    expect(RESEARCH_SYSTEM_PROMPT).toContain('cite_check');
  });

  it('вопрос и список источников попадают в ход', () => {
    const messages = researchMessages('Сколько стоит?', ['Отчёт 2026']);
    expect(messages).toHaveLength(2);
    expect(messages[1]?.content).toContain('Сколько стоит?');
    expect(messages[1]?.content).toContain('Отчёт 2026');
  });
});

describe('конфиг MCP-серверов', () => {
  it('понимает список серверов', () => {
    const servers = parseMcpServers(
      '[{"id":"zotero","url":"http://127.0.0.1:8081/mcp"},{"id":"fs","command":"npx","args":["-y","x"]}]',
    );
    expect(servers.map((server) => server.id)).toEqual(['zotero', 'fs']);
  });

  it('мусор и сервер без адреса отбрасываются', () => {
    expect(parseMcpServers('не json')).toEqual([]);
    expect(parseMcpServers('[{"id":"x"}]')).toEqual([]);
    expect(parseMcpServers('[{"id":"плохой id","url":"http://a"}]')).toEqual([]);
  });
});
