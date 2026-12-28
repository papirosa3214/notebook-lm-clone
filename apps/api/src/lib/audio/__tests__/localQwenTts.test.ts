import {describe,it,expect} from 'vitest';
import {mkdtemp,writeFile,rm,stat} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {LocalQwenTtsProvider} from '../localQwenTts.js';
function wave(){const b=Buffer.alloc(44+4800);b.write('RIFF',0);b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);b.writeUInt32LE(24000,24);b.writeUInt32LE(48000,28);b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(4800,40);return b;}
describe('local Qwen TTS',()=>{
 it('renders two voices in order, never vocalizes citation markers or stage directions, writes a valid MP3',async()=>{
   const d=await mkdtemp(join(tmpdir(),'local-tts-test-'));try{
     const key=join(d,'token'),output=join(d,'episode.mp3');await writeFile(key,'a'.repeat(64));
     const calls:any[]=[];const request=async (url:any,init:any)=>{expect(url).toBe('http://127.0.0.1:8768/v1/audio/speech');expect(init.headers.Authorization).toBe('Bearer '+'a'.repeat(64));calls.push(JSON.parse(init.body));return new Response(wave());};
     const provider=new LocalQwenTtsProvider({tokenFile:key,request:request as typeof fetch});
     const result=await provider.synthesize({outputPath:output,lines:[{speaker:'SCRIPT',text:'Вопрос [1].'},{speaker:'STAGE',text:'Пауза'},{speaker:'MIRA',text:'Ответ [2].'}]});
     expect(calls.map(x=>x.voice)).toEqual(['podcast-host','podcast-guest']);expect(calls.every(x=>!String(x.input).includes('['))).toBe(true);expect(result.durationSec).toBeGreaterThan(0);expect((await stat(output)).size).toBe(result.bytes);
   }finally{await rm(d,{recursive:true,force:true});}
 });
 it('reports an unavailable synthesizer instead of falling back to cloud or silent audio',async()=>{
   const d=await mkdtemp(join(tmpdir(),'local-tts-test-'));try{
     const key=join(d,'token'),output=join(d,'episode.mp3');await writeFile(key,'a'.repeat(64));
     const provider=new LocalQwenTtsProvider({tokenFile:key,request:(async()=>new Response('busy',{status:503})) as typeof fetch});
     await expect(provider.synthesize({outputPath:output,lines:[{speaker:'SCRIPT',text:'Вопрос'},{speaker:'MIRA',text:'Ответ'}]})).rejects.toThrow('HTTP 503');
     await expect(stat(output)).rejects.toThrow();
   }finally{await rm(d,{recursive:true,force:true});}
 });
});
