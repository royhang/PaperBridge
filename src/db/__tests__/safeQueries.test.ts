import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db, isWebKitIdbTransientError, listCollectionsSorted, listDocsSafe, listNoteDocIds, withIdbRetry } from '../db';

beforeEach(async () => {
  await db.open();
  await db.docs.clear();
  await db.collections.clear();
  await db.notes.clear();
});

describe('cursor-free WebKit-safe IndexedDB helpers', () => {
  it('short-circuits empty stores via count() === 0 without calling toArray() or orderBy()', async () => {
    const notesOrderSpy = vi.spyOn(db.notes, 'orderBy');
    const colsOrderSpy = vi.spyOn(db.collections, 'orderBy');
    const docsToArraySpy = vi.spyOn(db.docs, 'toArray');
    const colsToArraySpy = vi.spyOn(db.collections, 'toArray');
    const notesToArraySpy = vi.spyOn(db.notes, 'toArray');

    expect(await listNoteDocIds()).toEqual([]);
    expect(await listCollectionsSorted()).toEqual([]);
    expect(await listDocsSafe()).toEqual([]);

    expect(notesOrderSpy).not.toHaveBeenCalled();
    expect(colsOrderSpy).not.toHaveBeenCalled();
    expect(docsToArraySpy).not.toHaveBeenCalled();
    expect(colsToArraySpy).not.toHaveBeenCalled();
    expect(notesToArraySpy).not.toHaveBeenCalled();

    notesOrderSpy.mockRestore();
    colsOrderSpy.mockRestore();
    docsToArraySpy.mockRestore();
    colsToArraySpy.mockRestore();
    notesToArraySpy.mockRestore();
  });

  it('deduplicates note docIds and sorts collections ascending by order', async () => {
    await db.collections.bulkPut([
      { id: 'c2', name: 'B', order: 20, createdAt: 1 },
      { id: 'c1', name: 'A', order: 5, createdAt: 1 },
      { id: 'c3', name: 'C', order: 10, createdAt: 1 },
    ]);
    await db.notes.bulkPut([
      { id: 'n1', docId: 'd1', pageIndex: 0, rects: [], quote: 'a', color: 'yellow', comment: '', createdAt: 1 },
      { id: 'n2', docId: 'd1', pageIndex: 1, rects: [], quote: 'b', color: 'green', comment: '', createdAt: 2 },
      { id: 'n3', docId: 'd2', pageIndex: 0, rects: [], quote: 'c', color: 'blue', comment: '', createdAt: 3 },
    ]);

    expect((await listCollectionsSorted()).map((c) => c.id)).toEqual(['c1', 'c3', 'c2']);
    expect((await listNoteDocIds()).sort()).toEqual(['d1', 'd2']);
  });

  it('retries once on transient WebKit UnknownError / Unable to open cursor and rethrows non-transient errors', async () => {
    expect(isWebKitIdbTransientError(new DOMException('Unable to open cursor', 'UnknownError'))).toBe(true);
    expect(isWebKitIdbTransientError(new Error('Connection to Indexed Database server lost'))).toBe(true);
    expect(isWebKitIdbTransientError(new Error('ConstraintError: dup'))).toBe(false);

    let attempts = 0;
    const recovered = await withIdbRetry(async () => {
      attempts += 1;
      if (attempts === 1) throw new DOMException('Unable to open cursor', 'UnknownError');
      // Actually read from Dexie after close+reopen to ensure autoOpen was NOT disabled.
      return await db.docs.toArray();
    }, 'testOp');
    expect(recovered).toEqual([]);
    expect(attempts).toBe(2);
    expect(db.isOpen()).toBe(true);

    // Concurrent transient failures share one single-flight reopen without racing close()/open().
    const closeSpy = vi.spyOn(db, 'close');
    const seen: Record<string, number> = { a: 0, b: 0 };
    const [ra, rb] = await Promise.all([
      withIdbRetry(async () => {
        seen.a += 1;
        if (seen.a === 1) throw new DOMException('Unable to open cursor', 'UnknownError');
        return db.collections.toArray();
      }, 'opA'),
      withIdbRetry(async () => {
        seen.b += 1;
        if (seen.b === 1) throw new DOMException('Unable to open cursor', 'UnknownError');
        return db.notes.toArray();
      }, 'opB'),
    ]);
    expect(ra).toEqual([]);
    expect(rb).toEqual([]);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    closeSpy.mockRestore();

    await expect(
      withIdbRetry(async () => {
        throw new DOMException('Unable to open cursor', 'UnknownError');
      }, 'taggedOp'),
    ).rejects.toThrow('[taggedOp] Unable to open cursor');

    let fatalAttempts = 0;
    await expect(
      withIdbRetry(async () => {
        fatalAttempts += 1;
        throw new TypeError('Programming error');
      }),
    ).rejects.toThrow('Programming error');
    expect(fatalAttempts).toBe(1);
  });

  it('keeps UI/service boot paths free of WebKit-fragile cursor calls', () => {
    const files = [
      'src/components/library/LibraryPage.tsx',
      'src/components/library/DocDetail.tsx',
      'src/components/panels/ChatPanel.tsx',
      'src/App.tsx',
      'src/library/service.ts',
    ];
    for (const rel of files) {
      const src = readFileSync(resolve(process.cwd(), rel), 'utf8');
      expect(src, rel).not.toContain('.uniqueKeys(');
      expect(src, rel).not.toContain('db.collections.orderBy(');
      expect(src, rel).not.toContain('.reverse().sortBy(');
    }
  });
});
