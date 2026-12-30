import { db, withIdbRetry, type SubSessionFrame, type SubSessionRecord } from '../db/db';
import type { ChatMessage } from '../providers/types';

export function subSessionChatKey(docId: string, chatId: string): string {
  return `${docId}:${chatId}`;
}

const pendingWrites = new Map<string, Promise<unknown>>();
const pendingDocClears = new Map<string, Promise<unknown>>();
const lockedKeys = new Set<string>();
let storeEpoch = 0;

/** Advance epoch so in-flight writes from a previous workspace/account session are ignored. */
export function resetSubSessionStoreEpoch(): void {
  storeEpoch += 1;
  lockedKeys.clear();
}

function enqueueKeyWrite<T>(chatKey: string, docId: string, fn: () => Promise<T>): Promise<T> {
  const prevKey = pendingWrites.get(chatKey);
  const prevDocClear = pendingDocClears.get(docId);
  const next = Promise.all([
    prevKey ? prevKey.catch(() => undefined) : Promise.resolve(),
    prevDocClear ? prevDocClear.catch(() => undefined) : Promise.resolve(),
  ]).then(fn);
  pendingWrites.set(chatKey, next);
  void next
    .finally(() => {
      if (pendingWrites.get(chatKey) === next) {
        pendingWrites.delete(chatKey);
      }
    })
    .catch(() => undefined);
  return next;
}

function snapshotDocWrites(docId: string): Promise<unknown>[] {
  const prefix = `${docId}:`;
  const waiting: Promise<unknown>[] = [];
  for (const [key, promise] of pendingWrites.entries()) {
    if (key.startsWith(prefix)) waiting.push(promise.catch(() => undefined));
  }
  return waiting;
}

async function parentStillExists(docId: string, chatId: string): Promise<boolean> {
  const [doc, chat] = await Promise.all([db.docs.get(docId), db.chats.get(chatId)]);
  return Boolean(doc && chat && chat.docId === docId);
}

export interface SaveSubSessionOptions {
  /** Reject full-stack replacement if the stored stack-shape revision changed (e.g. from another tab). */
  expectedRevision?: number;
}

export function saveSubSessionStack(
  docId: string,
  chatId: string,
  stack: SubSessionFrame[],
  opts?: SaveSubSessionOptions,
): Promise<boolean> {
  if (!docId || !chatId) return Promise.resolve(false);
  const chatKey = subSessionChatKey(docId, chatId);
  const epoch = storeEpoch;
  return enqueueKeyWrite(chatKey, docId, () =>
    withIdbRetry(
      () =>
        db.transaction('rw', [db.subSessions, db.docs, db.chats], async () => {
          if (epoch !== storeEpoch) return false;
          if (stack.length === 0) {
            lockedKeys.delete(chatKey);
            await db.subSessions.delete(chatKey);
            return true;
          }
          if (opts?.expectedRevision !== undefined && lockedKeys.has(chatKey)) {
            return false;
          }
          if (!(await parentStillExists(docId, chatId))) {
            await db.subSessions.delete(chatKey);
            return false;
          }
          const existing = await db.subSessions.get(chatKey);
          const curRev = existing?.revision ?? 0;
          if (opts?.expectedRevision !== undefined && curRev !== opts.expectedRevision) {
            lockedKeys.add(chatKey);
            return false;
          }
          await db.subSessions.put({
            chatKey,
            docId,
            chatId,
            stack,
            revision: curRev + 1,
            updatedAt: Date.now(),
          });
          return true;
        }),
      'saveSubSessionStack',
    ),
  );
}

export function updateSubSessionMessages(
  docId: string,
  chatId: string,
  frameId: string,
  messages: ChatMessage[],
): Promise<boolean> {
  if (!docId || !chatId || !frameId) return Promise.resolve(false);
  const chatKey = subSessionChatKey(docId, chatId);
  const epoch = storeEpoch;
  return enqueueKeyWrite(chatKey, docId, () =>
    withIdbRetry(
      () =>
        db.transaction('rw', [db.subSessions, db.docs, db.chats], async () => {
          if (epoch !== storeEpoch) return false;
          if (!(await parentStillExists(docId, chatId))) {
            await db.subSessions.delete(chatKey);
            return false;
          }
          const rec = await db.subSessions.get(chatKey);
          if (!rec || !rec.stack.some((f) => f.id === frameId)) return false;
          const nextStack = rec.stack.map((f) => (f.id === frameId ? { ...f, messages } : f));
          await db.subSessions.put({
            ...rec,
            stack: nextStack,
            updatedAt: Date.now(),
          });
          return true;
        }),
      'updateSubSessionMessages',
    ),
  );
}

export function clearSubSessionStack(docId: string, chatId: string): Promise<void> {
  if (!docId || !chatId) return Promise.resolve();
  const chatKey = subSessionChatKey(docId, chatId);
  const epoch = storeEpoch;
  return enqueueKeyWrite(chatKey, docId, () =>
    withIdbRetry(async () => {
      if (epoch !== storeEpoch) return;
      lockedKeys.delete(chatKey);
      await db.subSessions.delete(chatKey);
    }, 'clearSubSessionStack'),
  );
}

export function clearSubSessionsForDoc(docId: string): Promise<void> {
  if (!docId) return Promise.resolve();
  const epoch = storeEpoch;
  // Snapshot prior writes synchronously BEFORE publishing `next` in pendingDocClears
  // so newer writes waiting on `next` can never create a circular dependency.
  const prevClear = pendingDocClears.get(docId);
  const priorWrites = snapshotDocWrites(docId);
  const next = (async () => {
    if (prevClear) await prevClear.catch(() => undefined);
    if (priorWrites.length > 0) await Promise.all(priorWrites);
    if (epoch !== storeEpoch) return;
    await withIdbRetry(async () => {
      await db.subSessions.where('docId').equals(docId).delete();
    }, 'clearSubSessionsForDoc');
  })();
  pendingDocClears.set(docId, next);
  void next
    .finally(() => {
      if (pendingDocClears.get(docId) === next) {
        pendingDocClears.delete(docId);
      }
    })
    .catch(() => undefined);
  return next;
}

/**
 * Load the most recently updated local sub-session for `docId`.
 * Verifies parent chat/doc existence inside the SAME IndexedDB `rw` transaction before
 * pruning orphans so a stale React snapshot can never delete valid sub-sessions.
 */
export async function loadSubSessionForDoc(docId: string): Promise<SubSessionRecord | null> {
  if (!docId) return null;
  const prevClear = pendingDocClears.get(docId);
  const priorWrites = snapshotDocWrites(docId);
  if (prevClear) await prevClear.catch(() => undefined);
  if (priorWrites.length > 0) await Promise.all(priorWrites);
  const epoch = storeEpoch;
  return withIdbRetry(
    () =>
      db.transaction('rw', [db.subSessions, db.docs, db.chats], async () => {
        if (epoch !== storeEpoch) return null;
        if ((await db.subSessions.count()) === 0) return null;
        const rows = await db.subSessions.where('docId').equals(docId).toArray();
        if (rows.length === 0) return null;

        const docExists = Boolean(await db.docs.get(docId));
        const docChats = docExists ? await db.chats.where('docId').equals(docId).toArray() : [];
        const validSet = new Set(docChats.map((c) => c.id));
        const orphanKeys: string[] = [];
        const alive: SubSessionRecord[] = [];
        for (const r of rows) {
          const empty = !Array.isArray(r.stack) || r.stack.length === 0;
          const missingChat = !docExists || !validSet.has(r.chatId);
          if (empty || missingChat) {
            orphanKeys.push(r.chatKey);
          } else {
            alive.push(r);
          }
        }
        if (orphanKeys.length > 0) {
          await db.subSessions.bulkDelete(orphanKeys);
        }
        if (alive.length === 0) return null;
        alive.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
        const picked = alive[0] ?? null;
        if (picked) lockedKeys.delete(picked.chatKey);
        return picked;
      }),
    'loadSubSessionForDoc',
  );
}
