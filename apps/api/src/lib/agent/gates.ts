import type { AgentToolResult } from './loop.js';

/**
 * Answer gate: what must be true before a research answer is stored.
 *
 * Owner 09.12.2026: "число без источника не сохраняется". A gate is a
 * deterministic check, not another model call — a check that itself cannot be
 * checked is not a check.
 *
 * Four rules:
 *  - a claim with any number (percentage, sum, count, date, version) must carry
 *    `[N]` in the same sentence — not somewhere else on the line;
 *  - an answer must cite at least one of the tools that actually read a source;
 *  - a cited `[N]` must exist among the fragments those tools returned;
 *  - coverage counts claim units (sentences that make a checkable statement),
 *    not lines: one citation cannot cover an unrelated neighbour sentence.
 *
 * Numbers that are not claims are removed before detection: code spans and
 * fenced blocks, URLs, the citation markers themselves and list numbering.
 * Headings and table rows are still read — a claim hidden in a heading is a
 * claim (owner 09.12.2026: "не позволяй обход через заголовки/таблицы").
 *
 * The same function serves two call sites, and that is the point: the route
 * checks the final answer after the loop, and `write_document` checks the very
 * markdown it is about to store in `artifacts` (owner 30.12.2026: the model must
 * not be able to save an unchecked report before the loop ends). One rule, two
 * places that cannot drift apart.
 *
 * What the gate does NOT do: it does not verify that a number is supported by
 * the fragment its citation points at, and it does not match a claim to a
 * source. It rejects an unsourced number, an answer without citations, an answer
 * built without reading anything, and a citation number that no tool returned.
 * Anything stronger would need the actual fragments, not the call log.
 */

/** Tools whose results are sources. A citation must point at one of them. */
const SOURCE_TOOLS = new Set(['read_source', 'web_get', 'corpus_search']);

/** One tool call of a run, as the loop records it. */
export interface RunCall {
  call: { name: string };
  result: AgentToolResult;
}

export interface GateReport {
  ok: boolean;
  /** numbers without a source, by line */
  unsupportedNumbers: { no: number; text: string }[];
  /** share of countable lines that carry a citation, percent */
  coverage: number;
  /** tools that produced a readable source this run */
  sourceTools: string[];
  /** highest fragment number the source tools actually offered, 0 when unknown */
  maxFragment: number;
  /** human-readable reasons the answer is rejected */
  problems: string[];
}

/** Text that is not a claim even when it carries digits. */
function withoutNonClaims(text: string): string {
  return text
    .replace(/`[^`]*`/g, ' ') // inline code
    .replace(/https?:\/\/\S+/g, ' ') // URLs
    .replace(/\[\d+\]/g, ' ') // the citation markers themselves
    .replace(/^[\s>*\-+|]*\d+[.)]\s+/, ' '); // list numbering: "1. ", "2) "
}

/**
 * Claim units: sentences of one line. A citation only covers its own sentence —
 * one `[1]` at the end of a paragraph must not silence the number before it.
 */
function claimUnits(line: string): string[] {
  return line
    .split(/(?<=[.!?;])\s+/)
    .map((unit) => unit.trim())
    .filter(Boolean);
}

/**
 * Split a draft into claim units and find numbers that carry no `[N]` citation.
 * Lives with the gate so the tool and the gate cannot apply two rules.
 */
export function checkCitations(markdown: string): {
  unsupportedNumbers: { no: number; text: string }[];
  coverage: number;
} {
  const lines = markdown.split('\n');
  const unsupportedNumbers: { no: number; text: string }[] = [];
  let citedUnits = 0;
  let countable = 0;
  let inFence = false;
  lines.forEach((line, index) => {
    const trimmed = line.trim();
    if (trimmed.startsWith('```')) {
      inFence = !inFence;
      return;
    }
    if (inFence || !trimmed) return;
    // List markers ("1. ", "- ") are structure, not a number claim: drop them
    // before the line is split into sentences, or "1." becomes its own unit.
    const body = trimmed.replace(/^(?:[>*\-+|]|\d+[.)])\s+/, '');
    for (const unit of claimUnits(body)) {
      const bare = withoutNonClaims(unit);
      const hasCitation = /\[\d+\]/.test(unit);
      // Any number is a claim that must be sourced — not only percentages.
      // A conclusion without a number cannot be "unsourced": it makes no
      // checkable statement, so it is not counted either (coverage must not
      // look better just because the draft has more prose).
      const hasNumber = /\d/.test(bare);
      if (!hasNumber && !hasCitation) continue;
      countable += 1;
      if (hasCitation) citedUnits += 1;
      else unsupportedNumbers.push({ no: index + 1, text: unit.slice(0, 160) });
    }
  });
  const coverage = countable ? Math.round((citedUnits / countable) * 100) : 100;
  return { unsupportedNumbers, coverage };
}

/** Fragment numbers the numbered source tools put in front of the model. */
function fragmentNumbers(calls: RunCall[]): number[] {
  const numbers: number[] = [];
  for (const entry of calls) {
    if (entry.result.ok === false || entry.call.name !== 'read_source') continue;
    for (const match of entry.result.content.matchAll(/^\[(\d+)\]/gm)) {
      numbers.push(Number(match[1]));
    }
  }
  return numbers;
}

/** Every `[N]` the draft cites, in order of appearance. */
function citedNumbers(markdown: string): number[] {
  return [...markdown.matchAll(/\[(\d+)\]/g)].map((match) => Number(match[1]));
}

export function checkAnswer(markdown: string, calls: RunCall[]): GateReport {
  const { unsupportedNumbers, coverage } = checkCitations(markdown);
  // A tool that failed read nothing: only successful calls count as sources.
  const sourceTools = [
    ...new Set(
      calls
        .filter((entry) => entry.result.ok !== false && SOURCE_TOOLS.has(entry.call.name))
        .map((entry) => entry.call.name),
    ),
  ];
  const available = fragmentNumbers(calls);
  const maxFragment = available.length ? Math.max(...available) : 0;
  const problems: string[] = [];
  if (unsupportedNumbers.length) {
    problems.push(`${unsupportedNumbers.length} чисел без источника`);
  }
  if (!/\[\d+\]/.test(markdown)) {
    problems.push('в ответе нет ни одной ссылки на источник');
  }
  if (!sourceTools.length) {
    problems.push('ни один инструмент не прочитал источник: ответ построен без корпуса');
  }
  // Range check only: the tools number fragments, so `[9]` cannot exist when
  // they returned at most three. web_get and corpus_search return no `[N]`
  // numbering, so the range is unknowable once they are in play — skip it
  // instead of inventing a verdict.
  const unnumbered = calls.some(
    (entry) =>
      entry.result.ok !== false && (entry.call.name === 'web_get' || entry.call.name === 'corpus_search'),
  );
  if (maxFragment > 0 && !unnumbered) {
    const missing = [...new Set(citedNumbers(markdown).filter((number) => number > maxFragment))];
    if (missing.length) {
      problems.push(`ссылки ${missing.map((number) => `[${number}]`).join(', ')} нет среди прочитанных фрагментов (доступно 1–${maxFragment})`);
    }
  }
  return { ok: problems.length === 0, unsupportedNumbers, coverage, sourceTools, maxFragment, problems };
}

/** Short line for the UI: what the gate thought of the answer. */
export function gateSummary(report: GateReport): string {
  return report.ok
    ? `приёмка пройдена: ссылки на источники есть, покрытие строк ${report.coverage}%`
    : `приёмка не пройдена: ${report.problems.join('; ')}`;
}
