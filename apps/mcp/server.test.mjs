import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
const enabled=process.env.NOTEBOOK_MCP_SMOKE==='1';
const expected=['knowledge_notes_search','knowledge_read','knowledge_research','knowledge_search'];
for(const owner of [false,true])test('stdio scope '+(owner?'owner':'retired shared'),async()=>{
 const client=new Client({name:'knowledge-scope-test',version:'0.2.0'});
 await client.connect(new StdioClientTransport({command:process.execPath,args:[fileURLToPath(new URL('./server.mjs',import.meta.url)),...(owner?['--owner-library']:[])],stderr:'pipe'}));
 try{
  if(!owner){await assert.rejects(()=>client.listTools(),/Method not found/);return;}
  const tools=(await client.listTools()).tools;
  assert.deepEqual(tools.map(t=>t.name).sort(),owner?expected:[]);
  if(owner){
   assert.equal(tools.find(t=>t.name==='knowledge_research').annotations.readOnlyHint,false);
   const primary=tools.find(t=>t.name==='knowledge_search');
   assert.deepEqual(primary.inputSchema.properties.scope.enum,['all','document','source','research']);
   assert.ok(tools.find(t=>t.name==='knowledge_notes_search').description.includes('Secondary search'));
   const invalidNoteScope=await client.callTool({name:'knowledge_search',arguments:{query:'Test',scope:'note'}});
   assert.equal(invalidNoteScope.isError,true);
   assert.ok(tools.filter(t=>t.name!=='knowledge_research').every(t=>t.annotations.readOnlyHint));
   const invalid=await client.callTool({name:'knowledge_research',arguments:{action:'start'}});
   assert.equal(invalid.isError,true);
  }
 }finally{await client.close();}
});
test('HTTP owner lists exactly four tools, legacy credential and browser origin are denied',{skip:!enabled},async()=>{
 const url='http://127.0.0.1:8086/mcp',home=process.env.HOME+'/.config/notebook-lm-mcp';
 const legacy=(await readFile(home+'/http-token','utf8')).trim();
 const owner=(await readFile(process.env.NOTEBOOK_MCP_OWNER_TOKEN_FILE||home+'/owner-token','utf8')).trim();
 assert.equal((await fetch(url,{method:'POST'})).status,401);
 assert.equal((await fetch(url,{method:'POST',headers:{authorization:'Bearer '+legacy}})).status,401);
 assert.equal((await fetch(url,{method:'POST',headers:{origin:'https://invalid.example'}})).status,403);
 const client=new Client({name:'owner-mcp-smoke',version:'0.2.0'});
 await client.connect(new StreamableHTTPClientTransport(new URL(url),{requestInit:{headers:{authorization:'Bearer '+owner}}}));
 try{
  assert.deepEqual((await client.listTools()).tools.map(t=>t.name).sort(),expected);
  const primary=await client.callTool({name:'knowledge_search',arguments:{query:'TaskFlow инструкции',topK:3}});
  assert.equal(!!primary.isError,false);
  assert.equal(primary.structuredContent.tier,'research_library');
  assert.ok(primary.structuredContent.matches.every(hit=>hit.kind!=='note'));
  const hits=await client.callTool({name:'knowledge_notes_search',arguments:{query:'TaskFlow инструкции',topK:3}});
  assert.equal(hits.structuredContent.tier,'notes_and_reports');
  assert.ok(hits.structuredContent.matches.every(hit=>hit.kind==='note'));
  assert.equal(!!hits.isError,false);
  assert.ok(hits.structuredContent.matches.length>0);
  const hit=hits.structuredContent.matches[0];
  const read=await client.callTool({name:'knowledge_read',arguments:{kind:hit.kind,id:hit.id,offset:0,limit:100}});
  assert.ok(read.structuredContent.text.length>0);
  // No real research / paid search or model call during production smoke.
  const unknown=await client.callTool({name:'knowledge_research',arguments:{action:'status',jobId:'missing-smoke-job'}});
  assert.equal(unknown.isError,true);
 }finally{await client.close();}
});
