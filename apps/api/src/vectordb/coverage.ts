import type { RetrievalChunk } from './client.js';

type Source = { id: string; title: string };

function words(s: string): string {
  return (s.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(' ');
}

/** Match a whole title (or the explicit short name before its subtitle). */
export function findNamedSources(question: string, sources: Source[]): string[] {
  const query = ' ' + words(question) + ' ';
  const matches = new Map<string, number>();
  for (const source of sources) {
    const title = source.title.replace(/^\d+[_ .-]+/, '').replace(/\.(md|txt|pdf|docx)$/i, '');
    for (const alias of new Set([title, title.split(':')[0]!])) {
      const phrase = words(alias);
      if (!phrase || (!phrase.includes(' ') && !/^[a-z]{5,}$/i.test(phrase) &&
        !(/^[A-Za-z][A-Za-z0-9]{2,}$/.test(alias.trim()) && (alias.match(/[A-Z]/g)?.length ?? 0) >= 2))) continue;
      const at = query.indexOf(' ' + phrase + ' ');
      if (at >= 0) matches.set(source.id, Math.min(matches.get(source.id) ?? Infinity, at));
    }
  }
  return [...matches].sort((a,b) => a[1]-b[1]).map(([id]) => id);
}

/** For named comparisons, reserve one hit for each work before allowing repeats. */
export function selectCoverage(ranked: RetrievalChunk[], sourceIds: string[], topK: number) {
  if (!sourceIds.length) return ranked.slice(0, topK);
  const output: RetrievalChunk[] = [];
  const used = new Set<string>();
  const perSource = new Map<string, number>();
  const named = new Set(sourceIds);
  const add = (chunk: RetrievalChunk) => {
    if (output.length >= topK || used.has(chunk.id)) return;
    output.push(chunk);
    used.add(chunk.id);
    perSource.set(chunk.doc_id, (perSource.get(chunk.doc_id) ?? 0)+1);
  };
  for (const id of sourceIds) {
    const best = ranked.find(chunk => chunk.doc_id === id);
    if (best) add(best);
  }
  for (const chunk of ranked) {
    if (named.has(chunk.doc_id) && (perSource.get(chunk.doc_id) ?? 0) < 2) add(chunk);
  }
  for (const chunk of ranked) {
    if ((perSource.get(chunk.doc_id) ?? 0) < 2) add(chunk);
  }
  for (const chunk of ranked) add(chunk);
  return output;
}
