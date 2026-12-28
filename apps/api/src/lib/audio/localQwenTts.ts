import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {promisify} from 'node:util';
import {mkdtemp,readFile,rm,stat,writeFile,rename} from 'node:fs/promises';
import {tmpdir,homedir} from 'node:os';
import {join,dirname} from 'node:path';
import type {TtsProvider,TtsRequest,TtsResult} from './tts.js';
const exec=promisify(execFile);
const URL='http://127.0.0.1:8768/v1/audio/speech';
const validVoice=/^[a-z][a-z0-9_-]{0,40}$/;
/** Use the existing VM-to-Windows private TTS relay. No cloud fallback,
 * no overlapping inference requests, actual audio assembled in spoken order. */
export class LocalQwenTtsProvider implements TtsProvider {
  readonly id='local-qwen';
  constructor(private readonly opts:{tokenFile?:string;voices?:{SCRIPT:string;MIRA:string};request?:typeof fetch}={}){}
  async synthesize(req:TtsRequest):Promise<TtsResult>{
    const voices={SCRIPT:'podcast-host',MIRA:'podcast-guest',...this.opts.voices,...req.voices};
    if(!validVoice.test(voices.SCRIPT)||!validVoice.test(voices.MIRA)||voices.SCRIPT===voices.MIRA)throw new Error('Для подкаста нужны два разных локальных голоса');
    const token=(await readFile(this.opts.tokenFile??join(homedir(),'.config/taskflow-tts/bridge-token'),'utf8')).trim();
    if(!/^[a-f0-9]{64}$/.test(token))throw new Error('Локальный TTS не настроен');
    const spoken=req.lines.filter(l=>l.speaker!=='STAGE'&&l.text.trim());
    if(!spoken.some(l=>l.speaker==='SCRIPT')||!spoken.some(l=>l.speaker==='MIRA'))throw new Error('Сценарий должен содержать обоих ведущих');
    if(spoken.length>180)throw new Error('Слишком много реплик; сократите эпизод');
    const temp=await mkdtemp(join(tmpdir(),'notebook-qwen-tts-'));
    const outTemp=join(dirname(req.outputPath),`.audio-${randomUUID()}.mp3`);
    const files:string[]=[];
    // Bound a single line to a safe payload without dropping paragraphs.
    const split=(text:string)=>{const words=text.replace(/\[\d+\]/g,'').trim().split(/\s+/);const result:string[]=[];let current='';for(const word of words){if(word.length>1000)throw new Error('Слишком длинное слово в сценарии');if(current&&current.length+word.length+1>600){result.push(current);current='';}current+=(current?' ':'')+word;}if(current)result.push(current);return result;};
    try{
      for(const line of req.lines){
        if(line.speaker==='STAGE')continue; // do not read stage directions aloud
        for(const text of split(line.text)){
          const response=await (this.opts.request??fetch)(URL,{method:'POST',headers:{'Authorization':'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({input:text,voice:voices[line.speaker]}),signal:AbortSignal.timeout(300000)});
          if(!response.ok)throw new Error(`Локальный TTS недоступен (HTTP ${response.status})`);
          const bytes=Buffer.from(await response.arrayBuffer());
          if(bytes.length<44||bytes.length>20*1024*1024||bytes.toString('ascii',0,4)!=='RIFF'||bytes.toString('ascii',8,12)!=='WAVE')throw new Error('Синтезатор вернул некорректный WAV');
          const raw=join(temp,`${files.length}.wav`);await writeFile(raw,bytes,{mode:0o600});
          const normalized=join(temp,`${files.length}-normalized.wav`);
          await exec('ffmpeg',['-hide_banner','-loglevel','error','-y','-i',raw,'-af','apad=pad_dur=0.25','-ar','24000','-ac','1','-c:a','pcm_s16le',normalized],{timeout:30000});
          await rm(raw);files.push(normalized);
        }
      }
      if(!files.length)throw new Error('Нет озвученных реплик');
      const list=join(temp,'list.txt');await writeFile(list,files.map((_,i)=>`file '${i}-normalized.wav'`).join('\n'));
      await exec('ffmpeg',['-hide_banner','-loglevel','error','-y','-f','concat','-safe','1','-i',list,'-c:a','libmp3lame','-b:a','96k',outTemp],{timeout:180000});
      const {stdout}=await exec('ffprobe',['-v','error','-show_entries','format=duration','-of','default=noprint_wrappers=1:nokey=1',outTemp],{timeout:15000});
      const durationSec=Number(stdout.trim()),bytes=(await stat(outTemp)).size;
      if(!Number.isFinite(durationSec)||durationSec<=0||bytes<=0)throw new Error('Не удалось собрать аудио');
      await rename(outTemp,req.outputPath);
      return {durationSec,bytes};
    }finally{await rm(temp,{recursive:true,force:true});await rm(outTemp,{force:true});}
  }
}
