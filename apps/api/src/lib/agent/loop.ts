import type { ChatMessage, ToolCall, ToolDefinition } from '@notebook/shared/providers';

/**
 * Agent runtime: the loop that lets a model call tools.
 *
 * Design rules (owner 09.12.2026 — research harness moves out of TaskFlow roles
 * into this app):
 *  - the loop knows nothing about retrieval, web or files; it only runs tools
 *    registered by the caller and appends their results to the transcript;
 *  - every step is logged as an event so the UI can show what is happening;
 *  - a step budget stops runaway loops: a tool that keeps failing must not
 *    burn tokens forever.
 */
export interface AgentToolResult {
  /** text handed back to the model */
  content: string;
  /** false means the tool failed; the loop still returns it to the model */
  ok?: boolean;
}

export interface AgentTool {
  definition: ToolDefinition;
  /** `signal` aborts when the client disconnects or the budget runs out. */
  run(args: Record<string, unknown>, signal: AbortSignal): Promise<AgentToolResult>;
}

export interface AgentEvent {
  type: 'step_start' | 'text' | 'tool_call' | 'tool_result' | 'step_end' | 'error';
  step?: number;
  text?: string;
  call?: ToolCall;
  result?: AgentToolResult;
  error?: string;
}

export interface AgentProvider {
  chat(req: {
    messages: ChatMessage[];
    tools?: ToolDefinition[];
    temperature?: number;
    maxTokens?: number;
  }): AsyncIterable<{ text?: string; toolCall?: ToolCall; done?: boolean }>;
}

export interface RunAgentInput {
  provider: AgentProvider;
  /** transcript so far; the loop appends assistant and tool turns to it */
  messages: ChatMessage[];
  tools: AgentTool[];
  /** hard cap on model turns; default 8 */
  maxSteps?: number;
  /**
   * Called after every tool call, in order, before its result reaches the
   * model. Lets a caller (write_document) gate its output against the sources
   * this very run has already read.
   */
  onToolResult?: (entry: { call: ToolCall; result: AgentToolResult }) => void;
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
}

export interface RunAgentResult {
  /** final assistant text (concatenated across steps, tool turns excluded) */
  text: string;
  /** every tool call in order, with its result — for gates and the UI */
  calls: { call: ToolCall; result: AgentToolResult }[];
  /** transcript including tool turns, ready to be stored or continued */
  messages: ChatMessage[];
  steps: number;
  /** true when the loop stopped because of the step budget */
  truncated: boolean;
}

const DEFAULT_MAX_STEPS = 20;

/**
 * Run the model until it answers without asking for a tool.
 *
 * A provider that emits no `toolCall` events finishes the run on the first
 * step, so providers without tool support keep working: they just never call
 * anything. That is deliberate — the same loop serves a plain chat.
 */
export async function* runAgent(input: RunAgentInput): AsyncGenerator<AgentEvent, RunAgentResult> {
  const tools = new Map(input.tools.map((tool) => [tool.definition.name, tool]));
  const messages = [...input.messages];
  const calls: { call: ToolCall; result: AgentToolResult }[] = [];
  const maxSteps = Math.max(1, input.maxSteps ?? DEFAULT_MAX_STEPS);
  let answer = '';
  let steps = 0;
  let truncated = false;

  const writer = tools.get('write_document');
  const saved = () => calls.some((entry) => entry.call.name === 'write_document' && entry.result.ok !== false);
  // Research budget plus two bounded synthesis/save attempts. No more retrieval.
  const totalSteps = maxSteps + (writer ? 2 : 0);
  for (let step = 1; step <= totalSteps; step += 1) {
    if (step > maxSteps) {
      if (saved()) break;
      messages.push({ role: 'user', content:
        'Бюджет поиска исчерпан. Прекрати поиск. Сохрани уже найденное через write_document: ' +
        'укажи, что исследование частичное, процитируй прочитанные источники и перечисли пробелы. ' +
        'Не добавляй неподтверждённых фактов. Если гейт отказал — исправь причины и повтори сохранение.' });
    }
    steps = step;
    yield { type: 'step_start', step };
    let text = '';
    const requested: ToolCall[] = [];
    for await (const event of input.provider.chat({
      messages,
      tools: input.tools.filter((tool) => step <= maxSteps || ['write_document', 'cite_check'].includes(tool.definition.name)).map((tool) => tool.definition),
      temperature: input.temperature,
      maxTokens: input.maxTokens,
    })) {
      if (input.signal?.aborted) throw new Error('agent aborted');
      if (event.text) {
        text += event.text;
        yield { type: 'text', step, text: event.text };
      }
      if (event.toolCall) requested.push(event.toolCall);
      if (event.done) break;
    }

    if (!requested.length) {
      if (writer && !saved()) {
        messages.push({ role: 'assistant', content: text });
        if (step < totalSteps) continue;
        break;
      }
      answer = text;
      messages.push({ role: 'assistant', content: text });
      yield { type: 'step_end', step };
      return { text: answer, calls, messages, steps, truncated };
    }

    messages.push({
      role: 'assistant',
      content: text,
      toolCalls: requested,
    });

    for (const call of requested) {
      yield { type: 'tool_call', step, call };
      const tool = step > maxSteps && !['write_document', 'cite_check'].includes(call.name) ? undefined : tools.get(call.name);
      const result = tool
        ? await runTool(tool, call, input.signal)
        : { content: `unknown tool: ${call.name}`, ok: false };
      calls.push({ call, result });
      input.onToolResult?.({ call, result });
      yield { type: 'tool_result', step, call, result };
      messages.push({
        role: 'tool',
        content: result.content,
        toolCallId: call.id,
        toolName: call.name,
      });
    }
    yield { type: 'step_end', step };
    if (step === maxSteps) truncated = true;
  }

  // If synthesis never saved, preserve verbatim evidence as a partial report.
  // Still uses write_document and its pre-save gate; never bypass validation.
  if (writer && !saved()) {
    const evidence = calls.filter((entry) => entry.result.ok !== false &&
      ['web_get', 'read_source', 'corpus_search'].includes(entry.call.name));
    if (evidence.length) {
      const markdown = '# Частичное исследование\n\n' +
        'Бюджет исследования исчерпан; завершённый аналитический вывод не подготовлен. ' +
        'Ниже сохранены дословные результаты чтения источников для продолжения работы. ' +
        'Это архив найденных материалов, а не проверенный итоговый ответ.\n\n' +
        evidence.map((entry, index) => 'Источник [' + (index + 1) + ']\n\n```text\n' +
          entry.result.content.replace(/`/g, 'ˋ') + '\n```').join('\n\n');
      const call: ToolCall = { id: 'budget-partial-report', name: 'write_document',
        arguments: JSON.stringify({ title: 'Частичное исследование — найденные материалы', markdown }) };
      yield { type: 'tool_call', step: steps, call };
      const result = await runTool(writer, call, input.signal);
      calls.push({ call, result });
      input.onToolResult?.({ call, result });
      yield { type: 'tool_result', step: steps, call, result };
      if (result.ok === false) throw new Error('Не удалось сохранить частичный отчёт: ' + result.content);
      answer = markdown;
    } else {
      throw new Error('Исследование завершилось без прочитанных источников; сохранять подтверждённые находки нечего.');
    }
  }
  if (answer) return { text: answer, calls, messages, steps, truncated };
  // Return the final model text, if available.
  const lastText = [...messages].reverse().find((m) => m.role === 'assistant' && m.content);
  return { text: lastText?.content ?? '', calls, messages, steps, truncated };
}

/** Parse model-provided JSON, keep the failure inside the tool result. */
async function runTool(tool: AgentTool, call: ToolCall, signal?: AbortSignal): Promise<AgentToolResult> {
  let args: Record<string, unknown>;
  try {
    args = call.arguments ? JSON.parse(call.arguments) : {};
    if (typeof args !== 'object' || args === null || Array.isArray(args)) throw new Error('arguments must be an object');
  } catch (error) {
    return { content: `bad arguments for ${call.name}: ${(error as Error).message}`, ok: false };
  }
  try {
    return await tool.run(args, signal ?? new AbortController().signal);
  } catch (error) {
    return { content: `${call.name} failed: ${(error as Error).message}`, ok: false };
  }
}

/** Collect the events of a run when the caller does not need streaming. */
export async function runAgentToResult(input: RunAgentInput): Promise<RunAgentResult> {
  const iterator = runAgent(input);
  let next = await iterator.next();
  while (!next.done) {
    if (next.value.type === 'error') throw new Error(next.value.error ?? 'agent error');
    next = await iterator.next();
  }
  return next.value;
}
