import { afterAll, beforeAll, expect, test } from 'vitest';
import { withApiTestEnv } from './helpers.js';
import { notebooks, sources } from '../db/schema.js';

const env = withApiTestEnv();
const query = 'Сравни STaR, ExpeL и Reflexion: кто обучает модель?';
beforeAll(async () => {
  await env.install();
  const db = await env.getDb();
  db.insert(notebooks).values({ id: 'coverage', title: 'Coverage' }).run();
  const sql = await env.getRawSqlite();
  const insertVec = sql.prepare('INSERT INTO vec_chunks (embedding) VALUES (?)');
  const insertChunk = sql.prepare(`INSERT INTO chunks
    (vec_rowid,notebook_id,source_id,kind,title,url,content,ordinal) VALUES (?, 'coverage', ?, 'file', ?, NULL, ?, ?)`);
  const vector = Buffer.from(new Float32Array(1024).fill(0.1).buffer);
  for (const [id, title, size] of [
    ['star','STaR',23], ['expel','ExpeL: Experiential Learning',3], ['ref','01_Reflexion.md',1], ['irrelevant','An unrelated note',1],
  ] as const) {
    db.insert(sources).values({ id, notebookId: 'coverage', kind: 'file', title, status: 'ready' }).run();
    for (let i=0;i<size;i++) {
      const phrase = id === 'star' ? 'STaR STaR ExpeL модель обучает модель.' : id === 'ref' ?
        'Verbal reflections are stored in episodic memory.' : id === 'expel' ?
        'ExpeL learns from experiences and keeps insights.' : 'Weather forecast.';
      insertChunk.run(insertVec.run(vector).lastInsertRowid,id,title,phrase,i);
    }
  }
  env.mockOllama();
});
afterAll(async () => { await env.restore(); });

test('retrieves a fragment for each named source before repeating a work', async () => {
  const { retrieve, retrieveWithRerank } = await import('../vectordb/client.js');
  const { config } = await import('../config.js');
  const { resetRerankProvider } = await import('../lib/rerank/factory.js');
  config.RERANK_PROVIDER = 'noop';
  resetRerankProvider();
  for (const result of [await retrieve('coverage',query,5), await retrieveWithRerank('coverage',query,5)]) {
    expect(result).toHaveLength(5);
    expect(new Set(result.slice(0,3).map(row=>row.sourceId))).toEqual(new Set(['star','expel','ref']));
    expect(result.filter(row=>row.sourceId==='star')).toHaveLength(2);
  }
  resetRerankProvider();
});

test('named work outside the selected source scope is never included', async () => {
  const { retrieve } = await import('../vectordb/client.js');
  const result = await retrieve('coverage',query,5,['star','expel']);
  expect(new Set(result.map(row=>row.sourceId))).toEqual(new Set(['star','expel']));
  expect(result.every(row=>row.sourceId==='star'||row.sourceId==='expel')).toBe(true);
});
