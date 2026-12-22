import { lazy, memo, Suspense } from 'react';

const MarkdownBody = lazy(() => import('./MarkdownBody'));

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <Suspense fallback={<div className="result" style={{ whiteSpace: 'pre-wrap' }}>{text}</div>}>
      <MarkdownBody text={text} />
    </Suspense>
  );
});
