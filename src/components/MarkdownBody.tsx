import 'katex/dist/katex.min.css';
import { memo } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import rehypeKatex from 'rehype-katex';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import { normaliseMath, remarkSafeInlineTags } from '../lib/markdownPlugins';

const REMARK_PLUGINS = [remarkGfm, remarkMath, remarkSafeInlineTags];
const REHYPE_PLUGINS: Parameters<typeof ReactMarkdown>[0]['rehypePlugins'] = [
  [rehypeKatex, { throwOnError: false, strict: 'ignore' }],
];
const MD_COMPONENTS: Components = {
  table: ({ children, node: _node, ...props }) => (
    <div className="md-table-wrap">
      <table {...props}>{children}</table>
    </div>
  ),
  a: ({ children, node: _node, ...props }) => (
    <a {...props} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  ),
};

function MarkdownBodyImpl({ text }: { text: string }) {
  return (
    <div className="result">
      <ReactMarkdown remarkPlugins={REMARK_PLUGINS} rehypePlugins={REHYPE_PLUGINS} components={MD_COMPONENTS}>
        {normaliseMath(text)}
      </ReactMarkdown>
    </div>
  );
}

export default memo(MarkdownBodyImpl);
