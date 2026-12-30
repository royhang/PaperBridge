/**
 * Reorder PDF.js `.textLayer` leaf spans into true visual reading order.
 *
 * LaTeX compilers frequently emit Chinese text, math symbols, and subscripts/superscripts
 * out of visual left-to-right order. Because browsers compute text selection strictly along
 * DOM order, dragging across out-of-order spans causes sudden backward/reverse selection jumps.
 */

export interface PdfTextSpanBox {
  index: number;
  leftPct: number;
  topPct: number;
  rightPct: number;
  heightPct: number;
  isRotated?: boolean;
}

interface LineBucket {
  refTop: number;
  refBottom: number;
  refH: number;
  refCy: number;
  items: PdfTextSpanBox[];
}

function centerY(item: PdfTextSpanBox): number {
  return item.topPct + item.heightPct / 2;
}

function canJoinLine(line: LineBucket, it: PdfTextSpanBox, cy: number, bottom: number): boolean {
  const minH = Math.min(line.refH, it.heightPct);
  const maxH = Math.max(line.refH, it.heightPct);
  if (maxH > minH * 2.2) return false;
  const overlap = Math.min(line.refBottom, bottom) - Math.max(line.refTop, it.topPct);
  if (maxH <= minH * 1.15) {
    return overlap >= minH * 0.55 || Math.abs(cy - line.refCy) <= minH * 0.35;
  }
  return (overlap > 0 && overlap >= minH * 0.2) || Math.abs(cy - line.refCy) <= maxH * 0.5;
}

function lineBounds(items: ReadonlyArray<PdfTextSpanBox>): { left: number; right: number; top: number; bottom: number } {
  let left = Infinity;
  let right = -Infinity;
  let top = Infinity;
  let bottom = -Infinity;
  for (const it of items) {
    if (it.leftPct < left) left = it.leftPct;
    if (it.rightPct > right) right = it.rightPct;
    if (it.topPct < top) top = it.topPct;
    const b = it.topPct + it.heightPct;
    if (b > bottom) bottom = b;
  }
  return { left, right, top, bottom };
}

/**
 * Fold narrow stacked math rows (e.g. inline matrices or multi-line fractions) into the
 * host sentence line so dragging left-to-right across the sentence includes all rows cleanly.
 * Uses strict index tracking so every span index is emitted at most/exactly once.
 */
function foldInlineStacks(lines: LineBucket[]): LineBucket[] {
  const heights: number[] = [];
  for (const l of lines) for (const it of l.items) heights.push(it.heightPct);
  heights.sort((a, b) => a - b);
  const medianH = heights.length ? heights[Math.floor(heights.length / 2)] : 2;

  const isTallDelimiterLine = (l: LineBucket) =>
    l.items.length > 0 && l.items.every((it) => it.heightPct > medianH * 2.0);
  const isNormalRow = (l: LineBucket) => !isTallDelimiterLine(l);

  const bounds = lines.map((l) => lineBounds(l.items));
  const emitted: Array<LineBucket | null> = lines.map((l) => ({ ...l, items: [...l.items] }));
  const consumed = new Array<boolean>(lines.length).fill(false);
  const folded = new Array<boolean>(lines.length).fill(false);

  const isNarrow = (idx: number) => {
    const b = bounds[idx];
    return b.right - b.left <= 45;
  };

  for (let hIdx = 0; hIdx < lines.length; hIdx++) {
    if (consumed[hIdx] || folded[hIdx]) continue;
    const host = lines[hIdx];
    if (isTallDelimiterLine(host)) continue;

    const aboveIndices: number[] = [];
    const belowIndices: number[] = [];
    const delimIndices: number[] = [];
    let stackL = Infinity;
    let stackR = -Infinity;
    let stackTop = bounds[hIdx].top;
    let stackBottom = bounds[hIdx].bottom;
    const maxGap = Math.max(2.5, host.refH * 1.8);

    // Gather contiguous narrow stack rows immediately above host line.
    let refTop = bounds[hIdx].top;
    for (let i = hIdx - 1; i >= 0; i--) {
      if (consumed[i] || folded[i]) break;
      if (isTallDelimiterLine(lines[i])) continue;
      if (!isNarrow(i)) break;
      const b = bounds[i];
      if (refTop - b.bottom > maxGap) break;
      if (aboveIndices.length > 0 && (b.right < stackL - 1.5 || b.left > stackR + 1.5)) break;
      aboveIndices.unshift(i);
      stackL = Math.min(stackL, b.left);
      stackR = Math.max(stackR, b.right);
      stackTop = Math.min(stackTop, b.top);
      refTop = b.top;
    }

    // Gather contiguous narrow stack rows immediately below host line.
    let refBottom = bounds[hIdx].bottom;
    for (let i = hIdx + 1; i < lines.length; i++) {
      if (consumed[i] || folded[i]) break;
      if (isTallDelimiterLine(lines[i])) continue;
      if (!isNarrow(i)) break;
      const b = bounds[i];
      if (b.top - refBottom > maxGap) break;
      if ((aboveIndices.length > 0 || belowIndices.length > 0) && (b.right < stackL - 1.5 || b.left > stackR + 1.5)) break;
      belowIndices.push(i);
      stackL = Math.min(stackL, b.left);
      stackR = Math.max(stackR, b.right);
      stackBottom = Math.max(stackBottom, b.bottom);
      refBottom = b.bottom;
    }

    if (aboveIndices.length === 0 && belowIndices.length === 0) continue;
    if (!(stackL < stackR)) continue;

    // Absorb any unconsumed tall delimiter lines vertically overlapping and adjacent to the stack.
    for (let i = 0; i < lines.length; i++) {
      if (consumed[i] || folded[i] || i === hIdx) continue;
      if (!isTallDelimiterLine(lines[i])) continue;
      const b = bounds[i];
      const vOverlap = Math.min(b.bottom, stackBottom + 1.5) - Math.max(b.top, stackTop - 1.5);
      if (vOverlap <= 0) continue;
      if (b.right >= stackL - 3 && b.left <= stackR + 3) {
        delimIndices.push(i);
        stackL = Math.min(stackL, b.left);
        stackR = Math.max(stackR, b.right);
      }
    }

    const leftPart: PdfTextSpanBox[] = [];
    const midPart: PdfTextSpanBox[] = [];
    const rightPart: PdfTextSpanBox[] = [];
    let clean = true;
    for (const it of host.items) {
      if (it.rightPct <= stackL + 1.2) leftPart.push(it);
      else if (it.leftPct >= stackL - 1.2 && it.rightPct <= stackR + 1.2) midPart.push(it);
      else if (it.leftPct >= stackR - 1.2) rightPart.push(it);
      else {
        clean = false;
        break;
      }
    }
    if (!clean || leftPart.length === 0) continue;

    // Require a genuine stacked math structure (prevents folding ordinary prose / hanging list markers):
    // either straddling vertically (above & below host) with a real prefix when trailing, or >= 2 rows in an empty host gap.
    const stackW = stackR - stackL;
    const leftStart = Math.min(...leftPart.map((it) => it.leftPct));
    const leftEnd = Math.max(...leftPart.map((it) => it.rightPct));
    const leftW = leftEnd - leftStart;
    const rightStart = rightPart.length ? Math.min(...rightPart.map((it) => it.leftPct)) : Infinity;
    const leftGap = stackL - leftEnd;
    const hasCloseLeft = leftGap <= (delimIndices.length > 0 ? 10 : 8);
    const hasCloseRight = rightPart.length > 0 && rightStart - stackR <= 8;
    const hasPrefix = hasCloseLeft && (delimIndices.length > 0 ? leftW >= 3 : leftW >= Math.max(16, stackW * 1.1));
    const hasTrailingShape = rightPart.length === 0 && stackW <= 32;
    const hasDelimitedFarRight = delimIndices.length > 0 && stackW <= 32;
    const straddlesHost =
      aboveIndices.length > 0 &&
      belowIndices.length > 0 &&
      hasPrefix &&
      (hasCloseRight || hasTrailingShape || hasDelimitedFarRight);
    const isEmptyGapStack =
      hasCloseRight &&
      midPart.length === 0 &&
      aboveIndices.length + belowIndices.length >= 2 &&
      hasPrefix;
    if (!straddlesHost && !isEmptyGapStack) continue;

    const foldedAbove: PdfTextSpanBox[] = [];
    for (const idx of aboveIndices) {
      if (!isNormalRow(lines[idx])) continue;
      consumed[idx] = true;
      emitted[idx] = null;
      foldedAbove.push(...lines[idx].items);
    }
    const foldedBelow: PdfTextSpanBox[] = [];
    for (const idx of belowIndices) {
      if (!isNormalRow(lines[idx])) continue;
      consumed[idx] = true;
      emitted[idx] = null;
      foldedBelow.push(...lines[idx].items);
    }
    const leftDelims: PdfTextSpanBox[] = [];
    const rightDelims: PdfTextSpanBox[] = [];
    const stackMidX = (stackL + stackR) / 2;
    for (const idx of delimIndices) {
      consumed[idx] = true;
      emitted[idx] = null;
      for (const it of lines[idx].items) {
        if ((it.leftPct + it.rightPct) / 2 <= stackMidX) leftDelims.push(it);
        else rightDelims.push(it);
      }
    }

    folded[hIdx] = true;
    emitted[hIdx] = {
      ...host,
      items: [
        ...leftPart,
        ...leftDelims,
        ...foldedAbove,
        ...midPart,
        ...foldedBelow,
        ...rightDelims,
        ...rightPart,
      ],
    };
  }

  return emitted.filter((l): l is LineBucket => l !== null);
}

function orderColumnLines(colItems: ReadonlyArray<PdfTextSpanBox>): number[][] {
  if (colItems.length === 0) return [];
  if (colItems.length === 1) return [[colItems[0].index]];

  const sorted = [...colItems].sort((a, b) => centerY(a) - centerY(b) || a.leftPct - b.leftPct || a.index - b.index);
  const lines: LineBucket[] = [];

  for (const it of sorted) {
    const cy = centerY(it);
    const bottom = it.topPct + it.heightPct;
    let matched: LineBucket | null = null;
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (cy - line.refBottom > line.refH * 1.5) break;
      if (canJoinLine(line, it, cy, bottom)) {
        matched = line;
        break;
      }
    }
    if (matched) {
      matched.items.push(it);
      // Promote reference metrics when a body-sized glyph follows a small subscript/superscript.
      if (it.heightPct > matched.refH && it.heightPct <= matched.refH * 2.2) {
        matched.refTop = it.topPct;
        matched.refBottom = bottom;
        matched.refH = it.heightPct;
        matched.refCy = cy;
      }
    } else {
      lines.push({ refTop: it.topPct, refBottom: bottom, refH: it.heightPct, refCy: cy, items: [it] });
    }
  }

  lines.sort((a, b) => a.refCy - b.refCy);
  for (const line of lines) {
    line.items.sort((a, b) => a.leftPct - b.leftPct || a.topPct - b.topPct || a.index - b.index);
  }
  return foldInlineStacks(lines).map((line) => line.items.map((it) => it.index));
}

function splitTwoColumnSection(sectionItems: ReadonlyArray<PdfTextSpanBox>): { left: PdfTextSpanBox[]; right: PdfTextSpanBox[] } | null {
  if (sectionItems.length === 0) return null;
  const leftHalf: PdfTextSpanBox[] = [];
  const rightHalf: PdfTextSpanBox[] = [];

  for (const it of sectionItems) {
    if (it.rightPct <= 51.5) leftHalf.push(it);
    else if (it.leftPct >= 48.5) rightHalf.push(it);
    else return null;
  }

  if (leftHalf.length < 6 || rightHalf.length < 6) return null;
  let lMin = Infinity;
  let lMax = -Infinity;
  for (const it of leftHalf) {
    if (it.topPct < lMin) lMin = it.topPct;
    const b = it.topPct + it.heightPct;
    if (b > lMax) lMax = b;
  }
  let rMin = Infinity;
  let rMax = -Infinity;
  for (const it of rightHalf) {
    if (it.topPct < rMin) rMin = it.topPct;
    const b = it.topPct + it.heightPct;
    if (b > rMax) rMax = b;
  }
  const overlap = Math.max(0, Math.min(lMax, rMax) - Math.max(lMin, rMin));
  const maxSpan = Math.max(lMax - lMin, rMax - rMin);
  if (!(maxSpan > 0 && overlap >= 0.35 * maxSpan)) return null;
  const leftLines = orderColumnLines(leftHalf);
  const rightLines = orderColumnLines(rightHalf);
  if (leftLines.length < 3 || rightLines.length < 3) return null;
  return { left: leftHalf, right: rightHalf };
}

function orderSection(sectionItems: ReadonlyArray<PdfTextSpanBox>): number[][] {
  if (sectionItems.length === 0) return [];
  const twoCol = splitTwoColumnSection(sectionItems);
  if (twoCol) {
    return [...orderColumnLines(twoCol.left), ...orderColumnLines(twoCol.right)];
  }
  return orderColumnLines(sectionItems);
}

/**
 * Reorder PDF.js text-layer spans into visual reading order, grouped into visual lines
 * (array of lines, each line is an array of original indices).
 * Handles single-column pages, 2-column academic papers (with full-width title/abstract/footer barriers),
 * subscripts/superscripts, and rotated vertical margin stamps (e.g. arXiv sidebar).
 */
export function orderPdfTextSpans(items: ReadonlyArray<PdfTextSpanBox>): number[][] {
  if (items.length === 0) return [];
  if (items.length === 1) return [[items[0].index]];

  let rotatedCount = 0;
  for (const it of items) {
    if (it.isRotated) rotatedCount++;
  }
  // Leave vertical-writing / heavily rotated slides untouched.
  if (rotatedCount / items.length > 0.25) {
    return [items.map((it) => it.index)];
  }

  const body: PdfTextSpanBox[] = [];
  const marginStamps: PdfTextSpanBox[] = [];
  for (const it of items) {
    const widthPct = Math.max(0.1, it.rightPct - it.leftPct);
    const isMarginStamp = Boolean(it.isRotated && it.heightPct > widthPct * 2);
    if (isMarginStamp) marginStamps.push(it);
    else body.push(it);
  }

  const barriers = body
    .filter((it) => it.leftPct < 42 && it.rightPct > 58)
    .sort((a, b) => a.topPct - b.topPct || a.index - b.index);

  const barrierRanges: Array<{ y0: number; y1: number; items: PdfTextSpanBox[] }> = [];
  for (const b of barriers) {
    const y0 = b.topPct;
    const y1 = b.topPct + b.heightPct;
    const prev = barrierRanges[barrierRanges.length - 1];
    if (prev && y0 <= prev.y1 + 0.5) {
      prev.y1 = Math.max(prev.y1, y1);
      prev.items.push(b);
    } else {
      barrierRanges.push({ y0, y1, items: [b] });
    }
  }

  const out: number[][] = [];
  if (barrierRanges.length === 0) {
    out.push(...orderSection(body));
  } else {
    const barrierSet = new Set(barriers);
    const sections: PdfTextSpanBox[][] = Array.from({ length: barrierRanges.length + 1 }, () => []);
    for (const it of body) {
      if (barrierSet.has(it)) continue;
      const cy = centerY(it);
      let assigned = false;
      for (let i = 0; i < barrierRanges.length; i++) {
        const r = barrierRanges[i];
        if (cy < r.y0) {
          sections[i].push(it);
          assigned = true;
          break;
        }
        if (cy <= r.y1) {
          r.items.push(it);
          assigned = true;
          break;
        }
      }
      if (!assigned) sections[barrierRanges.length].push(it);
    }

    const hasTwoCol = sections.some((sec) => splitTwoColumnSection(sec) !== null);
    if (!hasTwoCol) {
      out.push(...orderColumnLines(body));
    } else {
      for (let i = 0; i < barrierRanges.length; i++) {
        if (sections[i].length) out.push(...orderSection(sections[i]));
        if (barrierRanges[i].items.length) out.push(...orderColumnLines(barrierRanges[i].items));
      }
      if (sections[barrierRanges.length].length) {
        out.push(...orderSection(sections[barrierRanges.length]));
      }
    }
  }

  if (marginStamps.length) {
    out.push(marginStamps.map((it) => it.index));
  }
  return out;
}

/**
 * Flatten and reorder leaf `span[role="presentation"]` nodes inside a PDF.js `.textLayer`
 * into visual reading order in one batched read pass + one batched write pass.
 */
export function reorderTextLayerDom(textLayerDiv: HTMLElement, endDiv: HTMLElement): void {
  if (
    typeof textLayerDiv.querySelectorAll !== 'function' ||
    typeof textLayerDiv.getBoundingClientRect !== 'function' ||
    typeof textLayerDiv.replaceChildren !== 'function' ||
    typeof document === 'undefined' ||
    typeof document.createElement !== 'function'
  ) {
    return;
  }
  const layerBox = textLayerDiv.getBoundingClientRect();
  if (!(layerBox.width > 0 && layerBox.height > 0)) return;

  const spans = Array.from(textLayerDiv.querySelectorAll<HTMLElement>('span[role="presentation"]'));
  if (spans.length <= 1) return;

  // Batched read pass: avoid interleaved layout reads/writes.
  const boxes: PdfTextSpanBox[] = new Array(spans.length);
  const inheritedHidden = new Array<boolean>(spans.length);
  for (let i = 0; i < spans.length; i++) {
    const span = spans[i];
    const r = span.getBoundingClientRect();
    boxes[i] = {
      index: i,
      leftPct: ((r.left - layerBox.left) / layerBox.width) * 100,
      topPct: ((r.top - layerBox.top) / layerBox.height) * 100,
      rightPct: ((r.right - layerBox.left) / layerBox.width) * 100,
      heightPct: (r.height / layerBox.height) * 100,
      isRotated: /rotate\(/i.test(span.style?.transform || ''),
    };
    let hidden = false;
    let cur = span.parentElement;
    while (cur && cur !== textLayerDiv) {
      if (cur.ariaHidden === 'true' || cur.getAttribute('aria-hidden') === 'true') {
        hidden = true;
        break;
      }
      cur = cur.parentElement;
    }
    inheritedHidden[i] = hidden;
  }

  const orderedLines = orderPdfTextSpans(boxes);

  // Batched write pass: rebuild flat fragment in visual reading order with trailing endDiv.
  const frag = document.createDocumentFragment();
  for (let i = 0; i < orderedLines.length; i++) {
    const line = orderedLines[i];
    for (let j = 0; j < line.length; j++) {
      const idx = line[j];
      const span = spans[idx];
      if (inheritedHidden[idx] && span.getAttribute('aria-hidden') !== 'true') {
        span.setAttribute('aria-hidden', 'true');
      }
      frag.append(span);
    }
    if (i < orderedLines.length - 1) {
      const br = document.createElement('br');
      br.setAttribute('role', 'presentation');
      frag.append(br);
    }
  }
  frag.append(endDiv);
  textLayerDiv.replaceChildren(frag);
}
