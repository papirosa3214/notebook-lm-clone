import { recordRunEvent, readRunHistory } from '../lib/agent/runHistory.js';
import type { FastifyPluginAsync } from 'fastify';
import { eq } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import { getDb } from '../db/index.js';
import { notebooks, sources } from '../db/schema.js';
import { config } from '../config.js';
import { getProvider } from '../providers/index.js';
import { runAgent } from '../lib/agent/loop.js';
import { researcherTools } from '../lib/agent/tools.js';
import { researchMessages } from '../lib/agent/prompts.js';
import { checkAnswer, gateSummary, type RunCall } from '../lib/agent/gates.js';
import { corpusStats } from '../lib/agent/corpus.js';
import {
  closeMcpConnections,
  configuredMcpServers,
  connectMcpServers,
  mcpAgentTools,
} from '../lib/mcp/client.js';

/**
 * POST /api/notebooks/:id/research-agent
 *
 * The research agent: a model with seven tools that decides itself what to
 * read, what to keep and when the answer is ready. One SSE stream carries
 * every step, so the UI can show the work instead of a spinner.
 *
 * Distinct from /deep-research on purpose: that route is a fixed pipeline
 * (plan queries → search → ingest → synthesize). This route has no fixed
 * phases — the only fixed things are the step budget and the answer gate.
 */
interface AgentRequest {
  question: string;
  provider?: string;
  model?: string;
  /** hard cap on model turns; default 20, ceiling 20 */
  maxSteps?: number;
}

export const researchAgentRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Params: { id: string } }>('/api/notebooks/:id/research-runs', async (req, reply) => {
    const notebook = getDb().select().from(notebooks).where(eq(notebooks.id, req.params.id)).get();
    if (!notebook) return reply.code(404).send({ error: 'notebook not found' });
    return { runs: readRunHistory(req.params.id) };
  });

  app.post<{ Params: { id: string } }>('/api/notebooks/:id/research-agent', async (req, reply) => {
    const body = (req.body ?? {}) as AgentRequest;
    const question = typeof body.question === 'string' ? body.question.trim() : '';
    if (!question) return reply.code(400).send({ error: 'question is required' });

    const db = getDb();
    const notebook = db.select().from(notebooks).where(eq(notebooks.id, req.params.id)).get();
    if (!notebook) return reply.code(404).send({ error: 'notebook not found' });

    const providerId = (body.provider ?? notebook.defaultProvider) as
      | 'ollama'
      | 'anthropic'
      | 'openai'
      | 'minimax'
      | 'chatgpt'
      | 'opencode-go';
    const model = body.model ?? notebook.defaultModel;
    const provider = getProvider(providerId);
    if (provider.supportsTools === false) {
      return reply.code(409).send({
        error: `провайдер ${providerId} не поддерживает инструменты — выберите другой`,
      });
    }

    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const runId = nanoid(12);
    const send = (event: unknown) => {
      recordRunEvent(req.params.id, runId, event);
      if (!reply.raw.destroyed) reply.raw.write(`data: ${JSON.stringify(event)}\n\n`);
    };
    recordRunEvent(req.params.id, runId, { type: 'request', question, provider: providerId, model });
    const sourceTitles = db
      .select({ title: sources.title })
      .from(sources)
      .where(eq(sources.notebookId, req.params.id))
      .all()
      .map((row) => row.title);

    // `req.raw` fires `close` as soon as the request BODY is read, which is
    // before the model ever speaks — subscribing there aborted every run at
    // step 1 (owner 09.12.2026, live check: stream stopped after step_start,
    // no tool calls, no artifact). The response stream closing is the real
    // "client went away": abort only while it is still unfinished, and close
    // the model loop after our own `end()`.
    const abort = new AbortController();
    // IncomingMessage fires `close` even on a normal, fully read request —
    // that aborted every run before the model spoke. Only a real client
    // disconnect is an abort: Node reports it as `aborted` on the request.
    let finished = false;
    req.raw.on('aborted', () => {
      if (!finished) abort.abort();
    });

    let mcpConnections: Awaited<ReturnType<typeof connectMcpServers>> = [];
    try {
      // Live list of this run's tool calls: write_document gates the markdown it
      // is about to store against the sources actually read so far.
      const runCalls: RunCall[] = [];
      const tools = researcherTools({
        notebookId: req.params.id,
        runId,
        providerId,
        calls: () => runCalls,
      });
      send({ type: 'run', runId, steps: [], tools: tools.map((tool) => tool.definition.name) });

      // MCP servers add their own tools. A broken server is reported, not fatal.
      mcpConnections = await connectMcpServers(configuredMcpServers(), (serverId, error) => {
        send({ type: 'mcp_error', server: serverId, message: error.message });
      });
      for (const connection of mcpConnections) {
        tools.push(...mcpAgentTools(connection));
        send({
          type: 'mcp_connected',
          server: connection.server.id,
          tools: connection.tools.map((tool) => tool.name),
        });
      }

      const iterator = runAgent({
        provider: {
          chat: (request) =>
            provider.chat({
              providerId,
              model,
              messages: request.messages,
              context: [],
              temperature: request.temperature ?? 0.3,
              maxTokens: request.maxTokens ?? 2000,
              tools: request.tools,
            }),
        },
        messages: researchMessages(question, sourceTitles),
        tools,
        maxSteps: Math.min(Math.max(body.maxSteps ?? 20, 1), 20),
        onToolResult: (entry) => runCalls.push(entry),
        signal: abort.signal,
      });

      let next = await iterator.next();
      while (!next.done) {
        const event = next.value;
        if (event.type === 'text' && event.text) send({ type: 'token', step: event.step, text: event.text });
        if (event.type === 'step_start') send({ type: 'step', step: event.step, state: 'start' });
        if (event.type === 'tool_call' && event.call) {
          send({ type: 'tool_call', step: event.step, call: event.call });
        }
        if (event.type === 'tool_result' && event.call && event.result) {
          send({
            type: 'tool_result',
            step: event.step,
            call: event.call,
            ok: event.result.ok !== false,
            preview: event.result.content.slice(0, 600),
          });
        }
        next = await iterator.next();
      }

      const result = next.value;
      const gate = checkAnswer(result.text, result.calls);
      send({
        type: 'gate',
        ok: gate.ok,
        coverage: gate.coverage,
        problems: gate.problems,
        sourceTools: gate.sourceTools,
        summary: gateSummary(gate),
      });
      send({
        type: 'done',
        runId,
        steps: result.steps,
        truncated: result.truncated,
        toolCalls: result.calls.map((entry) => entry.call.name),
        corpus: corpusStats(runId),
        gatePassed: gate.ok,
      });
    } catch (error) {
      console.error('[research-agent] run failed:', (error as Error).message);
      if (!abort.signal.aborted) {
        send({ type: 'error', message: (error as Error).message });
      }
    } finally {
      recordRunEvent(req.params.id, runId, { type: 'closed', aborted: abort.signal.aborted });
      finished = true;
      await closeMcpConnections(mcpConnections);
      reply.raw.end();
    }
  });

  /** Corpus of one run, for the UI badge: what the agent actually kept. */
  app.get<{ Params: { id: string; runId: string } }>(
    '/api/notebooks/:id/research-agent/:runId/corpus',
    async (req, reply) => {
      if (!config.CORPUS_DIR) return reply.code(503).send({ error: 'corpus disabled' });
      return corpusStats(req.params.runId);
    },
  );
};
