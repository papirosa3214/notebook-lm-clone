import type {FastifyPluginAsync} from 'fastify';
import {z} from 'zod';
import {requireKnowledgeOwner} from '../lib/research/ownerAccess.js';
import {extractDocx,extractPdf,extractPlainText} from '../extractors/index.js';
import {ensureLibraryFolder,listMaterials,moveMaterial,saveMaterial,getOriginal,listResearchReports,readMaterialText,cleanName,listReportMaterials} from '../lib/research/materials.js';
import {getRawSqlite} from '../db/index.js';
import {admitLibrarySource,getLibrarySource,listLibrarySources,reuseLibrarySource,searchLibraryEvidence,searchLibraryReports,readLibraryReport} from '../lib/research/library.js';

export const sourceLibraryRoutes:FastifyPluginAsync=async app=>{
  app.addHook('preHandler',requireKnowledgeOwner);
  app.get<{Querystring:{q?:string;limit?:string}}>('/api/library/sources',async req=>({sources:listLibrarySources(req.query.q?.slice(0,200)??'',Number(req.query.limit)||50)}));
  app.get<{Querystring:{q?:string;topK?:string;scope?:string}}>('/api/library/search',async(req,reply)=>{
    const q=req.query.q?.trim().slice(0,1200);
    if(!q)return reply.code(400).send({error:'query required'});
    const topK=Math.max(1,Math.min(10,Number(req.query.topK)||5)),scope=req.query.scope??'source';
    const groups=[scope==='research'?[]:searchLibraryEvidence(q,topK,scope),scope==='source'||scope==='document'?[]:searchLibraryReports(q,topK)];
    const matches=[];for(let i=0;i<topK&&matches.length<topK;i++)for(const g of groups)if(g[i]&&matches.length<topK)matches.push(g[i]);
    return {matches};
  });
  app.get<{Params:{id:string};Querystring:{offset?:string;limit?:string}}>('/api/library/reports/:id',async(req,reply)=>{
    const offset=Math.max(0,Math.min(10000000,Math.floor(Number(req.query.offset)||0))),limit=Math.max(1,Math.min(2400,Math.floor(Number(req.query.limit)||1200)));
    return readLibraryReport(req.params.id,offset,limit)??reply.code(404).send({error:'checked report not found'});
  });
  app.get<{Querystring:{folder?:string;q?:string}}>('/api/library/materials',async req=>listMaterials(req.query.folder||null,req.query.q?.slice(0,200)??''));
  app.get('/api/library/reports',async()=>({reports:listResearchReports()}));
  app.get<{Params:{id:string}}>('/api/library/reports/:id/sources',async req=>({materials:listReportMaterials(req.params.id)}));
  app.post('/api/library/folders',async(req,reply)=>{
    const parsed=z.object({name:z.string().trim().min(1).max(100),parentId:z.string().nullable().optional()}).safeParse(req.body);
    if(!parsed.success)return reply.code(400).send({error:'invalid folder'});
    try{return reply.code(201).send({id:ensureLibraryFolder(parsed.data.name,parsed.data.parentId??null)});}catch{return reply.code(404).send({error:'parent folder not found'});}
  });
  app.patch<{Params:{id:string}}>('/api/library/materials/:id/folder',async(req,reply)=>{
    const input=z.object({folderId:z.string().nullable()}).safeParse(req.body);if(!input.success)return reply.code(400).send({error:'invalid folder'});
    return moveMaterial(req.params.id,input.data.folderId)?{ok:true}:reply.code(404).send({error:'material or folder not found'});
  });
  app.post<{Querystring:{folder?:string}}>('/api/library/materials/upload',async(req,reply)=>{
    const f=await req.file();if(!f)return reply.code(400).send({error:'file required'});
    const filename=cleanName(f.filename),bytes=await f.toBuffer();if(bytes.length>50*1024*1024)return reply.code(413).send({error:'file exceeds limit'});
    let text:string;const ext=filename.toLowerCase();
    try{if(ext.endsWith('.pdf'))text=await extractPdf(bytes);else if(ext.endsWith('.docx'))text=await extractDocx(bytes);else if(/\.(txt|md|markdown|text|csv|json)$/i.test(ext))text=await extractPlainText(bytes);else return reply.code(415).send({error:'unsupported file type'});
      if(req.query.folder&&!getRawSqlite().prepare('SELECT 1 FROM library_folders WHERE id=?').get(req.query.folder))return reply.code(404).send({error:'folder not found'});
      return reply.code(201).send(saveMaterial({title:filename,bytes,mime:f.mimetype,text,folderId:req.query.folder||null}));
    }catch(err){return reply.code(400).send({error:err instanceof Error?err.message:'cannot extract file'});}
  });
  app.get<{Params:{id:string};Querystring:{offset?:string;limit?:string}}>('/api/library/materials/:id/text',async(req,reply)=>{
    const offset=Math.max(0,Math.min(10000000,Math.floor(Number(req.query.offset)||0))),limit=Math.max(1,Math.min(2400,Math.floor(Number(req.query.limit)||1200)));
    return readMaterialText(req.params.id,offset,limit)??reply.code(404).send({error:'material not found'});
  });
  app.get<{Params:{id:string}}>('/api/library/materials/:id/original',async(req,reply)=>{
    const original=getOriginal(req.params.id);if(!original)return reply.code(404).send({error:'original not retained'});
    return reply.type('application/octet-stream').header('X-Content-Type-Options','nosniff').header('Cache-Control','private, no-store').header('Content-Disposition',`attachment; filename*=UTF-8''${encodeURIComponent(original.filename)}`).send(original.bytes);
  });
  // Existing materials remain in their notebooks until deliberately selected.
  app.get('/api/library/candidates',async()=>({sources:getRawSqlite().prepare(`
    SELECT s.id,s.notebook_id,s.title,s.kind,s.url,s.created_at,n.title AS notebook_title
    FROM sources s JOIN notebooks n ON n.id=s.notebook_id
    WHERE s.status='ready' AND s.library_id IS NULL AND EXISTS (SELECT 1 FROM chunks c WHERE c.source_id=s.id)
    ORDER BY s.created_at DESC LIMIT 100`).all()}));
  app.get<{Params:{id:string};Querystring:{limit?:string}}>('/api/library/sources/:id',async(req,reply)=>{
    const source=getLibrarySource(req.params.id,Number(req.query.limit)||50);
    return source??reply.code(404).send({error:'source snapshot not found'});
  });
  app.post('/api/library/sources',async(req,reply)=>{
    const input=z.object({notebookId:z.string().min(1),sourceId:z.string().min(1)}).safeParse(req.body);
    if(!input.success)return reply.code(400).send({error:'notebookId and sourceId required'});
    const source=admitLibrarySource(input.data.notebookId,input.data.sourceId,'manual');
    return source?reply.code(201).send(source):reply.code(404).send({error:'ready source not found'});
  });
  app.post<{Params:{id:string;libraryId:string}}>('/api/notebooks/:id/library/:libraryId',async(req,reply)=>{
    if(getRawSqlite().prepare('SELECT 1 FROM notebooks WHERE id=? AND share_token IS NOT NULL').get(req.params.id))
      return reply.code(409).send({error:'Блокнот доступен по ссылке. Выберите личный блокнот.'});
    const source=reuseLibrarySource(req.params.id,req.params.libraryId);
    return source?reply.code(201).send(source):reply.code(404).send({error:'notebook or source snapshot not found'});
  });
};
