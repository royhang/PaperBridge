import 'katex/dist/katex.min.css';
import { memo } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import rehypeKatex from 'rehype-katex';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';

const REMARK_PLUGINS = [remarkGfm, remarkMath];
const REHYPE_PLUGINS: Parameters<typeof ReactMarkdown>[0]['rehypePlugins'] = [[rehypeKatex, { throwOnError: false }]];
const MD_COMPONENTS: Components = {
  table: ({ children, node: _node, ...props }) => (
    <div className="md-table-wrap">
      <table {...props}>{children}</table>
    </div>
  ),
};

/** Normalise \( \) and \[ \] delimiters (common in LLM output) to $ / $$ for remark-math. */
function normaliseMath(s: string) {
  return s
    .replace(/\\\[([\s\S]+?)\\\]/g, (_, m: string) => `$$${m}$$`)
    .replace(/\\\(([\s\S]+?)\\\)/g, (_, m: string) => `$${m}$`);
}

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
