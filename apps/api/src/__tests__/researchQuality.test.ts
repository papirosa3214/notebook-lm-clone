import {describe,it,expect} from 'vitest';
import {qualifiedForFacet,isQualifiedUrl,DEFAULT_QUALIFIED_SOURCES} from '../lib/research/qualifiedSources.js';
import {balancedCandidates,balancedEvidence,verifyResearchDraft,normalizeResearchCitations} from '../lib/research/quality.js';
const hit=(url:string)=>({url,title:url});
const c=(id:string,sourceId:string,text:string)=>({id,sourceId,sourceTitle:sourceId,sourceKind:'url' as const,text,score:1});
describe('Research quality',()=>{
  it('requires relevant authorities rather than treating every domain as universally authoritative',()=>{
    const cbr=DEFAULT_QUALIFIED_SOURCES.find(x=>x.id==='cbr')!;
    expect(qualifiedForFacet('Рынок банков России','кредитование','ипотека',DEFAULT_QUALIFIED_SOURCES).map(x=>x.id)).toContain('cbr');
    expect(qualifiedForFacet('Рынок банков России','факторинг','факторинговые данные',DEFAULT_QUALIFIED_SOURCES).map(x=>x.id)).toContain('afc');
    expect(qualifiedForFacet('Как устроены open source проекты','лицензирование','github',DEFAULT_QUALIFIED_SOURCES)).toHaveLength(0);
    expect(isQualifiedUrl('https://www.cbr.ru/statistics',cbr)).toBe(true);
    expect(isQualifiedUrl('https://cbr.ru.evil.example/report',cbr)).toBe(false);
  });
  it('selects across areas and deduplicates tracking URLs without losing areas',()=>{
    const r=balancedCandidates([
      {query:'loans',hits:[hit('https://bank.test/report?utm_source=a'),hit('https://bank.test/two')]},
      {query:'factoring',hits:[hit('https://fact.test/report'),hit('https://bank.test/report')]},
      {query:'forecast',hits:[hit('https://forecast.test/report?page=1'),hit('https://forecast.test/report?page=2')]},
    ]);
    expect(r.slice(0,3).map(x=>x.url)).toEqual(['https://bank.test/report','https://fact.test/report','https://forecast.test/report?page=1']);
    expect(r[0]?.queries).toEqual(['loans','factoring']);
    expect(r).toHaveLength(5);
  });
  it('balances exact evidence across facets within budget',()=>{
    const a=c('a','s1','loan evidence'), b=c('b','s2','factor evidence'), d=c('d','s3','forecast evidence');
    const r=balancedEvidence([[a,b],[d,a]],100,3);
    expect(r.map(x=>x.id)).toEqual(['a','d','b']);
  });
  it('accepts references after sentence punctuation and Russian unit abbreviations, but checks both percentage range endpoints',()=>{
    const evidence=[c('1','s1','В 2027 г. ставка составит 10–12%.')];
    expect(normalizeResearchCitations('Ставка 10%. [1]')).toContain('10% [1].');
    expect(verifyResearchDraft('В 2027 г. ставка составит 10–12%. [1]',evidence).ok).toBe(true);
    expect(verifyResearchDraft('Ставка 9–12% [1].',evidence).unsupportedPercentages.map(r=>r.value)).toContain('9');
    expect(verifyResearchDraft('Ставка 10% [1, 9].',evidence).invalidRefs).toContain(9);
  });
  it('records missing literal percentage and fabricated reference without claiming semantic proof',()=>{
    const r=verifyResearchDraft('Рост 99% [1]. Прогноз [4].',[c('1','s1','Рост 10%.')]);
    expect(r.ok).toBe(false);expect(r.invalidRefs).toEqual([4]);
    expect(r.unsupportedPercentages[0]?.value).toBe('99');expect(r.semanticVerified).toBe(false);
    expect(verifyResearchDraft('Рост 10% [1].',[c('1','s1','Рост 10%.')]).ok).toBe(true);
  });
});
