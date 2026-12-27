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
