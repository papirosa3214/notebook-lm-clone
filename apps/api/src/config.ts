import dotenv from 'dotenv';

// Tests must not inherit the production .env: it disables suggestions and
// registers providers whose keys only exist on the owner's machine. With
// NODE_ENV=test only `.env.test` is read, so `pnpm test` is reproducible on
// a clean checkout. Production behaviour is unchanged: same `.env`, same cwd.
dotenv.config({ path: process.env.NODE_ENV === 'test' ? '.env.test' : '.env' });
import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4001),
  HOST: z.string().default('0.0.0.0'),
  LOG_LEVEL: z.string().default('info'),

  // LLM providers (all optional; UI lets user pick)
  ANTHROPIC_API_KEY: z.string().optional(),
  OPENAI_API_KEY: z.string().optional(),
  OLLAMA_BASE_URL: z.string().url().default('http://192.168.1.110:11434'),

  OPENCODE_GO_PI_AUTH_FILE: z.string().optional(),
  SUBSCRIPTION_ORIGIN: z.string().url().optional(),
  CHATGPT_STATE_DIR: z.string().optional(),

  // MiniMax — Anthropic-совместимый прокси (см. ~/bin/claude-minimax).
  // По умолчанию тот же URL, что использует Claude-Code-обёртка.
  MINIMAX_API_KEY: z.string().optional(),
  MINIMAX_BASE_URL: z.string().url().default('https://api.minimax.io/anthropic'),

  // Embeddings (Ollama, same host as chat LLM)
  EMBEDDING_BASE_URL: z.string().url().default('http://192.168.1.110:11434'),
  EMBEDDING_MODEL: z.string().default('bge-m3-embed'),
  EMBEDDING_DIM: z.coerce.number().int().min(64).max(4096).default(1024),

  // Storage
  DB_PATH: z.string().default('./data/notebook.db'),

  // Research corpus (full texts of harvested sources, one JSONL per run).
  // Separate from the vector store on purpose: a citation needs a line number,
  // and re-indexing must not change the text a claim was checked against.
  CORPUS_DIR: z.string().default('./data/corpus'),

  // MCP servers the agent may use, JSON array:
  // [{"id":"zotero","url":"http://127.0.0.1:8081/mcp"},
  //  {"id":"files","command":"npx","args":["-y","@modelcontextprotocol/server-filesystem","/tmp"]}]
  MCP_SERVERS: z.string().optional(),
  // Optional absolute path to the owner-configured shared read-only web_search script.
  RESEARCH_SEARCH_BRIDGE: z.string().optional(),
  RESEARCH_SOURCE_REGISTRY: z.string().optional(),
  RESEARCH_SEARCH_VAULT_GET: z.string().optional(),
  RESEARCH_PDF_FALLBACK_PYTHON: z.string().optional(),

  // ASR (local Whisper). Used by the "YouTube → распознать" flow.
  // Default points at a locally-running whisper-server on the same host.
  WHISPER_BASE_URL: z.string().url().default('http://127.0.0.1:8000'),
  WHISPER_LANGUAGE: z.string().default('ru'),

  // Path to a Netscape-format cookies.txt for yt-dlp (optional). Пусто →
  // yt-dlp подхватит ~/.config/yt.cookies.txt, если файл есть. Куки нужны,
  // чтобы пройти бот-проверку YouTube «Sign in to confirm you're not a bot».
  YT_COOKIES_PATH: z.string().optional(),

  // Rerank provider. Pluggable so we can swap the slow LLM-rerank for a
  // TEI-hosted cross-encoder (bge-reranker-v2-m3) without touching the
  // retrieval pipeline. `llm` is the default and works without extra
  // infrastructure; `http` requires a TEI / FlagEmbedding / Infinity
  // server reachable at RERANK_HTTP_URL; `noop` disables rerank entirely
  // (RRF merge alone).
  RERANK_PROVIDER: z.enum(['llm', 'http', 'noop']).default('llm'),
  RERANK_HTTP_URL: z.string().url().optional(),
  RERANK_HTTP_MODEL: z.string().optional(),
  RERANK_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(30_000),

  // Audio Overview TTS provider. Pluggable; default 'noop' means
  // script-only mode (no audio is rendered, artifact has status='ready'
  // with audioFilename=null). Real engines (openai / mac-say / kokoro)
  // are stubbed in the factory and will land in subsequent commits.
  TTS_PROVIDER: z.enum(['noop', 'openai', 'mac-say', 'kokoro', 'local-qwen']).default('noop'),

  // Public base URL used to build share links. Falls back to a
  // relative path (`/shared/:token`) so dev still works without
  // configuring it. In Coolify / production set this to the public
  // origin (e.g. https://notebook.example.com).
  PUBLIC_BASE_URL: z.string().optional(),

  // Suggested follow-up questions after a chat answer. Off by
  // default in tests (faster) and on by default in dev/prod.
  // Set to 'false' on weak hardware to skip the second LLM call.
  SUGGESTIONS_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),

  // Deep Research agent — plan queries, search the web, ingest the
  // hits as real sources, synthesise a cited report. Needs outgoing
  // network to DuckDuckGo and the target sites; turn off in an
  // air-gapped deployment.
  DEEP_RESEARCH_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid environment configuration:');
  console.error(parsed.error.format());
  process.exit(1);
}

export const config = parsed.data;
export type Config = typeof config;