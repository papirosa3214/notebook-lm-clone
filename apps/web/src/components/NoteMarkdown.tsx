import type { ReactNode } from 'react';
function inline(text: string): ReactNode {
  return text.split(/(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\(https?:\/\/[^)]+\))/g).map((part, i) => {
    if (part.startsWith('**')) return <strong key={i}>{part.slice(2, -2)}</strong>;
    if (part.startsWith('`')) return <code key={i}>{part.slice(1, -1)}</code>;
    const link = part.match(/^\[([^\]]+)\]\((https?:\/\/[^)]+)\)$/);
    if (link) return <a key={i} href={link[2]} target="_blank" rel="noopener noreferrer" className="underline">{link[1]}</a>;
    return part;
  });
}
export function NoteMarkdown({ text }: { text: string }) {
  const blocks: ReactNode[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (line.trim().startsWith('```')) {
      const code: string[] = [];
      while (++i < lines.length && !(lines[i] ?? '').trim().startsWith('```')) code.push(lines[i] ?? '');
      blocks.push(<pre key={i} className="overflow-x-auto rounded bg-black/5 p-3"><code>{code.join('\n')}</code></pre>);
    } else if (/^#{1,6}\s/.test(line)) {
      const title = line.replace(/^#{1,6}\s+/, '');
      blocks.push(<h3 key={i} className="mt-4 mb-2 text-lg font-semibold">{inline(title)}</h3>);
    } else if (/^\s*([-*+] |\d+[.)] )/.test(line)) {
      blocks.push(<div key={i} className="ml-4 my-1">• {inline(line.replace(/^\s*([-*+] |\d+[.)] )/, ''))}</div>);
    } else if (line.trim()) {
      blocks.push(<p key={i} className="my-2 leading-relaxed">{inline(line)}</p>);
    }
  }
  return <article className="break-words" data-testid="markdown-preview">{blocks}</article>;
}
