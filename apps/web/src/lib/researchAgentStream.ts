/** Events streamed by POST /api/notebooks/:id/research-agent. */
export interface AgentToolCall {
  id: string;
  name: string;
  arguments: string;
}

export type ResearchAgentEvent =
  | { type: 'run'; runId: string; tools: string[] }
  | { type: 'step'; step: number; state: 'start' }
  | { type: 'token'; step?: number; text: string }
  | { type: 'tool_call'; step?: number; call: AgentToolCall }
  | {
      type: 'tool_result';
      step?: number;
      call: AgentToolCall;
      ok: boolean;
      preview: string;
    }
  | { type: 'gate'; ok: boolean; coverage: number; problems: string[]; sourceTools: string[]; summary: string }
  | { type: 'mcp_connected'; server: string; tools: string[] }
  | { type: 'mcp_error'; server: string; message: string }
  | {
      type: 'done';
      runId: string;
      steps: number;
      truncated: boolean;
      toolCalls: string[];
      corpus: { items: number; chars: number };
      gatePassed: boolean;
    }
  | { type: 'error'; message: string };

export interface ResearchAgentStreamHandle {
  promise: Promise<{
    runId: string;
    steps: number;
    truncated: boolean;
    corpus: { items: number; chars: number };
    gatePassed: boolean;
  }>;
  abort: () => void;
}

/**
 * Read the agent's SSE stream.
 *
 * Same framing as the deep-research stream: frames separated by a blank line,
 * one `data:` line each. The run ends on `done` or `error`, and a stream that
 * closes without either is a real failure — not an empty result.
 */
export function openResearchAgentStream(
  notebookId: string,
  body: { question: string; provider?: string; model?: string; maxSteps?: number },
  onEvent: (event: ResearchAgentEvent) => void,
): ResearchAgentStreamHandle {
  const controller = new AbortController();
  const promise = (async () => {
    const res = await fetch(`/api/notebooks/${notebookId}/research-agent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => '');
      throw new Error(`агент недоступен: HTTP ${res.status} ${text}`.trim());
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let final: {
      runId: string;
      steps: number;
      truncated: boolean;
      corpus: { items: number; chars: number };
      gatePassed: boolean;
    } | null = null;
    let sseError: string | null = null;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf('\n\n')) !== -1) {
        const block = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        const dataLine = block.split('\n').find((line) => line.startsWith('data:'));
        if (!dataLine) continue;
        try {
          const payload = JSON.parse(dataLine.slice(5).trim()) as ResearchAgentEvent;
          if (payload.type === 'done') {
            final = {
              runId: payload.runId,
              steps: payload.steps,
              truncated: payload.truncated,
              corpus: payload.corpus,
              gatePassed: payload.gatePassed,
            };
          } else if (payload.type === 'error') {
            sseError = payload.message;
          }
          onEvent(payload);
        } catch {
          // ignore malformed frame
        }
      }
      if (final !== null || sseError !== null) break;
    }
    if (sseError !== null) throw new Error(sseError);
    if (final === null) throw new Error('поток агента закрылся без события done');
    return final;
  })();
  return { promise, abort: () => controller.abort() };
}
