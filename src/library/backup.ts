import { Unzip, UnzipInflate, Zip, ZipDeflate, ZipPassThrough, strFromU8, strToU8 } from 'fflate';
import { db, type ChatRecord, type Collection, type DocRecord, type GlossaryEntry, type InkStroke, type NoteRecord, type TranslationRecord } from '../db/db';

/**
 * Whole-library backup: a .zip with manifest.json (records) + pdf/<docId>.pdf.
 * API keys / settings are NOT included (use 设置 → 数据 → 导出设置 for those).
 */
interface Manifest {
  app: 'paperbridge';
  version: 1;
  exportedAt: number;
  docs: DocRecord[];
  collections: Collection[];
  notes: NoteRecord[];
  inks?: InkStroke[];
  glossary: GlossaryEntry[];
  chats: ChatRecord[];
  translations: TranslationRecord[];
}

export async function exportLibrary(onProgress?: (msg: string) => void): Promise<Blob> {
  const parts: BlobPart[] = [];
  let fail: unknown = null;
  let resolveDone!: () => void;
  const done = new Promise<void>((r) => (resolveDone = r));
  const zip = new Zip((err, chunk, final) => {
    if (err) fail = err;
    // copy: fflate may reuse buffers
    parts.push(chunk.slice());
    if (final) resolveDone();
  });

  const manifest: Manifest = {
    app: 'paperbridge',
    version: 1,
    exportedAt: Date.now(),
    docs: await db.docs.toArray(),
    collections: await db.collections.toArray(),
    notes: await db.notes.toArray(),
    inks: await db.inks.toArray(),
    glossary: await db.glossary.toArray(),
    chats: await db.chats.toArray(),
    translations: await db.translations.toArray(),
  };
  const m = new ZipDeflate('manifest.json', { level: 6 });
  zip.add(m);
  m.push(strToU8(JSON.stringify(manifest)), true);

  const withPdf = manifest.docs.filter((d) => d.hasPdf);
  for (let i = 0; i < withPdf.length; i++) {
    const d = withPdf[i];
    onProgress?.(`打包 PDF ${i + 1}/${withPdf.length}`);
    const b = await db.blobs.get(d.id);
    if (!b) continue;
    const f = new ZipPassThrough(`pdf/${d.id}.pdf`); // PDFs are already compressed
    zip.add(f);
    const reader = b.blob.stream().getReader();
    for (;;) {
      const { value, done: end } = await reader.read();
      if (end) break;
      f.push(value);
    }
    f.push(new Uint8Array(0), true);
  }
  zip.end();
  await done;
  if (fail) throw fail;
  return new Blob(parts, { type: 'application/zip' });
}

export interface RestoreResult {
  docs: number;
  skippedDocs: number;
  notes: number;
  translations: number;
}

const MAX_BACKUP_ENTRIES = 10_000;
const MAX_BACKUP_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_SINGLE_ENTRY_BYTES = 250 * 1024 * 1024;

/** Merge a backup into the current library. Existing records (same id / same PDF) are kept. */
export async function importLibrary(file: Blob, onProgress?: (msg: string) => void): Promise<RestoreResult> {
  const pdfBlobs = new Map<string, Blob>();
  let manifestChunks: Uint8Array<ArrayBuffer>[] | null = null;
  let entryCount = 0;
  let totalUncompressed = 0;
  let unzipError: unknown = null;

  const unzip = new Unzip((entry) => {
    entryCount++;
    if (entryCount > MAX_BACKUP_ENTRIES) {
      unzipError = new Error('备份文件条目数量超出安全上限');
      return;
    }
    const isManifest = entry.name === 'manifest.json';
    const isPdf = entry.name.startsWith('pdf/') && entry.name.endsWith('.pdf');
    if (!isManifest && !isPdf) {
      return;
    }
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let entryBytes = 0;
    entry.ondata = (err, data, final) => {
      if (err) {
        unzipError = err;
        return;
      }
      if (data.byteLength > 0) {
        entryBytes += data.byteLength;
        totalUncompressed += data.byteLength;
        if (entryBytes > MAX_SINGLE_ENTRY_BYTES || totalUncompressed > MAX_BACKUP_TOTAL_BYTES) {
          unzipError = new Error('备份解压体积超出安全上限');
          return;
        }
        const safeChunk: Uint8Array<ArrayBuffer> =
          data.buffer instanceof ArrayBuffer && data.byteOffset === 0 && data.byteLength === data.buffer.byteLength
            ? (data as Uint8Array<ArrayBuffer>)
            : data.slice();
        chunks.push(safeChunk);
      }
      if (final) {
        if (isManifest) {
          manifestChunks = chunks;
        } else if (isPdf) {
          pdfBlobs.set(entry.name, new Blob(chunks, { type: 'application/pdf' }));
        }
      }
    };
    entry.start();
  });
  unzip.register(UnzipInflate);
  const reader = file.stream().getReader();
  let read = 0;
  try {
    for (;;) {
      if (unzipError) throw unzipError;
      const { value, done } = await reader.read();
      if (done) {
        unzip.push(new Uint8Array(0), true);
        break;
      }
      read += value.length;
      onProgress?.(`读取备份 ${(read / 1048576).toFixed(1)} MB`);
      unzip.push(value);
      if (unzipError) throw unzipError;
    }
  } finally {
    reader.releaseLock();
  }
  if (unzipError) throw unzipError;

  if (!manifestChunks) throw new Error('不是有效的 PaperBridge 备份文件（缺少 manifest.json）');
  const mfChunks: Uint8Array<ArrayBuffer>[] = manifestChunks;
  const mfLen = mfChunks.reduce((n, c) => n + c.byteLength, 0);
  const mfBytes = new Uint8Array(mfLen);
  let off = 0;
  for (const c of mfChunks) {
    mfBytes.set(c, off);
    off += c.byteLength;
  }
  manifestChunks = null;

  const manifest = JSON.parse(strFromU8(mfBytes)) as Manifest;
  if (!manifest || manifest.app !== 'paperbridge' || !Array.isArray(manifest.docs)) {
    throw new Error('不是 PaperBridge 备份文件');
  }

  const result: RestoreResult = { docs: 0, skippedDocs: 0, notes: 0, translations: 0 };
  const idMap = new Map<string, string>(); // backup docId → local docId (for duplicates by hash)
  for (const d of manifest.docs) {
    onProgress?.(`导入文献 ${result.docs + result.skippedDocs + 1}/${manifest.docs.length}`);
    const pdfKey = `pdf/${d.id}.pdf`;
    const byId = await db.docs.get(d.id);
    const byHash = d.hash ? await db.docs.where('hash').equals(d.hash).first() : undefined;
    const existing = byId ?? byHash;
    if (existing) {
      pdfBlobs.delete(pdfKey);
      idMap.set(d.id, existing.id);
      result.skippedDocs++;
      continue;
    }
    const pdfBlob = pdfBlobs.get(pdfKey);
    pdfBlobs.delete(pdfKey);
    await db.transaction('rw', db.docs, db.blobs, async () => {
      await db.docs.add({ ...d, hasPdf: !!pdfBlob && d.hasPdf });
      if (pdfBlob) await db.blobs.put({ id: d.id, blob: pdfBlob });
    });
    idMap.set(d.id, d.id);
    result.docs++;
  }
  pdfBlobs.clear();
  const mapDoc = (id: string) => idMap.get(id) ?? id;
  for (const c of manifest.collections ?? []) if (!(await db.collections.get(c.id))) await db.collections.add(c);
  for (const n of manifest.notes ?? []) {
    if (await db.notes.get(n.id)) continue;
    await db.notes.add({ ...n, docId: mapDoc(n.docId) });
    result.notes++;
  }
  for (const s of manifest.inks ?? []) {
    if (!(await db.inks.get(s.id))) await db.inks.add({ ...s, docId: mapDoc(s.docId) });
  }
  for (const g of manifest.glossary ?? []) {
    if (!(await db.glossary.get(g.id))) await db.glossary.add({ ...g, scope: g.scope === 'global' ? 'global' : mapDoc(g.scope) });
  }
  for (const c of manifest.chats ?? []) if (!(await db.chats.get(c.id))) await db.chats.add({ ...c, docId: mapDoc(c.docId) });
  const newTr = [];
  for (const t of manifest.translations ?? []) if (!(await db.translations.get(t.key))) newTr.push({ ...t, docId: t.docId && mapDoc(t.docId) });
  if (newTr.length) await db.translations.bulkPut(newTr);
  result.translations = newTr.length;
  return result;
}
