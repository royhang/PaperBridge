import 'fake-indexeddb/auto';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../db/db';
import type { PDFDocumentProxy } from '../../pdf/loader';
import { useSettings } from '../../store/settings';

const translateCalls: Array<{ texts: string[]; docId?: string; docTitle?: string }> = [];
let onFirstBatch!: () => void;
let translateHook: ((opts?: { docId?: string }) => Promise<void> | void) | null = null;

vi.mock('../translate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../translate')>();
  return {
    ...actual,
    getCachedTranslations: vi.fn(async (texts: string[]) => texts.map(() => '')),
    getCachedTranslationsDetailed: vi.fn(async (texts: string[]) => texts.map(() => ({ result: '', kind: 'miss' as const, manual: false }))),
    translateBatch: vi.fn(async (texts: string[], opts?: { docId?: string; docTitle?: string }) => {
      translateCalls.push({ texts, docId: opts?.docId, docTitle: opts?.docTitle });
      if (translateCalls.length === 1) onFirstBatch?.();
      await translateHook?.(opts);
      return texts.map(() => '第一页以及第二页包含一个长度足够进行稳定测试的学术句子翻译示例。');
    }),
    cacheWriter: vi.fn(async () => async () => {}),
    describeError: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

vi.mock('../terms', () => ({
  prepareTerms: vi.fn(async () => {}),
}));

vi.mock('../../pdfout/translatePdf', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../pdfout/translatePdf')>();
  return {
    ...actual,
    renderSinglePage: vi.fn(async (_src: unknown, plan: { pageIndex: number }) => ({
      bytes: new Uint8Array([37, 80, 68, 70]),
      diag: { pageIndex: plan.pageIndex, regions: [], blocks: [] },
    })),
  };
});

import {
  MAX_RESIDENT_RENDERED_PAGES,
  ensureTranslatedPageRendered,
  evictFullTextSession,
  getFullTextLiveState,
  isFatalFullTextError,
  isFullTextActive,
  pauseFullText,
  resumeFullText,
  runFullText,
  stopAllFullText,
  stopFullText,
  waitWhilePaused,
} from '../fulltext';
import { ProviderError } from '../../providers/types';
import { NoProviderError } from '../translate';
import { useReader } from '../../store/reader';
import { saveReaderSnapshot } from '../../store/tabs';

async function makeDummyPdfBytes(lines: string[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const line of lines) {
    const page = doc.addPage([400, 400]);
    page.drawText(line, { x: 40, y: 300, size: 11, font });
  }
  return doc.save();
}

describe('full-text translation pause, resume, and multi-document concurrency', () => {
  beforeEach(async () => {
    stopAllFullText();
    evictFullTextSession('doc-pause');
    evictFullTextSession('doc-a');
    evictFullTextSession('doc-b');
    translateCalls.length = 0;
    onFirstBatch = () => {};
    translateHook = null;
    await db.blobs.clear();
    useReader.getState().close();
    useSettings.getState().set({ concurrency: 1, batchSize: 1 });
  });

  it('clears fullTextPaused automatically when fullTextRunning stops', () => {
    useReader.getState().setFullTextRunning(true);
    useReader.getState().setFullTextPaused(true);
    expect(useReader.getState().fullTextPaused).toBe(true);

    useReader.getState().setFullTextRunning(false);
    expect(useReader.getState().fullTextRunning).toBe(false);
    expect(useReader.getState().fullTextPaused).toBe(false);
  });

  it('pauses active runFullText between batches without dropping state and resumes cleanly', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    for (let i = 0; i < 2; i++) {
      const page = doc.addPage([400, 400]);
      page.drawText(`Page ${i + 1} has an academic sentence long enough to translate cleanly.`, { x: 40, y: 300, size: 11, font });
    }
    const bytes = await doc.save();
    await db.blobs.put({ id: 'doc-pause', blob: new Blob([bytes.slice()], { type: 'application/pdf' }) });

    const fakePdf = { numPages: 2 } as unknown as PDFDocumentProxy;
    useReader.getState().open('doc-pause', 'Pause Test', fakePdf, 0);

    onFirstBatch = () => {
      pauseFullText();
    };

    const runPromise = runFullText();

    await vi.waitFor(() => {
      expect(translateCalls.length).toBe(1);
      expect(useReader.getState().fullTextRunning).toBe(true);
      expect(useReader.getState().fullTextPaused).toBe(true);
    });

    // While paused, no second batch is dispatched
    await new Promise((r) => setTimeout(r, 40));
    expect(translateCalls.length).toBe(1);

    resumeFullText();
    await runPromise;

    expect(translateCalls.length).toBe(2);
    expect(useReader.getState().fullTextRunning).toBe(false);
    expect(useReader.getState().fullTextPaused).toBe(false);
    await vi.waitFor(() => {
      expect(useReader.getState().pageStates[0]?.status).toBe('done');
      expect(useReader.getState().pageStates[1]?.status).toBe('done');
    });
  });

  it('waitWhilePaused returns immediately when not paused and stopFullText clears paused flag', async () => {
    await waitWhilePaused(() => true);
    stopFullText();
    expect(useReader.getState().fullTextPaused).toBe(false);
  });

  it('runs multiple documents concurrently across tab switches without cross-doc bleed or cancellation', async () => {
    const bytesA = await makeDummyPdfBytes([
      'Paper A page one contains an academic sentence long enough to translate cleanly.',
      'Paper A page two contains another academic sentence long enough to translate cleanly.',
    ]);
    const bytesB = await makeDummyPdfBytes([
      'Paper B page one contains an independent sentence long enough to translate cleanly.',
      'Paper B page two contains another independent sentence long enough to translate cleanly.',
    ]);
    await db.blobs.put({ id: 'doc-a', blob: new Blob([bytesA.slice()], { type: 'application/pdf' }) });
    await db.blobs.put({ id: 'doc-b', blob: new Blob([bytesB.slice()], { type: 'application/pdf' }) });

    const pdfA = { numPages: 2 } as unknown as PDFDocumentProxy;
    const pdfB = { numPages: 2 } as unknown as PDFDocumentProxy;

    let releaseA!: () => void;
    const gateA = new Promise<void>((res) => {
      releaseA = res;
    });
    let releaseB!: () => void;
    const gateB = new Promise<void>((res) => {
      releaseB = res;
    });
    translateHook = async (opts) => {
      if (opts?.docId === 'doc-a') await gateA;
      if (opts?.docId === 'doc-b') await gateB;
    };

    useReader.getState().open('doc-a', 'Paper A', pdfA, 0);
    const runA = runFullText();
    await vi.waitFor(() => {
      expect(translateCalls.some((c) => c.docId === 'doc-a')).toBe(true);
    });
    expect(isFullTextActive('doc-a')).toBe(true);

    // Save Paper A's snapshot and switch foreground reader to Paper B without calling stopFullText
    const snapA = useReader.getState();
    saveReaderSnapshot('doc-a', {
      currentPage: snapA.currentPage,
      scale: snapA.scale,
      viewMode: snapA.viewMode,
      sideTab: snapA.sideTab,
      sideOpen: snapA.sideOpen,
      pageStates: snapA.pageStates,
      pageDiags: snapA.pageDiags,
      paraStates: snapA.paraStates,
      transVersion: snapA.transVersion,
    });
    useReader.getState().open('doc-b', 'Paper B', pdfB, 0);
    expect(isFullTextActive('doc-a')).toBe(true);
    expect(useReader.getState().fullTextJobs['doc-a']).toBe('running');

    // Start Paper B's translation concurrently while Paper A is still running in background
    const runB = runFullText();
    await vi.waitFor(() => {
      expect(translateCalls.some((c) => c.docId === 'doc-b')).toBe(true);
    });
    expect(useReader.getState().fullTextJobs).toEqual({ 'doc-a': 'running', 'doc-b': 'running' });

    // Pause ONLY Paper B (active doc); Paper A keeps running and completes in the background!
    pauseFullText();
    expect(useReader.getState().fullTextJobs).toEqual({ 'doc-a': 'running', 'doc-b': 'paused' });
    releaseA();
    await runA;
    expect(isFullTextActive('doc-a')).toBe(false);
    expect(useReader.getState().fullTextJobs).toEqual({ 'doc-b': 'paused' });

    // Resume Paper B and let it finish cleanly
    resumeFullText();
    releaseB();
    await runB;

    const callsA = translateCalls.filter((c) => c.docId === 'doc-a');
    const callsB = translateCalls.filter((c) => c.docId === 'doc-b');
    expect(callsA.length).toBe(2);
    expect(callsB.length).toBe(2);
    expect(callsA.every((c) => c.docTitle === 'Paper A')).toBe(true);
    expect(callsB.every((c) => c.docTitle === 'Paper B')).toBe(true);

    expect(isFullTextActive('doc-a')).toBe(false);
    expect(isFullTextActive('doc-b')).toBe(false);
    expect(useReader.getState().fullTextJobs).toEqual({});

    await vi.waitFor(() => {
      const liveA = getFullTextLiveState('doc-a');
      expect(liveA?.pageStates[0]?.status).toBe('done');
      expect(liveA?.pageStates[1]?.status).toBe('done');
      expect(useReader.getState().pageStates[0]?.status).toBe('done');
      expect(useReader.getState().pageStates[1]?.status).toBe('done');
    });
  });

  it('classifies fatal full-text errors accurately without aborting on arbitrary "Key" text', () => {
    expect(isFatalFullTextError(new NoProviderError('翻译'))).toBe(true);
    expect(isFatalFullTextError(new ProviderError('Unauthorized', 401))).toBe(true);
    expect(isFatalFullTextError(new ProviderError('Forbidden', 403))).toBe(true);
    expect(isFatalFullTextError(new ProviderError('Model not found', 404))).toBe(true);
    expect(isFatalFullTextError(new ProviderError('Temporary Key limit retryable', 429))).toBe(false);
    expect(isFatalFullTextError(new Error('Key feature translation timed out'))).toBe(false);
  });

  it('evicts old translated page bytes beyond LRU cap while preserving done status and rebuilding without API calls', async () => {
    const pageCount = MAX_RESIDENT_RENDERED_PAGES + 4;
    const bytes = await makeDummyPdfBytes(
      Array.from({ length: pageCount }, (_, i) => `Page ${i + 1} has an academic sentence long enough to translate cleanly.`),
    );
    await db.blobs.put({ id: 'doc-lru', blob: new Blob([bytes.slice()], { type: 'application/pdf' }) });
    const pdf = { numPages: pageCount } as unknown as PDFDocumentProxy;

    useReader.getState().open('doc-lru', 'LRU Test', pdf, pageCount - 1);
    await runFullText({ from: 0, to: pageCount - 1 });

    await vi.waitFor(() => {
      const live = getFullTextLiveState('doc-lru');
      expect(live?.pageStates[0]?.status).toBe('done');
      expect(live?.pageStates[pageCount - 1]?.status).toBe('done');
      // Oldest unprotected page 0 should have its bytes evicted while preserving status: 'done'
      expect(live?.pageStates[0]?.bytes).toBeUndefined();
      // Active page near the end stays resident
      expect(live?.pageStates[pageCount - 1]?.bytes).toBeDefined();
    });

    const callsBefore = translateCalls.length;
    await ensureTranslatedPageRendered(0);
    await vi.waitFor(() => {
      expect(getFullTextLiveState('doc-lru')?.pageStates[0]?.bytes).toBeDefined();
    });
    expect(translateCalls.length).toBe(callsBefore);
    evictFullTextSession('doc-lru');
  });
});
