import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { openResearchAgentStream, type ResearchAgentEvent } from '../lib/researchAgentStream';

interface Props {
  notebookId: string;
  onClose: () => void;
}

interface StepLog {
  step: number;
  tools: { name: string; ok: boolean; preview: string }[];
}

/**
 * Research agent panel.
 *
 * Unlike Deep Research, there is no fixed phase list: the model decides which
 * tool to call. So the UI shows what actually happened — a log of tool calls
 * with their outcome, the streamed answer, and the gate verdict. A run that
 * ended with unsourced numbers says so instead of looking successful.
 */
export function ResearchAgentDialog({ notebookId, onClose }: Props) {
  const queryClient = useQueryClient();
  const [question, setQuestion] = useState('');
  const [running, setRunning] = useState(false);
  const [answer, setAnswer] = useState('');
  const [log, setLog] = useState<StepLog[]>([]);
  const [corpus, setCorpus] = useState<{ items: number; chars: number } | null>(null);
  const [gate, setGate] = useState<{ ok: boolean; summary: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<(() => void) | null>(null);

  useEffect(() => () => abortRef.current?.(), []);

  function handle(event: ResearchAgentEvent) {
    switch (event.type) {
      case 'token':
        setAnswer((prev) => prev + event.text);
        break;
      case 'tool_call':
        setLog((prev) => {
          const step = event.step ?? prev.length + 1;
          const existing = prev.find((entry) => entry.step === step);
          const item = { name: event.call.name, ok: true, preview: '' };
          if (existing) existing.tools.push(item);
          else prev.push({ step, tools: [item] });
          return [...prev];
        });
        break;
      case 'tool_result':
        setLog((prev) => {
          const step = prev.find((entry) => entry.step === (event.step ?? 0));
          const stats = step?.tools ?? [];
          const tool = [...stats].reverse().find((entry) => entry.name === event.call.name && !entry.preview);
          if (tool) {
            tool.ok = event.ok;
            tool.preview = event.preview;
          }
          return [...prev];
        });
        break;
      case 'gate':
        setGate({ ok: event.ok, summary: event.summary });
        break;
      case 'done':
        setCorpus(event.corpus);
        break;
      case 'error':
        setError(event.message);
        break;
      default:
        break;
    }
  }

  async function start() {
    if (!question.trim() || running) return;
    setRunning(true);
    setAnswer('');
    setLog([]);
    setGate(null);
    setError(null);
    setCorpus(null);
    const handle_ = openResearchAgentStream(notebookId, { question: question.trim() }, handle);
    abortRef.current = handle_.abort;
    try {
      await handle_.promise;
      void queryClient.invalidateQueries({ queryKey: ['artifacts', notebookId] });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setRunning(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-3">
      <div className="card w-full max-w-2xl max-h-[90vh] overflow-y-auto p-4" data-testid="research-agent">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold">🧭 Агент-исследователь</h2>
            <p className="text-xs text-muted mt-1">
              Сам решает, что прочитать: источники ноутбука, интернет, корпус. Число без источника не пройдёт приёмку.
            </p>
          </div>
          <button type="button" onClick={onClose} disabled={running} className="btn btn-secondary text-xs">
            {running ? 'Работает…' : 'Закрыть'}
          </button>
        </div>

        <textarea
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          placeholder="Что нужно выяснить?"
          rows={3}
          className="input mt-3 w-full"
          data-testid="research-agent-question"
        />
        <div className="mt-2 flex items-center gap-2">
          <button
            type="button"
            onClick={start}
            disabled={running || !question.trim()}
            className="btn btn-primary text-xs"
          >
            {running ? 'Исследую…' : 'Запустить'}
          </button>
          {corpus && (
            <span className="text-xs text-muted">
              корпус: {corpus.items} источников, {corpus.chars.toLocaleString('ru-RU')} знаков
            </span>
          )}
        </div>

        {error && <p className="mt-3 text-xs text-danger">{error}</p>}

        {log.length > 0 && (
          <div className="mt-3 space-y-1" data-testid="research-agent-log">
            {log.map((entry) => (
              <div key={entry.step} className="text-xs">
                <span className="text-muted">шаг {entry.step}: </span>
                {entry.tools.map((tool, index) => (
                  <span key={`${tool.name}-${index}`} className={tool.ok ? 'text-success' : 'text-danger'}>
                    {tool.name}
                    {index < entry.tools.length - 1 ? ' · ' : ''}
                  </span>
                ))}
              </div>
            ))}
          </div>
        )}

        {gate && (
          <p className={`mt-3 text-xs ${gate.ok ? 'text-success' : 'text-danger'}`} data-testid="research-agent-gate">
            {gate.summary}
          </p>
        )}

        {answer && (
          <pre className="mt-3 whitespace-pre-wrap text-xs leading-relaxed" data-testid="research-agent-answer">
            {answer}
          </pre>
        )}
      </div>
    </div>
  );
}
