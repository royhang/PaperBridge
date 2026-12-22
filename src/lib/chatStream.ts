const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;
const TABLE_ROW_RE = /^ {0,3}\|.*\|?\s*$/;
const CONTINUATION_RE = /^(?:[ \t]+|[-*+][ \t]+|\d+[.)][ \t]+|>|\|)/;

function isSafeNextBlockStart(line: string): boolean {
  return !CONTINUATION_RE.test(line);
}

function isTableLikeLine(line: string): boolean {
  const t = line.trim();
  if (!t) return false;
  return TABLE_ROW_RE.test(line) || (t.includes('|') && /^:?-{2,}:?(?:\s*\|\s*:?-{2,}:?)+$/.test(t));
}

function countUnescapedDollarPairs(line: string): number {
  let count = 0;
  for (let i = 0; i < line.length - 1; i++) {
    if (line[i] === '$' && line[i + 1] === '$') {
      let backslashes = 0;
      for (let j = i - 1; j >= 0 && line[j] === '\\'; j--) backslashes++;
      if (backslashes % 2 === 0) {
        count++;
        i++;
      }
    }
  }
  return count;
}

/**
 * Split a live-streaming Markdown response into a frozen `stable` prefix and a short active `tail`.
 *
 * Invariant: `stable + tail === text` always holds losslessly.
 * Safe cut points are blank-line boundaries outside code fences, display math blocks, tables,
 * and indented/list/quote continuations. `stable` advances in chunks of `minChunkChars` so the
 * already-completed prefix stays memoized while only the short tail is re-parsed each frame.
 */
export function splitStreamingMarkdown(text: string, minChunkChars = 320): { stable: string; tail: string } {
  if (text.length < minChunkChars) return { stable: '', tail: text };

  const chunk = Math.max(1, minChunkChars);
  const quantizedLimit = Math.floor(text.length / chunk) * chunk;
  let fenceChar = '';
  let fenceLen = 0;
  let inDollarMath = false;
  let inBracketMath = false;

  let prevNonEmptyLine = '';
  let quantizedSafeEnd = 0;
  let offset = 0;

  while (offset < text.length && offset < quantizedLimit) {
    const nl = text.indexOf('\n', offset);
    const lineEnd = nl === -1 ? text.length : nl;
    const rawLine = text.slice(offset, lineEnd);
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const nextOffset = nl === -1 ? text.length : nl + 1;
    const trimmed = line.trim();

    if (fenceChar) {
      const m = FENCE_RE.exec(line);
      if (m && m[1][0] === fenceChar && m[1].length >= fenceLen && line.slice(m[0].length).trim() === '') {
        fenceChar = '';
        fenceLen = 0;
      }
      if (trimmed) prevNonEmptyLine = line;
      offset = nextOffset;
      continue;
    }

    if (trimmed === '') {
      // Detect blank-line boundary only when not inside math/fence and when followed by a safe new block.
      if (!inDollarMath && !inBracketMath && prevNonEmptyLine && !isTableLikeLine(prevNonEmptyLine)) {
        let scan = nextOffset;
        while (scan < text.length) {
          const snl = text.indexOf('\n', scan);
          const sEnd = snl === -1 ? text.length : snl;
          const sRaw = text.slice(scan, sEnd);
          const sLine = sRaw.endsWith('\r') ? sRaw.slice(0, -1) : sRaw;
          if (sLine.trim() !== '') {
            if (scan <= quantizedLimit && isSafeNextBlockStart(sLine)) {
              quantizedSafeEnd = scan;
            }
            break;
          }
          if (snl === -1) break;
          scan = snl + 1;
        }
      }
      offset = nextOffset;
      continue;
    }

    // Track code fences when outside math blocks.
    if (!inDollarMath && !inBracketMath) {
      const fm = FENCE_RE.exec(line);
      if (fm) {
        fenceChar = fm[1][0];
        fenceLen = fm[1].length;
        prevNonEmptyLine = line;
        offset = nextOffset;
        continue;
      }
    }

    // Track $$ ... $$ display math blocks.
    if (!inBracketMath) {
      const dd = countUnescapedDollarPairs(line);
      if (dd % 2 === 1) inDollarMath = !inDollarMath;
    }

    // Track \[ ... \] display math blocks.
    if (!inDollarMath) {
      if (!inBracketMath) {
        const openIdx = line.indexOf('\\[');
        if (openIdx !== -1 && line.indexOf('\\]', openIdx + 2) === -1) inBracketMath = true;
      } else if (line.includes('\\]')) {
        inBracketMath = false;
      }
    }

    prevNonEmptyLine = line;
    offset = nextOffset;
  }

  if (quantizedSafeEnd <= 0) return { stable: '', tail: text };
  return { stable: text.slice(0, quantizedSafeEnd), tail: text.slice(quantizedSafeEnd) };
}
