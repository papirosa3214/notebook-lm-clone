import { eq } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import { getDb } from '../../db/index.js';
import { artifacts, sources } from '../../db/schema.js';
import { retrieveWithRerank } from '../../vectordb/client.js';
import { fetchUrlToMarkdown } from '../../extractors/url.js';
import { searchWeb } from '../../extractors/websearch.js';
import type { AgentTool } from './loop.js';
import { addCorpusItem, searchCorpus } from './corpus.js';

/**
 * The researcher's tools (owner 09.12.2026).
 *
 * Seven tools, matching what the research harness in TaskFlow actually needed:
 * find sources, read them, keep a full-text corpus, write the result, and
 * check that every claim has a source. Nothing here builds, tests or deploys —
 * that is not research.
 *
 * Every tool returns text: the model reads it in the next turn. Long bodies are
 * capped, because a tool result that floods the context ends the research.
 */
const MAX_TOOL_CHARS = 12_000;
const MAX_SEARCH_RESULTS = 8;

function clip(text: string, limit = MAX_TOOL_CHARS): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n\n[…обрезано, всего ${text.length} знаков]`;
}

const objectSchema = (properties: Record<string, unknown>, required: string[]) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});

export interface ResearcherToolContext {
  notebookId: string;
  /** run id ties corpus entries and documents of one research turn together */
  runId: string;
  /** which provider/model answers — used for tool-result bookkeeping only */
  providerId?: string;
}

/** web_search: find candidate sources by query. */
function webSearchTool(): AgentTool {
  return {
    definition: {
      name: 'web_search',
      description:
        'Найти источники в интернете по запросу. Возвращает список: заголовок, адрес, выдержка. ' +
        'Используй, чтобы набрать корпус, а не чтобы сразу ответить.',
      parameters: objectSchema(
        {
          query: { type: 'string', description: 'поисковый запрос, 2–6 слов' },
          limit: { type: 'number', description: 'сколько результатов, по умолчанию 6' },
        },
        ['query'],
      ),
    },
    async run(args) {
      const query = String(args.query ?? '').trim();
      if (!query) return { content: 'web_search: пустой запрос', ok: false };
      const limit = Math.min(Number(args.limit ?? 6) || 6, MAX_SEARCH_RESULTS);
      const results = await searchWeb(query, limit);
      if (!results.length) return { content: `web_search: по запросу «${query}» ничего не найдено`, ok: false };
      const body = results
        .map((item, index) => `${index + 1}. ${item.title}\n   ${item.url}\n   ${item.snippet}`)
        .join('\n');
      return { content: `Найдено ${results.length} по запросу «${query}»:\n${body}` };
    },
  };
}

/** web_get: fetch one page as markdown. */
function webGetTool(): AgentTool {
  return {
    definition: {
      name: 'web_get',
      description:
        'Скачать страницу по адресу и вернуть её текст в markdown. Только чтение: ' +
        'сохраняй важные источники в корпус через corpus_add.',
      parameters: objectSchema({ url: { type: 'string', description: 'полный адрес http(s)' } }, ['url']),
    },
    async run(args) {
      const url = String(args.url ?? '').trim();
      if (!/^https?:\/\//i.test(url)) return { content: 'web_get: нужен адрес http(s)', ok: false };
      const page = await fetchUrlToMarkdown(url);
      return { content: clip(`# ${page.title}\n${url}\n\n${page.markdown}`) };
    },
  };
}

/** read_source: read indexed passages of a notebook source. */
function readSourceTool(context: ResearcherToolContext): AgentTool {
  return {
    definition: {
      name: 'read_source',
      description:
        'Прочитать проиндексированные фрагменты источника ноутбука по запросу. ' +
        'Возвращает фрагменты с номерами и адресами — на них и ссылайся в ответе.',
      parameters: objectSchema(
        {
          query: { type: 'string', description: 'что искать внутри источников' },
          source_id: { type: 'string', description: 'ограничить одним источником (необязательно)' },
          limit: { type: 'number', description: 'сколько фрагментов, по умолчанию 6' },
        },
        ['query'],
      ),
    },
    async run(args) {
      const query = String(args.query ?? '').trim();
      if (!query) return { content: 'read_source: пустой запрос', ok: false };
      const limit = Math.min(Number(args.limit ?? 6) || 6, 12);
      const sourceId = typeof args.source_id === 'string' ? args.source_id : undefined;
      const chunks = await retrieveWithRerank(context.notebookId, query, limit, {
        sourceIds: sourceId ? [sourceId] : undefined,
      });
      if (!chunks.length) return { content: `read_source: в источниках нет ничего по «${query}»`, ok: false };
      const body = chunks
        .map((chunk, index) => {
          const where = typeof chunk.ordinal === 'number' ? ` (фрагмент ${chunk.ordinal + 1})` : '';
          return `[${index + 1}] ${chunk.document_keyword}${where}\n${clip(chunk.content, 1200)}`;
        })
        .join('\n\n');
      return { content: body };
    },
  };
}

/** corpus_add: keep a full text outside the notebook index. */
function corpusAddTool(context: ResearcherToolContext): AgentTool {
  return {
    definition: {
      name: 'corpus_add',
      description:
        'Положить полный текст источника в корпус исследования (отдельно от индекса ноутбука). ' +
        'Корпус не тонет в переиндексации и переживает ход.',
      parameters: objectSchema(
        {
          url: { type: 'string', description: 'адрес источника' },
          title: { type: 'string', description: 'название' },
          text: { type: 'string', description: 'полный текст; если не дан, страница будет скачана' },
        },
        ['url'],
      ),
    },
    async run(args) {
      const url = String(args.url ?? '').trim();
      if (!/^https?:\/\//i.test(url)) return { content: 'corpus_add: нужен адрес http(s)', ok: false };
      const given = typeof args.text === 'string' ? args.text : '';
      const page = given ? null : await fetchUrlToMarkdown(url);
      const text = given || page?.markdown || '';
      if (text.length < 400) return { content: `corpus_add: слишком короткий текст (${text.length} знаков)`, ok: false };
      const id = addCorpusItem({
        runId: context.runId,
        notebookId: context.notebookId,
        url,
        title: String(args.title ?? page?.title ?? url),
        text,
      });
      return { content: `в корпус добавлено: ${id} (${text.length} знаков)` };
    },
  };
}

/** corpus_search: full-text search across the research corpus. */
function corpusSearchTool(context: ResearcherToolContext): AgentTool {
  return {
    definition: {
      name: 'corpus_search',
      description:
        'Найти цитаты в корпусе исследования (полные тексты, собранные в этом исследовании). ' +
        'Возвращает фрагменты с номером строки — по ним проверяют числа и формулировки.',
      parameters: objectSchema(
        {
          query: { type: 'string', description: 'слова или фраза' },
          limit: { type: 'number', description: 'сколько фрагментов, по умолчанию 6' },
        },
        ['query'],
      ),
    },
    async run(args) {
      const query = String(args.query ?? '').trim();
      if (!query) return { content: 'corpus_search: пустой запрос', ok: false };
      const hits = searchCorpus(context.runId, query, Math.min(Number(args.limit ?? 6) || 6, 20));
      if (!hits.length) return { content: `corpus_search: в корпусе нет «${query}»`, ok: false };
      return {
        content: hits
          .map((hit) => `${hit.url}\n  строка ${hit.line}: ${clip(hit.text, 600)}`)
          .join('\n\n'),
      };
    },
  };
}

/** write_document: the result of the research, stored as an artifact. */
function writeDocumentTool(context: ResearcherToolContext): AgentTool {
  return {
    definition: {
      name: 'write_document',
      description:
        'Сохранить результат исследования документом ноутбука (markdown). ' +
        'Вызывай один раз, когда вывод готов и у каждого числа есть источник.',
      parameters: objectSchema(
        {
          title: { type: 'string', description: 'заголовок документа' },
          markdown: { type: 'string', description: 'полный текст в markdown' },
        },
        ['title', 'markdown'],
      ),
    },
    async run(args) {
      const title = String(args.title ?? '').trim();
      const markdown = String(args.markdown ?? '');
      if (!title) return { content: 'write_document: нужен заголовок', ok: false };
      if (markdown.length < 200) return { content: `write_document: слишком короткий текст (${markdown.length} знаков)`, ok: false };
      const id = nanoid();
      getDb()
        .insert(artifacts)
        .values({ id, notebookId: context.notebookId, title, contentMd: markdown, kind: 'report' })
        .run();
      return { content: `документ сохранён: ${id} — «${title}», ${markdown.length} знаков` };
    },
  };
}

/** cite_check: does every number in the answer have a source? */
function citeCheckTool(): AgentTool {
  return {
    definition: {
      name: 'cite_check',
      description:
        'Проверить черновик ответа: у каждого числа и процента должен быть источник в квадратных скобках. ' +
        'Возвращает список неподкреплённых утверждений и совет, что дособрать.',
      parameters: objectSchema(
        { markdown: { type: 'string', description: 'черновик ответа' } },
        ['markdown'],
      ),
    },
    async run(args) {
      const markdown = String(args.markdown ?? '');
      const { unsupportedNumbers, coverage } = checkCitations(markdown);
      if (!unsupportedNumbers.length) {
        return { content: `проверка пройдена: все числа со ссылками (покрытие строк ${coverage}%)` };
      }
      return {
        content:
          `без источника ${unsupportedNumbers.length} чисел (покрытие строк ${coverage}%):\n` +
          unsupportedNumbers.map((line) => `  строка ${line.no}: ${line.text}`).join('\n'),
        ok: false,
      };
    },
  };
}

/**
 * Split a draft into lines and find numbers that carry no `[N]` citation.
 * Kept here (not in gates.ts) so the tool and the gate share one rule.
 */
export function checkCitations(markdown: string): {
  unsupportedNumbers: { no: number; text: string }[];
  coverage: number;
} {
  const lines = markdown.split('\n');
  const unsupportedNumbers: { no: number; text: string }[] = [];
  let citedLines = 0;
  let countable = 0;
  let inFence = false;
  lines.forEach((line, index) => {
    const trimmed = line.trim();
    if (trimmed.startsWith('```')) {
      inFence = !inFence;
      return;
    }
    if (inFence || !trimmed || trimmed.startsWith('#')) return;
    const hasCitation = /\[\d+\]/.test(trimmed);
    // Percentages, ratios and numbers with units are the claims that must be sourced.
    const numbers = trimmed.match(/\d+(?:[.,]\d+)?\s*(?:%|процент|п\.п\.|×|x\b)/gi);
    // Coverage counts claim lines, not every sentence: a conclusion without a
    // number cannot be "unsourced", it just has no number to source.
    if (!hasCitation && !numbers) return;
    countable += 1;
    if (hasCitation) citedLines += 1;
    else unsupportedNumbers.push({ no: index + 1, text: trimmed.slice(0, 160) });
  });
  const coverage = countable ? Math.round((citedLines / countable) * 100) : 100;
  return { unsupportedNumbers, coverage };
}

/** The seven researcher tools, bound to one notebook and one run. */
export function researcherTools(context: ResearcherToolContext): AgentTool[] {
  return [
    webSearchTool(),
    webGetTool(),
    readSourceTool(context),
    corpusAddTool(context),
    corpusSearchTool(context),
    writeDocumentTool(context),
    citeCheckTool(),
  ];
}

/** True when the notebook has at least one ready source to read. */
export function hasReadySources(notebookId: string): boolean {
  const rows = getDb()
    .select({ id: sources.id })
    .from(sources)
    .where(eq(sources.notebookId, notebookId))
    .all();
  return rows.length > 0;
}
