/**
 * PDF.js TextLayer selection stability manager (aligned with official TextLayerBuilder).
 *
 * Prevents mouse/touch drags from snapping to the end/start of a page or selecting
 * the entire screen when crossing whitespace gaps between glyph spans on WebKit,
 * Android WebView, and Chromium < 148.
 */

import type { InkTarget } from '../db/db';
import { reorderTextLayerDom } from './pdfTextOrder';
import { mergeVisualSelectionRects, type LocalRect } from './selection';

interface NavigatorUADataBrand {
  brand: string;
  version: string;
}

interface TextLayerEntry {
  endDiv: HTMLElement;
  selLayer: HTMLElement | null;
}

const textLayers = new Map<HTMLElement, TextLayerEntry>();
let globalAC: AbortController | null = null;
let isPointerDown = false;
let cachedNativeSelection: boolean | undefined;

/**
 * Determine whether the active selection was dragged backward (focus precedes anchor in DOM order).
 * Uses numeric bitmask `2` (`Node.DOCUMENT_POSITION_PRECEDING`) for Node/Vitest portability.
 */
export function isSelectionBackward(
  selection: Pick<Selection, 'anchorNode' | 'anchorOffset' | 'focusNode' | 'focusOffset'>,
): boolean {
  const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
  if (!anchorNode || !focusNode) return false;
  if (anchorNode === focusNode) return focusOffset < anchorOffset;
  if (typeof anchorNode.compareDocumentPosition !== 'function') return false;
  return Boolean(anchorNode.compareDocumentPosition(focusNode) & 2);
}

export function isNativePdfSelectionBrowser(
  endOrLayerEl: HTMLElement | null,
  ua = typeof navigator !== 'undefined' ? navigator.userAgent : '',
  brands?: NavigatorUADataBrand[],
): boolean {
  if (endOrLayerEl && typeof getComputedStyle === 'function') {
    try {
      if (getComputedStyle(endOrLayerEl).getPropertyValue('-moz-user-select') === 'none') {
        return true;
      }
    } catch {
      /* ignore non-DOM test stubs */
    }
  }
  const chromiumBrand = brands?.find((b) => b.brand === 'Chromium')?.version;
  const verStr = chromiumBrand ?? /\bChrome\/(\d+)\b/.exec(ua)?.[1];
  const ver = verStr ? Number.parseInt(verStr, 10) : Number.NaN;
  return Number.isFinite(ver) && ver >= 148;
}

/** Which column of the dual view a node sits in, or null outside the pages. */
export function pageLayerOf(node: Node | null | undefined): InkTarget | null {
  const el = node instanceof Element ? node : node?.parentElement;
  const page = el?.closest('.page');
  if (!page) return null;
  return page.classList.contains('page-trans') ? 'translated' : 'original';
}

/**
 * Keep a selection in the column it started in. Rows alternate original and translated pages in the DOM, so a range
 * across pages also covers the other column; pdf.css makes that column unselectable while this attribute is set.
 */
function lockColumn(layer: InkTarget | null) {
  const root = typeof document !== 'undefined' ? document.documentElement : null;
  if (!root?.dataset) return;
  if (layer) root.dataset.selecting = layer;
  else delete root.dataset.selecting;
}

function activeSelectionColumn(selection: Selection | null): InkTarget | null {
  if (!selection || selection.rangeCount === 0 || (selection.isCollapsed && !isPointerDown)) return null;
  return pageLayerOf(selection.anchorNode);
}

function isSingleColumnContained(selection: Selection, column: InkTarget | null, root?: Element | null): boolean {
  if (selection.rangeCount !== 1) return false;
  const range = selection.getRangeAt(0);
  const anc = range.commonAncestorContainer;
  if (root && !root.contains(anc)) return false;
  const el = anc instanceof Element ? anc : anc?.parentElement;
  const page = el?.closest('.page');
  if (!page) return false;
  return !column || pageLayerOf(page) === column;
}

/**
 * Extract text strictly from the locked column's `.textLayer` nodes across ALL ranges.
 * Older Chromium / WebView builds include `user-select: none` nodes in `selection.toString()`,
 * so cross-page dual-view copy/translate/ask must filter at the DOM node level.
 */
export function extractColumnSelectionText(
  selection: Selection,
  column: InkTarget | null,
  root?: Element | null,
): string {
  if (selection.rangeCount === 0) return '';
  if (isSingleColumnContained(selection, column, root)) {
    return selection.toString();
  }

  const out: string[] = [];
  let lastTextLayer: Element | null = null;

  const pushTextNode = (node: Text, range: Range) => {
    const parent = node.parentElement;
    if (!parent) return;
    if (root && !root.contains(node)) return;
    if (parent.closest('.endOfContent')) return;
    const tl = parent.closest('.textLayer');
    if (!tl) return;
    if (column && pageLayerOf(tl) !== column) return;
    const value = node.nodeValue ?? '';
    if (!value) return;
    const start = node === range.startContainer ? range.startOffset : 0;
    const end = node === range.endContainer ? range.endOffset : value.length;
    if (end <= start) return;
    const piece = value.slice(start, end);
    if (!piece) return;
    if (lastTextLayer && lastTextLayer !== tl && out.length > 0) {
      out.push('\n\n');
    }
    lastTextLayer = tl;
    out.push(piece);
  };

  for (let i = 0; i < selection.rangeCount; i++) {
    const range = selection.getRangeAt(i);
    if (range.collapsed) continue;
    const anc = range.commonAncestorContainer;
    if (anc.nodeType === Node.TEXT_NODE) {
      pushTextNode(anc as Text, range);
      continue;
    }
    if (typeof document === 'undefined' || typeof document.createTreeWalker !== 'function') continue;
    const walker = document.createTreeWalker(anc, 1 | 4 /* ELEMENT_NODE | TEXT_NODE */);
    let cur = walker.nextNode();
    while (cur) {
      let intersects = false;
      try {
        intersects = range.intersectsNode(cur);
      } catch {
        intersects = false;
      }
      if (intersects) {
        if (cur.nodeType === Node.TEXT_NODE) {
          pushTextNode(cur as Text, range);
        } else if (cur.nodeName === 'BR') {
          const el = cur as Element;
          const tl = el.closest('.textLayer');
          if (
            tl &&
            (!root || root.contains(el)) &&
            !el.closest('.endOfContent') &&
            (!column || pageLayerOf(tl) === column)
          ) {
            if (lastTextLayer && lastTextLayer !== tl && out.length > 0) {
              out.push('\n\n');
            } else {
              out.push('\n');
            }
            lastTextLayer = tl;
          }
        }
      }
      cur = walker.nextNode();
    }
  }

  return out.join('');
}

function resetLayer(endDiv: HTMLElement, textLayerDiv: HTMLElement) {
  if (endDiv.parentNode !== textLayerDiv || textLayerDiv.lastChild !== endDiv) {
    textLayerDiv.append(endDiv);
  }
  endDiv.style.width = '';
  endDiv.style.height = '';
  endDiv.style.userSelect = '';
  textLayerDiv.classList.remove('selecting');
}

function clearSelectionVisual(selLayer: HTMLElement | null) {
  selLayer?.replaceChildren();
}

function clearAllSelectionVisuals() {
  for (const { selLayer } of textLayers.values()) {
    clearSelectionVisual(selLayer);
  }
}

function renderSelectionVisual(
  layer: HTMLElement,
  endDiv: HTMLElement,
  selLayer: HTMLElement | null,
  selection: Selection,
) {
  if (!selLayer || selection.isCollapsed || selection.rangeCount === 0 || typeof layer.getBoundingClientRect !== 'function') {
    clearSelectionVisual(selLayer);
    return;
  }
  const layerBox = layer.getBoundingClientRect();
  if (!(layerBox.width > 0 && layerBox.height > 0)) {
    clearSelectionVisual(selLayer);
    return;
  }
  const endBox = typeof endDiv.getBoundingClientRect === 'function' ? endDiv.getBoundingClientRect() : null;
  const excludeEnd = !!(endBox && endBox.height > 40 && endBox.width > layerBox.width * 0.7);
  const localRects: LocalRect[] = [];
  for (let i = 0; i < selection.rangeCount; i++) {
    const rects = selection.getRangeAt(i).getClientRects();
    for (let j = 0; j < rects.length; j++) {
      const r = rects[j];
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      if (
        cx < layerBox.left - 2 ||
        cx > layerBox.right + 2 ||
        cy < layerBox.top - 2 ||
        cy > layerBox.bottom + 2
      ) {
        continue;
      }
      if (
        excludeEnd &&
        endBox &&
        Math.abs(r.left - endBox.left) <= 2 &&
        Math.abs(r.top - endBox.top) <= 2 &&
        Math.abs(r.right - endBox.right) <= 2 &&
        Math.abs(r.bottom - endBox.bottom) <= 2
      ) {
        continue;
      }
      localRects.push({
        left: r.left - layerBox.left,
        top: r.top - layerBox.top,
        width: r.width,
        height: r.height,
      });
    }
  }
  const bands = mergeVisualSelectionRects(localRects, layerBox.width, layerBox.height);
  if (!bands.length) {
    clearSelectionVisual(selLayer);
    return;
  }
  const frag = document.createDocumentFragment();
  for (const b of bands) {
    const div = document.createElement('div');
    div.className = 'pdf-sel-band';
    div.style.left = `${b.x * 100}%`;
    div.style.top = `${b.y * 100}%`;
    div.style.width = `${b.w * 100}%`;
    div.style.height = `${b.h * 100}%`;
    frag.append(div);
  }
  selLayer.replaceChildren(frag);
}

function resetAllLayers() {
  for (const [layer, { endDiv }] of textLayers) {
    resetLayer(endDiv, layer);
  }
}

function enableGlobalListeners() {
  if (globalAC || typeof document === 'undefined' || typeof window === 'undefined') return;
  globalAC = new AbortController();
  const { signal } = globalAC;

  document.addEventListener(
    'pointerdown',
    (e) => {
      isPointerDown = true;
      const curLock = document.documentElement?.dataset?.selecting;
      const layer = pageLayerOf(e.target as Node);
      // Release lock when starting a primary click in the opposite column or outside pages,
      // or right-clicking the opposite column with no active selection.
      if (e.button === 0) {
        if (!layer || layer !== curLock) lockColumn(null);
      } else if (e.button === 2 && layer && layer !== curLock) {
        lockColumn(null);
      }
    },
    { signal },
  );
  const finishPointer = () => {
    isPointerDown = false;
    resetAllLayers();
    lockColumn(activeSelectionColumn(document.getSelection()));
  };
  document.addEventListener('pointerup', finishPointer, { signal });
  // A touch that turns into scrolling must still reset isPointerDown while keeping any valid selection.
  document.addEventListener('pointercancel', finishPointer, { signal });
  window.addEventListener(
    'blur',
    () => {
      isPointerDown = false;
      resetAllLayers();
      lockColumn(null);
    },
    { signal },
  );
  document.addEventListener(
    'copy',
    (e) => {
      const sel = document.getSelection();
      const column = activeSelectionColumn(sel);
      if (!sel || sel.isCollapsed || !column) return;
      const anchorEl = sel.anchorNode instanceof Element ? sel.anchorNode : sel.anchorNode?.parentElement;
      const viewerRoot = anchorEl?.closest('.viewer') ?? null;
      if (isSingleColumnContained(sel, column, viewerRoot)) return;
      const filtered = extractColumnSelectionText(sel, column, viewerRoot);
      if (e.clipboardData) {
        e.clipboardData.setData('text/plain', filtered);
        e.preventDefault();
      }
    },
    { signal },
  );
  document.addEventListener(
    'keyup',
    () => {
      if (!isPointerDown) resetAllLayers();
    },
    { signal },
  );

  document.addEventListener(
    'selectionchange',
    () => {
      const selection = document.getSelection();
      const column = activeSelectionColumn(selection);
      lockColumn(column);
      if (!selection || selection.rangeCount === 0) {
        clearAllSelectionVisuals();
        resetAllLayers();
        return;
      }

      const active = new Set<HTMLElement>();
      for (let i = 0; i < selection.rangeCount; i++) {
        const range = selection.getRangeAt(i);
        if (range.collapsed && !isPointerDown) continue;
        for (const layer of textLayers.keys()) {
          if (!active.has(layer) && (!column || pageLayerOf(layer) === column) && range.intersectsNode(layer)) {
            active.add(layer);
          }
        }
      }

      for (const [layer, { endDiv, selLayer }] of textLayers) {
        if (active.has(layer)) {
          layer.classList.add('selecting');
          renderSelectionVisual(layer, endDiv, selLayer, selection);
        } else {
          clearSelectionVisual(selLayer);
          resetLayer(endDiv, layer);
        }
      }

      if (active.size === 0) {
        return;
      }

      if (cachedNativeSelection === undefined) {
        const firstEnd = textLayers.values().next().value?.endDiv ?? null;
        const uaBrands = (navigator as Navigator & { userAgentData?: { brands?: NavigatorUADataBrand[] } }).userAgentData?.brands;
        cachedNativeSelection = isNativePdfSelectionBrowser(firstEnd, navigator.userAgent, uaBrands);
      }
      if (cachedNativeSelection) return;

      const range = selection.getRangeAt(0);
      const modifyStart = isSelectionBackward(selection);

      let anchor: Node | null = modifyStart ? range.startContainer : range.endContainer;
      if (anchor.nodeType === Node.TEXT_NODE) {
        anchor = anchor.parentNode;
      }
      if (anchor instanceof HTMLElement && anchor.classList.contains('highlight')) {
        anchor = anchor.parentNode;
      }
      if (!modifyStart && range.endOffset === 0 && anchor) {
        let cur: Node | null = anchor;
        while (cur) {
          let steps = 0;
          while (cur && !cur.previousSibling && steps < 16) {
            cur = cur.parentNode;
            steps++;
          }
          if (!cur?.previousSibling) break;
          cur = cur.previousSibling;
          if (cur.childNodes.length > 0) {
            anchor = cur;
            break;
          }
        }
      }

      const anchorEl = anchor instanceof HTMLElement ? anchor : anchor?.parentElement ?? null;
      const parentTextLayer = anchorEl?.parentElement?.closest('.textLayer') as HTMLElement | null;
      if (!parentTextLayer || !active.has(parentTextLayer) || !anchorEl?.parentElement) return;
      const entry = textLayers.get(parentTextLayer);
      const endDiv = entry?.endDiv;
      if (!endDiv || endDiv === anchorEl) return;

      endDiv.style.userSelect = 'text';
      anchorEl.parentElement.insertBefore(endDiv, modifyStart ? anchorEl : anchorEl.nextSibling);
    },
    { signal },
  );
}

/** Register a mounted PDF.js `.textLayer` and its `.endOfContent` sentinel. Returns an idempotent disposer. */
export function registerPdfTextLayer(textLayerDiv: HTMLElement, endDiv: HTMLElement): () => void {
  reorderTextLayerDom(textLayerDiv, endDiv);
  let disposed = false;
  let selLayer: HTMLElement | null = null;
  if (
    textLayerDiv.parentElement &&
    typeof document !== 'undefined' &&
    typeof document.createElement === 'function'
  ) {
    selLayer = document.createElement('div');
    selLayer.className = 'pdf-sel-layer';
    selLayer.setAttribute('aria-hidden', 'true');
    textLayerDiv.parentElement.append(selLayer);
    textLayerDiv.classList.add('custom-sel');
  }
  const onMouseDown = () => {
    textLayerDiv.classList.add('selecting');
  };
  textLayerDiv.addEventListener('mousedown', onMouseDown);
  textLayers.set(textLayerDiv, { endDiv, selLayer });
  enableGlobalListeners();

  return () => {
    if (disposed) return;
    disposed = true;
    textLayerDiv.removeEventListener('mousedown', onMouseDown);
    textLayerDiv.classList?.remove('custom-sel');
    selLayer?.remove();
    resetLayer(endDiv, textLayerDiv);
    textLayers.delete(textLayerDiv);
    if (textLayers.size === 0 && globalAC) {
      globalAC.abort();
      globalAC = null;
      isPointerDown = false;
      lockColumn(null);
    }
  };
}
