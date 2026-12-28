import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {retainSourceOriginal,saveMaterial,ensureLibraryFolder,getOriginal,listMaterials,publishCheckedReport} from '../lib/research/materials.js';
import {withApiTestEnv} from './helpers.js';
import {addSourceText,retrieve} from '../vectordb/client.js';
import {admitLibrarySource,checkedCitedSources,freshLibrarySource,getLibrarySource,libraryCandidates,listLibrarySources,reuseLibrarySource} from '../lib/research/library.js';
import type Database from 'better-sqlite3';

const env=withApiTestEnv();
let db:Database.Database;
const ownerKey='b'.repeat(64),headers={authorization:'Bearer '+ownerKey};
const text='Методика тестирования протоколов: подтверждение независимого источника. '.repeat(24);
beforeAll(async()=>{await env.install();const file=join(env.tmpDir,'owner-library-token');writeFileSync(file,ownerKey,{mode:0o600});process.env.NOTEBOOK_MCP_OWNER_TOKEN_FILE=file;db=await env.getRawSqlite();db.prepare("INSERT INTO notebooks(id,title) VALUES (?,?)").run('a','Исследование A');db.prepare("INSERT INTO notebooks(id,title) VALUES (?,?)").run('b','Исследование B');});
afterAll(async()=>{delete process.env.NOTEBOOK_MCP_OWNER_TOKEN_FILE;await env.restore();});
async function source(id:string,nb='a',body=text,url='https://example.com/paper'){
 db.prepare("INSERT INTO sources(id,notebook_id,kind,title,url,status) VALUES (?,?,'url','Методика протоколов',?,'ready')").run(id,nb,url);
 await addSourceText({notebookId:nb,sourceId:id,kind:'url',title:'Методика протоколов',url,content:body},undefined,{lexicalOnly:true});
}
describe('one persistent source library',()=>{
 it('excludes unused material; manual selection deduplicates exact version across notebooks',async()=>{
  await source('s1');await source('s2','b');await source('unused','a','Другой материал. '.repeat(100),'https://example.com/unused');
  expect(listLibrarySources()).toHaveLength(0);
  expect(admitLibrarySource('b','s1','manual')).toBeNull();
  const a=admitLibrarySource('a','s1','manual')!;
  const b=admitLibrarySource('b','s2','manual')!;
  expect(a.id).toBe(b.id);
  expect(listLibrarySources('протоколов')).toHaveLength(1);
  expect(getLibrarySource(a.id)?.uses).toHaveLength(2);
  expect(libraryCandidates('протоколов')).toHaveLength(0);
 });
 it('admits only sources actually cited with exact stored text in checked research',()=>{
  const chunk=db.prepare("SELECT content FROM chunks WHERE source_id='s1' ORDER BY ordinal LIMIT 1").get() as {content:string};
  const cit={id:'c',sourceId:'s1',sourceTitle:'Методика',sourceKind:'url' as const,text:chunk.content,score:1};
  expect(checkedCitedSources('a','r','Без ссылок.',[cit])).toBe(0);
  expect(checkedCitedSources('a','r','Вывод [1].',[{...cit,text:'Несуществующая цитата'}])).toBe(0);
  expect(checkedCitedSources('a','r','Вывод [1].',[cit])).toBe(1);
  expect(libraryCandidates('протоколов')).toHaveLength(1);
  expect(freshLibrarySource('https://example.com/paper')).toBeTruthy();
 });
 it('keeps canonical source after notebook deletion and reuses exact chunks without network',async()=>{
  const snap=freshLibrarySource('https://example.com/paper')!;
  const original=getLibrarySource(snap.id)!.chunks;
  db.prepare('DELETE FROM notebooks WHERE id=?').run('a');
  db.prepare('DELETE FROM sources WHERE id=?').run('s2');
  const none=await retrieve('b','протоколов',5,undefined,false);
  expect(none).toHaveLength(0);
  const added=reuseLibrarySource('b',snap.id,'reused')!;
  expect(added.id).toBe('reused');
  expect(reuseLibrarySource('b',snap.id,'duplicate')?.id).toBe('reused');
  const rows=db.prepare("SELECT ordinal,content FROM chunks WHERE source_id='reused' ORDER BY ordinal").all();
  expect(rows).toEqual(original);
  expect((await retrieve('b','протоколов',5,['reused'],false)).length).toBeGreaterThan(0);
  expect(db.prepare('SELECT count(*) n FROM library_sources').get()).toEqual({n:1});
 });
 it('retains a changed version separately and avoids automatic stale reuse',async()=>{
  await source('new','b',text+'Новое содержание.');
  const latest=admitLibrarySource('b','new','manual')!;
  expect(listLibrarySources()).toHaveLength(2);
  expect(latest.reusable_web).toBe(0);
  db.prepare("UPDATE library_sources SET captured_at='2000-01-01T00:00:00.000Z' WHERE reusable_web=1").run();
  expect(freshLibrarySource('https://example.com/paper')).toBeUndefined();
 });
});

it('routes expose the saved snapshot and prevent accidental attachment into shared notebooks',async()=>{
 const app=await env.getApp();
 try{
  db.prepare("UPDATE notebooks SET share_token='shared-test' WHERE id='b'").run();
  const id=listLibrarySources()[0]!.id;
  expect((await app.inject({method:'GET',url:'/api/library/sources'})).statusCode).toBe(401);
  expect((await app.inject({headers,method:'GET',url:'/api/library/sources'})).json().sources.length).toBe(2);
  const search=(await app.inject({headers,method:'GET',url:'/api/library/search?q='+encodeURIComponent('протоколов')})).json().matches;
  expect(search.length).toBeGreaterThan(0);expect(search[0].text).toContain('протокол');
  expect((await app.inject({headers,method:'GET',url:'/api/library/sources/'+id})).json().chunks.length).toBeGreaterThan(0);
  expect((await app.inject({headers,method:'POST',url:'/api/notebooks/b/library/'+id,payload:{}})).statusCode).toBe(409);
  expect((await app.inject({headers,method:'POST',url:'/api/library/sources',payload:{notebookId:'missing',sourceId:'new'}})).statusCode).toBe(404);
 }finally{await app.close();}
});

it('original bytes deduplicate a document and source, survive notebook deletion, and folder moves do not duplicate data',async()=>{
 const content=Buffer.from('Original PDF-like fixture bytes'),title='Договор проверки';
 const folder=ensureLibraryFolder('Договоры');const inner=ensureLibraryFolder('2026',folder);
 expect(ensureLibraryFolder('2026',folder)).toBe(inner);
 const doc=saveMaterial({title,bytes:content,text:'Договор проверки. Исходный документ.',mime:'application/pdf',folderId:inner,legacyId:'legacy-fixture'});
 expect(saveMaterial({title,bytes:content,text:'Договор проверки.',mime:'application/pdf',folderId:folder,legacyId:'legacy-fixture'}).id).toBe(doc.id);
 await source('pdf-fixture','b',text,'https://example.com/doc.pdf');retainSourceOriginal('pdf-fixture',content,'contract.pdf','application/pdf');
 const sourceEntry=admitLibrarySource('b','pdf-fixture','manual')!;expect(sourceEntry.id).toBe(doc.id);
 expect(db.prepare('SELECT count(*) n FROM material_assets').get()).toEqual({n:1});
 expect(getOriginal(doc.id)?.bytes).toEqual(content);
 expect((listMaterials(inner).materials as any[]).find(x=>x.id===doc.id)).toMatchObject({isSource:1,isDocument:1});
 db.prepare('DELETE FROM sources WHERE id=?').run('pdf-fixture');expect(getOriginal(doc.id)?.bytes).toEqual(content);
 const app=await env.getApp();try{
  expect((await app.inject({method:'GET',url:'/api/library/materials/'+doc.id+'/original'})).statusCode).toBe(401);
  expect((await app.inject({headers,method:'PATCH',url:'/api/library/materials/'+doc.id+'/folder',payload:{folderId:folder}})).statusCode).toBe(200);
  const res=await app.inject({headers,method:'GET',url:'/api/library/materials/'+doc.id+'/original'});expect(res.statusCode).toBe(200);expect(res.rawPayload).toEqual(content);expect(res.headers['content-disposition']).toContain('attachment');
  const matches=(await app.inject({headers,method:'GET',url:'/api/library/search?scope=document&q='+encodeURIComponent('Договор')})).json().matches;expect(matches[0].id).toBe(doc.id);expect(matches[0].kind).toBe('document');
 }finally{await app.close();}
});
it('finished checked research survives deleting the workspace notebook',async()=>{
 db.prepare("INSERT INTO notebooks(id,title) VALUES ('report-nb','Research')").run();
 db.prepare("INSERT INTO artifacts(id,notebook_id,title,content_md,kind,meta) VALUES ('report-lib','report-nb','Отчёт','Проверенное исследование','report',?)").run(JSON.stringify({template:'deep_research',status:'ready',qualityStatus:'checked'}));
 expect(publishCheckedReport('report-lib')).toBe(1);
 db.prepare("DELETE FROM notebooks WHERE id='report-nb'").run();
 const app=await env.getApp();try{const result=await app.inject({headers,method:'GET',url:'/api/library/reports/report-lib'});expect(result.statusCode).toBe(200);expect(result.json().text).toBe('Проверенное исследование');}finally{await app.close();}
});
