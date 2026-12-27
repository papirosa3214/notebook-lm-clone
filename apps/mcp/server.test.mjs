import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const enabled=process.env.NOTEBOOK_MCP_SMOKE==='1';
const makeStdio=()=>new StdioClientTransport({
  command:process.execPath,args:[fileURLToPath(new URL('./server.mjs',import.meta.url))],stderr:'pipe',
});
const makeHttp=async ()=>{
  const tokenPath=process.env.NOTEBOOK_MCP_TOKEN_FILE ||
    process.env.HOME+'/.config/notebook-lm-mcp/http-token';
  const token=(await readFile(tokenPath,'utf8')).trim();
  return new StreamableHTTPClientTransport(new URL('http://127.0.0.1:8086/mcp'),
    {requestInit:{headers:{authorization:'Bearer '+token}}});
};

for (const [mode,make] of [['stdio',makeStdio],['http',makeHttp]]) {
  test(mode+' lists and reads a shared notebook, without exposing others',{skip:!enabled},async ()=>{
    const client=new Client({name:'notebooklm-smoke',version:'0.1.0'});
    await client.connect(await make());
    try {
      const tools=(await client.listTools()).tools;
      assert.deepEqual(tools.map(x=>x.name).sort(),
        ['notebook_list','notebook_read_source','notebook_search','notebook_sources']);
      assert.ok(tools.every(tool=>tool.annotations.readOnlyHint && !tool.annotations.destructiveHint));
      const call=async (name,args={})=>client.callTool({name,arguments:args});
      const denied=await call('notebook_sources',{notebookId:'outside-mcp-allowlist'});
      assert.equal(denied.isError,true);
      const notebooks=(await call('notebook_list')).structuredContent;
      const nb=notebooks.entries.find(x=>x.sourceCount>=20);
      assert.ok(nb,'expect the shared 20-source test notebook');
      const sources=(await call('notebook_sources',{notebookId:nb.id})).structuredContent;
      assert.ok(sources.total>=20);
      const matches=(await call('notebook_search',{
        notebookId:nb.id,query:'Сравни ReAct, CRITIC и Self-Consistency. Где внешняя проверка?',topK:5,
      })).structuredContent.matches;
      assert.ok(['ReAct','CRITIC','Self-Consistency'].every(name=>matches.some(m=>m.source.title===name)));
      const m=matches.find(x=>x.source.title==='Self-Consistency');
      assert.match(m.source.url,/^https:\/\/arxiv\.org\/abs\//);
      const read=(await call('notebook_read_source',{notebookId:nb.id,sourceId:m.source.id,limit:1})).structuredContent;
      assert.equal(read.passages.length,1);
      assert.equal(read.passages[0].location,'Фрагмент 1');
    } finally { await client.close(); }
  });
}
test('HTTP rejects missing credentials and browser origins',{skip:!enabled},async ()=>{
  const url='http://127.0.0.1:8086/mcp';
  assert.equal((await fetch(url,{method:'POST'})).status,401);
  assert.equal((await fetch(url,{method:'POST',headers:{origin:'https://invalid.example'}})).status,403);
});

// The older shared token/stdin workflow must never gain owner-wide tools.
for(const owner of [false,true])test('stdio scope '+(owner?'owner':'shared'),async()=>{
 const client=new Client({name:'knowledge-scope-test',version:'0.1.0'});
 await client.connect(new StdioClientTransport({command:process.execPath,args:[fileURLToPath(new URL('./server.mjs',import.meta.url)),...(owner?['--owner-library']:[])],stderr:'pipe'}));
 try{const tools=(await client.listTools()).tools;assert.equal(tools.some(t=>t.name==='knowledge_search'),owner);assert.equal(tools.some(t=>t.name==='knowledge_read'),owner);assert.ok(tools.every(t=>t.annotations.readOnlyHint));}finally{await client.close();}
});
