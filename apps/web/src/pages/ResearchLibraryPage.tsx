import {useState} from 'react';
import {Link} from 'react-router-dom';
import {useQuery} from '@tanstack/react-query';
import {api} from '../lib/api';
import {NoteMarkdown} from '../components/NoteMarkdown';
type Report={id:string;notebookId:string;title:string;createdAt:string;format?:string;sourceCount?:number};
type Page={text:string;nextOffset:number|null};
const labels:Record<string,string>={overview:'Аналитический обзор',comparison:'Сравнительный анализ',applied:'Прикладное исследование',evidence:'Обзор доказательств'};
async function read(id:string){let offset:number|null=0,text='';do{const path:string='/api/library/reports/'+encodeURIComponent(id)+'?'+new URLSearchParams({offset:String(offset),limit:'2400'});const p:Page=await api.get<Page>(path);text+=p.text;offset=p.nextOffset;if(text.length>2000000)throw new Error('Отчёт слишком велик для просмотра');}while(offset!==null);return text;}
export default function ResearchLibraryPage(){const [selected,setSelected]=useState<Report|null>(null);const reports=useQuery({queryKey:['library-reports'],queryFn:()=>api.get<{reports:Report[]}>('/api/library/reports')});const report=useQuery({queryKey:['library-report',selected?.id],queryFn:()=>read(selected!.id),enabled:!!selected});return <main className="mx-auto w-full max-w-4xl px-5 py-8">
 <Link to="/" className="btn btn-secondary mb-5">Работа в NotebookLM</Link><h1 className="mb-2 text-2xl font-semibold">Исследования</h1><p className="mb-5 text-sm text-muted">Готовые отчёты, прошедшие автоматическую проверку. Черновики и незавершённые работы остаются в блокнотах.</p>{(reports.error||report.error)&&<p role="alert" className="text-red-600">{(reports.error??report.error)?.message}</p>}
 {selected?<section><button className="btn btn-secondary mb-3" onClick={()=>setSelected(null)}>← Все исследования</button>{report.isLoading?<p>Загрузка отчёта…</p>:report.data&&<NoteMarkdown text={report.data}/>}</section>:<section className="space-y-2">{reports.isLoading&&<p>Загрузка…</p>}{reports.data?.reports.length===0&&<p className="text-sm text-muted">Пока нет проверенных завершённых исследований. Запустите исследование в NotebookLM или поручите его Помощнику.</p>}{reports.data?.reports.map(r=><button className="card-pop block w-full p-4 text-left" key={r.id} onClick={()=>setSelected(r)}><div className="font-medium">{r.title}</div><div className="text-xs text-muted">{new Date(r.createdAt).toLocaleDateString('ru-RU')} · {labels[r.format??'']??'Исследование'} · {r.sourceCount??0} источников</div></button>)}</section>}
 </main>;}
