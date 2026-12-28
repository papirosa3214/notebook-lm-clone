/**
 * End-to-end smoke for the Deep Research agent.
 *
 * The route streams SSE (plan → search → fetch/ingest → synthesise).
 * Fastify's `app.inject` returns before `reply.raw.end()` fires for
 * streaming responses, so we boot a real server on an ephemeral port
 * and read the stream via fetch.
 *
 * All network is mocked in one layered fetch:
 *   - duckduckgo.com  → fake result HTML that searchWeb can parse
 *   - example.com     → fake article HTML that fetchUrlToMarkdown can read
 *   - /api/chat       → planner JSON vs synthesis markdown, picked by
 *                       inspecting the system prompt in the body
 *   - /api/embeddings → dummy vector (addSourceText needs it)
 *
 * Rerank is forced to `noop` so the retrieval step doesn't add a third
 * LLM round-trip whose mock response we'd have to shape.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { nanoid } from 'nanoid';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import { eq } from 'drizzle-orm';
import { withApiTestEnv } from './helpers.js';
import { artifacts, notebooks, sources } from '../db/schema.js';
import { config } from '../config.js';
import { REPORT_FORMATS } from '../lib/research/reportTemplate.js';
import { resetRerankProvider } from '../lib/rerank/factory.js';

const env = withApiTestEnv();
const NB_ID = `nb_dr_${nanoid(6)}`;

const DDG_HTML = `
<html><body>
  <div class="result">
    <a class="result__a" href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa">Article A</a>
    <a class="result__snippet">Snippet about A.</a>
  </div>
  <div class="result">
    <a class="result__a" href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fb">Article B</a>
    <a class="result__snippet">Snippet about B.</a>
  </div>
</body></html>`;

const ARTICLE_HTML = `
<html><head><title>Mock Article</title></head>
<body><article><h1>Mock Article</h1>
<p>${'Содержательный текст про протоколы и их применение. '.repeat(30)}</p>
</article></body></html>`;

function ollamaNdjson(content: string): Response {
  const body =
    `${JSON.stringify({ message: { content } })}\n` +
    `${JSON.stringify({ done: true })}\n`;
  return new Response(body, {
    status: 200,
    headers: { 'Content-Type': 'application/x-ndjson' },
  });
}

let originalRerank: 'llm' | 'http' | 'noop' = 'llm';
let realFetch: typeof fetch;
let stopMock: (() => void) | null = null;

const validReport = (format: keyof typeof REPORT_FORMATS = 'overview') => '<!-- report-format: '+format+' -->\n'+REPORT_FORMATS[format].sections.map(heading=>'## '+heading+'\n\nДоступные сведения по источникам [1].').join('\n\n');

function installNetworkMock(opts: { plannerText?: string; synthesisText?: string; failAllArticles?: boolean; differentFacets?: boolean; failEmbeddings?: boolean; repairText?: string; plannerGate?:Promise<void> } = {}) {
  const plannerText = opts.plannerText ?? JSON.stringify(['протокол A2A', 'протокол MCP']);
  const synthesisText = opts.synthesisText ?? validReport();
  let articleCalls = 0;
  let modelCalls = 0;
  let searchCalls = 0;
  let embeddingCalls = 0;
  const mock = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : (input as Request).url;

    if (url.includes('duckduckgo.com')) {
      searchCalls++;
      const html = opts.failEmbeddings ? DDG_HTML.replaceAll('example.com%2F','example.com%2Flexical-') : opts.failAllArticles ? DDG_HTML.replaceAll('example.com%2F','example.com%2Ffailed-')
        : opts.differentFacets && searchCalls>1 ? DDG_HTML.replaceAll('example.com%2F','example.com%2Ffacet-two-') : DDG_HTML;
      return new Response(html, {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      });
    }
    if (url.includes('example.com')) {
      articleCalls++;
      if (opts.failAllArticles) {
        return new Response('nope', { status: 500, statusText: 'Server Error' });
      }
      return new Response(ARTICLE_HTML, {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      });
    }
    if (url.includes('/api/ps')) return new Response(JSON.stringify({models:[{name:'qwen3.5:9b',context_length:81920}]}));
    if (url.includes('/api/chat')) {
      modelCalls++;
      const bodyStr = typeof init?.body === 'string' ? init.body : '';
      expect(JSON.parse(bodyStr).options.num_ctx).toBe(81920);
      // The planner prompt says "исследовательский планировщик";
      // the synthesis prompt says "аналитик NotebookLM".
      if (bodyStr.includes('планировщик')) {await opts.plannerGate;return ollamaNdjson(plannerText);}
      if (bodyStr.includes('Аналитик отдельной области')) {
        const prompts=JSON.parse(bodyStr).messages;const match=prompts.at(-1).content.match(/\[(\d+)\]/);
        return ollamaNdjson('# Анализ\n\nФакт по источнику ['+(match?.[1]??'1')+'].');
      }
      if (bodyStr.includes('Фактчекер, отдельный контекст')) return ollamaNdjson(JSON.stringify({issues:[],inconclusive:false}));
      if (bodyStr.includes('аналитик NotebookLM')) return ollamaNdjson(synthesisText);
      if (bodyStr.includes('Исправитель исследовательского')) return ollamaNdjson(opts.repairText??'0');
      return ollamaNdjson('0'); // rerank fallback (shouldn't fire)
    }
    if (url.includes('/api/embeddings')) {
      embeddingCalls++;
      if(opts.failEmbeddings) return new Response('busy',{status:503});
      const vec = new Array(1024).fill(0.01);
      return new Response(JSON.stringify({ embedding: vec }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return realFetch(input, init);
  }) as typeof fetch;
  globalThis.fetch = mock;
  stopMock = () => {
    globalThis.fetch = realFetch;
    stopMock = null;
  };
  return { articleCalls: () => articleCalls, modelCalls:()=>modelCalls, searchCalls:()=>searchCalls,embeddingCalls:()=>embeddingCalls };
}

beforeAll(async () => {
  await env.install();
  const db = await env.getDb();
  db.insert(notebooks)
    .values({
      id: NB_ID,
      title: 'deep research smoke',
      defaultProvider: 'ollama',
      defaultModel: 'qwen-test',
    })
    .run();
  // Force noop rerank so retrieval doesn't add an LLM call we'd have
  // to mock separately.
  originalRerank = config.RERANK_PROVIDER;
  (config as { RERANK_PROVIDER: 'llm' | 'http' | 'noop' }).RERANK_PROVIDER = 'noop';
  resetRerankProvider();
  realFetch = globalThis.fetch;
});

afterEach(() => {
  stopMock?.();
});

afterAll(async () => {
  stopMock?.();
  (config as { RERANK_PROVIDER: 'llm' | 'http' | 'noop' }).RERANK_PROVIDER = originalRerank;
  resetRerankProvider();
  await env.restore();
});

async function runDeepResearch(
  payload: Record<string, unknown>, notebookId=NB_ID,
): Promise<{ status: number; events: Array<Record<string, unknown>>; close: () => Promise<void> }> {
  const app = await env.getApp();
  await app.listen({ host: '127.0.0.1', port: 0 });
  const addr = app.server.address();
  if (!addr || typeof addr !== 'object') {
    await app.close();
    throw new Error('listen failed');
  }
  const res = await fetch(`http://127.0.0.1:${addr.port}/api/notebooks/${notebookId}/deep-research`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify(payload),
  });
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const events: Array<Record<string, unknown>> = [];
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf('\n\n')) !== -1) {
      const block = buf.slice(0, nl);
      buf = buf.slice(nl + 2);
      const dataLine = block.split('\n').find((l) => l.startsWith('data:'));
      if (!dataLine) continue;
      try {
        events.push(JSON.parse(dataLine.slice(5).trim()));
      } catch {
        // ignore malformed
      }
    }
    if (events.some((e) => e.type === 'done' || e.type === 'error')) break;
  }
  return { status: res.status, events, close: () => app.close() };
}

describe('POST /api/notebooks/:id/deep-research', () => {
  it('runs plan → search → ingest → synthesise and persists a cited report', async () => {
    const counters=installNetworkMock({differentFacets:true});
    const r = await runDeepResearch({ question: 'Что такое A2A?', maxSources:2 });
    try {
      expect(r.status).toBe(200);

      // Phase order must be planning → searching → fetching → synthesizing.
      const phases = r.events
        .filter((e) => e.type === 'phase')
        .map((e) => e.phase as string);
      expect(phases[0]).toBe('planning');
      expect(phases).toContain('searching');
      expect(phases).toContain('fetching');
      expect(phases).toContain('synthesizing');

      // Planner output surfaced.
      const queriesEvent = r.events.find((e) => e.type === 'queries');
      expect(queriesEvent).toBeDefined();
      expect(queriesEvent!.queries).toEqual(['протокол A2A', 'протокол MCP']);

      // Both hits ingested.
      const hits = r.events.filter((e) => e.type === 'hit');
      expect(hits.length).toBeGreaterThanOrEqual(2);
      expect(hits.every((h) => h.ingested === true)).toBe(true);

      // Synthesis tokens streamed.
      expect(r.events.some((e) => e.type === 'token')).toBe(true);

      // Terminal done with counts.
      const done = r.events.find((e) => e.type === 'done');
      expect(done).toBeDefined();
      expect(done!.sourceCount).toBeGreaterThanOrEqual(2);
      expect(counters.searchCalls()).toBe(4);
      expect(counters.modelCalls()).toBe(5);
      expect(done!.modelCalls).toBe(5);
      expect(done!.qualityStatus).toBe('partial');
      expect(typeof done!.artifactId).toBe('string');

      // Artifact persisted with the deep_research template.
      const db = await env.getDb();
      const art = db
        .select()
        .from(artifacts)
        .where(eq(artifacts.id, done!.artifactId as string))
        .get();
      expect(art).toBeDefined();
      expect(art!.kind).toBe('report');
      const meta = JSON.parse(art!.meta!) as {
        template: string;
        status: string;
        sourceCount: number;
        queries: string[];
        facets: {sourceCount:number;evidenceCount:number;analysis:{status:string;text:string}}[];
        citations: {sourceId:string;url:string;text:string}[];
        sourceDecisions:{status:string;queries:string[]}[];
      };
      expect(meta.template).toBe('deep_research');
      expect(meta.status).toBe('ready');
      expect(meta.sourceCount).toBeGreaterThanOrEqual(2);
      expect(meta.queries).toEqual(['протокол A2A', 'протокол MCP']);
      expect(meta.facets.every(x=>x.sourceCount>0)).toBe(true);
      expect(meta.facets.every(x=>x.analysis.status==='ready')).toBe(true);
      expect(meta.citations.every(x=>x.url && x.sourceId && x.text)).toBe(true);
      expect(meta.sourceDecisions.some(x=>x.status==='not_selected')).toBe(true);
      expect(art!.contentMd).toContain('# Что такое A2A?');
      expect(art!.contentMd).toContain('## Методика и охват');
      expect(art!.contentMd).not.toContain('Вызовы модели:');
      expect(JSON.parse(art!.meta!).reportFormat).toBe('overview');
      expect(JSON.parse(art!.meta!).reportStructure.ok).toBe(true);

      // Sources were actually added to the notebook.
      const srcRows = db.select().from(sources).where(eq(sources.notebookId, NB_ID)).all();
      expect(srcRows.length).toBeGreaterThanOrEqual(2);
      expect(srcRows.every((s) => s.status === 'ready')).toBe(true);
    } finally {
      await r.close();
    }
  }, 60_000);

  it('falls back to searching the raw question when the planner returns garbage', async () => {
    installNetworkMock({ plannerText: 'совсем не JSON' });
    const r = await runDeepResearch({ question: 'Что такое MCP?' });
    try {
      const queriesEvent = r.events.find((e) => e.type === 'queries');
      expect(queriesEvent!.queries).toEqual(['Что такое MCP?']);
      // The run still completes.
      expect(r.events.some((e) => e.type === 'done')).toBe(true);
    } finally {
      await r.close();
    }
  }, 60_000);

  it('reuses indexed URLs and retains a report with a false citation as needs_review', async()=>{
    const first=installNetworkMock({synthesisText:'# Report\n\nДоля 99% [999].'});
    const r=await runDeepResearch({question:'reuse',maxSources:1,minSourcesPerFacet:1});
    try{
      const done=r.events.find(e=>e.type==='done');
      expect(done?.qualityStatus).toBe('needs_review');
      expect(first.articleCalls()).toBe(0);
      expect(first.modelCalls()).toBe(6);
      const db=await env.getDb();
      const art=db.select().from(artifacts).where(eq(artifacts.id,done!.artifactId as string)).get()!;
      const meta=JSON.parse(art.meta!);
      expect(meta.verification.invalidRefs).toContain(999);
      expect(meta.reportStructure.ok).toBe(false);
      expect(meta.reusedSources.length).toBe(1);
      expect(art.contentMd).toContain('Требуется проверка');
    }finally{await r.close();}
  });

  it('repairs a flagged local draft once and stores only an improved report',async()=>{
    const mock=installNetworkMock({synthesisText:'# Доклад\n\nДоля 99% [999].',repairText:validReport('comparison')});
    const r=await runDeepResearch({question:'repair',maxSources:2,minSourcesPerFacet:1});
    try{
      const done=r.events.find(e=>e.type==='done');
      expect(done?.qualityStatus).toBe('checked');
      expect(mock.modelCalls()).toBe(6);
      const db=await env.getDb();
      const art=db.select().from(artifacts).where(eq(artifacts.id,done!.artifactId as string)).get()!;
      const meta=JSON.parse(art.meta!);
      expect(meta.repair.accepted).toBe(true);
      expect(meta.reportFormat).toBe('comparison');
      expect(meta.reportStructure.ok).toBe(true);
      expect(meta.repair.after).toBeLessThan(meta.repair.before);
      expect(art.contentMd).not.toContain('99%');
      const sql=await env.getRawSqlite();
      expect((sql.prepare('SELECT count(*) n FROM library_sources WHERE reusable_web=1').get() as {n:number}).n).toBeGreaterThan(0);
    }finally{await r.close();}
  });

  it('keeps parsed sources searchable when the auxiliary embedding model is unavailable',async()=>{
    const mock=installNetworkMock({failEmbeddings:true,plannerText:JSON.stringify(['протоколы','применение'])});
    const r=await runDeepResearch({question:'Применение протоколов',maxSources:2});
    try{
      const done=r.events.find(e=>e.type==='done');
      expect(done).toBeDefined();
      expect(mock.modelCalls()).toBe(5);
      const db=await env.getDb();
      const art=db.select().from(artifacts).where(eq(artifacts.id,done!.artifactId as string)).get()!;
      const meta=JSON.parse(art.meta!);
      expect(meta.retrievalMode).toBe('lexical');
      expect(meta.citations.length).toBeGreaterThan(0);
      expect(art.contentMd).toContain('полнотекстовый поиск');
      const sql=await env.getRawSqlite();
      expect((sql.prepare('SELECT COUNT(*) AS n FROM chunks WHERE vec_rowid=-1').get() as {n:number}).n).toBeGreaterThan(0);
    }finally{await r.close();}
  });

  it('records an unavailable required authority instead of claiming a complete report',async()=>{
    const mock=installNetworkMock({plannerText:JSON.stringify([{area:'Кредитование в России',query:'кредиты Банк России'}])});
    const r=await runDeepResearch({question:'Рынок банков России',maxSources:2,minSourcesPerFacet:1});
    try{
      const done=r.events.find(e=>e.type==='done');
      expect(done?.qualityStatus).toBe('partial');
      expect(mock.searchCalls()).toBe(3);
      const db=await env.getDb();
      const art=db.select().from(artifacts).where(eq(artifacts.id,done!.artifactId as string)).get()!;
      const meta=JSON.parse(art.meta!);
      const official=meta.facets[0].qualified.find((q:{id:string})=>q.id==='cbr');
      expect(official.attempted).toBe(true);
      expect(official.loadedCount).toBe(0);
      expect(art.contentMd).toContain('Банк России');
    }finally{await r.close();}
  });

  it('emits an error when every article fetch fails', async () => {
    installNetworkMock({ failAllArticles: true });
    const r = await runDeepResearch({ question: 'Что-то недоступное' });
    try {
      const err = r.events.find((e) => e.type === 'error');
      expect(err).toBeDefined();
      expect(err!.message).toMatch(/ни одного источника/);
      expect(r.events.some((e) => e.type === 'done')).toBe(false);
    } finally {
      await r.close();
    }
  }, 60_000);

  it('returns 404 for an unknown notebook', async () => {
    installNetworkMock();
    const app = await env.getApp();
    const res = await app.inject({
      method: 'POST',
      url: `/api/notebooks/nb_missing_${nanoid(6)}/deep-research`,
      payload: { question: 'x' },
    });
    expect(res.statusCode).toBe(404);
  });

  it('returns 400 when the question is missing', async () => {
    installNetworkMock();
    const app = await env.getApp();
    const res = await app.inject({
      method: 'POST',
      url: `/api/notebooks/${NB_ID}/deep-research`,
      payload: {},
    });
    expect(res.statusCode).toBe(400);
  });

  it('uses a checked source across notebooks without downloading or embedding it again',async()=>{
    const db=await env.getDb();
    const id='nb_shared_research';
    db.insert(notebooks).values({id,title:'Shared library reuse',defaultProvider:'ollama',defaultModel:'qwen-test'}).run();
    const mock=installNetworkMock({plannerText:JSON.stringify(['протоколы'])});
    const r=await runDeepResearch({question:'Протоколы',maxSources:1,minSourcesPerFacet:1},id);
    try{
      const done=r.events.find(e=>e.type==='done');
      expect(done).toBeDefined();
      expect(mock.articleCalls()).toBe(0);
      expect(mock.embeddingCalls()).toBe(0);
      const art=db.select().from(artifacts).where(eq(artifacts.id,done!.artifactId as string)).get()!;
      const meta=JSON.parse(art.meta!);
      expect(meta.reusedSources).toHaveLength(1);
      expect(meta.retrievalMode).toBe('lexical');
    }finally{await r.close();}
  });

  it('owner background start returns before the model; retries are idempotent and report is paged',async()=>{
    const token='c'.repeat(64), path=join(env.tmpDir,'owner-test-token');
    writeFileSync(path,token,{mode:0o600});
    process.env.NOTEBOOK_MCP_OWNER_TOKEN_FILE=path;
    let release!:()=>void;
    const gate=new Promise<void>(resolve=>{release=resolve;});
    const mock=installNetworkMock({plannerText:JSON.stringify(['протоколы']),plannerGate:gate});
    const app=await env.getApp();
    const headers={authorization:'Bearer '+token};
    const payload={requestId:'background-fixture',question:'Протоколы',maxQueries:1,maxSources:1,minSourcesPerFacet:1};
    try{
      const noAuth=await app.inject({method:'POST',url:'/api/research/jobs',payload});
      expect(noAuth.statusCode).toBe(401);
      const start=await app.inject({method:'POST',url:'/api/research/jobs',headers,payload});
      expect(start.statusCode).toBe(202);
      const job=start.json();
      expect(job.status).toBe('queued');
      const retry=await app.inject({method:'POST',url:'/api/research/jobs',headers,payload});
      expect(retry.statusCode).toBe(200);
      expect(retry.json().jobId).toBe(job.jobId);
      expect(retry.json().notebookId).toBe(job.notebookId);
      const conflict=await app.inject({method:'POST',url:'/api/research/jobs',headers,payload:{...payload,question:'Другая тема'}});
      expect(conflict.statusCode).toBe(409);
      const before=(await app.inject({method:'GET',url:'/api/research/jobs/'+job.jobId,headers})).json();
      expect(['queued','running']).toContain(before.status);
      expect(before.content).toBeUndefined();
      release();
      let done:any;
      for(let i=0;i<200;i++){
        done=(await app.inject({method:'GET',url:'/api/research/jobs/'+job.jobId,headers})).json();
        if(['ready','failed'].includes(done.status))break;
        await new Promise(r=>setTimeout(r,20));
      }
      expect(done.status).toBe('ready');
      expect(done.artifactId).toBe(job.jobId);
      expect(done.qualityStatus).toBe('checked');
      expect(done.reportFormat).toBe('overview');
      const matches=(await app.inject({headers,method:'GET',url:'/api/library/search?scope=research&q='+encodeURIComponent('Протоколы')})).json().matches;
      expect(matches.some((m:any)=>m.kind==='research'&&m.id===job.jobId)).toBe(true);
      const report=(await app.inject({headers,method:'GET',url:'/api/library/reports/'+job.jobId+'?limit=100'})).json();
      expect(report.kind).toBe('research');expect(report.text.length).toBe(100);

      expect(mock.modelCalls()).toBe(4);
      const page=(await app.inject({method:'GET',url:'/api/research/jobs/'+job.jobId+'?result=1&limit=100',headers})).json();
      expect(page.content.length).toBe(100);
      expect(page.nextOffset).toBe(100);
      const next=(await app.inject({method:'GET',url:'/api/research/jobs/'+job.jobId+'?result=1&offset=100&limit=100',headers})).json();
      expect(next.content).not.toBe(page.content);
      const sql=await env.getRawSqlite();
      expect(sql.prepare("SELECT count(*) n FROM research_jobs WHERE id=?").get(job.jobId)).toEqual({n:1});
      expect(sql.prepare("SELECT count(*) n FROM artifacts WHERE id=? AND notebook_id=?").get(job.jobId,job.notebookId)).toEqual({n:1});
    }finally{release();await app.close();delete process.env.NOTEBOOK_MCP_OWNER_TOKEN_FILE;}
  },15000);

  it('startup restores completed receipt and marks interrupted jobs partial, not silently restarted',async()=>{
    const sql=await env.getRawSqlite();
    const token='d'.repeat(64),path=join(env.tmpDir,'recovery-token');
    writeFileSync(path,token,{mode:0o600});process.env.NOTEBOOK_MCP_OWNER_TOKEN_FILE=path;
    const insert=sql.prepare("INSERT INTO research_jobs(id,notebook_id,request_json,status,created_at,updated_at) VALUES (?,?,'{}','running',?,?)");
    const artifact=sql.prepare("INSERT INTO artifacts(id,notebook_id,title,content_md,kind,meta) VALUES (?,?,'Recovery','Original partial text','report',?)");
    for(const id of ['interrupted-job','committed-job']){
      insert.run(id,NB_ID,new Date().toISOString(),new Date().toISOString());
      artifact.run(id,NB_ID,JSON.stringify({template:'deep_research',status:id==='committed-job'?'ready':'running',qualityStatus:id==='committed-job'?'checked':'partial'}));
    }
    const mock=installNetworkMock();
    const app=await env.getApp();
    try{
      const headers={authorization:'Bearer '+token};
      const failed=(await app.inject({method:'GET',url:'/api/research/jobs/interrupted-job?result=1',headers})).json();
      const committed=(await app.inject({method:'GET',url:'/api/research/jobs/committed-job',headers})).json();
      expect(failed.status).toBe('failed');expect(failed.content).toBe('Original partial text');expect(failed.partial).toBe(true);
      expect(committed.status).toBe('ready');expect(committed.progress).toBe(1);
      expect(mock.modelCalls()).toBe(0);
    }finally{await app.close();delete process.env.NOTEBOOK_MCP_OWNER_TOKEN_FILE;}
  });
});
