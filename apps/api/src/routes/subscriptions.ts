import type { FastifyPluginAsync } from 'fastify';
import { config } from '../config.js';
import { accountConnected, disabled, finishSignIn, signIn } from '../providers/chatgptAuth.js';

const callback = '/api/auth/callback';
const cookieName = 'notebook_chatgpt_signin';
const cookieBase = cookieName + '=';
const cookieFlags = '; HttpOnly; SameSite=Lax; Path=' + callback;

export const subscriptionsRoutes: FastifyPluginAsync = async (app) => {
  app.get('/api/subscriptions', async (_req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return { chatgptEnabled: !disabled(), chatgptConnected: await accountConnected(),
      openCodeGoEnabled: !!config.OPENCODE_GO_PI_AUTH_FILE };
  });
  if (disabled()) return;

  // The browser's empty sign-in form still carries the HTML form content type.
  // Scope the parser to these routes; the sign-in endpoint does not read form fields.
  app.addContentTypeParser('application/x-www-form-urlencoded', {
    parseAs: 'string',
    bodyLimit: 1024,
  }, (_request, _body, done) => done(null, undefined));

  app.post('/api/subscriptions/chatgpt/connect', async (req, reply) => {
    if (req.headers.origin !== config.SUBSCRIPTION_ORIGIN) return reply.code(403).send({ error: 'Forbidden' });
    const data = await signIn();
    return reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer')
      .header('Set-Cookie', cookieBase + data.state + cookieFlags + '; Max-Age=600')
      .code(303).redirect(data.url);
  });
  app.get<{ Querystring: Record<string, string | undefined> }>(callback, async (req, reply) => {
    reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer')
      .header('Set-Cookie', cookieBase + cookieFlags + '; Max-Age=0');
    // Avoid logging callback URLs, which carry a short-lived authorization code.
    const cookie = req.headers.cookie?.split(';').map(x => x.trim())
      .find(x => x.startsWith(cookieBase))?.slice(cookieBase.length);
    try {
      await finishSignIn(req.query, cookie);
      return reply.code(303).redirect('/?chatgpt=connected');
    } catch (e) {
      const expected = e instanceof Error && !/fetch|ECONN|Timeout/i.test(e.message) &&
        /^(Ссылка на вход|Вход ChatGPT|OpenAI не выдал|ChatGPT отклонил|Подписка ChatGPT)/.test(e.message);
      return reply.type('text/plain; charset=utf-8').code(400).send(expected ? e.message :
        'Не удалось подтвердить вход ChatGPT. Вернитесь в NotebookLM и попробуйте снова.');
    }
  });
};
