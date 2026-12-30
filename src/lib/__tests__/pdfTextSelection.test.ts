import { describe, expect, it, vi } from 'vitest';
import {
  extractColumnSelectionText,
  isNativePdfSelectionBrowser,
  isSelectionBackward,
  registerPdfTextLayer,
} from '../pdfTextSelection';

describe('pdfTextSelection', () => {
  it('detects native PDF selection browsers accurately', () => {
    expect(isNativePdfSelectionBrowser(null, 'Mozilla/5.0 Chrome/148.0.0.0 Safari/537.36')).toBe(true);
    expect(isNativePdfSelectionBrowser(null, 'Mozilla/5.0 Chrome/152.0.0.0 Safari/537.36')).toBe(true);
    expect(isNativePdfSelectionBrowser(null, 'Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36')).toBe(false);
    expect(isNativePdfSelectionBrowser(null, 'Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15')).toBe(false);
    expect(isNativePdfSelectionBrowser(null, 'Mozilla/5.0', [{ brand: 'Chromium', version: '149' }])).toBe(true);
    expect(isNativePdfSelectionBrowser(null, 'Mozilla/5.0', [{ brand: 'Chromium', version: '140' }])).toBe(false);
  });

  it('registers and idempotently unregisters a text layer while tearing down global listeners', () => {
    const docListeners = new Map<string, number>();
    const winListeners = new Map<string, number>();
    const prevDoc = (globalThis as { document?: unknown }).document;
    const prevWin = (globalThis as { window?: unknown }).window;
    const prevElement = (globalThis as { Element?: unknown }).Element;
    (globalThis as { Element?: unknown }).Element = class {};

    (globalThis as { document?: unknown }).document = {
      addEventListener: vi.fn((type: string, _fn: unknown, opts?: { signal?: AbortSignal }) => {
        docListeners.set(type, (docListeners.get(type) ?? 0) + 1);
        opts?.signal?.addEventListener('abort', () => {
          docListeners.set(type, Math.max(0, (docListeners.get(type) ?? 1) - 1));
        });
      }),
    };
    (globalThis as { window?: unknown }).window = {
      addEventListener: vi.fn((type: string, _fn: unknown, opts?: { signal?: AbortSignal }) => {
        winListeners.set(type, (winListeners.get(type) ?? 0) + 1);
        opts?.signal?.addEventListener('abort', () => {
          winListeners.set(type, Math.max(0, (winListeners.get(type) ?? 1) - 1));
        });
      }),
    };

    try {
      const removed = vi.fn();
      let lastChild: unknown = null;
      const layer = {
        get lastChild() {
          return lastChild;
        },
        classList: {
          add: vi.fn(),
          remove: vi.fn(),
        },
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        append: vi.fn((child: unknown) => {
          lastChild = child;
        }),
      } as unknown as HTMLElement;
      const end = {
        parentNode: layer,
        style: { width: '100px', height: '200px', userSelect: 'text' },
      } as unknown as HTMLElement;
      lastChild = end;

      const dispose = registerPdfTextLayer(layer, end);
      expect(docListeners.get('selectionchange')).toBe(1);
      expect(winListeners.get('blur')).toBe(1);

      dispose();
      dispose(); // idempotent
      expect(docListeners.get('selectionchange')).toBe(0);
      expect(winListeners.get('blur')).toBe(0);
      expect(end.style.width).toBe('');
      expect(end.style.height).toBe('');
      expect(end.style.userSelect).toBe('');
      expect(removed).not.toHaveBeenCalled();
    } finally {
      (globalThis as { document?: unknown }).document = prevDoc;
      (globalThis as { window?: unknown }).window = prevWin;
      (globalThis as { Element?: unknown }).Element = prevElement;
    }
  });

  it('detects forward and backward selection direction from anchorNode and focusNode', () => {
    const sameNode = { compareDocumentPosition: () => 0 } as unknown as Node;
    expect(isSelectionBackward({ anchorNode: sameNode, anchorOffset: 2, focusNode: sameNode, focusOffset: 8 })).toBe(false);
    expect(isSelectionBackward({ anchorNode: sameNode, anchorOffset: 8, focusNode: sameNode, focusOffset: 2 })).toBe(true);

    const anchorForward = { compareDocumentPosition: () => 4 } as unknown as Node; // FOLLOWING
    const anchorBackward = { compareDocumentPosition: () => 2 } as unknown as Node; // PRECEDING
    const other = {} as unknown as Node;
    expect(isSelectionBackward({ anchorNode: anchorForward, anchorOffset: 0, focusNode: other, focusOffset: 0 })).toBe(false);
    expect(isSelectionBackward({ anchorNode: anchorBackward, anchorOffset: 0, focusNode: other, focusOffset: 0 })).toBe(true);

    expect(isSelectionBackward({ anchorNode: null, anchorOffset: 0, focusNode: other, focusOffset: 0 })).toBe(false);
    expect(isSelectionBackward({ anchorNode: sameNode, anchorOffset: 0, focusNode: null, focusOffset: 0 })).toBe(false);
  });

  it('extracts text strictly from the locked column and viewer root across multiple ranges', () => {
    const prevDoc = (globalThis as { document?: unknown }).document;
    const prevNode = (globalThis as { Node?: unknown }).Node;
    const prevElement = (globalThis as { Element?: unknown }).Element;

    class FakeElement {
      private classes: Set<string>;
      classList: { contains: (c: string) => boolean };
      parentElement: FakeElement | null = null;
      nodeType = 1;
      nodeName = 'DIV';
      constructor(classes: string[] = [], nodeName = 'DIV') {
        this.classes = new Set(classes);
        this.classList = { contains: (c: string) => this.classes.has(c) };
        this.nodeName = nodeName;
      }
      closest(sel: string): FakeElement | null {
        const cls = sel.startsWith('.') ? sel.slice(1) : '';
        if (cls && this.classes.has(cls)) return this;
        return this.parentElement ? this.parentElement.closest(sel) : null;
      }
      contains(node: { parentElement?: FakeElement | null }): boolean {
        let cur: unknown = node;
        while (cur) {
          if (cur === this) return true;
          cur = (cur as { parentElement?: FakeElement | null }).parentElement ?? null;
        }
        return false;
      }
    }
    const makeText = (val: string, parent: FakeElement) => ({
      nodeType: 3,
      nodeName: '#text',
      nodeValue: val,
      parentElement: parent,
    });

    const viewer = new FakeElement(['viewer']);
    const origPage1 = new FakeElement(['page']);
    origPage1.parentElement = viewer;
    const origTl1 = new FakeElement(['textLayer']);
    origTl1.parentElement = origPage1;
    const transPage1 = new FakeElement(['page', 'page-trans']);
    transPage1.parentElement = viewer;
    const transTl1 = new FakeElement(['textLayer']);
    transTl1.parentElement = transPage1;
    const origPage2 = new FakeElement(['page']);
    origPage2.parentElement = viewer;
    const origTl2 = new FakeElement(['textLayer']);
    origTl2.parentElement = origPage2;
    const sidebar = new FakeElement(['side']);

    const tOrig1 = makeText('Hello original one', origTl1);
    const tTrans1 = makeText('译文应该被忽略', transTl1);
    const tOrig2 = makeText('page two original', origTl2);
    const tSide = makeText('sidebar leak', sidebar);
    const nodes = [tOrig1, tTrans1, tOrig2, tSide];

    (globalThis as { Node?: unknown }).Node = { TEXT_NODE: 3, ELEMENT_NODE: 1 };
    (globalThis as { Element?: unknown }).Element = FakeElement;
    (globalThis as { document?: unknown }).document = {
      createTreeWalker: () => {
        let idx = -1;
        return {
          nextNode: () => {
            idx += 1;
            return nodes[idx] ?? null;
          },
        };
      },
    };

    try {
      const sel = {
        rangeCount: 2,
        isCollapsed: false,
        toString: () => 'Hello original one 译文应该被忽略 page two original sidebar leak',
        getRangeAt: (i: number) =>
          i === 0
            ? {
                collapsed: false,
                commonAncestorContainer: viewer,
                startContainer: tOrig1,
                startOffset: 6,
                endContainer: tTrans1,
                endOffset: 7,
                intersectsNode: (n: unknown) => n === tOrig1 || n === tTrans1,
              }
            : {
                collapsed: false,
                commonAncestorContainer: viewer,
                startContainer: tOrig2,
                startOffset: 0,
                endContainer: tOrig2,
                endOffset: 8,
                intersectsNode: (n: unknown) => n === tOrig2 || n === tSide,
              },
      } as unknown as Selection;

      const text = extractColumnSelectionText(sel, 'original', viewer as unknown as Element);
      expect(text).toBe('original one\n\npage two');
    } finally {
      (globalThis as { document?: unknown }).document = prevDoc;
      (globalThis as { Node?: unknown }).Node = prevNode;
      (globalThis as { Element?: unknown }).Element = prevElement;
    }
  });

  it('clears data-selecting on collapsed selection, pointercancel, and final textLayer disposal', () => {
    const handlers = new Map<string, (e?: unknown) => void>();
    const dataset: Record<string, string> = {};
    const prevDoc = (globalThis as { document?: unknown }).document;
    const prevWin = (globalThis as { window?: unknown }).window;
    const prevElement = (globalThis as { Element?: unknown }).Element;
    (globalThis as { Element?: unknown }).Element = class {};

    let currentSelection: {
      rangeCount: number;
      isCollapsed: boolean;
      anchorNode: unknown;
      getRangeAt: () => { collapsed: boolean; intersectsNode: () => boolean };
    } = {
      rangeCount: 1,
      isCollapsed: false,
      anchorNode: {
        parentElement: {
          closest: (sel: string) =>
            sel === '.page' ? { classList: { contains: (c: string) => c === 'page-trans' } } : null,
        },
      },
      getRangeAt: () => ({ collapsed: currentSelection.isCollapsed, intersectsNode: () => false }),
    };

    (globalThis as { document?: unknown }).document = {
      documentElement: { dataset },
      getSelection: () => currentSelection,
      addEventListener: vi.fn((type: string, fn: (e?: unknown) => void, opts?: { signal?: AbortSignal }) => {
        handlers.set(type, fn);
        opts?.signal?.addEventListener('abort', () => {
          handlers.delete(type);
        });
      }),
    };
    (globalThis as { window?: unknown }).window = {
      addEventListener: vi.fn(),
    };

    try {
      const layer = {
        lastChild: null as unknown,
        classList: { add: vi.fn(), remove: vi.fn() },
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        append: vi.fn(),
      } as unknown as HTMLElement;
      const end = {
        parentNode: layer,
        style: { width: '', height: '', userSelect: '' },
      } as unknown as HTMLElement;
      (layer as unknown as { lastChild: unknown }).lastChild = end;

      const dispose = registerPdfTextLayer(layer, end);

      // Dragging in translated column locks to 'translated'
      handlers.get('pointerdown')?.({ button: 0, target: currentSelection.anchorNode });
      handlers.get('selectionchange')?.();
      expect(dataset.selecting).toBe('translated');

      // pointercancel resets drag state and keeps valid non-collapsed selection lock
      handlers.get('pointercancel')?.();
      expect(dataset.selecting).toBe('translated');

      // Collapsed selection outside drag clears the lock
      currentSelection = { ...currentSelection, isCollapsed: true };
      handlers.get('selectionchange')?.();
      expect(dataset.selecting).toBeUndefined();

      // Re-lock and dispose the final layer -> lock must be cleared on <html>
      currentSelection = { ...currentSelection, isCollapsed: false };
      handlers.get('selectionchange')?.();
      expect(dataset.selecting).toBe('translated');
      dispose();
      expect(dataset.selecting).toBeUndefined();
    } finally {
      (globalThis as { document?: unknown }).document = prevDoc;
      (globalThis as { window?: unknown }).window = prevWin;
      (globalThis as { Element?: unknown }).Element = prevElement;
    }
  });
});
