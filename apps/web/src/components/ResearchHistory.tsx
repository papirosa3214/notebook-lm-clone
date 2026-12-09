import { useQuery } from '@tanstack/react-query';
type Event = { at: string; event: { type: string; question?: string; provider?: string; model?: string; text?: string; message?: string; summary?: string; preview?: string; ok?: boolean; aborted?: boolean; call?: { name: string; arguments: string } } };
type Run = { runId: string; events: Event[] };
export function ResearchHistory({ notebookId }: { notebookId: string }) {
  const { data, error } = useQuery({
    queryKey: ['research-runs', notebookId],
    queryFn: async (): Promise<{ runs: Run[] }> => {
      const response = await fetch(`/api/notebooks/${encodeURIComponent(notebookId)}/research-runs`);
      if (!response.ok) throw new Error('Не удалось загрузить историю исследований');
      return response.json();
    },
    refetchInterval: 3000,
  });
  return <section className="p-3 border-t" aria-label="История исследований">
    <h2 className="font-medium">Исследования</h2>
    {error && <p role="alert">{error.message}</p>}
    {!data?.runs.length && !error && <p className="text-sm opacity-60">Запуски появятся здесь независимо от способа запуска.</p>}
    {data?.runs.map(run => {
      const request = run.events.find(item => item.event.type === 'request')?.event;
      const closed = run.events.find(item => item.event.type === 'closed')?.event;
      const failed = run.events.some(item => item.event.type === 'error');
      return <details key={run.runId} className="my-2 rounded border p-2">
        <summary>{request?.question || run.runId} — {failed ? 'Ошибка' : closed?.aborted ? 'Прервано' : closed ? 'Завершено' : 'В работе'}</summary>
        <p className="text-xs opacity-60">{request?.provider} · {request?.model} · {run.events[0]?.at}</p>
        {run.events.filter(item => item.event.type !== 'token').map((item, index) => <div key={index} className="my-2 text-sm whitespace-pre-wrap break-words">
          <strong>{item.event.call?.name || item.event.type}</strong>{item.event.ok === false ? ' — отказ' : ''}
          {item.event.call?.arguments && <p>{item.event.call.arguments}</p>}
          <p>{item.event.preview || item.event.message || item.event.summary}</p>
        </div>)}
        <h3 className="font-medium">Ответ</h3>
        <div className="text-sm whitespace-pre-wrap break-words">{run.events.filter(item => item.event.type === 'token').map(item => item.event.text).join('')}</div>
        <p className="text-xs">Сохранённые документы доступны в разделе результатов этого ноутбука.</p>
      </details>;
    })}
  </section>;
}
