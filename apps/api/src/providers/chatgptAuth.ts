import { createHash, createPublicKey, randomBytes, randomUUID, timingSafeEqual, verify, type JsonWebKey } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { config } from '../config.js';

const issuer = 'https://auth.openai.com';
const resource = 'https://api.openai.com/v1';
const directScope = 'chatgpt.tokens.use.direct';
const requiredScopes = ['openid', 'profile', 'email', 'offline_access', 'resource.invoke', directScope];
type TokenResponse = { access_token: string; refresh_token?: string; id_token?: string; expires_in: number; scope?: string };
type Account = { subject: string; clientId: string; access: string; refresh: string; expiresAt: number; scopes: string[] };
type Attempt = { state: string; nonce: string; verifier: string; callback: string; expires: number; clientId?: string; subject?: string };
const random = () => randomBytes(32).toString('base64url');

export function disabled() {
  const origin = config.SUBSCRIPTION_ORIGIN ? new URL(config.SUBSCRIPTION_ORIGIN) : undefined;
  return !config.CHATGPT_STATE_DIR || !origin || origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1';
}
function dir() {
  if (!config.CHATGPT_STATE_DIR || disabled()) throw new Error('Вход ChatGPT не настроен');
  return config.CHATGPT_STATE_DIR;
}
async function account(): Promise<Account | undefined> {
  if (disabled()) return undefined;
  try { return JSON.parse(await readFile(join(dir(), 'account.json'), 'utf8')); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw e; }
}
export async function accountConnected() {
  const a = await account();
  return !!a?.refresh && a.scopes.includes(directScope);
}
async function save(a: Account) {
  const tmp = join(dir(), 'account.' + randomUUID() + '.tmp');
  await writeFile(tmp, JSON.stringify(a), { mode: 0o600, flag: 'wx' });
  await rename(tmp, join(dir(), 'account.json'));
}
async function hostId() {
  const path = join(dir(), 'host-id');
  await mkdir(dir(), { recursive: true, mode: 0o700 });
  await writeFile(path, 'urn:uuid:' + randomUUID(), { flag: 'wx', mode: 0o600 })
    .catch(e => { if (e.code !== 'EEXIST') throw e; });
  return (await readFile(path, 'utf8')).trim();
}

let pending: Attempt | undefined;
export async function signIn() {
  if (disabled()) throw new Error('Вход ChatGPT не настроен');
  const current = await account();
  const a: Attempt = { state: random(), nonce: random(), verifier: random(), expires: Date.now() + 600_000,
    callback: new URL('/api/auth/callback', config.SUBSCRIPTION_ORIGIN).toString(),
    clientId: current?.clientId, subject: current?.subject };
  const url = new URL(issuer + '/api/accounts/authorize');
  url.search = new URLSearchParams({
    client_id: a.clientId ?? 'dynamic_agent_client',
    ...(!a.clientId ? { agent_name_hint: 'NotebookLM Clone' } : {}),
    ext_agent_host_id: await hostId(), response_type: 'code', redirect_uri: a.callback,
    scope: requiredScopes.join(' '), resource, state: a.state, nonce: a.nonce,
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(a.verifier).digest('base64url'),
  }).toString();
  pending = a;
  return { url: url.toString(), state: a.state };
}
function equal(left?: string, right?: string) {
  return !!left && !!right && left.length === right.length &&
    Buffer.byteLength(left) === Buffer.byteLength(right) &&
    timingSafeEqual(Buffer.from(left), Buffer.from(right));
}
async function exchange(params: Record<string, string>): Promise<TokenResponse> {
  const r = await fetch(issuer + '/api/accounts/oauth/token', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...params, resource }), redirect: 'error', signal: AbortSignal.timeout(12_000),
  });
  if (!r.ok) throw new Error('ChatGPT отклонил вход или обновление сессии (HTTP ' + r.status + ')');
  const t = await r.json() as TokenResponse;
  if (!t.access_token || !Number.isFinite(t.expires_in) || t.expires_in <= 0) throw new Error('Нет действующего токена ChatGPT');
  return t;
}
async function validateIdToken(token: string, a: Attempt, clientId: string) {
  const [head, body, signature, extra] = token.split('.');
  if (!head || !body || !signature || extra !== undefined) throw new Error('Некорректный ID-токен ChatGPT');
  const header = JSON.parse(Buffer.from(head, 'base64url').toString());
  if (header.alg !== 'RS256' || typeof header.kid !== 'string') throw new Error('Неизвестный ключ ChatGPT');
  const r = await fetch(issuer + '/.well-known/jwks.json', { redirect: 'error', signal: AbortSignal.timeout(6000) });
  if (!r.ok) throw new Error('Ключи OpenAI недоступны');
  const jwk = (await r.json() as { keys: (JsonWebKey & { kid?: string })[] }).keys.find((k: { kid?: string; kty?: string }) => k.kid === header.kid && k.kty === 'RSA');
  if (!jwk || !verify('RSA-SHA256', Buffer.from(head + '.' + body),
    createPublicKey({ key: jwk as JsonWebKey, format: 'jwk' }), Buffer.from(signature, 'base64url'))) {
    throw new Error('Подпись OpenAI не прошла проверку');
  }
  const claims = JSON.parse(Buffer.from(body, 'base64url').toString());
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (claims.iss !== issuer || !audiences.includes(clientId) ||
      (audiences.length > 1 && claims.azp !== clientId) ||
      !Number.isFinite(claims.exp) || claims.exp * 1000 <= Date.now() ||
      !equal(typeof claims.nonce === 'string' ? claims.nonce : undefined, a.nonce) ||
      typeof claims.sub !== 'string' || (a.subject && a.subject !== claims.sub)) {
    throw new Error('Вход ChatGPT не соответствует запросу NotebookLM');
  }
  return claims.sub as string;
}
export async function finishSignIn(query: Record<string, string | undefined>, cookie?: string) {
  const a = pending;
  if (!a || a.expires < Date.now() || !equal(a.state, query.state) || !equal(a.state, cookie)) {
    throw new Error('Ссылка на вход просрочена или не совпадает. Начните вход заново.');
  }
  pending = undefined;
  if (query.error || !query.code) throw new Error('Вход ChatGPT не завершён');
  const clientId = query.client_id ?? a.clientId;
  if (!clientId || !/^oaiapp_[A-Za-z0-9_-]+$/.test(clientId) || (a.clientId && a.clientId !== clientId)) {
    throw new Error('OpenAI не выдал правильный идентификатор приложения');
  }
  const t = await exchange({ grant_type: 'authorization_code', client_id: clientId, code: query.code,
    code_verifier: a.verifier, redirect_uri: a.callback });
  const scopes = t.scope?.split(/\s+/) ?? [];
  if (!t.id_token || !t.refresh_token || !scopes.includes(directScope) || !scopes.includes('resource.invoke')) {
    throw new Error('Подписка ChatGPT не разрешила доступ NotebookLM к моделям');
  }
  const subject = await validateIdToken(t.id_token, a, clientId);
  await save({ subject, clientId, access: t.access_token, refresh: t.refresh_token,
    expiresAt: Date.now() + t.expires_in * 1000, scopes });
}

let refreshing: Promise<string> | undefined;
export async function planAccessToken(): Promise<string> {
  const a = await account();
  if (!a?.refresh || !a.scopes.includes(directScope)) throw new Error('На главном экране нажмите «Войти через ChatGPT»');
  if (a.expiresAt > Date.now() + 60_000) return a.access;
  if (!refreshing) refreshing = exchange({
    grant_type: 'refresh_token', client_id: a.clientId, refresh_token: a.refresh,
  }).then(async t => {
    const scopes = t.scope?.split(/\s+/) ?? a.scopes;
    if (!scopes.includes(directScope) || !scopes.includes('resource.invoke')) throw new Error('Войдите через ChatGPT заново');
    await save({ ...a, access: t.access_token, refresh: t.refresh_token ?? a.refresh,
      expiresAt: Date.now() + t.expires_in * 1000, scopes });
    return t.access_token;
  }).finally(() => { refreshing = undefined; });
  return refreshing;
}
