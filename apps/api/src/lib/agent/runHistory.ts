import { mkdirSync, appendFileSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../../config.js';
function directory(notebookId: string): string {
  if (!/^[\w-]+$/.test(notebookId)) throw new Error('invalid notebook id');
  const path = join(config.CORPUS_DIR, 'runs', notebookId);
  mkdirSync(path, { recursive: true });
  return path;
}
export function recordRunEvent(notebookId: string, runId: string, event: unknown): void {
  if (!/^[\w-]+$/.test(runId)) throw new Error('invalid run id');
  appendFileSync(join(directory(notebookId), runId + '.jsonl'), JSON.stringify({ at: new Date().toISOString(), event }) + '\n');
}
export function readRunHistory(notebookId: string) {
  const dir = directory(notebookId);
  return readdirSync(dir).filter(name => name.endsWith('.jsonl')).map(name => {
    const events = readFileSync(join(dir, name), 'utf8').trim().split('\n').flatMap(line => {
      try { return [JSON.parse(line)]; } catch { return []; }
    });
    return { runId: name.slice(0, -6), events };
  }).sort((a, b) => String(b.events[0]?.at).localeCompare(String(a.events[0]?.at)));
}
