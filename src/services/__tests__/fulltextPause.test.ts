import 'fake-indexeddb/auto';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../db/db';
import type { PDFDocumentProxy } from '../../pdf/loader';
import { useSettings } from '../../store/settings';

const translateCalls: string[][] = [];
let onFirstBatch!: () => void;

vi.mock('../translate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../translate')>();
  return {
    ...actual,
    getCachedTranslations: vi.fn(async (texts: string[]) => texts.map(() => '')),
    getCachedTranslationsDetailed: vi.fn(async (texts: string[]) => texts.map(() => ({ result: '', kind: 'miss' as const, manual: false }))),
    translateBatch: vi.fn(async (texts: string[]) => {
      translateCalls.push(texts);
      if (translateCalls.length === 1) onFirstBatch?.();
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

import { pauseFullText, resumeFullText, runFullText, stopFullText, waitWhilePaused } from '../fulltext';
import { useReader } from '../../store/reader';

describe('full-text translation pause & resume controls', () => {
  beforeEach(async () => {
    translateCalls.length = 0;
    onFirstBatch = () => {};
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
});
