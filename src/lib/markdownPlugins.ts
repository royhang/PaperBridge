/** Pure Markdown/math preprocessing and safe inline-tag mdast plugin (no rehype-raw / zero XSS surface). */

interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
  data?: Record<string, unknown>;
}

const SKIP_PARENT_TYPES = new Set(['code', 'inlineCode', 'math', 'inlineMath']);
const BR_RE = /^<br\s*\/?>$/i;
const SELF_SUB_SUP_RE = /^<(sub|sup)>([^<]*)<\/\1>$/i;
const OPEN_SUB_SUP_RE = /^<(sub|sup)>$/i;
const CLOSE_SUB_SUP_RE = /^<\/(sub|sup)>$/i;

function convertMathOutsideCode(segment: string): string {
  // Replace \[ ... \] display delimiters first.
  const withDisplay = segment.replace(/\\\[([\s\S]+?)\\\]/g, (match, inner: string, offset: number, full: string) => {
    const trimmed = inner.trim();
    if (!trimmed) return match;
    const lineStart = full.lastIndexOf('\n', offset - 1) + 1;
    const nextNl = full.indexOf('\n', offset + match.length);
    const lineEnd = nextNl === -1 ? full.length : nextNl;
    const isSingleLine = !match.includes('\n');
    const linePrefix = full.slice(lineStart, offset);
    const fullLine = full.slice(lineStart, lineEnd);
    // Inside a GFM table row, newlines would break the table — keep math inline.
    if (isSingleLine && /^\s*\|/.test(fullLine)) {
      return `$${trimmed}$`;
    }
    const prefix = linePrefix.trim() === '' ? (offset === 0 ? '' : '\n') : '\n\n';
    const suffix = full.slice(offset + match.length, lineEnd).trim() === '' ? '\n\n' : '\n\n';
    return `${prefix}$$\n${trimmed}\n$$${suffix}`;
  });

  // Replace \( ... \) inline delimiters (skip empty or multi-paragraph matches).
  return withDisplay.replace(/\\\(([\s\S]+?)\\\)/g, (match, inner: string) => {
    const trimmed = inner.trim();
    if (!trimmed || /\n\s*\n/.test(inner)) return match;
    return `$${trimmed}$`;
  });
}

function normaliseInlineCodeSegment(text: string): string {
  let out = '';
  let i = 0;
  let plainStart = 0;

  while (i < text.length) {
    if (text[i] === '`') {
      let tickEnd = i;
      while (tickEnd < text.length && text[tickEnd] === '`') tickEnd++;
      const tickLen = tickEnd - i;
      const closer = '`'.repeat(tickLen);
      let closeIdx = text.indexOf(closer, tickEnd);
      while (closeIdx !== -1) {
        // Ensure the closing run has the exact same backtick length.
        let runEnd = closeIdx;
        while (runEnd < text.length && text[runEnd] === '`') runEnd++;
        if (runEnd - closeIdx === tickLen) {
          out += convertMathOutsideCode(text.slice(plainStart, i));
          out += text.slice(i, runEnd);
          i = runEnd;
          plainStart = i;
          break;
        }
        closeIdx = text.indexOf(closer, runEnd);
      }
      if (closeIdx === -1) {
        i = tickEnd;
      }
      continue;
    }
    i++;
  }

  if (plainStart < text.length) {
    out += convertMathOutsideCode(text.slice(plainStart));
  }
  return out;
}

/**
 * Normalise `\( \)` and `\[ \]` delimiters (common in LLM output) to `$` / `$$` for remark-math,
 * while leaving fenced code blocks and inline code spans completely untouched.
 */
export function normaliseMath(source: string): string {
  if (!source || (!source.includes('\\[') && !source.includes('\\('))) return source;

  const lines = source.split('\n');
  let out = '';
  let plainBuf: string[] = [];
  let fenceChar = '';
  let fenceLen = 0;

  const flushPlain = () => {
    if (!plainBuf.length) return;
    out += normaliseInlineCodeSegment(plainBuf.join('\n'));
    plainBuf = [];
  };

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const lineNoCr = line.endsWith('\r') ? line.slice(0, -1) : line;

    if (fenceChar) {
      out += (out ? '\n' : '') + line;
      const closeMatch = /^ {0,3}(`{3,}|~{3,})/.exec(lineNoCr);
      if (
        closeMatch &&
        closeMatch[1][0] === fenceChar &&
        closeMatch[1].length >= fenceLen &&
        lineNoCr.slice(closeMatch[0].length).trim() === ''
      ) {
        fenceChar = '';
        fenceLen = 0;
      }
      continue;
    }

    const openMatch = /^ {0,3}(`{3,}|~{3,})/.exec(lineNoCr);
    if (openMatch) {
      flushPlain();
      fenceChar = openMatch[1][0];
      fenceLen = openMatch[1].length;
      out += (out ? '\n' : '') + line;
      continue;
    }

    if (plainBuf.length === 0 && out) {
      out += '\n';
    }
    plainBuf.push(line);
  }

  flushPlain();
  return out;
}

function transformChildren(children: MdNode[]): MdNode[] {
  const result: MdNode[] = [];

  for (let i = 0; i < children.length; i++) {
    const node = children[i];
    if (node.type === 'html' && typeof node.value === 'string') {
      const val = node.value.trim();

      if (BR_RE.test(val)) {
        result.push({ type: 'break' });
        continue;
      }

      const selfMatch = SELF_SUB_SUP_RE.exec(val);
      if (selfMatch) {
        const tag = selfMatch[1].toLowerCase();
        result.push({
          type: 'safeInlineTag',
          data: { hName: tag },
          children: [{ type: 'text', value: selfMatch[2] }],
        });
        continue;
      }

      const openMatch = OPEN_SUB_SUP_RE.exec(val);
      if (openMatch) {
        const tag = openMatch[1].toLowerCase();
        let depth = 1;
        let closeIdx = -1;
        for (let j = i + 1; j < children.length; j++) {
          const cand = children[j];
          if (cand.type === 'html' && typeof cand.value === 'string') {
            const cv = cand.value.trim();
            const nestedOpen = OPEN_SUB_SUP_RE.exec(cv);
            if (nestedOpen && nestedOpen[1].toLowerCase() === tag) {
              depth++;
            } else {
              const nestedClose = CLOSE_SUB_SUP_RE.exec(cv);
              if (nestedClose && nestedClose[1].toLowerCase() === tag) {
                depth--;
                if (depth === 0) {
                  closeIdx = j;
                  break;
                }
              }
            }
          }
        }
        if (closeIdx !== -1) {
          const inner = transformChildren(children.slice(i + 1, closeIdx));
          result.push({
            type: 'safeInlineTag',
            data: { hName: tag },
            children: inner,
          });
          i = closeIdx;
          continue;
        }
        // Unmatched opening tag (e.g. mid-stream) — leave untouched safely.
        result.push(node);
        continue;
      }
    }

    if (Array.isArray(node.children) && !SKIP_PARENT_TYPES.has(node.type)) {
      result.push({
        ...node,
        children: transformChildren(node.children),
      });
    } else {
      result.push(node);
    }
  }

  return result;
}

/**
 * Remark plugin that safely converts ONLY attribute-free `<sub>`, `<sup>`, and `<br>` HTML tags
 * into real inline elements without enabling `rehype-raw`.
 */
export function remarkSafeInlineTags() {
  return (tree: MdNode) => {
    if (Array.isArray(tree.children)) {
      tree.children = transformChildren(tree.children);
    }
  };
}
