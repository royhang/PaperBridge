import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PdfTranslateStats } from '../../pdfout/translatePdf';
import { translatedPdfFileName, usePdfExport } from '../pdfExport';

const SAMPLE_STATS: PdfTranslateStats = {
  pages: 3,
  paragraphs: 12,
  formulas: 4,
  overflow: 0,
  kept: 0,
  skippedPages: [],
};

describe('background PDF export store', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    usePdfExport.setState({ jobs: {}, dialogDocId: null });
  });

  afterEach(() => {
    for (const docId of Object.keys(usePdfExport.getState().jobs)) {
      usePdfExport.getState().dismissJob(docId);
    }
    vi.useRealTimers();
  });

  it('builds clean filenames for mono, side, and dual modes', () => {
    expect(translatedPdfFileName('My: Paper / Title?', 'mono')).toBe('My Paper Title-zh.pdf');
    expect(translatedPdfFileName('Attention', 'side')).toBe('Attention-side.pdf');
    expect(translatedPdfFileName('Attention', 'dual')).toBe('Attention-dual.pdf');
  });

  it('automatically downloads finished PDF in silent background mode and auto-hides banner', async () => {
    const saveFile = vi.fn();
    const createUrl = vi.fn(() => 'blob:mock-1');
    const revokeUrl = vi.fn();

    await usePdfExport.getState().startExport(
      { docId: 'doc-1', title: 'Test Paper', mode: 'mono', from: 0, to: 2, autoDownload: true },
      {
        loadBytes: async () => new ArrayBuffer(8),
        buildPdf: async (opts) => {
          opts.onProgress?.('正在翻译第 1/3 页', 0.33);
          return { bytes: new Uint8Array([37, 80, 68, 70]), stats: SAMPLE_STATS };
        },
        saveFile,
        createUrl,
        revokeUrl,
      },
    );

    const job = usePdfExport.getState().jobs['doc-1'];
    expect(job?.status).toBe('done');
    expect(job?.frac).toBe(1);
    expect(job?.result?.url).toBe('blob:mock-1');
    expect(job?.bannerVisible).toBe(true);
    expect(saveFile).toHaveBeenCalledTimes(1);
    expect(saveFile).toHaveBeenCalledWith('Test Paper-zh.pdf', expect.any(Blob), 'application/pdf');

    // Banner auto-hides after 8s while keeping result intact for preview/re-download
    vi.advanceTimersByTime(8000);
    expect(usePdfExport.getState().jobs['doc-1']?.bannerVisible).toBe(false);
    expect(usePdfExport.getState().jobs['doc-1']?.result?.url).toBe('blob:mock-1');
  });

  it('supports promoting an in-flight preview export to background auto-download', async () => {
    const saveFile = vi.fn();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });

    const p = usePdfExport.getState().startExport(
      { docId: 'doc-2', title: 'Dual Paper', mode: 'dual', from: 0, to: 1, autoDownload: false },
      {
        loadBytes: async () => new ArrayBuffer(8),
        buildPdf: async () => {
          await gate;
          return { bytes: new Uint8Array([1, 2, 3]), stats: SAMPLE_STATS };
        },
        saveFile,
        createUrl: () => 'blob:mock-2',
        revokeUrl: vi.fn(),
      },
    );

    await vi.waitFor(() => {
      expect(usePdfExport.getState().jobs['doc-2']?.status).toBe('running');
    });
    expect(saveFile).not.toHaveBeenCalled();

    // User clicks "转入后台并自动下载" while export is still running
    usePdfExport.getState().setAutoDownload('doc-2', true);
    release();
    await p;

    expect(usePdfExport.getState().jobs['doc-2']?.status).toBe('done');
    expect(saveFile).toHaveBeenCalledTimes(1);
    expect(saveFile).toHaveBeenCalledWith('Dual Paper-dual.pdf', expect.any(Blob), 'application/pdf');
  });

  it('does not auto-download in preview mode unless promoted, and revokes old blob URL on re-export', async () => {
    const saveFile = vi.fn();
    const revokeUrl = vi.fn();
    let n = 0;

    const runPreview = () =>
      usePdfExport.getState().startExport(
        { docId: 'doc-3', title: 'Side Paper', mode: 'side', from: 0, to: 0, autoDownload: false },
        {
          loadBytes: async () => new ArrayBuffer(8),
          buildPdf: async () => ({ bytes: new Uint8Array([1]), stats: SAMPLE_STATS }),
          saveFile,
          createUrl: () => `blob:mock-${++n}`,
          revokeUrl,
        },
      );

    await runPreview();
    expect(saveFile).not.toHaveBeenCalled();
    expect(revokeUrl).not.toHaveBeenCalled();

    await runPreview();
    expect(revokeUrl).toHaveBeenCalledWith('blob:mock-1');
    expect(usePdfExport.getState().jobs['doc-3']?.result?.url).toBe('blob:mock-2');
  });

  it('handles cancellation and errors cleanly without triggering download', async () => {
    const saveFile = vi.fn();

    const p1 = usePdfExport.getState().startExport(
      { docId: 'doc-cancel', title: 'Cancel Paper', mode: 'mono', from: 0, to: 0, autoDownload: true },
      {
        loadBytes: async () => new ArrayBuffer(8),
        buildPdf: (opts) =>
          new Promise((_, reject) => {
            opts.signal?.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })));
          }),
        saveFile,
        createUrl: () => 'blob:unused',
        revokeUrl: vi.fn(),
      },
    );

    await vi.waitFor(() => {
      expect(usePdfExport.getState().jobs['doc-cancel']?.status).toBe('running');
    });
    usePdfExport.getState().cancelExport('doc-cancel');
    await p1;

    expect(usePdfExport.getState().jobs['doc-cancel']?.status).toBe('cancelled');
    expect(usePdfExport.getState().jobs['doc-cancel']?.bannerVisible).toBe(false);
    expect(saveFile).not.toHaveBeenCalled();

    await usePdfExport.getState().startExport(
      { docId: 'doc-err', title: 'Error Paper', mode: 'mono', from: 0, to: 0, autoDownload: true },
      {
        loadBytes: async () => {
          throw new Error('缺少 PDF 数据');
        },
        saveFile,
      },
    );

    expect(usePdfExport.getState().jobs['doc-err']?.status).toBe('error');
    expect(usePdfExport.getState().jobs['doc-err']?.error).toContain('缺少 PDF 数据');
    expect(usePdfExport.getState().jobs['doc-err']?.bannerVisible).toBe(true);
    expect(saveFile).not.toHaveBeenCalled();
  });
});
