import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withApiTestEnv, type ApiTestEnv } from '../../../__tests__/helpers.js';
import { checkAnswer } from '../gates.js';
import { researcherTools } from '../tools.js';
import { notebooks } from '../../../db/schema.js';

/**
 * The gate that runs before a report is stored (owner 30.12.2026).
 *
 * `write_document` is the only tool that writes an artifact, and the route's
 * checkAnswer runs after the loop — too late to stop a bad save. These tests
 * pin the pre-save behaviour: the markdown handed to the tool is gated against
 * the sources this run actually read, and a rejected report leaves `artifacts`
 * empty.
 *
 * Not run by the owner's instruction; the file is here so the behaviour is
 * pinned for the next full `pnpm test`.
 */
const env: ApiTestEnv = withApiTestEnv();
const notebookId = 'nb-gate';
const runId = 'run-gate';

// A valid report: every claim line carries a citation.
const goodReport =
  '# Отчёт по вопросу\n\n' +
  'По данным источника, точность выросла до 50,0% [1], а стоимость упала на 12,5% [1].\n\n' +
  'Вывод: рост подтверждён двумя утверждениями из одного прочитанного источника.\n\n' +
  'Ограничение: других источников в корпусе не было, поэтому вывод локальный.\n';

function writeTool(calls: { call: { name: string }; result: { content: string; ok?: boolean } }[]) {
  const tool = researcherTools({ notebookId, runId, calls: () => calls }).find(
    (candidate) => candidate.definition.name === 'write_document',
  );
  if (!tool) throw new Error('write_document не найден среди инструментов');
  return tool;
}

const signal = new AbortController().signal;

describe('гейт перед записью документа', () => {
  beforeAll(async () => {
    await env.install();
    const db = await env.getDb();
    db.insert(notebooks).values({ id: notebookId, title: 'Тестовый ноутбук' }).run();
  });

  afterAll(async () => {
    await env.restore();
  });

  it('отчёт без единого прочитанного источника не сохраняется', async () => {
    const result = await writeTool([]).run({ title: 'Без корпуса', markdown: goodReport }, signal);
    expect(result.ok).toBe(false);
    expect(result.content).toContain('НЕ сохранён');
    expect(result.content).toContain('ни один инструмент не прочитал источник');
  });

  it('число без ссылки не сохраняется, причина названа построчно', async () => {
    const draft =
      '# Отчёт по вопросу\n\n' +
      'По данным источника, точность выросла до 50,0%, а стоимость упала на 12,5%.\n\n' +
      'Вывод: рост подтверждён двумя утверждениями из одного прочитанного источника.\n\n' +
      'Ограничение: других источников в корпусе не было, поэтому вывод локальный.\n';
    const result = await writeTool([
      { call: { name: 'web_get' }, result: { content: '# Источник\nтекст' } },
    ]).run({ title: 'Без ссылки', markdown: draft }, signal);
    expect(result.ok).toBe(false);
    expect(result.content).toContain('без источника');
    expect(result.content).toContain('строка 3');
  });

  it('упавший read_source не считается прочитанным источником', async () => {
    const result = await writeTool([
      { call: { name: 'read_source' }, result: { content: 'read_source: пустой запрос', ok: false } },
    ]).run({ title: 'Упавший инструмент', markdown: goodReport }, signal);
    expect(result.ok).toBe(false);
    expect(result.content).toContain('ни один инструмент не прочитал источник');
  });

  it('ссылка на фрагмент, которого не было, отклоняется', async () => {
    const result = await writeTool([
      { call: { name: 'read_source' }, result: { content: '[1] источник\nтекст фрагмента' } },
    ]).run({ title: 'Ссылка мимо', markdown: goodReport.replace(/\[1\]/g, '[3]') }, signal);
    expect(result.ok).toBe(false);
    expect(result.content).toContain('среди прочитанных фрагментов');
  });

  it('годный отчёт сохраняется артефактом', async () => {
    const calls = [{ call: { name: 'read_source' }, result: { content: '[1] источник\nтекст фрагмента' } }];
    const result = await writeTool(calls).run({ title: 'Годный отчёт', markdown: goodReport }, signal);
    expect(result.ok).not.toBe(false);
    expect(result.content).toContain('документ сохранён');

    const sqlite = await env.getRawSqlite();
    const row = sqlite
      .prepare('SELECT title, content_md, kind FROM artifacts WHERE notebook_id = ?')
      .get(notebookId) as { title: string; content_md: string; kind: string } | undefined;
    expect(row?.title).toBe('Годный отчёт');
    expect(row?.kind).toBe('report');
    expect(row?.content_md).toContain('50,0% [1]');
  });
});

describe('диапазон ссылок в гейте', () => {
  it('номер больше доступных фрагментов — отказ', () => {
    const report = checkAnswer('Точность 50,0% [2].', [
      { call: { name: 'read_source' }, result: { content: '[1] источник\nтекст' } },
    ]);
    expect(report.ok).toBe(false);
    expect(report.maxFragment).toBe(1);
    expect(report.problems.join(' ')).toContain('среди прочитанных фрагментов');
  });

  it('web_get и corpus_search не нумеруют фрагменты — диапазон не проверяется', () => {
    const report = checkAnswer('Точность 50,0% [7].', [
      { call: { name: 'read_source' }, result: { content: '[1] источник\nтекст' } },
      { call: { name: 'web_get' }, result: { content: '# Страница\nтекст' } },
    ]);
    expect(report.ok).toBe(true);
  });
});
