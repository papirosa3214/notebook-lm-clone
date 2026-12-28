import {describe,it,expect} from 'vitest';
import {REPORT_FORMATS,inspectReportLayout,renderReportBody,type ReportFormat} from '../lib/research/reportTemplate.js';
const sample=(format:ReportFormat)=>`<!-- report-format: ${format} -->\n`+REPORT_FORMATS[format].sections.map(s=>`## ${s}\n\nСведения [1].`).join('\n\n');
describe('Deep Research report contract',()=>{
  for(const key of Object.keys(REPORT_FORMATS) as ReportFormat[]){
    it(`accepts ${key} and inserts factual methodology after scope`,()=>{
      const parsed=inspectReportLayout(sample(key));
      expect(parsed.ok).toBe(true);
      expect(parsed.format).toBe(key);
      const final=renderReportBody('Вопрос',parsed,'## Методика и охват\n\nФактические данные.');
      expect(final.startsWith('# Вопрос')).toBe(true);
      expect(final.indexOf('## Методика и охват')).toBeGreaterThan(final.indexOf('## Цель и границы'));
      expect(final.indexOf('## Методика и охват')).toBeLessThan(final.indexOf('## '+REPORT_FORMATS[key].sections[2]));
      expect(final).not.toContain('report-format');
    });
  }
  it('rejects missing, duplicate, empty and reordered sections without throwing away content',()=>{
    const omitted=sample('overview').replace('## Ограничения\n\nСведения [1].','');
    const layout=inspectReportLayout(omitted);expect(layout.ok).toBe(false);expect(layout.missing).toContain('Ограничения');
    expect(renderReportBody('Вопрос',layout,'## Методика и охват')).toContain('Сведения [1].');
    expect(inspectReportLayout(sample('overview')+'\n\n## Ограничения\n\nДублирование.').ok).toBe(false);
    expect(inspectReportLayout(sample('overview').replace('## Ограничения\n\nСведения [1].','## Ограничения')).empty).toContain('Ограничения');
    expect(inspectReportLayout(sample('overview').replace('## Ключевые результаты','## Цель и границы').replace(/## Цель и границы(?=\n\nСведения \[1\]\.\n\n## Результаты)/,'## Ключевые результаты')).ok).toBe(false);
    expect(inspectReportLayout('<!-- report-format: bogus -->\n## Что угодно\nТекст').ok).toBe(false);
  });
});
