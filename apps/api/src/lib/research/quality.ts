import type { CitationChunk } from '@notebook/shared';
import { checkCitations } from '../agent/gates.js';

export interface ResearchHit { url: string; title: string }
export interface FacetHits { query: string; hits: ResearchHit[] }
export interface ResearchCandidate extends ResearchHit { queries: string[] }

/** Keep meaningful query parameters: do not merge distinct reports/pages. */
export function researchUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    url.hash = '';
    for (const key of Array.from(url.searchParams.keys())) {
      if (/^(utm_.+|fbclid|gclid|yclid)$/i.test(key)) url.searchParams.delete(key);
    }
    return url.toString();
  } catch { return null; }
}

/** All planned areas have a chance before a second hit from any area. */
export function balancedCandidates(facets: FacetHits[]): ResearchCandidate[] {
  const byUrl = new Map<string, ResearchCandidate>();
  const ordered: ResearchCandidate[] = [];
  const depth = Math.max(0, ...facets.map(f => f.hits.length));
  for (let rank = 0; rank < depth; rank++) {
    for (const facet of facets) {
      const hit = facet.hits[rank];
      if (!hit) continue;
      const key = researchUrl(hit.url);
      if (!key) continue;
      const old = byUrl.get(key);
      if (old) {
        if (!old.queries.includes(facet.query)) old.queries.push(facet.query);
      } else {
        const candidate = { ...hit, url: key, queries: [facet.query] };
        byUrl.set(key, candidate);
        ordered.push(candidate);
      }
    }
  }
  return ordered;
}

/** Bounded concurrency; preserve planned order regardless of completion order. */
export async function inResearchBatches<T, R>(items: T[], width: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const result: R[] = [];
  for (let i = 0; i < items.length; i += width) {
    result.push(...await Promise.all(items.slice(i, i + width).map(work)));
  }
  return result;
}

/** Evidence from every facet first, without a model reranking the model's calls. */
export function balancedEvidence(groups: CitationChunk[][], maxChars = 22000, maxChunks = 20): CitationChunk[] {
  const result: CitationChunk[] = [];
  const seen = new Set<string>();
  const countPerSource = new Map<string, number>();
  let chars = 0;
  const depth = Math.max(0, ...groups.map(g => g.length));
  for (let rank = 0; rank < depth; rank++) {
    for (const group of groups) {
      const chunk = group[rank];
      if (!chunk || !chunk.text.trim() || seen.has(chunk.id)) continue;
      if ((countPerSource.get(chunk.sourceId) ?? 0) >= 3) continue;
      if (result.length >= maxChunks || chars + chunk.text.length > maxChars) continue;
      seen.add(chunk.id);
      result.push(chunk);
      chars += chunk.text.length;
      countPerSource.set(chunk.sourceId, (countPerSource.get(chunk.sourceId) ?? 0) + 1);
    }
  }
  return result;
}

/** Common citation formatting variations should not manufacture false failures. */
export function normalizeResearchCitations(markdown: string): string {
  return markdown
    .replace(/\[(\d+(?:[ \t]*,[ \t]*\d+)+)\]/g,(_match,list:string)=>list.split(',').map(n=>`[${n.trim()}]`).join(' '))
    // A reference immediately after the final punctuation on the same line
    // still belongs to the preceding sentence. Do not move across a newline.
    .replace(/([.!?;])[ \t]+((?:\[\d+\][ \t]*)+)/g,(_match,punctuation:string,cites:string)=>` ${cites.trim()}${punctuation} `);
}
function forClaimSegmentation(markdown:string):string {
  // Common abbreviated Russian units/dates are not sentence boundaries.
  return normalizeResearchCitations(markdown).replace(/(?<![\p{L}])(?:гг?|руб|тыс|млн|млрд|трлн|коп|кв|долл|пп)\.(?=[ \t])/giu,
    unit=>unit.slice(0,-1)+'․');
}
function percentages(s:string):Set<string>{
  const numbers=new Set(Array.from(s.matchAll(/(?<![\d.,])(\d+(?:[.,]\d+)?)\s*%/g),m=>Number(m[1]!.replace(',','.')).toString()));
  for(const m of s.matchAll(/(?<![\d.,])(\d+(?:[.,]\d+)?)\s*[–—-]\s*(\d+(?:[.,]\d+)?)\s*%/g)){
    numbers.add(Number(m[1]!.replace(',','.')).toString());numbers.add(Number(m[2]!.replace(',','.')).toString());
  }
  return numbers;
}
/** Deterministic guard only: valid source numbers + literal percentage checks,
 * not a semantic proof. Preserve uncertain reports rather than rerun a model. */
export function verifyResearchDraft(markdown: string, citations: CitationChunk[]) {
  const segments=forClaimSegmentation(markdown);
  const { unsupportedNumbers, coverage } = checkCitations(segments);
  const refs = [...segments.matchAll(/\[(\d+)\]/g)].map(m => Number(m[1]));
  const invalidRefs = [...new Set(refs.filter(n => n < 1 || n > citations.length))];
  const unsupportedPercentages: { text: string; value: string }[] = [];
  for (const line of segments.split('\n')) {
    for (const sentence of line.split(/(?<=[.!?;])\s+/)) {
      const ids = [...sentence.matchAll(/\[(\d+)\]/g)].map(m => Number(m[1]));
      if (!ids.length) continue;
      const evidence = ids.map(n => citations[n - 1]?.text ?? '').join('\n');
      const available = percentages(evidence);
      for (const value of percentages(sentence)) {
        if (!available.has(value)) unsupportedPercentages.push({ text: sentence.slice(0, 180), value });
      }
    }
  }
  return { ok: Boolean(markdown.trim() && refs.length && citations.length && !invalidRefs.length
    && !unsupportedNumbers.length && !unsupportedPercentages.length),
    coverage, invalidRefs, unsupportedNumbers, unsupportedPercentages, semanticVerified: false };
}
