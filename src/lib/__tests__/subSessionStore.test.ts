import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db, deleteDocument, type ChatRecord, type DocRecord, type SubSessionFrame } from '../../db/db';
import {
  clearSubSessionStack,
  clearSubSessionsForDoc,
  loadSubSessionForDoc,
  resetSubSessionStoreEpoch,
  saveSubSessionStack,
  subSessionChatKey,
  updateSubSessionMessages,
} from '../subSessionStore';

function makeDoc(id: string, opts?: { deletedAt?: number }): DocRecord {
  const now = Date.now();
  return {
    id,
    title: `Doc ${id}`,
    fileName: `${id}.pdf`,
    size: 10,
    pageCount: 1,
    addedAt: now,
    lastOpenedAt: now,
    lastPage: 0,
    hash: '',
    meta: { title: `Doc ${id}`, authors: [], type: 'other' },
    metaSource: 'pdf',
    tags: [],
    collectionIds: [],
    starred: false,
    status: 'unread',
    hasPdf: false,
    ...(opts?.deletedAt ? { deletedAt: opts.deletedAt } : {}),
    updatedAt: now,
  };
}

function makeChat(id: string, docId: string): ChatRecord {
  return {
    id,
    docId,
    title: `Chat ${id}`,
    messages: [{ role: 'user', content: 'main question' }],
    updatedAt: Date.now(),
  };
}

function makeFrame(id: string, text: string, opts?: { withImage?: boolean; scrollTop?: number }): SubSessionFrame {
  const img = opts?.withImage
    ? { mimeType: 'image/jpeg' as const, data: 'QUJDRA==', width: 120, height: 80, pageIndex: 2 }
    : undefined;
  return {
    id,
    seed: {
      selectedText: `selected-${id}`,
      parentPinnedRules: '保持严谨',
      parentMemorySummary: 'summary',
      sourceTurnQuestion: 'Q1',
      sourceTurnAnswer: 'A1',
    },
    messages: [
      { role: 'user', content: text, ...(img ? { images: [img] } : {}) },
      { role: 'assistant', content: `reply-${text}` },
    ],
    back: {
      scrollTop: opts?.scrollTop ?? 123,
      input: `draft-${id}`,
      images: img ? [img] : [],
    },
  };
}

beforeEach(async () => {
  await db.open();
  await db.subSessions.clear();
  await db.docs.clear();
  await db.chats.clear();
  resetSubSessionStoreEpoch();
});

describe('subSessionStore', () => {
  it('short-circuits empty store via count() === 0 without calling where()', async () => {
    const whereSpy = vi.spyOn(db.subSessions, 'where');
    expect(await loadSubSessionForDoc('doc-1')).toBeNull();
    expect(whereSpy).not.toHaveBeenCalled();
    whereSpy.mockRestore();
  });

  it('round-trips nested stacks with images, seed, and back state', async () => {
    await db.docs.add(makeDoc('doc-1'));
    await db.chats.add(makeChat('chat-1', 'doc-1'));
    const f1 = makeFrame('f1', 'hello', { withImage: true, scrollTop: 320 });
    const f2 = makeFrame('f2', 'deeper', { withImage: false, scrollTop: 640 });
    expect(await saveSubSessionStack('doc-1', 'chat-1', [f1, f2])).toBe(true);

    const loaded = await loadSubSessionForDoc('doc-1');
    expect(loaded).not.toBeNull();
    expect(loaded?.chatKey).toBe(subSessionChatKey('doc-1', 'chat-1'));
    expect(loaded?.docId).toBe('doc-1');
    expect(loaded?.chatId).toBe('chat-1');
    expect(loaded?.stack).toEqual([f1, f2]);
  });

  it('recovers the most recently updated sub-session even if it belongs to an older chat', async () => {
    await db.docs.add(makeDoc('doc-1'));
    await db.chats.bulkAdd([makeChat('chat-old', 'doc-1'), makeChat('chat-new', 'doc-1')]);
    await saveSubSessionStack('doc-1', 'chat-old', [makeFrame('f-old', 'old')]);
    await db.subSessions.update(subSessionChatKey('doc-1', 'chat-old'), { updatedAt: 5000 });
    await saveSubSessionStack('doc-1', 'chat-new', [makeFrame('f-new', 'new')]);
    await db.subSessions.update(subSessionChatKey('doc-1', 'chat-new'), { updatedAt: 2000 });

    const loaded = await loadSubSessionForDoc('doc-1');
    expect(loaded?.chatId).toBe('chat-old');
    expect(loaded?.stack.map((f) => f.id)).toEqual(['f-old']);
  });

  it('deletes record when saving an empty stack or calling clearSubSessionStack', async () => {
    await db.docs.add(makeDoc('doc-1'));
    await db.chats.add(makeChat('chat-1', 'doc-1'));
    await saveSubSessionStack('doc-1', 'chat-1', [makeFrame('f1', 'hi')]);
    await saveSubSessionStack('doc-1', 'chat-1', []);
    expect(await db.subSessions.count()).toBe(0);

    await saveSubSessionStack('doc-1', 'chat-1', [makeFrame('f1', 'hi again')]);
    await clearSubSessionStack('doc-1', 'chat-1');
    expect(await loadSubSessionForDoc('doc-1')).toBeNull();
  });

  it('serializes writes and blocks zombie updates after exiting all layers', async () => {
    await db.docs.add(makeDoc('doc-1'));
    await db.chats.add(makeChat('chat-1', 'doc-1'));
    const f1 = makeFrame('f1', 'q1');
    const pSave = saveSubSessionStack('doc-1', 'chat-1', [f1]);
    const pClear = clearSubSessionStack('doc-1', 'chat-1');
    const pUpdate = updateSubSessionMessages('doc-1', 'chat-1', 'f1', [{ role: 'user', content: 'late' }]);

    await Promise.all([pSave, pClear, pUpdate]);
    expect(await pUpdate).toBe(false);
    expect(await loadSubSessionForDoc('doc-1')).toBeNull();
  });

  it('blocks late updates for exited deeper layers while preserving remaining layers', async () => {
    await db.docs.add(makeDoc('doc-1'));
    await db.chats.add(makeChat('chat-1', 'doc-1'));
    const f1 = makeFrame('f1', 'layer1');
    const f2 = makeFrame('f2', 'layer2');
    const p1 = saveSubSessionStack('doc-1', 'chat-1', [f1, f2]);
    const p2 = saveSubSessionStack('doc-1', 'chat-1', [f1]);
    const p3 = updateSubSessionMessages('doc-1', 'chat-1', 'f2', [{ role: 'user', content: 'zombie' }]);

    await Promise.all([p1, p2, p3]);
    expect(await p3).toBe(false);
    const loaded = await loadSubSessionForDoc('doc-1');
    expect(loaded?.stack.map((f) => f.id)).toEqual(['f1']);
    expect(loaded?.stack[0]?.messages).toEqual(f1.messages);
  });

  it('blocks zombie writes after deleteDocument and after epoch reset', async () => {
    await db.docs.add(makeDoc('doc-del', { deletedAt: Date.now() }));
    await db.chats.add(makeChat('chat-del', 'doc-del'));
    const f1 = makeFrame('f1', 'bye');
    expect(await saveSubSessionStack('doc-del', 'chat-del', [f1])).toBe(true);

    expect(await deleteDocument('doc-del')).toBe(true);
    expect(await updateSubSessionMessages('doc-del', 'chat-del', 'f1', [{ role: 'user', content: 'zombie' }])).toBe(false);
    expect(await saveSubSessionStack('doc-del', 'chat-del', [f1])).toBe(false);
    expect(await db.subSessions.count()).toBe(0);

    await db.docs.add(makeDoc('doc-ep'));
    await db.chats.add(makeChat('chat-ep', 'doc-ep'));
    const staleWrite = saveSubSessionStack('doc-ep', 'chat-ep', [f1]);
    resetSubSessionStoreEpoch();
    expect(await staleWrite).toBe(false);
    expect(await db.subSessions.count()).toBe(0);
  });

  it('handles overlapping clearSubSessionsForDoc calls followed by a queued write without deadlocking', async () => {
    await db.docs.add(makeDoc('doc-1'));
    await db.chats.add(makeChat('chat-1', 'doc-1'));
    await saveSubSessionStack('doc-1', 'chat-1', [makeFrame('f1', 'd1')]);

    const c1 = clearSubSessionsForDoc('doc-1');
    const c2 = clearSubSessionsForDoc('doc-1');
    const afterWrite = saveSubSessionStack('doc-1', 'chat-1', [makeFrame('f2', 'after-clear')]);
    await Promise.all([c1, c2, afterWrite]);
    expect(await afterWrite).toBe(true);
    const loaded = await loadSubSessionForDoc('doc-1');
    expect(loaded?.stack.map((f) => f.id)).toEqual(['f2']);
  });

  it('rejects stale cross-tab full-stack saves via expectedRevision so exited layers cannot resurrect', async () => {
    await db.docs.add(makeDoc('doc-1'));
    await db.chats.add(makeChat('chat-1', 'doc-1'));
    const f1 = makeFrame('f1', 'layer1');
    const f2 = makeFrame('f2', 'layer2');

    expect(await saveSubSessionStack('doc-1', 'chat-1', [f1], { expectedRevision: 0 })).toBe(true);
    expect(await saveSubSessionStack('doc-1', 'chat-1', [f1, f2], { expectedRevision: 1 })).toBe(true);
    // Simulate another tab exiting f2 -> stack is now [f1] with revision 3
    expect(await saveSubSessionStack('doc-1', 'chat-1', [f1], { expectedRevision: 2 })).toBe(true);
    // Stale tab still at revision 1 tries to save [f1, f2] -> rejected
    expect(await saveSubSessionStack('doc-1', 'chat-1', [f1, f2], { expectedRevision: 1 })).toBe(false);
    // Simulate another tab exiting all layers -> record deleted (revision resets to 0)
    await clearSubSessionStack('doc-1', 'chat-1');
    // Stale tab still at revision 2 tries to save [f1] -> rejected (no resurrection)
    expect(await saveSubSessionStack('doc-1', 'chat-1', [f1], { expectedRevision: 2 })).toBe(false);
    expect(await loadSubSessionForDoc('doc-1')).toBeNull();

    // Even two back-to-back queued stale saves where the second matches DB revision are blocked once the first conflicts
    await clearSubSessionStack('doc-1', 'chat-1');
    expect(await saveSubSessionStack('doc-1', 'chat-1', [f1], { expectedRevision: 0 })).toBe(true); // DB rev = 1
    expect(await saveSubSessionStack('doc-1', 'chat-1', [f1, f2], { expectedRevision: 1 })).toBe(true); // DB rev = 2
    const stale1 = saveSubSessionStack('doc-1', 'chat-1', [f1], { expectedRevision: 1 }); // conflicts with 2 -> locks key
    const stale2 = saveSubSessionStack('doc-1', 'chat-1', [f1, f2], { expectedRevision: 2 }); // matches 2, but blocked by lock
    expect(await Promise.all([stale1, stale2])).toEqual([false, false]);
    expect(await db.subSessions.get(subSessionChatKey('doc-1', 'chat-1'))).toMatchObject({ revision: 2 });
  });

  it('cleans up orphan rows inside the DB transaction using authoritative chats', async () => {
    await db.docs.add(makeDoc('doc-1'));
    await db.chats.bulkAdd([makeChat('chat-ok', 'doc-1'), makeChat('chat-empty', 'doc-1')]);
    await db.subSessions.bulkPut([
      {
        chatKey: subSessionChatKey('doc-1', 'chat-gone'),
        docId: 'doc-1',
        chatId: 'chat-gone',
        stack: [makeFrame('f1', 'orphan')],
        updatedAt: 9999,
      },
      {
        chatKey: subSessionChatKey('doc-1', 'chat-empty'),
        docId: 'doc-1',
        chatId: 'chat-empty',
        stack: [],
        updatedAt: 9999,
      },
      {
        chatKey: subSessionChatKey('doc-1', 'chat-ok'),
        docId: 'doc-1',
        chatId: 'chat-ok',
        stack: [makeFrame('f2', 'alive')],
        updatedAt: 1000,
      },
    ]);

    const loaded = await loadSubSessionForDoc('doc-1');
    expect(loaded?.chatId).toBe('chat-ok');
    expect(await db.subSessions.get(subSessionChatKey('doc-1', 'chat-gone'))).toBeUndefined();
    expect(await db.subSessions.get(subSessionChatKey('doc-1', 'chat-empty'))).toBeUndefined();
  });

  it('clears sub-sessions for a doc via clearSubSessionsForDoc and deleteDocument', async () => {
    await db.docs.bulkAdd([makeDoc('doc-1'), makeDoc('doc-2', { deletedAt: Date.now() })]);
    await db.chats.bulkAdd([makeChat('chat-1', 'doc-1'), makeChat('chat-2', 'doc-2')]);
    await saveSubSessionStack('doc-1', 'chat-1', [makeFrame('f1', 'd1')]);
    await saveSubSessionStack('doc-2', 'chat-2', [makeFrame('f2', 'd2')]);

    await clearSubSessionsForDoc('doc-1');
    expect(await db.subSessions.count()).toBe(1);
    expect(await loadSubSessionForDoc('doc-2')).not.toBeNull();

    expect(await deleteDocument('doc-2')).toBe(true);
    expect(await db.subSessions.count()).toBe(0);
  });
});
