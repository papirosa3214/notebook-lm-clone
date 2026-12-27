import { readFileSync } from 'node:fs';
import { config } from '../../config.js';
import { researchUrl } from './quality.js';

export interface QualifiedSource {
  id:string; name:string; domain:string; topics:string[]; scope:string[]; purpose:string;
}

/** A registry entry is a mandatory place to CHECK when relevant, never a
 * blanket certificate of every claim on that domain. Extend via owner JSON. */
export const DEFAULT_QUALIFIED_SOURCES:QualifiedSource[]=[
  {id:'cbr',name:'Банк России',domain:'cbr.ru',topics:['банков','банк россии','кредит','ставк','инфляц','денежно-кредит','финансовый рынок'],scope:['росси',' рф','цб','банк России'],purpose:'Официальная статистика, решения и прогнозы'},
  {id:'afc',name:'Ассоциация факторинговых компаний',domain:'asfact.ru',topics:['факторинг'],scope:['росси',' рф','афк'],purpose:'Отраслевые обследования и методика выборки'},
  {id:'minfin',name:'Минфин России',domain:'minfin.gov.ru',topics:['гаранти','гарантий','закуп','бюджет'],scope:['росси',' рф','44-фз','223-фз','минфин'],purpose:'Официальные перечни и разъяснения'},
  {id:'eis',name:'ЕИС закупок',domain:'zakupki.gov.ru',topics:['закуп','контракт','рнп','недобросовест','44-фз','223-фз'],scope:['росси',' рф','рнп','еис','44-фз','223-фз'],purpose:'Реестры и первичные карточки закупок'},
  {id:'fas',name:'ФАС России',domain:'fas.gov.ru',topics:['рнп','недобросовест','антимонопол','фас','обжалован'],scope:['росси',' рф','фас','рнп'],purpose:'Решения и официальная правоприменительная практика'},
  {id:'rosstat',name:'Росстат',domain:'rosstat.gov.ru',topics:['макроэконом','ввп','инфляц','занятост','статистик','экономическ'],scope:['росси',' рф','росстат'],purpose:'Государственная статистика и методология'},
  {id:'pravo',name:'Официальный портал правовой информации',domain:'pravo.gov.ru',topics:['закон','норматив','правов','регулирован','44-фз','223-фз'],scope:['росси',' рф','44-фз','223-фз','федеральный закон'],purpose:'Опубликованные нормативные акты'},
  {id:'worldbank',name:'World Bank',domain:'worldbank.org',topics:['экономик','ввп','бедност','развити','econom','gdp'],scope:['миров','международ','глобаль','global','international','world'],purpose:'Международные статистические ряды и методология'},
  {id:'imf',name:'IMF',domain:'imf.org',topics:['макроэконом','инфляц','ввп','монетар','ставк','macro','inflation'],scope:['миров','международ','глобаль','global','international','world'],purpose:'Макроэкономические данные и международные прогнозы'},
  {id:'w3c',name:'W3C',domain:'w3.org',topics:['html','css','web standard','веб-стандарт','wcag','доступност'],scope:[],purpose:'Официальные спецификации и стандарты веба'},
  {id:'rfc',name:'RFC Editor',domain:'rfc-editor.org',topics:['ietf','rfc','http/','tcp/ip','dns протокол','internet protocol'],scope:[],purpose:'Опубликованные спецификации интернет-протоколов'},
];

function validEntry(v:unknown):v is QualifiedSource{
  if(!v || typeof v!=='object')return false;
  const x=v as Partial<QualifiedSource>;
  return [x.id,x.name,x.domain,x.purpose].every(y=>typeof y==='string' && y.length>0)
    && /^[a-z0-9.-]+$/.test(x.domain!) && Array.isArray(x.topics) && x.topics.length>0
    && x.topics.every(t=>typeof t==='string' && t.trim().length>0) && Array.isArray(x.scope)
    && x.scope.every(t=>typeof t==='string' && t.trim().length>0);
}
export function qualifiedRegistry():QualifiedSource[]{
  if(!config.RESEARCH_SOURCE_REGISTRY)return DEFAULT_QUALIFIED_SOURCES;
  const values:unknown=JSON.parse(readFileSync(config.RESEARCH_SOURCE_REGISTRY,'utf8'));
  if(!Array.isArray(values)||!values.every(validEntry))throw new Error('Invalid RESEARCH_SOURCE_REGISTRY');
  // Merge by stable ID, custom entries may replace default definitions.
  return [...new Map([...DEFAULT_QUALIFIED_SOURCES,...values].map(x=>[x.id,x])).values()];
}
export function qualifiedForFacet(question:string,area:string,query:string,registry=qualifiedRegistry()):QualifiedSource[]{
  const local=(area+' '+query).toLocaleLowerCase('ru-RU'),ctx=(' '+question+' '+local).toLocaleLowerCase('ru-RU');
  return registry.filter(r=>r.topics.some(t=>local.includes(t.toLocaleLowerCase('ru-RU'))) &&
    (!r.scope.length || r.scope.some(t=>ctx.includes(t.toLocaleLowerCase('ru-RU')))));
}
export function isQualifiedUrl(url:string,entry:QualifiedSource):boolean{
  const canonical=researchUrl(url);
  if(!canonical)return false;
  const host=new URL(canonical).hostname.toLowerCase(),domain=entry.domain.toLowerCase();
  return host===domain || host.endsWith('.'+domain);
}
