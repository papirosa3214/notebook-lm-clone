import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test,expect} from 'vitest';
import {config} from '../config.js';
import {searchResearchWeb} from '../lib/research/searchBridge.js';

test('uses fixed shared search bridge with JSON arguments and rejects non-web results',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'notebook-search-test-'));
  const path=join(dir,'fixture.py');
  const old=config.RESEARCH_SEARCH_BRIDGE;
  try{
    writeFileSync(path,`import sys,json
assert sys.argv[1:]==["--call","web_search"]
x=json.load(sys.stdin)
assert x=={"query":"bank research","max_results":3}
print(json.dumps({"result":{"provider":"tavily","results":[{"title":"Report","url":"https://example.org/report","snippet":"evidence candidate"},{"title":"bad","url":"file:///etc/passwd"}]}}))
`);
    config.RESEARCH_SEARCH_BRIDGE=path;
    const r=await searchResearchWeb('bank research',3);
    expect(r.provider).toBe('tavily');expect(r.hits).toHaveLength(1);
    expect(r.hits[0]?.url).toBe('https://example.org/report');
  }finally{config.RESEARCH_SEARCH_BRIDGE=old;rmSync(dir,{recursive:true,force:true});}
});

test('Exa uses existing broker and constrained domain without falling back to another paid provider',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'notebook-exa-test-'));
  const path=join(dir,'fixture.py');
  const old=config.RESEARCH_SEARCH_VAULT_GET,original=globalThis.fetch;
  try{
    writeFileSync(path,'import sys\nassert sys.argv[1:]==["--raw","EXA_API_KEY"]\nprint("test-only-key")');
    config.RESEARCH_SEARCH_VAULT_GET=path;
    globalThis.fetch=async (url,init)=>{
      expect(String(url)).toBe('https://api.exa.ai/search');
      const body=JSON.parse(String(init?.body));
      expect(body.includeDomains).toEqual(['cbr.ru']);expect(body.type).toBe('lite');expect(body.numResults).toBe(4);
      return new Response(JSON.stringify({results:[{title:'Report',url:'https://cbr.ru/report'}],costDollars:{total:0.004}}));
    };
    const r=await searchResearchWeb('bank',4,{provider:'exa',domain:'cbr.ru'});
    expect(r.provider).toBe('exa');expect(r.costUsd).toBe(0.004);expect(r.hits).toHaveLength(1);
  }finally{globalThis.fetch=original;config.RESEARCH_SEARCH_VAULT_GET=old;rmSync(dir,{recursive:true,force:true});}
});
