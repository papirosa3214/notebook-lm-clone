import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { ToolDefinition } from '@notebook/shared/providers';
import { config } from '../../config.js';
import type { AgentTool, AgentToolResult } from '../agent/loop.js';

/**
 * MCP client: turns a connected MCP server into agent tools.
 *
 * Written against the protocol, not against an SDK: the API package has no
 * MCP dependency, and the protocol surface a client needs is three calls —
 * `initialize`, `tools/list`, `tools/call`. Keeping it here means adding
 * Zotero or PubMed is a config line, not a lockfile change.
 *
 * Transports:
 *  - stdio: a local command, newline-delimited JSON-RPC on stdin/stdout;
 *  - streamable HTTP: POST JSON-RPC, answer as `application/json` or SSE.
 */

export interface McpServerConfig {
  /** stable id used as the tool-name prefix: `<id>__<tool>` */
  id: string;
  command?: string;
  args?: string[];
  url?: string;
  headers?: Record<string, string>;
  disabled?: boolean;
}

export interface McpConnection {
  server: McpServerConfig;
  tools: ToolDefinition[];
  /** call one remote tool by its local (prefixed) name */
  call(name: string, args: Record<string, unknown>): Promise<AgentToolResult>;
  close(): Promise<void>;
}

const PROTOCOL_VERSION = '2025-06-18';
const CONNECT_TIMEOUT_MS = 10_000;
const CALL_TIMEOUT_MS = 60_000;

/** Parse MCP_SERVERS: a JSON array, or an empty list when unset/broken. */
export function parseMcpServers(raw: string | undefined): McpServerConfig[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is McpServerConfig => {
      if (!item || typeof item !== 'object') return false;
      const cfg = item as McpServerConfig;
      if (typeof cfg.id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(cfg.id)) return false;
      return typeof cfg.command === 'string' || typeof cfg.url === 'string';
    });
  } catch {
    return [];
  }
}

interface JsonRpcResponse {
  id?: number | string;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

/** Minimal JSON-RPC 2.0 channel with one request in flight at a time. */
class Channel {
  private nextId = 1;
  private pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();

  constructor(private readonly sendRaw: (message: unknown) => void) {}

  request(method: string, params: Record<string, unknown>, timeoutMs = CALL_TIMEOUT_MS): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    const payload = { jsonrpc: '2.0', id, method, params };
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method}: нет ответа за ${Math.round(timeoutMs / 1000)} с`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.sendRaw(payload);
    });
  }

  /** Feed one parsed JSON-RPC message from the server. */
  receive(message: JsonRpcResponse): void {
    if (typeof message.id !== 'number') return; // notification: nothing to do
    const slot = this.pending.get(message.id);
    if (!slot) return;
    this.pending.delete(message.id);
    clearTimeout(slot.timer);
    if (message.error) slot.reject(new Error(message.error.message));
    else slot.resolve(message.result ?? {});
  }

  failAll(error: Error): void {
    for (const slot of this.pending.values()) {
      clearTimeout(slot.timer);
      slot.reject(error);
    }
    this.pending.clear();
  }
}

async function handshake(channel: Channel, serverId: string): Promise<ToolDefinition[]> {
  await channel.request('initialize', {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: 'notebook-lm-clone', version: '0.1.0' },
  }, CONNECT_TIMEOUT_MS);
  // The protocol asks the client to confirm; servers that do not expect it ignore it.
  channel.request('notifications/initialized', {}).catch(() => undefined);
  const listed = await channel.request('tools/list', {}, CONNECT_TIMEOUT_MS);
  const tools = Array.isArray(listed.tools) ? listed.tools : [];
  return tools
    .map((raw) => raw as { name?: string; description?: string; inputSchema?: Record<string, unknown> })
    .filter((tool) => typeof tool.name === 'string' && tool.name)
    .map((tool) => ({
      name: `${serverId}__${tool.name}`,
      description: tool.description ?? `${tool.name} (${serverId})`,
      parameters: tool.inputSchema ?? { type: 'object', properties: {} },
    }));
}

/** stdio transport: one JSON-RPC message per line. */
async function connectStdio(server: McpServerConfig): Promise<McpConnection> {
  const child: ChildProcessWithoutNullStreams = spawn(server.command!, server.args ?? [], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const channel = new Channel((message) => child.stdin.write(`${JSON.stringify(message)}\n`));
  child.on('exit', (code) => channel.failAll(new Error(`MCP ${server.id}: процесс завершился (код ${code})`)));

  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try {
        channel.receive(JSON.parse(line) as JsonRpcResponse);
      } catch {
        // servers may log to stdout; a non-JSON line is not a protocol error
      }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', () => undefined); // drained so the pipe cannot block

  const tools = await handshake(channel, server.id);
  return connectionFor(server, tools, channel, async () => {
    child.kill();
  });
}

/** Streamable HTTP transport: POST one JSON-RPC message per request. */
async function connectHttp(server: McpServerConfig): Promise<McpConnection> {
  const url = server.url!;
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...(server.headers ?? {}),
  };
  const post = async (message: unknown): Promise<unknown> => {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`MCP ${server.id}: HTTP ${res.status}`);
    const type = res.headers.get('content-type') ?? '';
    if (type.includes('text/event-stream')) {
      // SSE answer: take the last complete data frame.
      const text = await res.text();
      const frames = text.split(/\r?\n\r?\n/);
      for (const frame of frames) {
        const data = frame
          .split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trim())
          .join('\n');
        if (!data) continue;
        try {
          const parsed = JSON.parse(data) as JsonRpcResponse;
          if (parsed.result || parsed.error) return parsed;
        } catch {
          // keep looking
        }
      }
      return null;
    }
    return (await res.json()) as JsonRpcResponse;
  };

  const channel = new Channel((message) => {
    void post(message).then((reply) => {
      if (reply) channel.receive(reply as JsonRpcResponse);
    });
  });
  const tools = await handshake(channel, server.id);
  return connectionFor(server, tools, channel, async () => undefined);
}

function connectionFor(
  server: McpServerConfig,
  tools: ToolDefinition[],
  channel: Channel,
  shutdown: () => Promise<void>,
): McpConnection {
  const remoteNames = new Map(tools.map((tool) => [tool.name, tool.name.slice(server.id.length + 2)]));
  return {
    server,
    tools,
    async call(localName, args) {
      const remote = remoteNames.get(localName) ?? localName;
      const result = await channel.request('tools/call', { name: remote, arguments: args });
      const content = Array.isArray(result.content) ? result.content : [];
      const text = content
        .map((part) => {
          const block = part as { type?: string; text?: string };
          return block.type === 'text' && typeof block.text === 'string'
            ? block.text
            : `[${block.type ?? 'unknown'} block]`;
        })
        .join('\n');
      return { content: text || '(пусто)', ok: result.isError !== true };
    },
    close: async () => {
      channel.failAll(new Error('MCP connection closed'));
      await shutdown();
    },
  };
}

/**
 * Connect every configured server. A server that fails is reported and
 * skipped: one broken MCP server must not take the research turn down.
 */
export async function connectMcpServers(
  raw: string | undefined,
  onError: (serverId: string, error: Error) => void = () => undefined,
): Promise<McpConnection[]> {
  const servers = parseMcpServers(raw).filter((server) => !server.disabled);
  const settled = await Promise.allSettled(
    servers.map((server) => (server.url ? connectHttp(server) : connectStdio(server))),
  );
  const live: McpConnection[] = [];
  settled.forEach((outcome, index) => {
    const server = servers[index];
    if (!server) return;
    if (outcome.status === 'fulfilled') live.push(outcome.value);
    else onError(server.id, outcome.reason as Error);
  });
  return live;
}

/** Wrap an MCP connection's tools as agent tools. */
export function mcpAgentTools(connection: McpConnection): AgentTool[] {
  return connection.tools.map((tool) => ({
    definition: tool,
    async run(args: Record<string, unknown>): Promise<AgentToolResult> {
      return connection.call(tool.name, args);
    },
  }));
}

/** Configured servers; read per turn so an env change needs no restart. */
export function configuredMcpServers(): string | undefined {
  return config.MCP_SERVERS;
}

/** Close connections quietly: a research turn must not leak child processes. */
export async function closeMcpConnections(connections: McpConnection[]): Promise<void> {
  await Promise.all(connections.map((connection) => connection.close().catch(() => undefined)));
}
