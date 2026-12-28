import {useState} from 'react';
import {Link} from 'react-router-dom';
import {useMutation,useQuery,useQueryClient} from '@tanstack/react-query';
import {api} from '../lib/api';
type Folder={id:string;name:string;parentId:string|null;materialCount?:number;folderCount?:number};
type Snapshot={id:string;title:string;url:string|null;kind:string;capturedAt:string;folderId:string|null;isSource:number;isDocument:number;originalSize:number|null;filename?:string};
type Candidate={id:string;title:string;url:string|null;notebook_id:string;notebook_title:string};
type Detail={chunks:Array<{ordinal:number;content:string}>};
const originalUrl=(id:string)=>`${location.pathname.startsWith('/research/')?'/research':''}/api/library/materials/${encodeURIComponent(id)}/original`;
async function request(path:string,init:RequestInit){const r=await fetch(path,init);if(!r.ok){const b=await r.json().catch(()=>({}));throw new Error(b.error??`HTTP ${r.status}`);}return r.json();}
export default function SourceLibraryPage(){
 const qc=useQueryClient();const [query,setQuery]=useState(''),[search,setSearch]=useState(''),[open,setOpen]=useState<string|null>(null),[notebook,setNotebook]=useState(''),[notice,setNotice]=useState('');
 const [trail,setTrail]=useState<Folder[]>([]),[creating,setCreating]=useState(false),[folderName,setFolderName]=useState('');const folder=trail.at(-1)?.id??null;
 const entries=useQuery({queryKey:['library',folder,search],queryFn:()=>api.get<{folders:Folder[];allFolders:Folder[];materials:Snapshot[]}>('/api/library/materials?'+new URLSearchParams({folder:folder??'',q:search}))});
 const candidates=useQuery({queryKey:['library-candidates'],queryFn:()=>api.get<{sources:Candidate[]}>('/api/library/candidates')});
 const books=useQuery({queryKey:['notebooks'],queryFn:api.listNotebooks});
 const detail=useQuery({queryKey:['library-detail',open],queryFn:()=>api.get<Detail>('/api/library/sources/'+open),enabled:!!open});
 const reload=()=>{void qc.invalidateQueries({queryKey:['library']});};
 const save=useMutation({mutationFn:(c:Candidate)=>api.post<Snapshot>('/api/library/sources',{notebookId:c.notebook_id,sourceId:c.id}),onSuccess:()=>{setNotice('Источник сохранён.');reload();void qc.invalidateQueries({queryKey:['library-candidates']});}});
 const attach=useMutation({mutationFn:(id:string)=>api.post('/api/notebooks/'+encodeURIComponent(notebook)+'/library/'+id,{}),onSuccess:()=>{setNotice('Материал добавлен в блокнот без повторного скачивания.');reload();void qc.invalidateQueries({queryKey:['sources',notebook]});}});
 const create=useMutation({mutationFn:()=>api.post('/api/library/folders',{name:folderName,parentId:folder}),onSuccess:()=>{setFolderName('');setCreating(false);reload();}});
 const upload=useMutation({mutationFn:(file:File)=>{const form=new FormData();form.append('file',file);return request('/api/library/materials/upload?'+new URLSearchParams({folder:folder??''}),{method:'POST',body:form});},onSuccess:()=>{setNotice('Оригинал сохранён в библиотеке.');reload();}});
 const move=useMutation({mutationFn:({id,target}:{id:string;target:string|null})=>request('/api/library/materials/'+encodeURIComponent(id)+'/folder',{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({folderId:target})}),onSuccess:reload});
 const navigate=(folders:Folder[])=>{setTrail(folders);setSearch('');setQuery('');setOpen(null);};
 const folderPath=(f:Folder):string=>{const names=[f.name];let p=f.parentId;const seen=new Set([f.id]);while(p&&!seen.has(p)){seen.add(p);const parent=entries.data?.allFolders.find(x=>x.id===p);if(!parent)break;names.unshift(parent.name);p=parent.parentId;}return names.join(' / ');};
 const error=entries.error??candidates.error??save.error??attach.error??create.error??upload.error??move.error??detail.error;
 return <main className="mx-auto w-full max-w-4xl px-5 py-8">
  <Link to="/" className="btn btn-secondary mb-5">Работа в NotebookLM</Link>
  <h1 className="mb-2 text-2xl font-semibold">Документы и источники</h1>
  <p className="mb-5 text-sm text-muted">Одна библиотека оригиналов, материалов и доказательств. Одинаковые файлы сохраняются один раз.</p>
  <nav aria-label="Путь папки" className="mb-3 flex flex-wrap items-center gap-2 text-sm"><button className="underline" onClick={()=>navigate([])}>Все материалы</button>{trail.map((f,i)=><span key={f.id}> / <button className="underline" onClick={()=>navigate(trail.slice(0,i+1))}>{f.name}</button></span>)}</nav>
  <form className="mb-3 flex gap-2" onSubmit={e=>{e.preventDefault();setSearch(query.trim());}}><input className="input min-w-0 flex-1" aria-label="Поиск по библиотеке" placeholder="Поиск материалов…" value={query} onChange={e=>setQuery(e.target.value)}/><button type="submit" className="btn btn-primary">Найти</button></form>
  <div className="mb-4 flex flex-wrap gap-2"><button className="btn btn-secondary" onClick={()=>setCreating(!creating)}>Новая папка</button><label className="btn btn-secondary cursor-pointer">{upload.isPending?'Загрузка…':'Загрузить файл'}<input type="file" className="sr-only" accept=".pdf,.docx,.txt,.text,.md,.markdown,.csv,.json" disabled={upload.isPending} onChange={e=>{const f=e.target.files?.[0];if(f)upload.mutate(f);e.target.value='';}}/></label></div>
  {creating&&<form className="mb-4 flex gap-2" onSubmit={e=>{e.preventDefault();if(folderName.trim())create.mutate();}}><input className="input flex-1" aria-label="Название папки" value={folderName} onChange={e=>setFolderName(e.target.value)}/><button className="btn btn-primary" disabled={create.isPending}>Создать</button></form>}
  <label className="mb-4 block text-sm">Добавлять в блокнот<select className="input mt-1 w-full" value={notebook} onChange={e=>setNotebook(e.target.value)}><option value="">Выбрать блокнот</option>{books.data?.notebooks.map(b=><option key={b.id} value={b.id}>{b.title}</option>)}</select></label>
  {notice&&<p role="status" className="mb-2 text-sm">{notice}</p>}{error&&<p role="alert" className="mb-3 text-sm text-red-600">{error.message}</p>}
  {entries.isLoading&&<p className="text-sm text-muted">Загрузка…</p>}
  {!search&&<section aria-label="Папки" className="space-y-2 mb-4">{entries.data?.folders.map(f=><button key={f.id} className="card-pop w-full p-3 text-left" onClick={()=>navigate([...trail,f])}>📁 {f.name}<span className="block text-xs text-muted">{f.materialCount??0} материалов · {f.folderCount??0} папок</span></button>)}</section>}
  {entries.data?.materials.length===0&&!entries.data?.folders.length&&<p className="mb-4 text-sm text-muted">{search?'Материалы не найдены.':'Здесь пока нет сохранённых материалов.'}</p>}
  <section className="space-y-2" aria-label="Сохранённые материалы">{entries.data?.materials.map(s=><article key={s.id} className="card-pop p-4">
    <button className="block text-left font-medium" onClick={()=>setOpen(open===s.id?null:s.id)} aria-expanded={open===s.id}>{s.title}</button>
    <p className="my-1 text-xs text-muted">{new Date(s.capturedAt).toLocaleDateString('ru-RU')} · {s.isDocument?'Документ':''}{s.isDocument&&s.isSource?' · ':''}{s.isSource?'Источник':''}</p>
    <div className="flex flex-wrap gap-2 items-center">{s.originalSize&&<a href={originalUrl(s.id)} className="btn btn-secondary">Скачать оригинал</a>}{s.url&&<a href={s.url} target="_blank" rel="noreferrer" className="text-xs underline">Первоисточник</a>}<button className="btn btn-secondary" disabled={!notebook||attach.isPending} onClick={()=>attach.mutate(s.id)}>В блокнот</button></div>
    {open===s.id&&<div className="mt-3 space-y-3 text-sm"><label>Папка<select aria-label="Переместить материал" className="input mt-1 w-full" value={s.folderId??''} onChange={e=>move.mutate({id:s.id,target:e.target.value||null})}><option value="">Все материалы</option>{entries.data?.allFolders.map(f=><option key={f.id} value={f.id}>{folderPath(f)}</option>)}</select></label><p className="text-muted">{s.originalSize?'Оригинал сохранён; ниже извлечённый текст.':'Для старого материала доступен извлечённый текст; оригинал не сохранён.'}</p>{detail.data?.chunks.map(c=><p key={c.ordinal} className="whitespace-pre-wrap">{c.content}</p>)}</div>}
  </article>)}</section>
  <details className="mt-8"><summary className="cursor-pointer font-medium">Выбрать из уже загруженных материалов ({candidates.data?.sources.length??0})</summary><div className="mt-3 space-y-2">{candidates.data?.sources.map(c=><article key={c.id} className="card-pop flex items-center justify-between gap-3 p-3"><div><p className="text-sm font-medium">{c.title}</p><p className="text-xs text-muted">{c.notebook_title}</p></div><button className="btn btn-secondary" disabled={save.isPending} onClick={()=>save.mutate(c)}>Сохранить</button></article>)}</div></details>
 </main>;
}
