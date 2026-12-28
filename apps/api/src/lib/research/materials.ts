import {createHash} from 'node:crypto';
import {nanoid} from 'nanoid';
import {getRawSqlite} from '../../db/index.js';
import {buildFtsQuery} from '../../vectordb/client.js';
const now=()=>new Date().toISOString();
const hash=(buffer:Uint8Array)=>createHash('sha256').update(buffer).digest('hex');
export const cleanName=(value:string)=>value.split(/[\\/]/).pop()!.replace(/[\x00-\x1f\x7f]/g,'').trim().slice(0,240)||'Материал';
export function ensureLibraryFolder(name:string,parentId:string|null=null):string{
  const db=getRawSqlite(), title=cleanName(name).slice(0,100);
  if(parentId&&!db.prepare('SELECT 1 FROM library_folders WHERE id=?').get(parentId))throw new Error('folder not found');
  const old=db.prepare('SELECT id FROM library_folders WHERE parent_id IS ? AND name=? COLLATE NOCASE').get(parentId,title) as {id:string}|undefined;
  if(old)return old.id;
  const id=nanoid(12);db.prepare('INSERT INTO library_folders VALUES (?,?,?,?)').run(id,parentId,title,now());return id;
}
function storeAsset(bytes:Buffer){
  if(!bytes.length||bytes.length>50*1024*1024)throw new Error('original exceeds limit or empty');
  const id=hash(bytes);getRawSqlite().prepare('INSERT OR IGNORE INTO material_assets VALUES (?,?,?)').run(id,bytes,bytes.length);return id;
}
export function retainSourceOriginal(sourceId:string,bytes:Buffer,filename:string,mime:string){
  const db=getRawSqlite();return db.transaction(()=>{
    const existing=db.prepare('SELECT asset_hash FROM notebook_originals WHERE source_id=?').get(sourceId) as {asset_hash:string}|undefined;
    if(existing){if(existing.asset_hash!==hash(bytes))throw new Error('original already retained');return existing.asset_hash;}
    const asset=storeAsset(bytes);db.prepare('INSERT INTO notebook_originals VALUES (?,?,?,?)').run(sourceId,asset,cleanName(filename),mime.slice(0,120));return asset;
  })();
}
export function materialByAsset(id:string){return getRawSqlite().prepare('SELECT s.* FROM library_material_meta m JOIN library_sources s ON s.id=m.library_id WHERE m.asset_hash=? ORDER BY s.admitted_at LIMIT 1').get(id);}
export function setLibraryMaterial(libraryId:string,folderId:string|null,sourceId:string,source:boolean,document:boolean){
  const db=getRawSqlite(), original=db.prepare('SELECT asset_hash,filename,mime FROM notebook_originals WHERE source_id=?').get(sourceId) as {asset_hash:string;filename:string;mime:string}|undefined;
  db.prepare(`INSERT INTO library_material_meta(library_id,folder_id,asset_hash,filename,mime,is_source,is_document) VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(library_id) DO UPDATE SET folder_id=COALESCE(library_material_meta.folder_id,excluded.folder_id),asset_hash=COALESCE(library_material_meta.asset_hash,excluded.asset_hash),filename=COALESCE(library_material_meta.filename,excluded.filename),mime=COALESCE(library_material_meta.mime,excluded.mime),is_source=max(library_material_meta.is_source,excluded.is_source),is_document=max(library_material_meta.is_document,excluded.is_document)`).run(libraryId,folderId,original?.asset_hash??null,original?.filename??null,original?.mime??null,source?1:0,document?1:0);
}
export function linkOriginalToNotebook(libraryId:string,sourceId:string){
  getRawSqlite().prepare('INSERT OR IGNORE INTO notebook_originals SELECT ?,asset_hash,filename,mime FROM library_material_meta WHERE library_id=? AND asset_hash IS NOT NULL').run(sourceId,libraryId);
}
/** Explicit upload or migration, no AgentMemory or model call. */
export function saveMaterial(params:{title:string;bytes:Buffer;mime:string;text:string;folderId?:string|null;capturedAt?:string;legacyId?:string}){
  const db=getRawSqlite();if(!params.text.trim())throw new Error('no extracted text');
  return db.transaction(()=>{
    const asset=storeAsset(params.bytes), existing=materialByAsset(asset) as {id:string}|undefined,id=existing?.id??asset;
    if(params.legacyId){const receipt=db.prepare('SELECT * FROM library_legacy_documents WHERE legacy_id=?').get(params.legacyId) as {original_hash:string;library_id:string}|undefined;if(receipt){if(receipt.original_hash!==asset)throw new Error('legacy id already imported with different bytes');return {id:receipt.library_id,assetHash:asset,reused:true};}}
    if(!existing){
      const title=cleanName(params.title),captured=params.capturedAt??now();
      const row=db.prepare('INSERT INTO library_sources VALUES (?,?,NULL,?,?,?,0)').run(id,title,'file',captured,now());
      const put=db.prepare('INSERT INTO library_source_chunks VALUES (?,?,?)');let i=0;
      for(let pos=0;pos<params.text.length;pos+=2400)put.run(id,i++,params.text.slice(pos,pos+2400));
      db.prepare('INSERT INTO library_sources_fts(rowid,title,content) VALUES (?,?,?)').run(row.lastInsertRowid,title,params.text);
      db.prepare('INSERT INTO library_material_meta VALUES (?,?,?,?,?,0,1)').run(id,params.folderId??null,asset,title,params.mime.slice(0,120));
    }else db.prepare('UPDATE library_material_meta SET is_document=1,folder_id=COALESCE(folder_id,?) WHERE library_id=?').run(params.folderId??null,id);
    if(params.legacyId)db.prepare('INSERT INTO library_legacy_documents VALUES (?,?,?,?)').run(params.legacyId,id,asset,now());
    return {id,assetHash:asset,reused:!!existing};
  })();
}
export function getOriginal(id:string){const db=getRawSqlite(),resolved=(db.prepare('SELECT library_id FROM library_legacy_documents WHERE legacy_id=?').get(id) as {library_id:string}|undefined)?.library_id??id;return db.prepare(`SELECT a.bytes,a.hash,a.size,m.filename,m.mime FROM library_material_meta m JOIN material_assets a ON a.hash=m.asset_hash WHERE m.library_id=?`).get(resolved) as {bytes:Buffer;hash:string;size:number;filename:string;mime:string}|undefined;}
export function listMaterials(folderId:string|null,query=''){
  const db=getRawSqlite(), q=buildFtsQuery(query.trim());
  const folders=db.prepare('SELECT f.id,f.name,f.parent_id AS parentId,(SELECT count(*) FROM library_material_meta m WHERE m.folder_id=f.id) AS materialCount,(SELECT count(*) FROM library_folders c WHERE c.parent_id=f.id) AS folderCount FROM library_folders f WHERE f.parent_id IS ? ORDER BY f.name COLLATE NOCASE').all(folderId);
  const where=q?'s.rowid IN (SELECT rowid FROM library_sources_fts WHERE library_sources_fts MATCH ?)':'m.folder_id IS ?';
  const rows=db.prepare(`SELECT s.id,s.title,s.kind,s.url,s.captured_at AS capturedAt,m.folder_id AS folderId,m.is_source AS isSource,m.is_document AS isDocument,a.size AS originalSize,m.filename,m.mime
    FROM library_sources s JOIN library_material_meta m ON m.library_id=s.id LEFT JOIN material_assets a ON a.hash=m.asset_hash WHERE ${where} ORDER BY s.admitted_at DESC,s.id LIMIT 200`).all(q||folderId);
  const allFolders=db.prepare('SELECT id,name,parent_id AS parentId FROM library_folders ORDER BY name COLLATE NOCASE LIMIT 500').all();
  return {folders,allFolders,materials:rows};
}
export function moveMaterial(id:string,folderId:string|null){const db=getRawSqlite();if(folderId&&!db.prepare('SELECT 1 FROM library_folders WHERE id=?').get(folderId))return false;return db.prepare('UPDATE library_material_meta SET folder_id=? WHERE library_id=?').run(folderId,id).changes===1;}
export function listResearchReports(){return getRawSqlite().prepare(`SELECT id,notebook_id AS notebookId,title,created_at AS createdAt,json_extract(meta,'$.reportFormat') AS format,json_extract(meta,'$.sourceCount') AS sourceCount FROM library_research_reports ORDER BY created_at DESC LIMIT 200`).all();}
export function publishCheckedReport(id:string){return getRawSqlite().prepare(`INSERT OR IGNORE INTO library_research_reports(id,notebook_id,title,content_md,created_at,meta)
 SELECT id,notebook_id,title,content_md,created_at,meta FROM artifacts WHERE id=? AND kind='report' AND json_valid(meta) AND json_extract(meta,'$.template')='deep_research' AND json_extract(meta,'$.status')='ready' AND json_extract(meta,'$.qualityStatus')='checked'`).run(id).changes;}

export function readMaterialText(id:string,offset:number,limit:number){
  const db=getRawSqlite(),resolved=(db.prepare('SELECT library_id FROM library_legacy_documents WHERE legacy_id=?').get(id) as {library_id:string}|undefined)?.library_id??id;
  const row=db.prepare('SELECT s.id,s.title,s.url,m.is_source,m.is_document,m.asset_hash FROM library_sources s JOIN library_material_meta m ON m.library_id=s.id WHERE s.id=?').get(resolved) as {id:string;title:string;url:string|null;is_source:number;is_document:number;asset_hash:string|null}|undefined;
  if(!row)return null;
  const text=(db.prepare('SELECT content FROM library_source_chunks WHERE library_id=? ORDER BY ordinal').all(resolved) as {content:string}[]).map(c=>c.content).join(row.id===row.asset_hash?'':'\n');
  return {kind:'document',id:row.id,title:row.title,url:row.url,text:text.slice(offset,offset+limit),nextOffset:offset+limit<text.length?offset+limit:null};
}

export function listReportMaterials(id:string){return getRawSqlite().prepare(`SELECT DISTINCT s.id,s.title,s.url,a.size AS originalSize
 FROM library_source_uses u JOIN library_sources s ON s.id=u.library_id JOIN library_material_meta m ON m.library_id=s.id
 LEFT JOIN material_assets a ON a.hash=m.asset_hash WHERE u.artifact_id=? AND u.reason='checked_research' ORDER BY s.title`).all(id);}
