import type {FastifyPluginAsync} from 'fastify';
import {z} from 'zod';
import {getRawSqlite} from '../db/index.js';
import {admitLibrarySource,getLibrarySource,listLibrarySources,reuseLibrarySource,searchLibraryEvidence,searchLibraryReports,readLibraryReport} from '../lib/research/library.js';

export const sourceLibraryRoutes:FastifyPluginAsync=async app=>{
  app.get<{Querystring:{q?:string;limit?:string}}>('/api/library/sources',async req=>({sources:listLibrarySources(req.query.q?.slice(0,200)??'',Number(req.query.limit)||50)}));
  app.get<{Querystring:{q?:string;topK?:string;scope?:string}}>('/api/library/search',async(req,reply)=>{
    const q=req.query.q?.trim().slice(0,1200);
    if(!q)return reply.code(400).send({error:'query required'});
    const topK=Math.max(1,Math.min(10,Number(req.query.topK)||5)),scope=req.query.scope??'source';
    const groups=[scope==='research'?[]:searchLibraryEvidence(q,topK),scope==='source'?[]:searchLibraryReports(q,topK)];
    const matches=[];for(let i=0;i<topK&&matches.length<topK;i++)for(const g of groups)if(g[i]&&matches.length<topK)matches.push(g[i]);
    return {matches};
  });
  app.get<{Params:{id:string};Querystring:{offset?:string;limit?:string}}>('/api/library/reports/:id',async(req,reply)=>{
    const offset=Math.max(0,Math.min(10000000,Math.floor(Number(req.query.offset)||0))),limit=Math.max(1,Math.min(2400,Math.floor(Number(req.query.limit)||1200)));
    return readLibraryReport(req.params.id,offset,limit)??reply.code(404).send({error:'checked report not found'});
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
