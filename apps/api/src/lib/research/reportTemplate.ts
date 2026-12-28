/** Shared report contract, selected by synthesis after seeing the evidence.
 * Inspired by structured citation-rich Deep Research outputs and PRISMA's
 * transparent reporting principles; not a claim of PRISMA compliance.
 * https://openai.com/index/introducing-deep-research/
 * https://docs.cloud.google.com/gemini/platform/agents/use-deep-research
 * https://www.prisma-statement.org/prisma-2020-checklist */
export const REPORT_FORMATS = {
  overview: {label:'Аналитический обзор',sections:['Ключевые результаты','Цель и границы','Результаты по областям','Обсуждение и противоречия','Ограничения','Выводы и рекомендации']},
  comparison: {label:'Сравнительный анализ',sections:['Ключевые результаты','Цель и границы','Критерии сравнения','Сравнение вариантов','Компромиссы и риски','Ограничения','Выводы и рекомендации']},
  applied: {label:'Прикладное и техническое исследование',sections:['Ключевые результаты','Цель и границы','Результаты по областям','Варианты реализации','Риски и условия применимости','Ограничения','Выводы и рекомендации']},
  evidence: {label:'Обзор научных доказательств',sections:['Ключевые результаты','Цель и границы','Характеристика доказательств','Результаты по областям','Обсуждение и качество доказательств','Ограничения','Выводы и рекомендации']},
} as const;
export type ReportFormat=keyof typeof REPORT_FORMATS;
export const REPORT_TEMPLATE_PROMPT = [
  'Выбери один формат по вопросу и реально найденным доказательствам: overview — обзор; comparison — сопоставление вариантов по общим критериям; applied — техническое или прикладное решение; evidence — обзор научных публикаций, качества и согласованности доказательств. Не называй обычный поиск систематическим обзором без соответствующей методологии.',
  'Первая строка строго <!-- report-format: ID -->, где ID — выбранный формат. Далее только следующие заголовки второго уровня ## в заданном порядке; внутри них используй ### для всех исследованных областей и понятные таблицы, когда сравнение действительно помогает.',
  ...Object.entries(REPORT_FORMATS).map(([id,f])=>`${id}: ${f.sections.map(s=>'## '+s).join(' → ')}`),
  'Ключевые результаты — прямой ответ и самые существенные находки. Цель и границы — исходный вопрос, охват, определения и условия. В основной части ответь на каждую область, приводи доказательства, объясняй, почему результат существенен. Сопоставляй противоречащие источники и альтернативные объяснения. Отделяй установленные факты от интерпретаций и прогнозов. Ограничения — что неизвестно, насколько надёжны данные, где вывод не применим. Выводы и рекомендации — ответ на исходный вопрос, действия только если уместны; обозначь условия и неопределённость. Не выдумывай рекомендации, если их нельзя обосновать.',
  'Не добавляй оглавление, методику поиска, счётчики, библиографию или титул — сервер сформирует их из фактических данных. Не пропускай обязательный раздел: если данных нет, прямо укажи это и причину. Пиши по-русски.',
].join('\n');

export function inspectReportLayout(markdown:string){
  const match=markdown.trim().match(/^<!--\s*report-format:\s*([a-z]+)\s*-->\s*\n?/);
  const candidate=match?.[1];
  const format:ReportFormat|undefined=candidate&&Object.hasOwn(REPORT_FORMATS,candidate)?candidate as ReportFormat:undefined;
  const body=(match?markdown.trim().slice(match[0].length):markdown).trim();
  const sections=[...body.matchAll(/^##[ \t]+(.+?)[ \t]*$/gm)].map(m=>({name:m[1]!,start:m.index!,end:m.index!+m[0].length}));
  const expected=format?REPORT_FORMATS[format].sections:[];
  const missing:string[]=[],empty:string[]=[],unexpected:string[]=[];
  if(format){
    for(const heading of expected){
      const idx=sections.findIndex(s=>s.name===heading);
      if(idx<0)missing.push(heading);
      else if(!body.slice(sections[idx]!.end,sections[idx+1]?.start??body.length).trim())empty.push(heading);
    }
    for(const s of sections)if(!(expected as readonly string[]).includes(s.name))unexpected.push(s.name);
  }
  const ordered=Boolean(format&&sections.length===expected.length&&sections.every((s,i)=>s.name===expected[i]));
  const ok=Boolean(format&&ordered&&!missing.length&&!empty.length&&!unexpected.length&&body.startsWith('## '));
  return {format,body,ok,missing,empty,unexpected,ordered};
}

/** Server owns report title and method. Never manufacture an absent section or
 * silently certify an incomplete model output. */
export function renderReportBody(question:string,layout:ReturnType<typeof inspectReportLayout>,method:string){
  const title=question.replace(/[\r\n]+/g,' ').replace(/([\\`*_\[\]<>#])/g,'\\$1');
  const header=`# ${title}\n\n${layout.format?'*'+REPORT_FORMATS[layout.format].label+'*':'*Черновик: формат не подтверждён*'}`;
  if(!layout.ok)return `${header}\n\n${method}\n\n${layout.body||'Недостаточно данных для готового отчёта.'}`;
  const body=layout.body;
  const afterQuestion=[...body.matchAll(/^##[ \t]+/gm)][2]?.index??body.length;
  return `${header}\n\n${body.slice(0,afterQuestion).trim()}\n\n${method}\n\n${body.slice(afterQuestion).trim()}`;
}
