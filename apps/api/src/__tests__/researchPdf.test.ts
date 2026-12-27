import {afterEach,expect,it,vi} from 'vitest';
import {extractPdf,extractResearchPdf} from '../extractors/index.js';
import {config} from '../config.js';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fetchUrlToMarkdown} from '../extractors/url.js';

function document(): Buffer {
  const stream='BT /F1 14 Tf 40 700 Td (Research report 2027: 25 percent.) Tj ET';
  const objects=[
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
  ];
  let pdf='%PDF-1.4\n';
  const offsets=[0];
  objects.forEach((value,i)=>{offsets.push(Buffer.byteLength(pdf));pdf+=`${i+1} 0 obj\n${value}\nendobj\n`;});
  const xref=Buffer.byteLength(pdf);
  pdf+=`xref\n0 ${objects.length+1}\n0000000000 65535 f \n`+offsets.slice(1).map(n=>String(n).padStart(10,'0')+' 00000 n \n').join('')+`trailer\n<< /Size ${objects.length+1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf);
}
afterEach(()=>vi.unstubAllGlobals());
it('uses pdf-parse v2 and extracts actual PDF text',async()=>{
  expect(await extractPdf(document())).toContain('Research report 2027: 25 percent.');
});
it('URL research ingests the PDF text rather than binary HTML',async()=>{
  vi.stubGlobal('fetch',vi.fn(async()=>new Response(new Uint8Array(document()),{headers:{'Content-Type':'application/pdf'}})));
  const result=await fetchUrlToMarkdown('https://example.org/report.pdf');
  expect(result.markdown).toContain('Research report 2027: 25 percent.');
});
it('rejects a fake PDF rather than indexing a gateway error',async()=>{
  vi.stubGlobal('fetch',vi.fn(async()=>new Response('<html>Blocked</html>',{headers:{'Content-Type':'application/pdf'}})));
  await expect(fetchUrlToMarkdown('https://example.org/report.pdf')).rejects.toThrow('did not return a PDF');
});

it('uses the bounded configured fallback only if the fast PDF parser fails',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'mock-docling-'));
  const mock=join(dir,'python');
  const old=config.RESEARCH_PDF_FALLBACK_PYTHON;
  try{
    writeFileSync(mock,'#!/bin/sh\nprintf "%s\\n" "'+'Recovered table and source data. '.repeat(10)+'"\n',{mode:0o700});
    config.RESEARCH_PDF_FALLBACK_PYTHON=mock;
    const text=await extractResearchPdf(Buffer.from('invalid PDF'));
    expect(text).toContain('Recovered table and source data');
  }finally{config.RESEARCH_PDF_FALLBACK_PYTHON=old;rmSync(dir,{recursive:true,force:true});}
});
