import Dexie, { type EntityTable } from 'dexie';
import { sha256HexAsync } from '../lib/sha256';
import type { Paragraph } from '../pdf/types';
import type { SubSessionSeed } from '../lib/chatContext';
import type { ChatImage, ChatMessage } from '../providers/types';
import type { MetaSource, PaperMeta } from '../library/types';

export type ReadStatus = 'unread' | 'reading' | 'done';

export interface DocRecord {
  id: string;
  title: string;
  fileName: string;
  size: number;
  pageCount: number;
  addedAt: number;
  lastOpenedAt: number;
  lastPage: number;
  /** Last remembered reader view mode ('original' | 'dual' | 'translated'), synced across devices. */
  lastViewMode?: 'original' | 'dual' | 'translated';
  /** sha-256 of file bytes — used to dedupe imports ('' when there is no PDF yet) */
  hash: string;
  /** Bibliographic metadata. `title` above is kept in sync with meta.title for display. */
  meta: PaperMeta;
  /** Where the metadata came from; enrichment never overwrites 'manual'. */
  metaSource: MetaSource;
  tags: string[];
  collectionIds: string[];
  starred: boolean;
  status: ReadStatus;
  /** false for metadata-only entries (e.g. imported from BibTeX / DOI without open-access PDF) */
  hasPdf: boolean;
  /** Soft-delete timestamp (ms). Present when the item is in Trash. */
  deletedAt?: number;
  updatedAt: number;
}

export interface Collection {
  id: string;
  name: string;
  /** Optional parent collection id for nested Zotero-style folders. */
  parentId?: string | null;
  order: number;
  createdAt: number;
  updatedAt?: number;
}

/** Plain text of each page, for library-wide full-text search. */
export interface DocText {
  docId: string;
  pages: string[];
  version: number;
}

export interface DocBlob {
  id: string;
  blob: Blob;
}

export interface TranslationRecord {
  /** hash(provider fingerprint + langs + glossary version + text) */
  key: string;
  docId?: string;
  source: string;
  result: string;
  createdAt: number;
  updatedAt?: number;
  sourceLang?: string;
  targetLang?: string;
  providerKind?: string;
  model?: string;
  glossaryHash?: string;
  manual?: boolean;
}

export interface ParagraphCache {
  /** `${docId}:${pageIndex}` */
  key: string;
  docId: string;
  pageIndex: number;
  paragraphs: Paragraph[];
  /** Extractor version that produced this entry. */
  version?: number;
}

export interface GlossaryEntry {
  id: string;
  source: string;
  target: string;
  note?: string;
  /** 'global' or a docId */
  scope: string;
  createdAt: number;
  updatedAt?: number;
}

/** Rects are normalized to the page box: 0..1 in both axes, origin top-left. */
export interface NRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type HighlightColor = 'yellow' | 'green' | 'blue' | 'pink' | 'purple';
export type InkTarget = 'original' | 'translated';

export interface NoteRecord {
  id: string;
  docId: string;
  pageIndex: number;
  /** Which page layer the highlight belongs to (omitted = 'original' for backwards compatibility). */
  layer?: InkTarget;
  rects: NRect[];
  quote: string;
  color: HighlightColor;
  comment: string;
  /** Cached translation of the quote, if the user translated it. */
  translation?: string;
  createdAt: number;
  updatedAt?: number;
}

export interface ChatRecord {
  id: string;
  docId: string;
  title: string;
  messages: ChatMessage[];
  updatedAt: number;
  /** Rolling compacted summary of older turns slid out of the active window. */
  memorySummary?: string;
  /** Number of leading messages in `messages` already absorbed into `memorySummary`. */
  memoryCoveredCount?: number;
  /** User-pinned standing instructions for every answer in this conversation (never evicted). */
  pinnedRules?: string;
}

export interface SubSessionBackState {
  scrollTop: number;
  input: string;
  images: ChatImage[];
}

export interface SubSessionFrame {
  id: string;
  seed: SubSessionSeed;
  messages: ChatMessage[];
  /** 上一层离开时的样子，退出时放回去 */
  back: SubSessionBackState;
}

export interface SubSessionRecord {
  /** `${docId}:${chatId}` — one active local sub-session stack per (doc, chat) */
  chatKey: string;
  docId: string;
  chatId: string;
  stack: SubSessionFrame[];
  /** Monotonic stack-shape revision for cross-tab optimistic concurrency checks. */
  revision?: number;
  updatedAt: number;
}

/** Normalized point [x (0..1), y (0..1), pressure (0..1)] for Apple Pencil / stylus ink. */
export type InkPoint = [number, number, number];
export type InkKind = 'pen' | 'highlighter';

export interface InkStroke {
  id: string;
  docId: string;
  pageIndex: number;
  /** Which page canvas the stroke belongs to (omitted = 'original' for backwards compatibility). */
  layer?: InkTarget;
  kind: InkKind;
  color: string;
  /** Stroke width in PDF page points at scale = 1 (scales cleanly with zoom). */
  width: number;
  points: InkPoint[];
  createdAt: number;
  updatedAt?: number;
}

export class PaperDB extends Dexie {
  docs!: EntityTable<DocRecord, 'id'>;
  blobs!: EntityTable<DocBlob, 'id'>;
  translations!: EntityTable<TranslationRecord, 'key'>;
  paragraphs!: EntityTable<ParagraphCache, 'key'>;
  glossary!: EntityTable<GlossaryEntry, 'id'>;
  notes!: EntityTable<NoteRecord, 'id'>;
  inks!: EntityTable<InkStroke, 'id'>;
  chats!: EntityTable<ChatRecord, 'id'>;
  subSessions!: EntityTable<SubSessionRecord, 'chatKey'>;
  collections!: EntityTable<Collection, 'id'>;
  doctext!: EntityTable<DocText, 'docId'>;

  constructor() {
    super('paperbridge');
    this.version(1).stores({
      docs: 'id, hash, lastOpenedAt',
      blobs: 'id',
      translations: 'key, docId',
      paragraphs: 'key, docId',
      glossary: 'id, scope, source',
      notes: 'id, docId, [docId+pageIndex]',
      chats: 'id, docId, updatedAt',
    });
    this.version(2)
      .stores({
        docs: 'id, hash, lastOpenedAt, addedAt, *tags, *collectionIds, meta.doi, meta.arxivId',
        collections: 'id, order',
        doctext: 'docId',
      })
      .upgrade((tx) =>
        tx
          .table('docs')
          .toCollection()
          .modify((d: Partial<DocRecord> & { title: string; lastPage: number; addedAt: number }) => {
            d.meta ??= { title: d.title, authors: [], type: 'other' };
            d.metaSource ??= 'pdf';
            d.tags ??= [];
            d.collectionIds ??= [];
            d.starred ??= false;
            d.status ??= d.lastPage > 0 ? 'reading' : 'unread';
            d.hasPdf ??= true;
            d.updatedAt ??= d.addedAt;
          }),
      );
    this.version(3).stores({
      inks: 'id, docId, [docId+pageIndex]',
    });
    this.version(4).stores({
      subSessions: 'chatKey, docId, chatId, updatedAt',
    });
  }
}

export const db = new PaperDB();

const WEBKIT_IDB_TRANSIENT_RE =
  /Unable to open cursor|Connection to Indexed Database server lost|Database has been closed|internal error was encountered in the Indexed Database/i;

/** Identify transient WebKit/iPadOS IndexedDB errors (e.g. cursor/connection loss in standalone PWAs). */
export function isWebKitIdbTransientError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = 'name' in err ? String((err as { name?: unknown }).name ?? '') : '';
  const message = 'message' in err ? String((err as { message?: unknown }).message ?? '') : '';
  return (
    name === 'UnknownError' ||
    name === 'DatabaseClosedError' ||
    WEBKIT_IDB_TRANSIENT_RE.test(message)
  );
}

let reopenPromise: Promise<void> | null = null;

function reopenDbOnce(): Promise<void> {
  if (reopenPromise) return reopenPromise;
  reopenPromise = (async () => {
    try {
      if (db.isOpen()) db.close({ disableAutoOpen: false });
    } catch {
      /* ignore close errors */
    }
    await new Promise((r) => setTimeout(r, 120));
    await db.open();
  })().finally(() => {
    reopenPromise = null;
  });
  return reopenPromise;
}

function tagIdbError(err: unknown, opName: string): Error {
  const baseName = err && typeof err === 'object' && 'name' in err ? String((err as { name?: unknown }).name ?? 'Error') : 'Error';
  const baseMsg = err instanceof Error ? err.message : String(err);
  const tagged = new Error(`[${opName}] ${baseMsg}`);
  tagged.name = baseName;
  if (err instanceof Error && err.stack) tagged.stack = err.stack;
  return tagged;
}

/**
 * Retry an IndexedDB read once after closing a potentially stale WebKit standalone connection.
 * Uses a single-flight reopen promise so concurrent `useLiveQuery` calls never race `close()`/`open()`.
 */
export async function withIdbRetry<T>(fn: () => Promise<T>, opName = 'idb'): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (!isWebKitIdbTransientError(err)) throw err;
    await reopenDbOnce();
    try {
      return await fn();
    } catch (retryErr) {
      throw tagIdbError(retryErr, opName);
    }
  }
}

/** Delete and rebuild the local IndexedDB database when WebKit's backing SQLite store is corrupted. */
export async function resetLocalDatabase(): Promise<void> {
  try {
    if (db.isOpen()) db.close({ disableAutoOpen: false });
  } catch {
    /* ignore */
  }
  await db.delete();
}

/** Cursor-free `docs` read with empty-store `count() === 0` short-circuit (avoids WebKit empty-store cursor/getAll bugs). */
export function listDocsSafe(): Promise<DocRecord[]> {
  return withIdbRetry(async () => {
    if ((await db.docs.count()) === 0) return [];
    return db.docs.toArray();
  }, 'listDocsSafe');
}

/** Cursor-free sorted `collections` read with empty-store short-circuit. */
export function listCollectionsSorted(): Promise<Collection[]> {
  return withIdbRetry(async () => {
    if ((await db.collections.count()) === 0) return [];
    return (await db.collections.toArray()).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  }, 'listCollectionsSorted');
}

/** Cursor-free unique note `docId`s with empty-store short-circuit (avoids `openKeyCursor` crash on WebKit 17.5). */
export function listNoteDocIds(): Promise<string[]> {
  return withIdbRetry(async () => {
    if ((await db.notes.count()) === 0) return [];
    return [...new Set((await db.notes.toArray()).map((n) => n.docId))];
  }, 'listNoteDocIds');
}

export const uid = () =>
  (crypto.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`);

export async function sha256Hex(data: ArrayBuffer | string): Promise<string> {
  return sha256HexAsync(data);
}

/** 彻底删除回收站里的一篇，连同它的一切。看它还在不在回收站和删它是同一个事务，刚好被放回的不会误删。返回删了没有。 */
export async function deleteDocument(docId: string): Promise<boolean> {
  return db.transaction('rw', [db.docs, db.blobs, db.translations, db.paragraphs, db.notes, db.inks, db.chats, db.subSessions, db.glossary, db.doctext], async () => {
    if (!(await db.docs.get(docId))?.deletedAt) return false;
    await db.doctext.delete(docId);
    await db.docs.delete(docId);
    await db.blobs.delete(docId);
    await db.translations.where('docId').equals(docId).delete();
    await db.paragraphs.where('docId').equals(docId).delete();
    await db.notes.where('docId').equals(docId).delete();
    await db.inks.where('docId').equals(docId).delete();
    await db.chats.where('docId').equals(docId).delete();
    await db.subSessions.where('docId').equals(docId).delete();
    await db.glossary.where('scope').equals(docId).delete();
    return true;
  });
}
