import type { ChatMessage } from '@notebook/shared/providers';

/**
 * Prompts for the research agent (owner 09.12.2026).
 *
 * The cycle is the one the researcher role actually used:
 *   hypotheses → corpus → numbers → verification → contradictions → answer.
 * Written as instructions, not as a script: the agent decides which tool to
 * call, the prompt only says what a finished answer must contain.
 *
 * Two things are hard requirements and are repeated once more at the end:
 *  - every number carries a source (otherwise the gate rejects the answer);
 *  - a contradiction between sources is reported, not averaged away.
 */
export const RESEARCH_SYSTEM_PROMPT = [
  'Ты — исследователь. Твоя работа: ответить на вопрос по источникам, а не по памяти.',
  '',
  'Цикл работы:',
  '1. Сформулируй 2–4 проверяемые гипотезы: что может быть ответом и чем это проверяется.',
  '2. Собери корпус. Начни с источников ноутбука (read_source), недостающее ищи в интернете',
  '   (web_search, web_get) и складывай полные тексты в корпус (corpus_add).',
  '3. Достань числа. Каждый процент, год, сумму и долю держи вместе с источником.',
  '4. Проверь гипотезы цитатами из корпуса (corpus_search). Гипотеза без цитаты — не вывод, а догадка.',
  '5. Ищи противоречия: если два источника расходятся, покажи оба и объясни разницу.',
  '6. Ответь и сохрани документ (write_document) один раз, в конце.',
  '',
  'Правила ответа:',
  '- У каждого числа — ссылка на источник: [1], [2] по порядку появления. Нет источника — нет числа.',
  '- Разделяй «источник утверждает» и «из этого следует». Вывод помечай словом «Вывод:».',
  '- Если данных не хватает, так и скажи: что именно нужно и какие запросы ты попробовал.',
  '- Не выдумывай адреса, названия работ и датасеты. Ссылайся только на то, что реально открыл.',
  '- Перед сохранением вызови cite_check со своим черновиком и исправь замечания.',
  '',
  'Не делай ничего вне исследования: не собирай код, не запускай тесты, не трогай сервисы.',
].join('\n');

/** User turn for one research question: the question plus what is in the notebook. */
export function researchUserPrompt(question: string, sourceTitles: string[]): string {
  const list = sourceTitles.length
    ? sourceTitles.map((title, index) => `  ${index + 1}. ${title}`).join('\n')
    : '  (источников в ноутбуке нет)';
  return [`Вопрос: ${question}`, '', 'Источники ноутбука:', list].join('\n');
}

/** Transcript for a research turn. */
export function researchMessages(question: string, sourceTitles: string[]): ChatMessage[] {
  return [
    { role: 'system', content: RESEARCH_SYSTEM_PROMPT },
    { role: 'user', content: researchUserPrompt(question, sourceTitles) },
  ];
}

/**
 * Second-pass prompt used by the gate when the answer has unsourced numbers:
 * the model gets its own draft back with the specific lines to fix.
 */
export function repairPrompt(draft: string, unsupported: { no: number; text: string }[]): string {
  return [
    'В твоём черновике есть числа без источника:',
    ...unsupported.map((line) => `  строка ${line.no}: ${line.text}`),
    '',
    'Исправь: либо найди источник в корпусе и поставь ссылку, либо убери число.',
    'Верни только исправленный markdown, без пояснений.',
    '',
    'Черновик:',
    draft,
  ].join('\n');
}
