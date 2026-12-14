import { db, type DocRecord } from '../db/db';
import { desktop } from '../lib/desktop';
import type { PDFDocumentProxy } from '../pdf/loader';
import type { PdfAnnotationOptions } from '../pdfout/annotations';
import { ensurePdfBlobDownloaded } from './sync';

export function download(filename: string, data: string | Blob, type = 'text/markdown;charset=utf-8') {
  const safeName = filename.replace(/[\\/:*?"<>|\n\r]+/g, '_').trim() || 'download';
  const blob = typeof data === 'string' ? new Blob([data], { type }) : data;
  const nativeSave = desktop()?.saveFile;
  if (nativeSave) {
    void blob.arrayBuffer().then((buf) => {
      nativeSave(safeName, new Uint8Array(buf), blob.type || type);
    });
    return;
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = safeName;
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** Clean, cross-OS safe `.pdf` filename for exporting a paper locally. */
export function pdfDownloadName(doc: Pick<DocRecord, 'title' | 'fileName'>): string {
  const raw = (doc.fileName?.trim() || doc.title?.trim() || 'paper')
    .replace(/[\\/:*?"<>|\n\r]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const stem = raw.replace(/\.pdf$/i, '').slice(0, 120).trim() || 'paper';
  return `${stem}.pdf`;
}

/** Deduplicate filenames inside a batch ZIP export ("paper.pdf", "paper (2).pdf", ...). */
export function uniquePdfEntryName(name: string, used: Set<string>): string {
  const base = name.replace(/\.pdf$/i, '');
  let candidate = `${base}.pdf`;
  let n = 2;
  while (used.has(candidate.toLowerCase())) {
    candidate = `${base} (${n++}).pdf`;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

async function resolvePdfBlob(
  doc: Pick<DocRecord, 'id' | 'hasPdf' | 'hash'>,
  onProgress?: (msg: string) => void,
): Promise<Blob | null> {
  const local = await db.blobs.get(doc.id);
  if (local) return local.blob;
  if (!doc.hasPdf || !doc.hash) return null;
  onProgress?.('正在从云端获取 PDF…');
  await ensurePdfBlobDownloaded(doc.id, {
    priority: 'foreground',
    onProgress: (loaded, total) => {
      if (total > 0) {
        const pct = Math.min(100, Math.round((loaded / total) * 100));
        onProgress?.(`正在从云端下载 PDF… ${(loaded / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB (${pct}%)`);
      } else if (loaded > 0) {
        onProgress?.(`正在从云端下载 PDF… ${(loaded / 1048576).toFixed(1)} MB`);
      }
    },
  });
  return (await db.blobs.get(doc.id))?.blob ?? null;
}

/** Download a single paper's original PDF to local disk (optionally with highlights, ink, and comments). */
export async function exportDocPdf(
  doc: Pick<DocRecord, 'id' | 'title' | 'fileName' | 'hasPdf' | 'hash'>,
  onProgress?: (msg: string) => void,
  opts?: { annotations?: PdfAnnotationOptions },
): Promise<void> {
  const blob = await resolvePdfBlob(doc, onProgress);
  if (!blob) {
    throw new Error('未找到该文献的 PDF 文件（若为云端文献，请确认已登录云同步且网络畅通）。');
  }
  const ann = opts?.annotations;
  const wantAnn = !!(ann?.includeHighlights || ann?.includeInk || ann?.includeComments);
  if (wantAnn) {
    const [notes, inks] = await Promise.all([
      db.notes.where('docId').equals(doc.id).toArray(),
      db.inks.where('docId').equals(doc.id).toArray(),
    ]);
    const hasOrigData =
      notes.some((n) => n.layer !== 'translated' && ((ann?.includeHighlights && n.rects?.length) || (ann?.includeComments && n.comment?.trim()))) ||
      (ann?.includeInk && inks.some((s) => s.layer !== 'translated' && s.points?.length));
    if (hasOrigData) {
      onProgress?.('正在写入高亮与手写批注…');
      const { buildAnnotatedOriginalPdf } = await import('../pdfout/annotations');
      const annotatedBytes = await buildAnnotatedOriginalPdf(await blob.arrayBuffer(), notes, inks, ann!);
      const base = pdfDownloadName(doc).replace(/\.pdf$/i, '');
      download(`${base}-annotated.pdf`, new Blob([annotatedBytes as Uint8Array<ArrayBuffer>], { type: 'application/pdf' }), 'application/pdf');
      return;
    }
  }
  download(pdfDownloadName(doc), blob, 'application/pdf');
}

/** Download one or more papers' original PDFs locally (1 paper → .pdf directly; 2+ papers → .zip). */
export async function exportDocsPdfBatch(
  docs: Pick<DocRecord, 'id' | 'title' | 'fileName' | 'hasPdf' | 'hash'>[],
  onProgress?: (msg: string) => void,
): Promise<{ count: number; skipped: number }> {
  const candidates = docs.filter((d) => d.hasPdf);
  if (!candidates.length) {
    throw new Error('选中的文献中没有可下载的 PDF 文件。');
  }
  if (candidates.length === 1) {
    await exportDocPdf(candidates[0], onProgress);
    return { count: 1, skipped: docs.length - 1 };
  }

  const { Zip, ZipPassThrough } = await import('fflate');
  const parts: BlobPart[] = [];
  let fail: unknown = null;
  let resolveDone!: () => void;
  const done = new Promise<void>((r) => (resolveDone = r));
  const zip = new Zip((err, chunk, final) => {
    if (err) fail = err;
    parts.push(chunk.slice());
    if (final) resolveDone();
  });

  const usedNames = new Set<string>();
  let count = 0;
  let skipped = docs.length - candidates.length;
  for (let i = 0; i < candidates.length; i++) {
    const d = candidates[i];
    onProgress?.(`正在准备第 ${i + 1}/${candidates.length} 篇：${d.title.slice(0, 28)}`);
    const blob = await resolvePdfBlob(d, (m) => onProgress?.(`(${i + 1}/${candidates.length}) ${m}`));
    if (!blob) {
      skipped++;
      continue;
    }
    const entryName = uniquePdfEntryName(pdfDownloadName(d), usedNames);
    const f = new ZipPassThrough(entryName); // PDFs are already compressed
    zip.add(f);
    const reader = blob.stream().getReader();
    for (;;) {
      const { value, done: end } = await reader.read();
      if (end) break;
      f.push(value);
    }
    f.push(new Uint8Array(0), true);
    count++;
  }
  zip.end();
  await done;
  if (fail) throw fail;
  if (!count) {
    throw new Error('未能获取到任何可下载的 PDF 文件（请检查云同步连接）。');
  }
  const zipBlob = new Blob(parts, { type: 'application/zip' });
  download(`PaperBridge-文献-${new Date().toLocaleDateString('sv-SE')}.zip`, zipBlob, 'application/zip');
  return { count, skipped };
}

export type BilingualMode = 'bilingual' | 'translation';

/** Markdown export of the full-text translation (uses cached translations only). */
/** Markdown export from the reader's current document (cached translations only). */
export async function exportBilingual(pdf: PDFDocumentProxy, _docId: string, title: string, mode: BilingualMode) {
  const { cachedPageTranslations, pageParagraphs } = await import('./fulltext');
  const lines: string[] = [`# ${title}`, ''];
  let missing = 0;
  for (let i = 0; i < pdf.numPages; i++) {
    const paras = (await pageParagraphs(i)).filter((p) => p.kind !== 'other');
    const map = await cachedPageTranslations(i);
    lines.push(`<!-- page ${i + 1} -->`, '');
    for (const p of paras) {
      const t = map.get(p.id);
      if (!t && map.has(p.id)) missing++;
      const heading = p.kind === 'heading';
      if (mode === 'bilingual') {
        if (heading) lines.push(`## ${p.text}${t ? ` / ${t}` : ''}`, '');
        else {
          lines.push(p.text, '');
          if (t) lines.push(`> ${t.replace(/\n/g, '\n> ')}`, '');
        }
      } else {
        const out = t || p.text;
        lines.push(heading ? `## ${out}` : out, '');
      }
    }
  }
  download(`${title}${mode === 'bilingual' ? '.双语' : '.译文'}.md`, lines.join('\n'));
  return missing;
}

export async function exportNotes(docId: string, title: string) {
  const notes = await db.notes.where('docId').equals(docId).toArray();
  notes.sort((a, b) => a.pageIndex - b.pageIndex || (a.rects[0]?.y ?? 0) - (b.rects[0]?.y ?? 0));
  const lines = [`# ${title} · 笔记`, ''];
  for (const n of notes) {
    lines.push(`> ${n.quote.replace(/\n/g, '\n> ')}`);
    lines.push(`> — p.${n.pageIndex + 1}${n.layer === 'translated' ? '（译文）' : ''}`, '');
    if (n.translation) lines.push(`**译文**：${n.translation}`, '');
    if (n.comment) lines.push(n.comment, '');
    lines.push('---', '');
  }
  download(`${title}.笔记.md`, lines.join('\n'));
}
