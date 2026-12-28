import {ensureLibraryFolder,materialByAsset,setLibraryMaterial,linkOriginalToNotebook} from './materials.js';
import {createHash} from 'node:crypto';
import {nanoid} from 'nanoid';
import {getRawSqlite} from '../../db/index.js';
import {buildFtsQuery} from '../../vectordb/client.js';
import {retrievalCache} from '../../vectordb/cache.js';
import {researchUrl} from './quality.js';
import type {CitationChunk} from '@notebook/shared';

type Entry={id:string;title:string;url:string|null;kind:'url'|'file'|'youtube';captured_at:string;admitted_at:string;reusable_web:number};
type Chunk={ordinal:number;content:string};
const MAX_AGE_DAYS=7;
const now=()=>new Date().toISOString();
const usableUrl=(url:string|null)=>url?researchUrl(url):null;
function publicWebUrl(url:string|null):boolean{
  if(!url)return false;
  const u=new URL(url), host=u.hostname.toLowerCase();
  if(!host.includes('.')||host.endsWith('.local')||host.endsWith('.internal')||host.endsWith('.localhost')||/^([0-9]+\.){3}[0-9]+$/.test(host))return false;
  return ![...u.searchParams.keys()].some(k=>/token|secret|signature|password|api[_-]?key|authorization/i.test(k));
}

// Only a manually selected source or a source actually cited in a checked
// research report is eligible. No import of search hits, logs, partial
// transcripts or unused candidate material into the common catalog.
export function admitLibrarySource(notebookId:string,sourceId:string,reason:'manual'|'checked_research',artifactId=''):Entry|null{
  const db=getRawSqlite();
  return db.transaction(()=>{
    const source=db.prepare("SELECT * FROM sources WHERE id=? AND notebook_id=? AND status='ready'").get(sourceId,notebookId) as {id:string;title:string;url:string|null;kind:Entry['kind'];created_at:string;library_id:string|null}|undefined;
    if(!source)return null;
    const chunks=db.prepare('SELECT ordinal,content FROM chunks WHERE source_id=? ORDER BY ordinal,id').all(sourceId) as Chunk[];
    if(!chunks.length || chunks.every(c=>!c.content.trim()))return null;
    const url=usableUrl(source.url);
    // Canonical snapshot identity: exact ordered text, URL and source kind;
    // a changed article at the same URL is a new revision, not an overwrite.
    const original=db.prepare('SELECT asset_hash FROM notebook_originals WHERE source_id=?').get(sourceId) as {asset_hash:string}|undefined;
    const byAsset=original?materialByAsset(original.asset_hash) as Entry|undefined:undefined;
    const key=byAsset?.id??createHash('sha256').update(JSON.stringify([source.kind,url,chunks.map(c=>c.content)])).digest('hex');
    const prior=db.prepare('SELECT * FROM library_sources WHERE id=?').get(key) as Entry|undefined;
    const reusable=reason==='checked_research'&&source.kind==='url'&&publicWebUrl(url)?1:0;
    if(!prior){
      const res=db.prepare('INSERT INTO library_sources VALUES (?,?,?,?,?,?,?)').run(key,source.title,url,source.kind,source.created_at,now(),reusable);
      const put=db.prepare('INSERT INTO library_source_chunks VALUES (?,?,?)');
      chunks.forEach((c,i)=>put.run(key,i,c.content));
      db.prepare('INSERT INTO library_sources_fts(rowid,title,content) VALUES (?,?,?)').run(res.lastInsertRowid,source.title,chunks.map(c=>c.content).join('\n\n'));
    }else {
      db.prepare('UPDATE library_sources SET reusable_web=max(reusable_web,?), captured_at=max(captured_at,?),url=COALESCE(url,?) WHERE id=?').run(reusable,source.created_at,url,key);
    }
    db.prepare('UPDATE sources SET library_id=? WHERE id=?').run(key,source.id);
    const notebook=db.prepare('SELECT title FROM notebooks WHERE id=?').get(notebookId) as {title:string}|undefined;
    const folder=ensureLibraryFolder(notebook?.title??'Материалы');
    setLibraryMaterial(key,folder,sourceId,true,source.kind==='file');
    const artifact=artifactId?db.prepare('SELECT title FROM artifacts WHERE id=? AND notebook_id=?').get(artifactId,notebookId) as {title:string}|undefined:undefined;
    db.prepare('INSERT OR IGNORE INTO library_source_uses VALUES (?,?,?,?,?,?,?,?)').run(key,notebookId,sourceId,artifactId,reason,now(),notebook?.title??'',artifact?.title??null);
    return db.prepare('SELECT * FROM library_sources WHERE id=?').get(key) as Entry;
  })();
}

export function checkedCitedSources(notebookId:string,artifactId:string,body:string,citations:CitationChunk[]):number{
  const cited=new Set([...body.matchAll(/\[(\d+)\]/g)].map(m=>Number(m[1])-1));
  const db=getRawSqlite();
  const ids=new Set<string>();
  for(const i of cited){
    const c=citations[i];if(!c||!c.text.trim()||c.sourceKind!=='url')continue;
    const exact=db.prepare("SELECT 1 FROM chunks WHERE notebook_id=? AND source_id=? AND instr(content,?)>0 LIMIT 1").get(notebookId,c.sourceId,c.text.trim());
    if(exact)ids.add(c.sourceId);
  }
  let count=0;
  for(const id of ids)if(admitLibrarySource(notebookId,id,'checked_research',artifactId))count++;
  return count;
}
export function listLibrarySources(query='',limit=50):Entry[]{
  const db=getRawSqlite(), terms=buildFtsQuery(query), cap=Math.max(1,Math.min(100,limit));
  if(!terms)return db.prepare('SELECT * FROM library_sources ORDER BY admitted_at DESC,id LIMIT ?').all(cap) as Entry[];
  return db.prepare('SELECT s.* FROM library_sources_fts JOIN library_sources s ON s.rowid=library_sources_fts.rowid WHERE library_sources_fts MATCH ? ORDER BY bm25(library_sources_fts,4.0,1.0),s.admitted_at DESC LIMIT ?').all(terms,cap) as Entry[];
}
export function getLibrarySource(id:string,limit=50){
  const db=getRawSqlite(), source=db.prepare('SELECT * FROM library_sources WHERE id=?').get(id) as Entry|undefined;
  if(!source)return null;
  const chunks=db.prepare('SELECT ordinal,content FROM library_source_chunks WHERE library_id=? ORDER BY ordinal LIMIT ?').all(id,Math.max(1,Math.min(200,limit))) as Chunk[];
  const uses=db.prepare('SELECT notebook_id,source_id,artifact_id,reason,created_at,notebook_title,artifact_title FROM library_source_uses WHERE library_id=? ORDER BY created_at DESC LIMIT 100').all(id);
  return {...source,chunks,uses};
}
const freshCutoff=()=>new Date(Date.now()-MAX_AGE_DAYS*86400000).toISOString();
export function libraryCandidates(query:string,limit=3):Entry[]{
  const db=getRawSqlite(), terms=buildFtsQuery(query);
  if(!terms)return [];
  // Only public web sources from a previously checked research are reused
  // automatically. Manually saved files must be attached explicitly.
  return db.prepare(`SELECT s.* FROM library_sources_fts JOIN library_sources s ON s.rowid=library_sources_fts.rowid
    WHERE library_sources_fts MATCH ? AND s.reusable_web=1 AND s.url IS NOT NULL AND julianday(s.captured_at)>=julianday(?)
    ORDER BY bm25(library_sources_fts,4.0,1.0),s.captured_at DESC LIMIT ?`).all(terms,freshCutoff(),Math.max(1,Math.min(5,limit))) as Entry[];
}
export function freshLibrarySource(url:string):Entry|undefined{
  return getRawSqlite().prepare(`SELECT * FROM library_sources WHERE url=? AND reusable_web=1 AND julianday(captured_at)>=julianday(?) ORDER BY captured_at DESC LIMIT 1`).get(url,freshCutoff()) as Entry|undefined;
}
export function reuseLibrarySource(notebookId:string,libraryId:string,sourceId=nanoid(12)){
  const db=getRawSqlite();
  const result=db.transaction(()=>{
    if(!db.prepare('SELECT id FROM notebooks WHERE id=?').get(notebookId))return null;
    const source=db.prepare('SELECT * FROM library_sources WHERE id=?').get(libraryId) as Entry|undefined;
    if(!source)return null;
    const existing=db.prepare("SELECT id,title,url FROM sources WHERE notebook_id=? AND library_id=? AND status='ready'").get(notebookId,libraryId) as {id:string;title:string;url:string|null}|undefined;
    if(existing)return existing;
    const chunks=db.prepare('SELECT ordinal,content FROM library_source_chunks WHERE library_id=? ORDER BY ordinal').all(libraryId) as Chunk[];
    if(!chunks.length)return null;
    db.prepare("INSERT INTO sources(id,notebook_id,kind,title,url,status,created_at,library_id) VALUES (?,?,?,?,?,'ready',?,?)").run(sourceId,notebookId,source.kind,source.title,source.url,source.captured_at,libraryId);
    // Derived lexical rows are scoped to this notebook; no fetch, parsing,
    // re-embedding or model call. The immutable snapshot stays in one place.
    linkOriginalToNotebook(libraryId,sourceId);
    db.prepare('UPDATE library_material_meta SET is_source=1 WHERE library_id=?').run(libraryId);
    const nb=db.prepare('SELECT title FROM notebooks WHERE id=?').get(notebookId) as {title:string}|undefined;
    db.prepare('INSERT OR IGNORE INTO library_source_uses VALUES (?,?,?,?,?,?,?,?)').run(libraryId,notebookId,sourceId,'','attached',now(),nb?.title??'',null);
    const meta=db.prepare('INSERT INTO chunks(vec_rowid,notebook_id,source_id,kind,title,url,content,ordinal) VALUES (-1,?,?,?,?,?,?,?)');
    const fts=db.prepare('INSERT INTO chunks_fts(rowid,title,content) VALUES (?,?,?)');
    for(const c of chunks){const row=meta.run(notebookId,sourceId,source.kind,source.title,source.url,c.content,c.ordinal);fts.run(row.lastInsertRowid,source.title,c.content);}
    return {id:sourceId,title:source.title,url:source.url};
  })();
  if(result)retrievalCache.invalidateNotebook(notebookId);
  return result;
}

/** One best actual passage per matching library snapshot, no LLM/reranker. */
export function searchLibraryEvidence(query:string,topK=5,scope='all'){
  const words=(query.toLocaleLowerCase('ru').match(/[\p{L}\p{N}]+/gu)??[]).filter(w=>w.length>2);
  return listLibrarySources(query,100).flatMap(s=>{
    const flags=getRawSqlite().prepare('SELECT is_source,is_document FROM library_material_meta WHERE library_id=?').get(s.id) as {is_source:number;is_document:number}|undefined;
    if(scope==='source'&&!flags?.is_source||scope==='document'&&!flags?.is_document)return [];
    const kind=scope==='document'||scope==='all'&&flags?.is_document&&!flags?.is_source?'document':'source';
    const chunks=getRawSqlite().prepare('SELECT ordinal,content FROM library_source_chunks WHERE library_id=? ORDER BY ordinal').all(s.id) as Chunk[];
    let best:Chunk|undefined, score=-1;
    for(const c of chunks){
      const lower=c.content.toLocaleLowerCase('ru');
      const n=words.filter(w=>lower.includes(w)).length;
      if(n>score){best=c;score=n;}
    }
    if(!best)return [];
    const lower=best.content.toLocaleLowerCase('ru');
    const at=words.map(w=>lower.indexOf(w)).find(x=>x>=0)??0;
    const start=Math.max(0,at-250);
    return [{kind,id:s.id,title:s.title,url:s.url,location:'Фрагмент '+(best.ordinal+1),text:best.content.slice(start,start+700),capturedAt:s.captured_at}];
  }).slice(0,Math.min(10,topK));
}

const CHECKED_REPORT = "json_valid(a.meta) AND json_extract(a.meta,'$.qualityStatus')='checked'";
/** Search completed, checked reports in place. No additional copy or model call. */
export function searchLibraryReports(query:string,topK=5){
  const words=[...new Set((query.toLocaleLowerCase('ru').match(/[\p{L}\p{N}]+/gu)??[]).filter(w=>w.length>2).map(w=>w.slice(0,5)))].slice(0,20);
  if(!words.length)return [];
  const rows=getRawSqlite().prepare(`SELECT a.id,a.notebook_id,a.title,a.content_md,a.created_at FROM library_research_reports a WHERE ${CHECKED_REPORT}`).all() as {id:string;notebook_id:string;title:string;content_md:string;created_at:string}[];
  return rows.flatMap(r=>{
    const title=r.title.toLocaleLowerCase('ru'),text=r.content_md.toLocaleLowerCase('ru');
    const hits=words.filter(w=>title.includes(w)||text.includes(w));
    if(!hits.length)return [];
    const at=hits.map(w=>text.indexOf(w)).find(x=>x>=0)??0;
    const start=Math.max(0,at-200);
    const score=hits.length*5+hits.filter(w=>title.includes(w)).length*4;
    return [{kind:'research',id:r.id,title:r.title,notebookId:r.notebook_id,notebookPath:'/research/notebooks/'+r.notebook_id,
      qualityStatus:'checked',capturedAt:r.created_at,text:r.content_md.slice(start,start+700),score}];
  }).sort((a,b)=>b.score-a.score).slice(0,Math.max(1,Math.min(10,topK))).map(({score,...r})=>r);
}
export function readLibraryReport(id:string,offset:number,limit:number){
  const row=getRawSqlite().prepare(`SELECT a.id,a.title,a.notebook_id,length(a.content_md) AS len,substr(a.content_md,?,?) AS text FROM library_research_reports a WHERE a.id=? AND ${CHECKED_REPORT}`).get(offset+1,limit,id) as {id:string;title:string;notebook_id:string;len:number;text:string}|undefined;
  return row?{kind:'research',id:row.id,title:row.title,notebookId:row.notebook_id,notebookPath:'/research/notebooks/'+row.notebook_id,qualityStatus:'checked',text:row.text,nextOffset:offset+limit<row.len?offset+limit:null}:null;
}
