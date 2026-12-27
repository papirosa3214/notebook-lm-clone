/**
 * Extract text from various file formats. All return markdown-ish text
 * (plain paragraphs separated by blank lines) — Ragflow's naive splitter
 * works best on flat text, so we keep it simple here.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp,writeFile,rm } from 'node:fs/promises';
import { isAbsolute,join } from 'node:path';
import { tmpdir } from 'node:os';
import { config } from '../config.js';

const PDF_PARSE_TIMEOUT_MS = 30_000;

export async function extractPdf(buffer: Buffer): Promise<string> {
  // The installed pdf-parse v2 has a named PDFParse class (not v1's default function).
  const { PDFParse } = await import('pdf-parse');
  const parser = new PDFParse({data: new Uint8Array(buffer)});
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('pdf-parse timeout')), PDF_PARSE_TIMEOUT_MS);
    });
    const parsed = await Promise.race([parser.getText(), timeout]);
    const text = normalizeText(parsed.text);
    if (!text) throw new Error('PDF has no extractable text; OCR is required');
    return text;
  } finally {
    if (timer) clearTimeout(timer);
    await parser.destroy();
  }
}

/** Research-only parser routing: fast PDF text extraction first; a bounded
 * local Docling fallback uses the owner's existing offline models only if
 * the ordinary parser has no usable text. No extra storage or LLM calls. */
export async function extractResearchPdf(buffer:Buffer):Promise<string>{
  let first='';
  try{first=await extractPdf(buffer);if(first.length>=150)return first;}catch{/* try configured fallback */}
  const python=config.RESEARCH_PDF_FALLBACK_PYTHON;
  if(!python || !isAbsolute(python)){if(first.trim())return first;throw new Error('PDF has no usable text; OCR/structured extraction required');}
  const dir=await mkdtemp(join(tmpdir(),'notebook-pdf-'));
  try{
    const pdf=join(dir,'source.pdf');await writeFile(pdf,buffer);
    const script='import sys\nfrom docling.document_converter import DocumentConverter\nresult=DocumentConverter().convert(sys.argv[1])\nprint(result.document.export_to_markdown())';
    const result=await promisify(execFile)(python,['-c',script,pdf],{
      timeout:120000,maxBuffer:8*1024*1024,
      env:{...process.env,HF_HUB_OFFLINE:'1',TRANSFORMERS_OFFLINE:'1',OMP_NUM_THREADS:'2',TOKENIZERS_PARALLELISM:'false'},
    });
    const text=normalizeText(result.stdout);
    if(text.length<150)throw new Error('no useful text');
    return text;
  }catch{throw new Error('PDF not extracted: text parser and bounded offline Docling fallback failed');}
  finally{await rm(dir,{recursive:true,force:true});}
}

export async function extractDocx(buffer: Buffer): Promise<string> {
  const mammoth = (await import('mammoth')) as unknown as {
    extractRawText: (input: { buffer: Buffer }) => Promise<{ value: string }>;
  };
  const { value } = await mammoth.extractRawText({ buffer });
  return normalizeText(value);
}

export async function extractPlainText(buffer: Buffer): Promise<string> {
  return normalizeText(buffer.toString('utf-8'));
}

function normalizeText(raw: string): string {
  return raw
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[ \t]+\n/g, '\n')         // trailing spaces
    .replace(/\n{3,}/g, '\n\n')          // collapse blank lines
    .replace(/[ \t]{2,}/g, ' ')          // collapse runs of spaces
    .trim();
}
