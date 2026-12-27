import {useState} from 'react';
import {Link} from 'react-router-dom';
import {useMutation,useQuery,useQueryClient} from '@tanstack/react-query';
import {api} from '../lib/api';

type Snapshot={id:string;title:string;url:string|null;kind:string;captured_at:string;admitted_at:string;reusable_web:number};
type Candidate={id:string;title:string;url:string|null;notebook_id:string;notebook_title:string};
type Detail=Snapshot&{chunks:Array<{ordinal:number;content:string}>};
export default function SourceLibraryPage(){
 const qc=useQueryClient();
 const [query,setQuery]=useState('');
 const [search,setSearch]=useState('');
 const [open,setOpen]=useState<string|null>(null);
 const [notebook,setNotebook]=useState('');
 const [notice,setNotice]=useState('');
 const entries=useQuery({queryKey:['library',search],queryFn:()=>api.get<{sources:Snapshot[]}>('/api/library/sources?q='+encodeURIComponent(search))});
 const candidates=useQuery({queryKey:['library-candidates'],queryFn:()=>api.get<{sources:Candidate[]}>('/api/library/candidates')});
 const books=useQuery({queryKey:['notebooks'],queryFn:api.listNotebooks});
 const detail=useQuery({queryKey:['library-detail',open],queryFn:()=>api.get<Detail>('/api/library/sources/'+open),enabled:!!open});
 const save=useMutation({mutationFn:(c:Candidate)=>api.post<Snapshot>('/api/library/sources',{notebookId:c.notebook_id,sourceId:c.id}),onSuccess:()=>{setNotice('Источник сохранён.');void qc.invalidateQueries({queryKey:['library']});void qc.invalidateQueries({queryKey:['library-candidates']});}});
 const attach=useMutation({mutationFn:(id:string)=>api.post('/api/notebooks/'+encodeURIComponent(notebook)+'/library/'+id,{}),onSuccess:()=>{setNotice('Источник добавлен в блокнот без повторного скачивания.');void qc.invalidateQueries({queryKey:['notebooks']});void qc.invalidateQueries({queryKey:['sources',notebook]});}});
 return <main className="mx-auto w-full max-w-4xl px-5 py-8">
  <Link to="/" className="btn btn-secondary mb-5">← Блокноты</Link>
  <h1 className="mb-2 text-2xl font-semibold">Библиотека источников</h1>
  <p className="mb-6 text-sm text-muted">Здесь хранятся выбранные материалы и источники, процитированные в проверенных исследованиях. Поисковая выдача и черновики сюда не попадают.</p>
  <form className="mb-4 flex gap-2" onSubmit={e=>{e.preventDefault();setSearch(query.trim());}}>
   <input className="input flex-1" aria-label="Поиск по библиотеке" placeholder="Поиск по источникам…" value={query} onChange={e=>setQuery(e.target.value)}/>
   <button type="submit" className="btn btn-primary">Найти</button>
  </form>
  <label className="mb-4 block text-sm">Добавлять в блокнот
   <select className="input mt-1 w-full" value={notebook} onChange={e=>setNotebook(e.target.value)}>
    <option value="">Выбрать блокнот</option>
    {books.data?.notebooks.map(b=><option key={b.id} value={b.id}>{b.title}</option>)}
   </select>
  </label>
  {notice&&<p role="status" className="mb-2 text-sm">{notice}</p>}
  {(entries.isError||candidates.isError||save.isError||attach.isError||detail.isError)&&<p role="alert" className="mb-3 text-sm text-red-600">{(attach.error??save.error??entries.error??candidates.error??detail.error)?.message??'Не удалось выполнить операцию.'}</p>}
  {entries.isLoading&&<p className="text-sm text-muted">Загрузка…</p>}
  {entries.data?.sources.length===0&&<p className="mb-4 text-sm text-muted">В библиотеке пока нет подходящих сохранённых источников.</p>}
  <section className="space-y-2" aria-label="Сохранённые источники">
   {entries.data?.sources.map(s=><article key={s.id} className="card-pop p-4">
    <button className="block text-left font-medium" onClick={()=>setOpen(open===s.id?null:s.id)} aria-expanded={open===s.id}>{s.title}</button>
    <p className="my-1 text-xs text-muted">Снимок {new Date(s.captured_at).toLocaleDateString('ru-RU')} · {s.reusable_web?'Из проверенного исследования':'Выбран вручную'}</p>
    {s.url&&<a href={s.url} target="_blank" rel="noreferrer" className="break-all text-xs underline">Оригинал</a>}
    <button className="btn btn-secondary ml-3" disabled={!notebook||attach.isPending} onClick={()=>attach.mutate(s.id)}>В блокнот</button>
    {open===s.id&&<div className="mt-3 space-y-3 text-sm"><p className="text-muted">Сохранённый извлечённый текст (до 50 фрагментов), не оригинальный файл.</p>{detail.data?.chunks.map(c=><p key={c.ordinal} className="whitespace-pre-wrap">{c.content}</p>)}</div>}
   </article>)}
  </section>
  <details className="mt-8">
   <summary className="cursor-pointer font-medium">Выбрать из уже загруженных материалов ({candidates.data?.sources.length??0})</summary>
   <div className="mt-3 space-y-2">{candidates.data?.sources.map(c=><article key={c.id} className="card-pop flex items-center justify-between gap-3 p-3">
    <div><p className="text-sm font-medium">{c.title}</p><p className="text-xs text-muted">{c.notebook_title}</p></div>
    <button className="btn btn-secondary" disabled={save.isPending} onClick={()=>save.mutate(c)}>Сохранить</button>
   </article>)}</div>
  </details>
 </main>;
}
