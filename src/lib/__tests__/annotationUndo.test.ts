import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockSyncState = vi.hoisted(() => ({
  token: '',
  autoSync: false,
  recordDelete: vi.fn(),
  recordDeletes: vi.fn(),
  markDirty: vi.fn(),
  markDirtyBatch: vi.fn(),
  tombstones: { docs: {}, collections: {}, notes: {} as Record<string, number>, inks: {} as Record<string, number>, glossary: {}, chats: {} },
  dirtyTombstones: { docs: {}, collections: {}, notes: {} as Record<string, number>, inks: {} as Record<string, number>, glossary: {}, chats: {} },
}));

vi.mock('../../store/sync', () => ({
  useSync: { getState: () => mockSyncState },
}));

import { db, type InkStroke, type NoteRecord } from '../../db/db';
import { initAutoSync } from '../../services/sync';
import { clearAnnotationUndo, commitAnnotationOp, enqueueAnnotationMutation, pushAnnotationUndo, resetAnnotationWorkspace, sameInkPoints, sameNoteContent, undoAnnotation } from '../annotationUndo';

const DOC = 'doc-undo-test';

function makeNote(id: string, color: NoteRecord['color'] = 'yellow', updatedAt = 1000): NoteRecord {
  return {
    id,
    docId: DOC,
    pageIndex: 0,
    rects: [{ x: 0.1, y: 0.2, w: 0.4, h: 0.05 }],
    quote: 'hello matrix',
    color,
    comment: '',
    createdAt: 1000,
    updatedAt,
  };
}

function makeInk(id: string, updatedAt = 1000): InkStroke {
  return {
    id,
    docId: DOC,
    pageIndex: 0,
    layer: 'original',
    kind: 'pen',
    color: '#e11d48',
    width: 2.2,
    points: [
      [0.1, 0.5, 0.5],
      [0.8, 0.5, 0.5],
    ],
    createdAt: 1000,
    updatedAt,
  };
}

describe('annotationUndo', () => {
  beforeEach(async () => {
    clearAnnotationUndo(DOC);
    mockSyncState.recordDelete.mockClear();
    mockSyncState.recordDeletes.mockClear();
    mockSyncState.markDirty.mockClear();
    mockSyncState.markDirtyBatch.mockClear();
    mockSyncState.tombstones.notes = {};
    mockSyncState.tombstones.inks = {};
    mockSyncState.dirtyTombstones.notes = {};
    mockSyncState.dirtyTombstones.inks = {};
    await db.notes.clear();
    await db.inks.clear();
  });

  it('undoes add-note, delete-note, update-note-color (preserving comment), and add-ink', async () => {
    const note = makeNote('n1');
    await db.notes.add(note);
    pushAnnotationUndo(DOC, { kind: 'add-note', noteId: note.id });
    expect(await undoAnnotation(DOC)).toBe('已撤销高亮');
    expect(await db.notes.get('n1')).toBeUndefined();

    // delete-note restores with updatedAt strictly greater than tombstone timestamp
    const n2 = makeNote('n2', 'green', 500);
    const futureTomb = Date.now() + 5000;
    mockSyncState.dirtyTombstones.notes.n2 = futureTomb;
    const delId = pushAnnotationUndo(DOC, { kind: 'delete-note', note: n2 });
    expect(await undoAnnotation(DOC, delId)).toBe('已恢复高亮');
    const restored = await db.notes.get('n2');
    expect(restored?.color).toBe('green');
    expect(restored?.updatedAt).toBeGreaterThan(futureTomb);

    // update-note-color restores previous color WITHOUT overwriting newer comment
    await db.notes.update('n2', { color: 'pink', comment: 'my newer note', updatedAt: Date.now() });
    pushAnnotationUndo(DOC, { kind: 'update-note-color', noteId: 'n2', beforeColor: 'green' });
    expect(await undoAnnotation(DOC)).toBe('已撤销高亮修改');
    const recolored = await db.notes.get('n2');
    expect(recolored?.color).toBe('green');
    expect(recolored?.comment).toBe('my newer note');

    // add-ink deletes stroke
    const ink = makeInk('s1');
    await db.inks.add(ink);
    pushAnnotationUndo(DOC, { kind: 'add-ink', strokeId: ink.id });
    expect(await undoAnnotation(DOC)).toBe('已撤销手写');
    expect(await db.inks.get('s1')).toBeUndefined();
  });

  it('invalidates later dependent entries on targeted toast undo (no resurrection)', async () => {
    const note = makeNote('n-dep', 'yellow', 100);
    await db.notes.add(note);
    const addId = pushAnnotationUndo(DOC, { kind: 'add-note', noteId: note.id });
    await db.notes.update(note.id, { color: 'blue', updatedAt: 200 });
    pushAnnotationUndo(DOC, { kind: 'update-note-color', noteId: note.id, beforeColor: 'yellow' });

    // Click original add's toast Undo
    expect(await undoAnnotation(DOC, addId)).toBe('已撤销高亮');
    expect(await db.notes.get(note.id)).toBeUndefined();

    // Subsequent Ctrl+Z must NOT touch or resurrect the deleted note
    expect(await undoAnnotation(DOC)).toBeNull();
    expect(await db.notes.get(note.id)).toBeUndefined();
  });

  it('undoes erase-batch atomically, cleaning split strokes and restoring erased notes', async () => {
    const origInk = makeInk('s-orig', 100);
    const splitInk = makeInk('s-split-2', 200);
    const origNote = makeNote('n-orig', 'yellow', 100);

    await db.inks.put(splitInk);
    const undoId = pushAnnotationUndo(DOC, {
      kind: 'erase-batch',
      beforeInks: [origInk],
      addedInkIds: [splitInk.id],
      beforeNotes: [origNote],
    });

    const msg = await undoAnnotation(DOC, undoId);
    expect(msg).toBe('已恢复擦除的标注');
    expect(await db.inks.get('s-split-2')).toBeUndefined();
    const backInk = await db.inks.get('s-orig');
    const backNote = await db.notes.get('n-orig');
    expect(backInk?.points).toHaveLength(2);
    expect((backInk?.updatedAt ?? 0)).toBeGreaterThan(100);
    expect(backNote?.quote).toBe('hello matrix');
    expect((backNote?.updatedAt ?? 0)).toBeGreaterThan(100);

    // Re-running with same entryId or latest does nothing (no double-undo)
    expect(await undoAnnotation(DOC, undoId)).toBeNull();
    expect(await undoAnnotation(DOC)).toBeNull();
  });

  it('serializes mutations before undo, preserves comments on partial erase undo, and cleans transitive split orphans', async () => {
    // 1. Queued delete runs before immediate undo so tombstone exists when safeRestoreTs runs
    const n1 = makeNote('n-race', 'blue', 100);
    await db.notes.put(n1);
    const delId = pushAnnotationUndo(DOC, { kind: 'delete-note', note: n1 });
    const pDel = enqueueAnnotationMutation(async () => {
      await db.notes.delete(n1.id);
      mockSyncState.dirtyTombstones.notes[n1.id] = Date.now() + 200;
    });
    const pUndo = undoAnnotation(DOC, delId);
    await pDel;
    expect(await pUndo).toBe('已恢复高亮');
    const restored = await db.notes.get(n1.id);
    expect(restored?.updatedAt).toBeGreaterThan(mockSyncState.dirtyTombstones.notes[n1.id]);

    // 2. Partial highlight erase undo restores ONLY rects and preserves newer comment & translation
    const origNote = { ...makeNote('n-partial', 'yellow', 100), comment: '', translation: '' };
    const cutNote = { ...origNote, rects: [{ x: 0.1, y: 0.2, w: 0.2, h: 0.05 }], comment: 'later comment', translation: 'later trans', updatedAt: 500 };
    await db.notes.put(cutNote);
    const partialUndoId = pushAnnotationUndo(DOC, {
      kind: 'erase-batch',
      beforeInks: [],
      addedInkIds: [],
      beforeNotes: [origNote],
    });
    expect(await undoAnnotation(DOC, partialUndoId)).toBe('已恢复擦除的标注');
    const afterPartial = await db.notes.get('n-partial');
    expect(afterPartial?.rects).toEqual(origNote.rects);
    expect(afterPartial?.comment).toBe('later comment');
    expect(afterPartial?.translation).toBe('later trans');

    // 3. Transitive split-stroke orphan cleanup: erase1 splits A -> A+B, erase2 splits B -> B+C
    const inkA = makeInk('sA', 100);
    const inkB = makeInk('sB', 200);
    const inkC = makeInk('sC', 300);
    await db.inks.bulkPut([inkA, inkB, inkC]);
    const erase1Id = pushAnnotationUndo(DOC, {
      kind: 'erase-batch',
      beforeInks: [inkA],
      addedInkIds: ['sB'],
      beforeNotes: [],
    });
    pushAnnotationUndo(DOC, {
      kind: 'erase-batch',
      beforeInks: [inkB],
      addedInkIds: ['sC'],
      beforeNotes: [],
    });
    expect(await undoAnnotation(DOC, erase1Id)).toBe('已恢复擦除的标注');
    expect(await db.inks.get('sA')).toBeDefined();
    expect(await db.inks.get('sB')).toBeUndefined();
    expect(await db.inks.get('sC')).toBeUndefined();
    expect(await undoAnnotation(DOC)).toBeNull();
  });

  it('orders commitAnnotationOp pushes strictly in FIFO, skips failed writes, and refuses unsafe mixed-batch targeted undo', async () => {
    // 1. add A -> undo -> add B must leave ONLY B (not both A and B)
    const inkA = makeInk('fifo-A', 100);
    const inkB = makeInk('fifo-B', 200);
    const pA = commitAnnotationOp(DOC, () => db.inks.add(inkA), { kind: 'add-ink', strokeId: inkA.id }).promise;
    const pUndo = undoAnnotation(DOC);
    const pB = commitAnnotationOp(DOC, () => db.inks.add(inkB), { kind: 'add-ink', strokeId: inkB.id }).promise;
    await Promise.all([pA, pUndo, pB]);
    expect(await db.inks.get('fifo-A')).toBeUndefined();
    expect(await db.inks.get('fifo-B')).toBeDefined();

    // 2. Failed write does NOT push phantom undo entry
    const failOp = commitAnnotationOp(
      DOC,
      async () => {
        throw new Error('boom');
      },
      { kind: 'add-ink', strokeId: 'phantom' },
    );
    await expect(failOp.promise).rejects.toThrow('boom');
    // Top of stack is still add B, not phantom
    expect(await undoAnnotation(DOC)).toBe('已撤销手写');
    expect(await db.inks.get('fifo-B')).toBeUndefined();

    // 3. Mixed dependent erase batch: targeted toast undo of erase1 refuses cleanly without losing X/Y
    const sA = makeInk('mA', 100);
    const sB = makeInk('mB', 200);
    const sC = makeInk('mC', 300);
    const sX = makeInk('mX', 100);
    const sY = makeInk('mY', 300);
    await db.inks.bulkPut([sA, sB, sC, sX, sY]);
    const e1 = pushAnnotationUndo(DOC, { kind: 'erase-batch', beforeInks: [sA], addedInkIds: ['mB'], beforeNotes: [] });
    pushAnnotationUndo(DOC, { kind: 'erase-batch', beforeInks: [sB, sX], addedInkIds: ['mC', 'mY'], beforeNotes: [] });

    expect(await undoAnnotation(DOC, e1)).toBeNull();
    // All records untouched; sequential Ctrl+Z unwinds e2 then e1 cleanly
    expect(await db.inks.get('mY')).toBeDefined();
    expect(await undoAnnotation(DOC)).toBe('已恢复擦除的标注');
    expect(await db.inks.get('mX')).toBeDefined();
    expect(await db.inks.get('mY')).toBeUndefined();
    expect(await db.inks.get('mC')).toBeUndefined();
    expect(await undoAnnotation(DOC)).toBe('已恢复擦除的标注');
    expect(await db.inks.get('mA')).toBeDefined();
    expect(await db.inks.get('mB')).toBeUndefined();
  });

  it('cleans split fragments on targeted add-ink undo, refuses partial-erase undo before live recolor, and blocks post-clear repopulation', async () => {
    // 1. Targeted add-ink undo deletes dependent split fragments created by a later erase-batch
    const sOrig = makeInk('t-orig', 100);
    const sFrag = makeInk('t-frag', 200);
    await db.inks.bulkPut([sOrig, sFrag]);
    const addInkId = pushAnnotationUndo(DOC, { kind: 'add-ink', strokeId: 't-orig' });
    pushAnnotationUndo(DOC, { kind: 'erase-batch', beforeInks: [sOrig], addedInkIds: ['t-frag'], beforeNotes: [] });
    expect(await undoAnnotation(DOC, addInkId)).toBe('已撤销手写');
    expect(await db.inks.get('t-orig')).toBeUndefined();
    expect(await db.inks.get('t-frag')).toBeUndefined();
    expect(await undoAnnotation(DOC)).toBeNull();

    // 2. Targeted partial-erase undo refuses cleanly when a later update-note-color exists on a live note
    const nOrig = makeNote('n-recol', 'yellow', 100);
    const nCut = { ...nOrig, rects: [{ x: 0.1, y: 0.2, w: 0.2, h: 0.05 }], color: 'pink' as const, updatedAt: 200 };
    await db.notes.put(nCut);
    const eraseNoteId = pushAnnotationUndo(DOC, { kind: 'erase-batch', beforeInks: [], addedInkIds: [], beforeNotes: [nOrig] });
    pushAnnotationUndo(DOC, { kind: 'update-note-color', noteId: nOrig.id, beforeColor: 'yellow' });
    expect(await undoAnnotation(DOC, eraseNoteId)).toBeNull();
    // Both entries remain intact so sequential Ctrl+Z reverts color then restores rects
    expect(await undoAnnotation(DOC)).toBe('已撤销高亮修改');
    expect((await db.notes.get(nOrig.id))?.color).toBe('yellow');
    expect(await undoAnnotation(DOC)).toBe('已恢复擦除的标注');
    expect((await db.notes.get(nOrig.id))?.rects).toEqual(nOrig.rects);

    // 3. clearAnnotationUndo epoch prevents an in-flight commitAnnotationOp from repopulating history
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const inFlight = commitAnnotationOp(
      DOC,
      async () => {
        await gate;
        await db.inks.add(makeInk('s-epoch', 300));
      },
      { kind: 'add-ink', strokeId: 's-epoch' },
    );
    clearAnnotationUndo(DOC);
    release();
    await inFlight.promise;
    expect(await db.inks.get('s-epoch')).toBeDefined();
    expect(await undoAnnotation(DOC)).toBeNull();
  });

  it('does not record sync tombstones when a Dexie delete transaction aborts', async () => {
    initAutoSync();
    await db.notes.put(makeNote('n-abort', 'yellow', 100));
    await db.notes.put(makeNote('n-commit', 'yellow', 100));
    mockSyncState.recordDelete.mockClear();

    await expect(
      db.transaction('rw', db.notes, async () => {
        await db.notes.delete('n-abort');
        throw new Error('force abort');
      }),
    ).rejects.toThrow('force abort');
    expect(await db.notes.get('n-abort')).toBeDefined();
    expect(mockSyncState.recordDeletes).not.toHaveBeenCalled();

    await db.transaction('rw', db.notes, async () => {
      await db.notes.delete('n-commit');
    });
    expect(await db.notes.get('n-commit')).toBeUndefined();
    expect(mockSyncState.recordDeletes).toHaveBeenCalledTimes(1);
    const singleDel = mockSyncState.recordDeletes.mock.calls[0][0] as Array<[string, string, number]>;
    expect(singleDel).toHaveLength(1);
    expect(singleDel[0][0]).toBe('notes');
    expect(singleDel[0][1]).toBe('n-commit');
    expect(singleDel[0][2]).toBeGreaterThan(100);
  });

  it('batches 12,000+ ink deletions and doc deletion in one tx via a single recordDeletes call', async () => {
    initAutoSync();
    await db.docs.put({
      id: 'd-bulk',
      title: 'bulk',
      fileName: 'b.pdf',
      size: 1,
      pageCount: 1,
      addedAt: 1,
      lastOpenedAt: 1,
      lastPage: 0,
      hash: '',
      meta: { title: 'bulk', authors: [], type: 'article' },
      metaSource: 'pdf',
      tags: [],
      collectionIds: [],
      starred: false,
      status: 'unread',
      hasPdf: false,
      updatedAt: 1,
    });
    const count = 12000;
    await db.inks.bulkPut(
      Array.from({ length: count }, (_, i) => ({
        ...makeInk(`b-${i}`, 1),
        docId: 'd-bulk',
      })),
    );
    mockSyncState.recordDeletes.mockClear();

    await db.transaction('rw', [db.docs, db.inks], async () => {
      await db.docs.delete('d-bulk');
      await db.inks.where('docId').equals('d-bulk').delete();
    });

    expect(await db.docs.get('d-bulk')).toBeUndefined();
    expect(await db.inks.where('docId').equals('d-bulk').count()).toBe(0);
    expect(mockSyncState.recordDeletes).toHaveBeenCalledTimes(1);
    const batch = mockSyncState.recordDeletes.mock.calls[0][0] as Array<[string, string]>;
    expect(batch).toHaveLength(count + 1);
    expect(batch.some(([t, id]) => t === 'docs' && id === 'd-bulk')).toBe(true);
  });

  it('refuses deleting split fragment if its root stroke was remotely deleted, and skips overwriting remotely modified partial ink/note', async () => {
    // 1. Split A -> A' + B; A' remotely deleted before targeted undo -> B must survive & undo returns null
    const sA = makeInk('sp-A', 100);
    const sAPrime = { ...sA, points: [[0.1, 0.5, 0.5], [0.4, 0.5, 0.5]] as InkStroke['points'], updatedAt: 200 };
    const sB = { ...makeInk('sp-B', 200), points: [[0.6, 0.5, 0.5], [0.8, 0.5, 0.5]] as InkStroke['points'] };
    await db.inks.put(sB); // sAPrime is missing (remotely deleted)
    const splitUndoId = pushAnnotationUndo(DOC, {
      kind: 'erase-batch',
      beforeInks: [sA],
      addedInkIds: ['sp-B'],
      beforeNotes: [],
      partialInkIds: ['sp-A'],
      partialNoteIds: [],
      afterInks: [sAPrime],
      splitParentMap: { 'sp-B': 'sp-A' },
    });
    expect(await undoAnnotation(DOC, splitUndoId)).toBeNull();
    expect(await db.inks.get('sp-B')).toBeDefined();
    expect(await db.inks.get('sp-A')).toBeUndefined();

    // 2. Partial ink modified remotely (different points) -> undo must NOT overwrite it
    const sModOrig = makeInk('pm-A', 100);
    const sModAfter = { ...sModOrig, points: [[0.1, 0.5, 0.5], [0.5, 0.5, 0.5]] as InkStroke['points'], updatedAt: 200 };
    const sModRemote = { ...sModOrig, points: [[0.1, 0.5, 0.5], [0.3, 0.7, 0.5]] as InkStroke['points'], updatedAt: 500 };
    await db.inks.put(sModRemote);
    const modInkUndoId = pushAnnotationUndo(DOC, {
      kind: 'erase-batch',
      beforeInks: [sModOrig],
      addedInkIds: [],
      beforeNotes: [],
      partialInkIds: ['pm-A'],
      partialNoteIds: [],
      afterInks: [sModAfter],
    });
    expect(await undoAnnotation(DOC, modInkUndoId)).toBeNull();
    expect((await db.inks.get('pm-A'))?.points).toEqual(sModRemote.points);

    // 3. Partial note modified remotely (different rects) -> undo must NOT overwrite it
    const nModOrig = makeNote('pm-N', 'yellow', 100);
    const nModAfter = { ...nModOrig, rects: [{ x: 0.1, y: 0.2, w: 0.2, h: 0.05 }], updatedAt: 200 };
    const nModRemote = { ...nModOrig, rects: [{ x: 0.15, y: 0.25, w: 0.3, h: 0.05 }], updatedAt: 500 };
    await db.notes.put(nModRemote);
    const modNoteUndoId = pushAnnotationUndo(DOC, {
      kind: 'erase-batch',
      beforeInks: [],
      addedInkIds: [],
      beforeNotes: [nModOrig],
      partialInkIds: [],
      partialNoteIds: ['pm-N'],
      afterNotes: [nModAfter],
    });
    expect(await undoAnnotation(DOC, modNoteUndoId)).toBeNull();
    expect((await db.notes.get('pm-N'))?.rects).toEqual(nModRemote.rects);
  });

  it('batches markDirtyBatch on large restore, protects remotely modified split children, ensures atomic targeted undo, and guards add-note/recolor freshness', async () => {
    // 1. Large clear-page undo uses a single markDirtyBatch call (not 1,000 individual markDirty calls)
    initAutoSync();
    const bulkInks = Array.from({ length: 1000 }, (_, i) => makeInk(`bulk-r-${i}`, 100));
    const bulkUndoId = pushAnnotationUndo(DOC, {
      kind: 'erase-batch',
      beforeInks: bulkInks,
      addedInkIds: [],
      beforeNotes: [],
      partialInkIds: [],
      partialNoteIds: [],
    });
    mockSyncState.markDirty.mockClear();
    mockSyncState.markDirtyBatch.mockClear();
    expect(await undoAnnotation(DOC, bulkUndoId)).toBe('已恢复擦除的标注');
    expect(mockSyncState.markDirtyBatch).toHaveBeenCalledTimes(1);
    expect(mockSyncState.markDirty).not.toHaveBeenCalled();

    // 2. Remotely modified split child B blocks restoring root A and preserves B
    const rootA = makeInk('rc-A', 100);
    const rootAPrime = { ...rootA, points: [[0.1, 0.5, 0.5], [0.4, 0.5, 0.5]] as InkStroke['points'], updatedAt: 200 };
    const childB = { ...makeInk('rc-B', 200), points: [[0.6, 0.5, 0.5], [0.8, 0.5, 0.5]] as InkStroke['points'] };
    const childBRemote = { ...childB, points: [[0.6, 0.3, 0.5], [0.9, 0.3, 0.5]] as InkStroke['points'], updatedAt: 500 };
    await db.inks.bulkPut([rootAPrime, childBRemote]);
    const rcUndoId = pushAnnotationUndo(DOC, {
      kind: 'erase-batch',
      beforeInks: [rootA],
      addedInkIds: ['rc-B'],
      beforeNotes: [],
      partialInkIds: ['rc-A'],
      partialNoteIds: [],
      afterInks: [rootAPrime, childB],
      splitParentMap: { 'rc-B': 'rc-A' },
    });
    expect(await undoAnnotation(DOC, rcUndoId)).toBeNull();
    expect((await db.inks.get('rc-B'))?.points).toEqual(childBRemote.points);
    expect((await db.inks.get('rc-A'))?.points).toEqual(rootAPrime.points);

    // 3. Targeted undo of erase1 (A + N) before erase2 (A) when A is remotely modified aborts atomically
    const a0 = makeInk('at-A', 100);
    const a1 = { ...a0, points: [[0.1, 0.5, 0.5], [0.6, 0.5, 0.5]] as InkStroke['points'], updatedAt: 200 };
    const a2 = { ...a0, points: [[0.1, 0.5, 0.5], [0.4, 0.5, 0.5]] as InkStroke['points'], updatedAt: 300 };
    const aRemote = { ...a0, points: [[0.1, 0.2, 0.5], [0.3, 0.2, 0.5]] as InkStroke['points'], updatedAt: 900 };
    const n0 = makeNote('at-N', 'yellow', 100);
    await db.inks.put(aRemote);
    const e1 = pushAnnotationUndo(DOC, {
      kind: 'erase-batch',
      beforeInks: [a0],
      addedInkIds: [],
      beforeNotes: [n0],
      partialInkIds: ['at-A'],
      partialNoteIds: [],
      afterInks: [a1],
    });
    pushAnnotationUndo(DOC, {
      kind: 'erase-batch',
      beforeInks: [a1],
      addedInkIds: [],
      beforeNotes: [],
      partialInkIds: ['at-A'],
      partialNoteIds: [],
      afterInks: [a2],
    });
    expect(await undoAnnotation(DOC, e1)).toBeNull();
    // N was NOT restored and both entries remain untouched
    expect(await db.notes.get('at-N')).toBeUndefined();
    expect((await db.inks.get('at-A'))?.points).toEqual(aRemote.points);

    // 4. add-note refuses deleting a note with a saved comment; update-note-color refuses overwriting newer remote color
    const createdN = { ...makeNote('cn-1', 'yellow', 100), comment: '' };
    await db.notes.put({ ...createdN, comment: 'saved thought', updatedAt: 200 });
    const addNId = pushAnnotationUndo(DOC, { kind: 'add-note', noteId: 'cn-1', createdNote: createdN });
    expect(await undoAnnotation(DOC, addNId)).toBeNull();
    expect((await db.notes.get('cn-1'))?.comment).toBe('saved thought');

    await db.notes.update('cn-1', { color: 'pink', updatedAt: 300 });
    const recolId = pushAnnotationUndo(DOC, { kind: 'update-note-color', noteId: 'cn-1', beforeColor: 'yellow', afterColor: 'green' });
    expect(await undoAnnotation(DOC, recolId)).toBeNull();
    expect((await db.notes.get('cn-1'))?.color).toBe('pink');
  });

  it('validates split-child existence/deletion, snapshot continuity, and full ink/note content comparators', async () => {
    // 1. Expected-live split child missing (remotely deleted) -> undo refuses restoring root
    const r1 = makeInk('sc-A1', 100);
    const r1p = { ...r1, points: [[0.1, 0.5, 0.5], [0.4, 0.5, 0.5]] as InkStroke['points'], updatedAt: 200 };
    const c1 = { ...makeInk('sc-B1', 200), points: [[0.6, 0.5, 0.5], [0.8, 0.5, 0.5]] as InkStroke['points'] };
    await db.inks.put(r1p); // c1 missing
    const missId = pushAnnotationUndo(DOC, {
      kind: 'erase-batch',
      beforeInks: [r1],
      addedInkIds: ['sc-B1'],
      beforeNotes: [],
      partialInkIds: ['sc-A1'],
      partialNoteIds: [],
      afterInks: [r1p, c1],
      splitParentMap: { 'sc-B1': 'sc-A1' },
    });
    expect(await undoAnnotation(DOC, missId)).toBeNull();
    expect((await db.inks.get('sc-A1'))?.points).toEqual(r1p.points);

    // 2. Continuity break between two local erases -> targeted undo of first returns null & preserves DB
    const k0 = makeInk('ct-A', 100);
    const k1 = { ...k0, points: [[0.1, 0.5, 0.5], [0.8, 0.5, 0.5]] as InkStroke['points'], updatedAt: 200 };
    const kRemote = { ...k0, points: [[0.2, 0.5, 0.5], [0.8, 0.5, 0.5]] as InkStroke['points'], updatedAt: 250 };
    const k2 = { ...k0, points: [[0.2, 0.5, 0.5], [0.6, 0.5, 0.5]] as InkStroke['points'], updatedAt: 300 };
    await db.inks.put(k2);
    const ct1 = pushAnnotationUndo(DOC, {
      kind: 'erase-batch',
      beforeInks: [k0],
      addedInkIds: [],
      beforeNotes: [],
      partialInkIds: ['ct-A'],
      partialNoteIds: [],
      afterInks: [k1],
    });
    pushAnnotationUndo(DOC, {
      kind: 'erase-batch',
      beforeInks: [kRemote],
      addedInkIds: [],
      beforeNotes: [],
      partialInkIds: ['ct-A'],
      partialNoteIds: [],
      afterInks: [k2],
    });
    expect(await undoAnnotation(DOC, ct1)).toBeNull();
    expect((await db.inks.get('ct-A'))?.points).toEqual(k2.points);

    // 3. sameInkPoints checks pressure/layer/kind/pageIndex; sameNoteContent checks comment/translation/color
    const baseInk = makeInk('cmp-i', 1);
    expect(sameInkPoints(baseInk, { ...baseInk, pageIndex: 1 })).toBe(false);
    expect(sameInkPoints(baseInk, { ...baseInk, layer: 'translated' })).toBe(false);
    expect(sameInkPoints(baseInk, { ...baseInk, kind: 'highlighter' })).toBe(false);
    expect(sameInkPoints(baseInk, { ...baseInk, points: [[0.1, 0.5, 0.9], [0.8, 0.5, 0.5]] })).toBe(false);

    const baseNote = makeNote('cmp-n', 'yellow', 1);
    expect(sameNoteContent(baseNote, { ...baseNote, comment: 'edited' })).toBe(false);
    expect(sameNoteContent(baseNote, { ...baseNote, translation: '你好' })).toBe(false);
    expect(sameNoteContent(baseNote, { ...baseNote, color: 'blue' })).toBe(false);
  });

  it('blocks queued annotation mutations after resetAnnotationWorkspace and avoids resurrecting remotely deleted/updated notes', async () => {
    // 1. resetAnnotationWorkspace cancels queued mutations before they can write stale data
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const first = enqueueAnnotationMutation(async () => {
      await gate;
    });
    const staleWrite = commitAnnotationOp(
      DOC,
      () => db.inks.add(makeInk('s-stale-ws', 100)),
      { kind: 'add-ink', strokeId: 's-stale-ws' },
    );
    const resetDone = resetAnnotationWorkspace();
    release();
    await Promise.all([first, staleWrite.promise, resetDone]);
    expect(await db.inks.get('s-stale-ws')).toBeUndefined();
    expect(await undoAnnotation(DOC)).toBeNull();

    // 2. Undoing a partial erase-batch (partialNoteIds) after remote deletion does NOT resurrect it
    const origPartial = makeNote('n-rem-del', 'yellow', 100);
    const pId = pushAnnotationUndo(DOC, {
      kind: 'erase-batch',
      beforeInks: [],
      addedInkIds: [],
      beforeNotes: [origPartial],
      partialInkIds: [],
      partialNoteIds: [origPartial.id],
    });
    expect(await db.notes.get(origPartial.id)).toBeUndefined();
    expect(await undoAnnotation(DOC, pId)).toBeNull();
    expect(await db.notes.get(origPartial.id)).toBeUndefined();

    // 3. Undoing delete-note when a newer remote record exists does NOT overwrite its comment
    const oldDeleted = { ...makeNote('n-rem-new', 'yellow', 100), comment: 'old comment' };
    const newerRemote = { ...makeNote('n-rem-new', 'blue', 900), comment: 'remote comment' };
    await db.notes.put(newerRemote);
    const delUndoId = pushAnnotationUndo(DOC, { kind: 'delete-note', note: oldDeleted });
    expect(await undoAnnotation(DOC, delUndoId)).toBeNull();
    const kept = await db.notes.get('n-rem-new');
    expect(kept?.comment).toBe('remote comment');
    expect(kept?.color).toBe('blue');
  });
});
