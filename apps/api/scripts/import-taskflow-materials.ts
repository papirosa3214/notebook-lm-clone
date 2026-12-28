/** One-time idempotent migration of genuine standalone TaskFlow documents.
 * Reads the old database in query-only mode; the canonical library owns new
 * original bytes. Leaves legacy metadata/records intact for old clients until
 * their replacement is verified. Neither AgentMemory nor a model is invoked. */
import Database from 'better-sqlite3';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {ensureLibraryFolder,getOriginal,saveMaterial} from '../src/lib/research/materials.js';
import {getRawSqlite} from '../src/db/index.js';
const old=new Database(join(homedir(),'.local/share/taskflow/data/taskflow.db'),{readonly:true,fileMustExist:true});old.pragma('query_only=ON');
const rows=old.prepare(`SELECT x.id,x.name,x.content,x.original,x.created_at,d.name AS folder FROM agentmemory_kb_documents x
 JOIN agentmemory_kb_datasets d ON d.id=x.dataset_id WHERE NOT(d.name='Артефакты чата' AND x.name LIKE 'chat-artifact-%')
 AND NOT EXISTS(SELECT 1 FROM user_notes n WHERE x.name='taskflow-'||n.id||'.md')`).all() as {id:string;name:string;content:string;original:Buffer;created_at:string;folder:string}[];
const orphan=rows.filter(r=>/^taskflow-[0-9a-f]{8}-[0-9a-f-]{27}\.md$/i.test(r.name));
const valid=rows.filter(r=>!orphan.includes(r));
console.log(JSON.stringify({genuine:valid.length,orphanNoteProjections:orphan.length,apply:process.argv.includes('--apply')}));
if(process.argv.includes('--apply'))for(const r of valid){
 if(!r.original.length){const receipt=getRawSqlite().prepare('SELECT library_id,original_hash FROM library_legacy_documents WHERE legacy_id=?').get(r.id) as {library_id:string;original_hash:string}|undefined;if(!receipt||getOriginal(receipt.library_id)?.hash!==receipt.original_hash)throw new Error('legacy original absent without valid canonical receipt');console.log(JSON.stringify({legacyId:r.id,libraryId:receipt.library_id,reused:true,verified:true}));continue;}
 const sha=createHash('sha256').update(r.original).digest('hex');
 const folderId=ensureLibraryFolder(r.folder);
 const mime=r.name.toLowerCase().endsWith('.pdf')?'application/pdf':r.name.toLowerCase().endsWith('.docx')?'application/vnd.openxmlformats-officedocument.wordprocessingml.document':'application/octet-stream';
 const result=saveMaterial({title:r.name,bytes:r.original,text:r.content,mime,folderId,capturedAt:r.created_at,legacyId:r.id});
 const original=getOriginal(result.id);if(!original||original.hash!==sha||!original.bytes.equals(r.original))throw new Error('original verification failed');
 const chunks=getRawSqlite().prepare('SELECT content FROM library_source_chunks WHERE library_id=? ORDER BY ordinal').all(result.id) as {content:string}[];
 if(!result.reused&&chunks.map(x=>x.content).join('')!==r.content)throw new Error('extracted text verification failed');
 console.log(JSON.stringify({legacyId:r.id,libraryId:result.id,sha256:sha,bytes:r.original.length,reused:result.reused,verified:true}));
}
old.close();
