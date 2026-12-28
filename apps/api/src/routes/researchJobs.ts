import type {FastifyPluginAsync,FastifyRequest,FastifyReply} from 'fastify';
import {createHash,timingSafeEqual} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {nanoid} from 'nanoid';
import {z} from 'zod';
import {DeepResearchRequestSchema,DeepResearchDeltaSchema} from '@notebook/shared';
import {getRawSqlite} from '../db/index.js';
import {config} from '../config.js';
import {executeDeepResearch} from './deepResearch.js';

const startSchema=z.object({
  requestId:z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
  question:z.string().trim().min(3).max(4000),
  maxQueries:z.number().int().min(1).max(8).default(5),
  maxSources:z.number().int().min(1).max(100).default(25),
  minSourcesPerFacet:z.number().int().min(1).max(20).default(5),
});
type Job={id:string;notebook_id:string;request_json:string;status:'queued'|'running'|'ready'|'failed';phase:string|null;progress:number;message:string|null;error:string|null;created_at:string;updated_at:string};
const now=()=>new Date().toISOString();
function getJob(id:string){return getRawSqlite().prepare('SELECT * FROM research_jobs WHERE id=?').get(id) as Job|undefined;}
async function owner(req:FastifyRequest,reply:FastifyReply){
  let token='';
  try{token=(await readFile(process.env.NOTEBOOK_MCP_OWNER_TOKEN_FILE||join(homedir(),'.config/notebook-lm-mcp/owner-token'),'utf8')).trim();}catch{return reply.code(503).send({error:'Owner research access is not configured'});}
  const got=Buffer.from(req.headers.authorization??''),expected=Buffer.from('Bearer '+token);
  if(!/^[a-f0-9]{64}$/.test(token)||got.length!==expected.length||!timingSafeEqual(got,expected))
    return reply.code(401).send({error:'Unauthorized'});
}
function overview(job:Job,offset?:number,limit=4000){
  const db=getRawSqlite();
  const report=db.prepare(`SELECT id,title,
    json_extract(meta,'$.qualityStatus') AS qualityStatus,
    json_extract(meta,'$.reportFormat') AS reportFormat,
    json_extract(meta,'$.sourceCount') AS sourceCount,
    json_extract(meta,'$.citationCount') AS citationCount,
    json_extract(meta,'$.modelCalls') AS modelCalls,
    length(content_md) AS textLength
    FROM artifacts WHERE id=? AND notebook_id=? AND json_valid(meta)`).get(job.id,job.notebook_id) as {id:string;title:string;qualityStatus:string|null;reportFormat:string|null;sourceCount:number|null;citationCount:number|null;modelCalls:number|null;textLength:number}|undefined;
  const response:any={jobId:job.id,notebookId:job.notebook_id,artifactId:report?.id??null,
    status:job.status,phase:job.phase,progress:job.progress,message:job.message,error:job.error,
    qualityStatus:report?.qualityStatus??null,reportFormat:report?.reportFormat??null,sourceCount:report?.sourceCount??0,citationCount:report?.citationCount??0,
    modelCalls:report?.modelCalls??0,createdAt:job.created_at,updatedAt:job.updated_at,
    notebookPath:'/research/notebooks/'+job.notebook_id};
  if(offset!==undefined){
    const page=report?db.prepare('SELECT substr(content_md,?,?) AS text FROM artifacts WHERE id=?').get(offset+1,limit,job.id) as {text:string}|undefined:undefined;
    response.content=page?.text??'';
    response.nextOffset=offset+limit<(report?.textLength??0)?offset+limit:null;
    response.partial=job.status!=='ready'||report?.qualityStatus!=='checked';
    response.title=report?.title??null;
  }
  return response;
}
export const researchJobRoutes:FastifyPluginAsync=async app=>{
  let busy=false,stopping=false;
  async function drain(){
    if(busy||stopping)return;
    busy=true;
    try{
      const db=getRawSqlite();
      while(!stopping){
        const job=db.prepare("SELECT * FROM research_jobs WHERE status='queued' ORDER BY created_at,id LIMIT 1").get() as Job|undefined;
        if(!job)break;
        const claimed=db.prepare("UPDATE research_jobs SET status='running',phase='planning',updated_at=? WHERE id=? AND status='queued'").run(now(),job.id);
        if(!claimed.changes)continue;
        let error:string|null=null;
        try{
          const request=DeepResearchRequestSchema.parse(JSON.parse(job.request_json));
          await executeDeepResearch({notebookId:job.notebook_id,artifactId:job.id,request,logger:app.log,send(raw){
            const event=DeepResearchDeltaSchema.safeParse(raw);
            if(!event.success)return;
            const d=event.data;
            if(d.type==='phase')db.prepare('UPDATE research_jobs SET phase=?,progress=?,message=?,updated_at=? WHERE id=?').run(d.phase,d.ratio??getJob(job.id)?.progress??0,d.message??null,now(),job.id);
            if(d.type==='error')error=d.message;
          }});
          const report=db.prepare('SELECT meta FROM artifacts WHERE id=?').get(job.id) as {meta:string|null}|undefined;
          if(!report||JSON.parse(report.meta??'{}').status!=='ready')error=error??'Исследование не завершилось; частичный отчёт сохранён, если он был создан.';
        }catch(e){error=e instanceof Error?e.message:String(e);}
        db.prepare('UPDATE research_jobs SET status=?,error=?,progress=?,phase=?,message=?,updated_at=? WHERE id=?').run(error?'failed':'ready',error?.slice(0,1000)??null,error?(getJob(job.id)?.progress??0):1,error?(getJob(job.id)?.phase??null):'done',error?'Исследование не завершено':'Отчёт сохранён',now(),job.id);
      }
    }finally{busy=false;}
  }
  function wake(){setImmediate(()=>void drain().catch(err=>app.log.error({err},'research queue failed')));}
  app.addHook('onReady',async()=>{
    const db=getRawSqlite();
    const reason='Исследовательский процесс был прерван перезапуском. Частичный отчёт сохранён, автоматического повтора нет.';
    db.transaction(()=>{
      // If the process died after committing the completed report but before
      // recording its receipt, recover that success. Never rerun it.
      db.prepare(`UPDATE research_jobs SET status='ready',progress=1,phase='done',error=NULL,updated_at=?
        WHERE status='running' AND EXISTS (SELECT 1 FROM artifacts a WHERE a.id=research_jobs.id
        AND json_valid(a.meta) AND json_extract(a.meta,'$.status')='ready')`).run(now());
      db.prepare(`UPDATE artifacts SET meta=json_set(meta,'$.status','failed','$.error',?,'$.qualityStatus','partial')
        WHERE id IN (SELECT id FROM research_jobs WHERE status='running') AND json_valid(meta)
        AND json_extract(meta,'$.status')='running'`).run(reason);
      db.prepare(`UPDATE research_jobs SET status='failed',error=COALESCE((SELECT json_extract(a.meta,'$.error') FROM artifacts a
        WHERE a.id=research_jobs.id AND json_valid(a.meta)),?),updated_at=? WHERE status='running'`).run(reason,now());
    })();
    if(config.DEEP_RESEARCH_ENABLED)wake();
  });
  app.addHook('onClose',async()=>{stopping=true;});
  app.post('/api/research/jobs',{preHandler:owner},async(req,reply)=>{
    if(!config.DEEP_RESEARCH_ENABLED)return reply.code(503).send({error:'Deep research disabled'});
    const parsed=startSchema.safeParse(req.body);
    if(!parsed.success)return reply.code(400).send({error:parsed.error.format()});
    const {requestId,...params}=parsed.data;
    const id='research-'+createHash('sha256').update(requestId).digest('hex').slice(0,32);
    // Fixed local model and normal configured web search. No agent-selectable
    // paid provider / Exa override in this owner background tool.
    const request=DeepResearchRequestSchema.parse({...params,provider:'ollama',model:'qwen3.5:9b',searchProvider:'shared'});
    const requestJson=JSON.stringify(request),db=getRawSqlite();
    const existing=getJob(id);
    if(existing){
      if(existing.request_json!==requestJson)return reply.code(409).send({error:'requestId already belongs to a different research'});
      return reply.code(200).send(overview(existing));
    }
    const notebookId=nanoid(12), stamp=now();
    db.transaction(()=>{
      // New private notebook with no cover-generation model call.
      db.prepare('INSERT INTO notebooks(id,title,default_provider,default_model,created_at) VALUES (?,?,?,?,?)').run(notebookId,'Исследование: '+params.question.slice(0,150),'ollama','qwen3.5:9b',stamp);
      db.prepare("INSERT INTO research_jobs(id,notebook_id,request_json,status,created_at,updated_at) VALUES (?,?,?,'queued',?,?)").run(id,notebookId,requestJson,stamp,stamp);
    })();
    wake();
    return reply.code(202).send(overview(getJob(id)!));
  });
  app.get<{Params:{id:string};Querystring:{result?:string;offset?:string;limit?:string}}>('/api/research/jobs/:id',{preHandler:owner},async(req,reply)=>{
    const job=getJob(req.params.id);if(!job)return reply.code(404).send({error:'Research job not found'});
    const offset=Math.max(0,Math.min(10000000,Math.floor(Number(req.query.offset)||0)));
    const limit=Math.max(100,Math.min(12000,Math.floor(Number(req.query.limit)||4000)));
    return overview(job,req.query.result==='1'?offset:undefined,limit);
  });
};
