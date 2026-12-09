import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { nanoid } from 'nanoid';
import { config } from '../../config.js';

/**
 * Research corpus: full texts kept outside the notebook index.
 *
 * Why separate: the vector store is chunked and re-indexed, so a full text
 * cannot be quoted from it line by line. The corpus keeps the text as-is, one
 * JSONL file per run, and answers "where exactly is that number" with a line
 * number. That is what a citation needs.
 */
export interface CorpusItem {
  id: string;
  runId: string;
  notebookId: string;
  url: string;
  title: string;
  /** ISO timestamp */
  addedAt: string;
  text: string;
}

export interface CorpusHit {
  id: string;
  url: string;
  title: string;
  /** 1-based line number inside the stored text */
  line: number;
  text: string;
}

function corpusDir(): string {
  const dir = join(config.CORPUS_DIR);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function runFile(runId: string): string {
  return join(corpusDir(), `${runId.replace(/[^\w-]/g, '_')}.jsonl`);
}

/** Store one full text; returns the item id. */
export function addCorpusItem(input: Omit<CorpusItem, 'id' | 'addedAt'>): string {
  const item: CorpusItem = { ...input, id: nanoid(), addedAt: new Date().toISOString() };
  writeFileSync(runFile(item.runId), `${JSON.stringify(item)}\n`, { flag: 'a' });
  return item.id;
}

/** All items of a run; empty when the run has no corpus yet. */
export function readCorpus(runId: string): CorpusItem[] {
  const file = runFile(runId);
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => {
      try {
        return JSON.parse(line) as CorpusItem;
      } catch {
        return null;
      }
    })
    .filter((item): item is CorpusItem => !!item?.text);
}

/**
 * Case-insensitive substring search with line numbers.
 *
 * Deliberately simple: the corpus is tens of documents, and a line number is
 * more useful to a citation than a relevance score.
 */
export function searchCorpus(runId: string, query: string, limit = 6): CorpusHit[] {
  const needle = query.toLowerCase().trim();
  if (!needle) return [];
  const words = needle.split(/\s+/).filter((word) => word.length > 1);
  const hits: CorpusHit[] = [];
  for (const item of readCorpus(runId)) {
    const lines = item.text.split('\n');
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? '';
      const lower = line.toLowerCase();
      const matched = words.length ? words.every((word) => lower.includes(word)) : lower.includes(needle);
      if (!matched) continue;
      hits.push({ id: item.id, url: item.url, title: item.title, line: index + 1, text: line.trim() });
      if (hits.length >= limit) return hits;
    }
  }
  return hits;
}

/** Corpus size of a run, for the UI badge. */
export function corpusStats(runId: string): { items: number; chars: number } {
  const items = readCorpus(runId);
  return { items: items.length, chars: items.reduce((sum, item) => sum + item.text.length, 0) };
}
