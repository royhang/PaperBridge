import 'fake-indexeddb/auto';
import { unzipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../db/db';
import { exportDocPdf, exportDocsPdfBatch, pdfDownloadName, uniquePdfEntryName } from '../export';

describe('local PDF export & batch download', () => {
  const saved: { name: string; bytes: Uint8Array; type: string }[] = [];

  beforeEach(async () => {
    saved.length = 0;
    await db.blobs.clear();
    await db.docs.clear();
    // Intercept via the desktop saveFile hook so tests run cleanly in Node without DOM URL.createObjectURL
    (globalThis as unknown as { window?: Record<string, unknown> }).window = {
      paperbridgeDesktop: {
        version: '2.1.0',
        platform: 'test',
        saveFile: (name: string, data: Uint8Array, mime?: string) => {
          saved.push({ name, bytes: data, type: mime ?? '' });
        },
      },
    };
  });

  afterEach(() => {
    delete (globalThis as unknown as { window?: unknown }).window;
    vi.restoreAllMocks();
  });

  it('builds safe .pdf filenames and deduplicates batch entries', () => {
    expect(pdfDownloadName({ title: 'A: Study / of * RL', fileName: '' })).toBe('A Study of RL.pdf');
    expect(pdfDownloadName({ title: 'Fallback', fileName: 'my-paper.PDF' })).toBe('my-paper.pdf');
    expect(pdfDownloadName({ title: '  ', fileName: '  ' })).toBe('paper.pdf');

    const used = new Set<string>();
    expect(uniquePdfEntryName('Paper.pdf', used)).toBe('Paper.pdf');
    expect(uniquePdfEntryName('paper.pdf', used)).toBe('paper (2).pdf');
    expect(uniquePdfEntryName('Paper.pdf', used)).toBe('Paper (3).pdf');
  });

  it('downloads a single local PDF directly with clean filename', async () => {
    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]); // %PDF-1.4
    await db.blobs.put({ id: 'd1', blob: new Blob([pdfBytes], { type: 'application/pdf' }) });

    await exportDocPdf({ id: 'd1', title: 'Attention Is All You Need', fileName: '', hasPdf: true, hash: 'h1' });
    await new Promise((r) => setTimeout(r, 10));

    expect(saved).toHaveLength(1);
    expect(saved[0].name).toBe('Attention Is All You Need.pdf');
    expect(Array.from(saved[0].bytes)).toEqual(Array.from(pdfBytes));
  });

  it('packages multiple selected PDFs into one deduplicated ZIP and skips metadata-only entries', async () => {
    const a = new TextEncoder().encode('%PDF-1.4 paper A');
    const b = new TextEncoder().encode('%PDF-1.4 paper B');
    await db.blobs.bulkPut([
      { id: 'd1', blob: new Blob([a], { type: 'application/pdf' }) },
      { id: 'd2', blob: new Blob([b], { type: 'application/pdf' }) },
    ]);

    const res = await exportDocsPdfBatch([
      { id: 'd1', title: 'Same Title', fileName: '', hasPdf: true, hash: 'ha' },
      { id: 'd2', title: 'Same Title', fileName: '', hasPdf: true, hash: 'hb' },
      { id: 'd3', title: 'Metadata Only', fileName: '', hasPdf: false, hash: '' },
    ]);
    await new Promise((r) => setTimeout(r, 10));

    expect(res).toEqual({ count: 2, skipped: 1 });
    expect(saved).toHaveLength(1);
    expect(saved[0].name).toMatch(/^PaperBridge-文献-\d{4}-\d{2}-\d{2}\.zip$/);

    const entries = unzipSync(saved[0].bytes);
    expect(Object.keys(entries).sort()).toEqual(['Same Title (2).pdf', 'Same Title.pdf']);
    expect(new TextDecoder().decode(entries['Same Title.pdf'])).toBe('%PDF-1.4 paper A');
    expect(new TextDecoder().decode(entries['Same Title (2).pdf'])).toBe('%PDF-1.4 paper B');
  });
});
