import { lazy, Suspense } from 'react';

const MarkdownBody = lazy(() => import('./MarkdownBody'));

export function Markdown({ text }: { text: string }) {
  return (
    <Suspense fallback={<div className="result" style={{ whiteSpace: 'pre-wrap' }}>{text}</div>}>
      <MarkdownBody text={text} />
    </Suspense>
  );
}
