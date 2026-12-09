import type { AgentToolResult } from './loop.js';
import { checkCitations } from './tools.js';

/**
 * Answer gate: what must be true before a research answer is stored.
 *
 * Owner 09.12.2026: "число без источника не сохраняется". A gate is a
 * deterministic check, not another model call — a check that itself cannot be
 * checked is not a check.
 *
 * Two rules:
 *  - a line with a percentage, ratio or countable "×" must carry `[N]`;
 *  - an answer must cite at least one of the tools that actually read a source.
 */

/** Tools whose results are sources. A citation must point at one of them. */
const SOURCE_TOOLS = new Set(['read_source', 'web_get', 'corpus_search']);

export interface GateReport {
  ok: boolean;
  /** numbers without a source, by line */
  unsupportedNumbers: { no: number; text: string }[];
  /** share of countable lines that carry a citation, percent */
  coverage: number;
  /** tools that produced a readable source this run */
  sourceTools: string[];
  /** human-readable reasons the answer is rejected */
  problems: string[];
}

export function checkAnswer(
  markdown: string,
  calls: { call: { name: string }; result: AgentToolResult }[],
): GateReport {
  const { unsupportedNumbers, coverage } = checkCitations(markdown);
  const sourceTools = [...new Set(calls.map((entry) => entry.call.name).filter((name) => SOURCE_TOOLS.has(name)))];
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
  return { ok: problems.length === 0, unsupportedNumbers, coverage, sourceTools, problems };
}

/** Short line for the UI: what the gate thought of the answer. */
export function gateSummary(report: GateReport): string {
  return report.ok
    ? `приёмка пройдена: ссылки на источники есть, покрытие строк ${report.coverage}%`
    : `приёмка не пройдена: ${report.problems.join('; ')}`;
}
