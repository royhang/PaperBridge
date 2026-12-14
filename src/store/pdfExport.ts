import { create } from 'zustand';
import { db, uid } from '../db/db';
import type { PdfAnnotationOptions } from '../pdfout/annotations';
import type { PageDiag, PdfMode, PdfTranslateOptions, PdfTranslateStats } from '../pdfout/translatePdf';
import { download } from '../services/export';
import { ensurePdfBlobDownloaded } from '../services/sync';
import { describeError } from '../services/translate';

export interface PdfExportResult {
  url: string;
  blob: Blob;
  stats: PdfTranslateStats;
  diagnostics?: PageDiag[];
  mode: PdfMode;
}

export interface PdfExportJob {
  id: string;
  docId: string;
  title: string;
  mode: PdfMode;
  from: number;
  to: number;
  fileName: string;
  autoDownload: boolean;
  status: 'running' | 'done' | 'error' | 'cancelled';
  msg: string;
  frac: number;
  error?: string;
  result?: PdfExportResult;
  bannerVisible: boolean;
  startedAt: number;
  finishedAt?: number;
}

export interface StartPdfExportOptions {
  docId: string;
  title: string;
  mode: PdfMode;
  from: number;
  to: number;
  autoDownload: boolean;
  annotations?: PdfAnnotationOptions;
}

export interface PdfExportDeps {
  loadBytes?: (docId: string) => Promise<ArrayBuffer>;
  buildPdf?: (opts: PdfTranslateOptions) => Promise<{ bytes: Uint8Array; stats: PdfTranslateStats; diagnostics?: PageDiag[] }>;
  saveFile?: (filename: string, data: Blob, type?: string) => void;
  createUrl?: (blob: Blob) => string;
  revokeUrl?: (url: string) => void;
}

export function translatedPdfFileName(title: string, mode: PdfMode): string {
  const safe =
    title
      .replace(/[\\/:*?"<>|\n\r]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80)
      .trim() || 'paper';
  return `${safe}-${mode === 'mono' ? 'zh' : mode}.pdf`;
}

const controllers = new Map<string, AbortController>();
const bannerTimers = new Map<string, ReturnType<typeof setTimeout>>();

function clearBannerTimer(docId: string) {
  const timer = bannerTimers.get(docId);
  if (timer) {
    clearTimeout(timer);
    bannerTimers.delete(docId);
  }
}

async function defaultLoadBytes(docId: string): Promise<ArrayBuffer> {
  let entry = await db.blobs.get(docId);
  if (!entry) {
    const doc = await db.docs.get(docId);
    if (doc?.hasPdf && doc.hash) {
      await ensurePdfBlobDownloaded(docId, { priority: 'foreground' }).catch(() => false);
      entry = await db.blobs.get(docId);
    }
  }
  if (!entry) throw new Error('找不到 PDF 文件');
  return entry.blob.arrayBuffer();
}

interface PdfExportStore {
  jobs: Record<string, PdfExportJob>;
  dialogDocId: string | null;
  openDialog: (docId: string) => void;
  closeDialog: () => void;
  setAutoDownload: (docId: string, enabled: boolean) => void;
  cancelExport: (docId: string) => void;
  hideBanner: (docId: string) => void;
  dismissJob: (docId: string) => void;
  startExport: (opts: StartPdfExportOptions, deps?: PdfExportDeps) => Promise<void>;
}

export const usePdfExport = create<PdfExportStore>()((set, get) => ({
  jobs: {},
  dialogDocId: null,
  openDialog: (docId) => set({ dialogDocId: docId }),
  closeDialog: () => set({ dialogDocId: null }),
  setAutoDownload: (docId, enabled) =>
    set((s) => {
      const cur = s.jobs[docId];
      if (!cur) return s;
      return { jobs: { ...s.jobs, [docId]: { ...cur, autoDownload: enabled } } };
    }),
  cancelExport: (docId) => {
    controllers.get(docId)?.abort();
  },
  hideBanner: (docId) => {
    clearBannerTimer(docId);
    set((s) => {
      const cur = s.jobs[docId];
      if (!cur || !cur.bannerVisible) return s;
      return { jobs: { ...s.jobs, [docId]: { ...cur, bannerVisible: false } } };
    });
  },
  dismissJob: (docId) => {
    clearBannerTimer(docId);
    controllers.get(docId)?.abort();
    controllers.delete(docId);
    const cur = get().jobs[docId];
    if (cur?.result?.url && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      try {
        URL.revokeObjectURL(cur.result.url);
      } catch {
        /* ignore */
      }
    }
    set((s) => {
      if (!(docId in s.jobs)) return s;
      const next = { ...s.jobs };
      delete next[docId];
      return { jobs: next };
    });
  },
  startExport: async (opts, deps) => {
    const { docId, title, mode, from, to, autoDownload } = opts;
    clearBannerTimer(docId);
    controllers.get(docId)?.abort();

    const prev = get().jobs[docId];
    const revokeUrl = deps?.revokeUrl ?? ((u: string) => URL.revokeObjectURL(u));
    if (prev?.result?.url) {
      try {
        revokeUrl(prev.result.url);
      } catch {
        /* ignore */
      }
    }

    const ctrl = new AbortController();
    controllers.set(docId, ctrl);
    const jobId = uid();
    const fileName = translatedPdfFileName(title, mode);

    const initial: PdfExportJob = {
      id: jobId,
      docId,
      title,
      mode,
      from,
      to,
      fileName,
      autoDownload,
      status: 'running',
      msg: '准备导出…',
      frac: 0,
      bannerVisible: true,
      startedAt: Date.now(),
    };
    set((s) => ({ jobs: { ...s.jobs, [docId]: initial } }));

    const loadBytes = deps?.loadBytes ?? defaultLoadBytes;
    const saveFile = deps?.saveFile ?? ((name: string, data: Blob, type = 'application/pdf') => download(name, data, type));
    const createUrl = deps?.createUrl ?? ((b: Blob) => URL.createObjectURL(b));

    try {
      const bytes = await loadBytes(docId);
      ctrl.signal.throwIfAborted();

      const buildPdf =
        deps?.buildPdf ??
        (async (buildOpts: PdfTranslateOptions) => (await import('../pdfout/translatePdf')).buildTranslatedPdf(buildOpts));

      const ann = opts.annotations;
      const wantAnn = !!(ann?.includeHighlights || ann?.includeInk || ann?.includeComments);
      let annotationsPayload: PdfTranslateOptions['annotations'] | undefined;
      if (wantAnn) {
        const [notes, inks] = await Promise.all([
          db.notes.where('docId').equals(docId).toArray().catch(() => []),
          db.inks.where('docId').equals(docId).toArray().catch(() => []),
        ]);
        annotationsPayload = { ...ann, notes, inks };
      }

      const { bytes: outBytes, stats, diagnostics } = await buildPdf({
        docId,
        title,
        bytes,
        mode,
        from,
        to,
        signal: ctrl.signal,
        annotations: annotationsPayload,
        onProgress: (msg, frac) => {
          set((s) => {
            const cur = s.jobs[docId];
            if (!cur || cur.id !== jobId) return s;
            return {
              jobs: {
                ...s.jobs,
                [docId]: {
                  ...cur,
                  msg,
                  frac: frac !== undefined ? frac : cur.frac,
                },
              },
            };
          });
        },
      });

      ctrl.signal.throwIfAborted();
      const latest = get().jobs[docId];
      if (!latest || latest.id !== jobId) return;
      const shouldAuto = latest.autoDownload;

      const blob = new Blob([outBytes as Uint8Array<ArrayBuffer>], { type: 'application/pdf' });
      const url = createUrl(blob);

      set((s) => {
        const cur = s.jobs[docId];
        if (!cur || cur.id !== jobId) return s;
        return {
          jobs: {
            ...s.jobs,
            [docId]: {
              ...cur,
              status: 'done',
              frac: 1,
              msg: shouldAuto ? '已生成并自动下载' : '已生成',
              result: { url, blob, stats, diagnostics, mode },
              bannerVisible: true,
              finishedAt: Date.now(),
            },
          },
        };
      });

      if (shouldAuto) {
        saveFile(fileName, blob, 'application/pdf');
      }

      const timer = setTimeout(() => {
        set((s) => {
          const cur = s.jobs[docId];
          if (!cur || cur.id !== jobId) return s;
          return { jobs: { ...s.jobs, [docId]: { ...cur, bannerVisible: false } } };
        });
        bannerTimers.delete(docId);
      }, shouldAuto ? 8000 : 15000);
      (timer as { unref?: () => void }).unref?.();
      bannerTimers.set(docId, timer);
    } catch (e) {
      const cur = get().jobs[docId];
      if (!cur || cur.id !== jobId) return;
      if ((e as Error).name === 'AbortError' || ctrl.signal.aborted) {
        set((s) => {
          const latest = s.jobs[docId];
          if (!latest || latest.id !== jobId) return s;
          return {
            jobs: {
              ...s.jobs,
              [docId]: {
                ...latest,
                status: 'cancelled',
                msg: '已停止',
                bannerVisible: false,
                finishedAt: Date.now(),
              },
            },
          };
        });
      } else {
        set((s) => {
          const latest = s.jobs[docId];
          if (!latest || latest.id !== jobId) return s;
          return {
            jobs: {
              ...s.jobs,
              [docId]: {
                ...latest,
                status: 'error',
                error: describeError(e),
                bannerVisible: true,
                finishedAt: Date.now(),
              },
            },
          };
        });
      }
    } finally {
      if (controllers.get(docId) === ctrl) {
        controllers.delete(docId);
      }
    }
  },
}));
