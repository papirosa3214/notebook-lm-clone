import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {homedir} from 'node:os';
import {timingSafeEqual} from 'node:crypto';
import type {FastifyRequest,FastifyReply} from 'fastify';
export async function requireKnowledgeOwner(req:FastifyRequest,reply:FastifyReply){
  let token='';
  try{token=(await readFile(process.env.NOTEBOOK_MCP_OWNER_TOKEN_FILE||join(homedir(),'.config/notebook-lm-mcp/owner-token'),'utf8')).trim();}catch{return reply.code(503).send({error:'Owner library access unavailable'});}
  const got=Buffer.from(req.headers.authorization??''),expected=Buffer.from('Bearer '+token);
  if(!/^[a-f0-9]{64}$/.test(token)||got.length!==expected.length||!timingSafeEqual(got,expected))return reply.code(401).send({error:'Unauthorized'});
}
