import { db, type HighlightColor, type InkStroke, type NoteRecord } from '../db/db';
import { useSync } from '../store/sync';

const MAX_UNDO_PER_DOC = 50;

export function sameInkPoints(a: InkStroke, b: InkStroke): boolean {
  if (
    a.docId !== b.docId ||
    a.pageIndex !== b.pageIndex ||
    (a.layer ?? 'original') !== (b.layer ?? 'original') ||
    a.kind !== b.kind ||
    a.color !== b.color ||
    a.width !== b.width ||
    a.points.length !== b.points.length
  ) {
    return false;
  }
  for (let i = 0; i < a.points.length; i++) {
    if (
      a.points[i][0] !== b.points[i][0] ||
      a.points[i][1] !== b.points[i][1] ||
      (a.points[i][2] ?? 0.5) !== (b.points[i][2] ?? 0.5)
    ) {
      return false;
    }
  }
  return true;
}

export function sameNoteRects(a: NoteRecord, b: NoteRecord): boolean {
  if (a.rects.length !== b.rects.length) return false;
  for (let i = 0; i < a.rects.length; i++) {
    const ra = a.rects[i];
    const rb = b.rects[i];
    if (ra.x !== rb.x || ra.y !== rb.y || ra.w !== rb.w || ra.h !== rb.h) return false;
  }
  return true;
}

export function sameNoteContent(a: NoteRecord, b: NoteRecord): boolean {
  return (
    sameNoteRects(a, b) &&
    a.color === b.color &&
    (a.comment ?? '') === (b.comment ?? '') &&
    (a.translation ?? '') === (b.translation ?? '') &&
    a.quote === b.quote
  );
}

export type AnnotationUndoPayload =
  | { kind: 'add-note'; noteId: string; createdNote?: NoteRecord }
  | { kind: 'delete-note'; note: NoteRecord }
  | { kind: 'update-note-color'; noteId: string; beforeColor: HighlightColor; afterColor?: HighlightColor }
  | { kind: 'add-ink'; strokeId: string; createdInk?: InkStroke }
  | {
      kind: 'erase-batch';
      beforeInks: InkStroke[];
      addedInkIds: string[];
      beforeNotes: NoteRecord[];
      partialInkIds?: string[];
      partialNoteIds?: string[];
      afterInks?: InkStroke[];
      afterNotes?: NoteRecord[];
      splitParentMap?: Record<string, string>;
    };

type AnnotationUndoEntry = AnnotationUndoPayload & { id: number; at: number };

const stacks = new Map<string, AnnotationUndoEntry[]>();
const docEpochs = new Map<string, number>();
let workspaceEpoch = 0;
let nextId = 1;
let undoQueue: Promise<unknown> = Promise.resolve();

function safeRestoreTs(table: 'notes' | 'inks', id: string, entryAt: number, prev?: number): number {
  const st = useSync.getState();
  const tomb = Math.max(st.tombstones?.[table]?.[id] ?? 0, st.dirtyTombstones?.[table]?.[id] ?? 0);
  return Math.max(Date.now(), entryAt + 1, (prev ?? 0) + 1, tomb + 1);
}

function touchedKeys(entry: AnnotationUndoPayload): Set<string> {
  const out = new Set<string>();
  switch (entry.kind) {
    case 'add-note':
    case 'update-note-color':
      out.add(`note:${entry.noteId}`);
      break;
    case 'delete-note':
      out.add(`note:${entry.note.id}`);
      break;
    case 'add-ink':
      out.add(`ink:${entry.strokeId}`);
      break;
    case 'erase-batch':
      for (const s of entry.beforeInks) out.add(`ink:${s.id}`);
      for (const id of entry.addedInkIds) out.add(`ink:${id}`);
      for (const n of entry.beforeNotes) out.add(`note:${n.id}`);
      break;
  }
  return out;
}

/** Keys of pre-existing records modified/removed by an entry (used to reject unsafe partial mixed-batch undo). */
function inputKeys(entry: AnnotationUndoPayload): Set<string> {
  const out = new Set<string>();
  switch (entry.kind) {
    case 'add-note':
    case 'update-note-color':
      out.add(`note:${entry.noteId}`);
      break;
    case 'delete-note':
      out.add(`note:${entry.note.id}`);
      break;
    case 'add-ink':
      out.add(`ink:${entry.strokeId}`);
      break;
    case 'erase-batch':
      for (const s of entry.beforeInks) out.add(`ink:${s.id}`);
      for (const n of entry.beforeNotes) out.add(`note:${n.id}`);
      break;
  }
  return out;
}

function appendUndoEntry(docId: string, id: number, payload: AnnotationUndoPayload): void {
  const full: AnnotationUndoEntry = { ...payload, id, at: Date.now() };
  const list = stacks.get(docId) ?? [];
  list.push(full);
  if (list.length > MAX_UNDO_PER_DOC) list.splice(0, list.length - MAX_UNDO_PER_DOC);
  stacks.set(docId, list);
}

/**
 * Serialize any annotation IndexedDB mutation on the same FIFO queue as `undoAnnotation`
 * so writes/deletes/erases and undos execute in exact causal order.
 */
export function enqueueAnnotationMutation<T>(fn: () => Promise<T>): Promise<T> {
  const startWs = workspaceEpoch;
  const task = undoQueue.then(() => {
    if (workspaceEpoch !== startWs) return undefined as T;
    return fn();
  });
  undoQueue = task.catch(() => {});
  return task;
}

/**
 * Execute an annotation DB write and record its undo entry atomically on the FIFO queue.
 * Allocates `undoId` synchronously for toast closures; pushes the undo entry ONLY after
 * `op()` succeeds (never leaves phantom undo entries on failed writes).
 */
export function commitAnnotationOp<T>(
  docId: string,
  op: () => Promise<T>,
  payload: AnnotationUndoPayload | (() => AnnotationUndoPayload | null),
): { undoId: number; promise: Promise<T> } {
  const undoId = nextId++;
  const startWs = workspaceEpoch;
  const startEpoch = docEpochs.get(docId) ?? 0;
  const promise = enqueueAnnotationMutation(async () => {
    if (workspaceEpoch !== startWs) return undefined as T;
    const res = await op();
    const resolved = typeof payload === 'function' ? payload() : payload;
    if (resolved && workspaceEpoch === startWs && (docEpochs.get(docId) ?? 0) === startEpoch) {
      appendUndoEntry(docId, undoId, resolved);
    }
    return res;
  });
  return { undoId, promise };
}

/** Record an undoable annotation mutation synchronously (prefer `commitAnnotationOp` for async writes). */
export function pushAnnotationUndo(docId: string, entry: AnnotationUndoPayload): number {
  const id = nextId++;
  appendUndoEntry(docId, id, entry);
  return id;
}

/** Clear all recorded undo entries for a document (e.g. when its tab is closed). */
export function clearAnnotationUndo(docId: string): void {
  docEpochs.set(docId, (docEpochs.get(docId) ?? 0) + 1);
  stacks.delete(docId);
}

/** Wait for any currently queued annotation mutations to finish without invalidating workspaceEpoch. */
export function flushAnnotationQueue(): Promise<void> {
  return undoQueue.then(
    () => undefined,
    () => undefined,
  );
}

/**
 * Invalidate all queued annotation mutations & undo history across the entire workspace
 * (e.g. on logout/account switch) and wait for any currently running operation to finish.
 */
export function resetAnnotationWorkspace(): Promise<void> {
  workspaceEpoch++;
  stacks.clear();
  docEpochs.clear();
  return undoQueue.then(
    () => undefined,
    () => undefined,
  );
}

/**
 * Undo either the latest annotation mutation for `docId`, or a specific `entryId`.
 * - For targeted `entryId` undo: if any later overlapping entry is a mixed batch affecting
 *   unrelated records, aborts cleanly without mutating DB or stack (so Ctrl+Z can unwind safely).
 * - Mutates the undo stack ONLY after the inverse DB transaction succeeds.
 */
export function undoAnnotation(docId: string, entryId?: number): Promise<string | null> {
  const startWs = workspaceEpoch;
  return enqueueAnnotationMutation(async () => {
    if (workspaceEpoch !== startWs) return null;
    const list = stacks.get(docId);
    if (!list?.length) return null;

    let idx = list.length - 1;
    let entry: AnnotationUndoEntry | undefined;
    const dropIndices = new Set<number>();
    const extraDeleteInkIds = new Set<string>();
    const splitRootOf = new Map<string, string>();

    if (entryId !== undefined) {
      idx = list.findIndex((e) => e.id === entryId);
      if (idx === -1) return null;
      entry = list[idx];
      if (entry.kind === 'erase-batch' && entry.splitParentMap) {
        for (const [child, parent] of Object.entries(entry.splitParentMap)) {
          splitRootOf.set(child, parent);
        }
      }
      const keys = touchedKeys(entry);
      // Transitively collect later dependent entries; refuse if any is a mixed batch touching unrelated items.
      let expanded = true;
      while (expanded) {
        expanded = false;
        for (let i = idx + 1; i < list.length; i++) {
          if (dropIndices.has(i)) continue;
          const later = list[i];
          const otherKeys = touchedKeys(later);
          let overlaps = false;
          for (const k of otherKeys) {
            if (keys.has(k)) {
              overlaps = true;
              break;
            }
          }
          if (!overlaps) continue;
          // Ensure every pre-existing record touched by `later` is already owned by this undo closure.
          for (const ik of inputKeys(later)) {
            if (!keys.has(ik)) {
              return null;
            }
          }
          // Refuse targeted partial-erase undo if a later update-note-color on a live note would be dropped.
          if (later.kind === 'update-note-color' && entry.kind === 'erase-batch' && (await db.notes.get(later.noteId))) {
            return null;
          }
          dropIndices.add(i);
          expanded = true;
          for (const k of otherKeys) keys.add(k);
          if (later.kind === 'erase-batch') {
            for (const id of later.addedInkIds) extraDeleteInkIds.add(id);
            if (later.splitParentMap) {
              for (const [child, parent] of Object.entries(later.splitParentMap)) {
                splitRootOf.set(child, parent);
              }
            }
          } else if (later.kind === 'add-ink') {
            extraDeleteInkIds.add(later.strokeId);
          }
        }
      }
    } else {
      entry = list[idx];
      if (entry?.kind === 'erase-batch' && entry.splitParentMap) {
        for (const [child, parent] of Object.entries(entry.splitParentMap)) {
          splitRootOf.set(child, parent);
        }
      }
    }

    if (!entry) return null;

    // Build expected final states across [entry, ...sortedDropped] and verify snapshot continuity
    // between consecutive dependent entries so remote edits occurring between local steps are never masked.
    const sortedDropped = [...dropIndices].sort((a, b) => a - b).map((i) => list[i]);
    const latestExpectedInk = new Map<string, InkStroke | 'deleted'>();
    const latestExpectedNote = new Map<string, { rects?: NoteRecord['rects']; color?: HighlightColor; deleted?: boolean }>();
    const chain = [entry, ...sortedDropped];
    for (let stepIdx = 0; stepIdx < chain.length; stepIdx++) {
      const opEntry = chain[stepIdx];
      if (stepIdx > 0) {
        if (opEntry.kind === 'erase-batch') {
          for (const s of opEntry.beforeInks) {
            const prev = latestExpectedInk.get(s.id);
            if (prev !== undefined && (prev === 'deleted' || !sameInkPoints(prev, s))) return null;
          }
          for (const n of opEntry.beforeNotes) {
            const prev = latestExpectedNote.get(n.id);
            if (prev !== undefined && (prev.deleted || (prev.rects && !sameNoteRects(n, { ...n, rects: prev.rects })))) {
              return null;
            }
          }
        } else if (opEntry.kind === 'delete-note') {
          const prev = latestExpectedNote.get(opEntry.note.id);
          if (
            prev !== undefined &&
            (prev.deleted ||
              (prev.rects && !sameNoteRects(opEntry.note, { ...opEntry.note, rects: prev.rects })) ||
              (prev.color && prev.color !== opEntry.note.color))
          ) {
            return null;
          }
        } else if (opEntry.kind === 'update-note-color') {
          const prev = latestExpectedNote.get(opEntry.noteId);
          if (prev !== undefined && (prev.deleted || (prev.color && prev.color !== opEntry.beforeColor))) {
            return null;
          }
        }
      }
      switch (opEntry.kind) {
        case 'add-ink':
          if (opEntry.createdInk) latestExpectedInk.set(opEntry.strokeId, opEntry.createdInk);
          break;
        case 'add-note':
          if (opEntry.createdNote) {
            latestExpectedNote.set(opEntry.noteId, { rects: opEntry.createdNote.rects, color: opEntry.createdNote.color });
          }
          break;
        case 'update-note-color':
          if (opEntry.afterColor) {
            const cur = latestExpectedNote.get(opEntry.noteId) ?? {};
            latestExpectedNote.set(opEntry.noteId, { ...cur, color: opEntry.afterColor, deleted: false });
          }
          break;
        case 'delete-note':
          latestExpectedNote.set(opEntry.note.id, { deleted: true });
          break;
        case 'erase-batch': {
          if (opEntry.partialInkIds !== undefined) {
            const pInks = new Set(opEntry.partialInkIds);
            for (const s of opEntry.beforeInks) {
              if (!pInks.has(s.id)) latestExpectedInk.set(s.id, 'deleted');
            }
          }
          for (const s of opEntry.afterInks ?? []) {
            latestExpectedInk.set(s.id, s);
          }
          if (opEntry.partialNoteIds !== undefined) {
            const pNotes = new Set(opEntry.partialNoteIds);
            for (const n of opEntry.beforeNotes) {
              if (!pNotes.has(n.id)) latestExpectedNote.set(n.id, { deleted: true });
            }
          }
          for (const n of opEntry.afterNotes ?? []) {
            const cur = latestExpectedNote.get(n.id) ?? {};
            latestExpectedNote.set(n.id, { ...cur, rects: n.rects, deleted: false });
          }
          break;
        }
      }
    }

    let message: string | null = null;
    switch (entry.kind) {
      case 'add-note': {
        await db.transaction('rw', db.notes, async () => {
          const existing = await db.notes.get(entry.noteId);
          if (!existing) return;
          if (entry.createdNote) {
            if (
              (existing.comment ?? '') !== (entry.createdNote.comment ?? '') ||
              (existing.translation ?? '') !== (entry.createdNote.translation ?? '')
            ) {
              return;
            }
            const exp = latestExpectedNote.get(entry.noteId);
            if (exp?.color && existing.color !== exp.color) return;
            if (exp?.rects && !sameNoteRects(existing, { ...existing, rects: exp.rects })) return;
          }
          await db.notes.delete(entry.noteId);
          message = '已撤销高亮';
        });
        break;
      }
      case 'delete-note': {
        await db.transaction('rw', db.notes, async () => {
          // Do not overwrite a note recreated or updated remotely after deletion.
          if (await db.notes.get(entry.note.id)) return;
          const ts = safeRestoreTs('notes', entry.note.id, entry.at, entry.note.updatedAt ?? entry.note.createdAt);
          await db.notes.put({ ...entry.note, updatedAt: ts });
          message = '已恢复高亮';
        });
        break;
      }
      case 'update-note-color': {
        await db.transaction('rw', db.notes, async () => {
          const existing = await db.notes.get(entry.noteId);
          if (!existing) return;
          const exp = latestExpectedNote.get(entry.noteId);
          if (exp?.color && existing.color !== exp.color) return;
          const ts = safeRestoreTs('notes', entry.noteId, entry.at, existing.updatedAt ?? existing.createdAt);
          const changed = await db.notes.update(entry.noteId, { color: entry.beforeColor, updatedAt: ts });
          if (changed > 0) message = '已撤销高亮修改';
        });
        break;
      }
      case 'add-ink': {
        const allIds = [entry.strokeId, ...extraDeleteInkIds];
        await db.transaction('rw', db.inks, async () => {
          for (const id of allIds) {
            const exp = latestExpectedInk.get(id);
            if (!exp) continue;
            const existing = await db.inks.get(id);
            if (exp === 'deleted') {
              if (existing) return;
            } else {
              if (!existing) {
                if (dropIndices.size === 0) return;
                continue;
              }
              if (!sameInkPoints(existing, exp)) return;
            }
          }
          await db.inks.bulkDelete(allIds);
          message = '已撤销手写';
        });
        break;
      }
      case 'erase-batch': {
        const at = entry.at;
        const delInkIds = new Set([...entry.addedInkIds, ...extraDeleteInkIds]);
        for (const s of entry.beforeInks) delInkIds.delete(s.id);
        const partialInkSet = new Set(entry.partialInkIds ?? []);
        const partialNoteSet = new Set(entry.partialNoteIds ?? []);
        const resolveRoot = (id: string): string | undefined => {
          let cur: string | undefined = splitRootOf.get(id);
          const seen = new Set<string>([id]);
          while (cur && !seen.has(cur)) {
            seen.add(cur);
            const next = splitRootOf.get(cur);
            if (!next) return cur;
            cur = next;
          }
          return cur;
        };
        let restoredAny = false;
        await db.transaction('rw', [db.inks, db.notes], async () => {
          let hadSkipped = false;
          // Group split children by resolved root so any remotely modified child blocks restoring its root.
          const childrenByRoot = new Map<string, string[]>();
          const unmappedDelIds: string[] = [];
          for (const id of delInkIds) {
            const root = resolveRoot(id);
            if (root) {
              const arr = childrenByRoot.get(root) ?? [];
              arr.push(id);
              childrenByRoot.set(root, arr);
            } else {
              unmappedDelIds.push(id);
            }
          }

          const childMatchesExpected = async (childId: string): Promise<boolean> => {
            const childExp = latestExpectedInk.get(childId);
            if (childExp === undefined) return true;
            const childLive = await db.inks.get(childId);
            if (childExp === 'deleted') return childLive === undefined;
            return childLive !== undefined && sameInkPoints(childLive, childExp);
          };

          // Validate all restores FIRST before deleting any split fragments.
          const inksToRestore: Array<{ stroke: InkStroke; prevTs?: number }> = [];
          const restorableInkIds = new Set<string>();
          for (const s of entry.beforeInks) {
            const existing = await db.inks.get(s.id);
            const exp = latestExpectedInk.get(s.id);
            let ok = true;
            if (exp === 'deleted') {
              if (existing && entry.partialInkIds !== undefined) ok = false;
            } else if (exp) {
              if (!existing || !sameInkPoints(existing, exp)) ok = false;
            } else if (partialInkSet.has(s.id)) {
              if (!existing) ok = false;
            } else if (existing && entry.partialInkIds !== undefined) {
              ok = false;
            }
            if (ok) {
              for (const childId of childrenByRoot.get(s.id) ?? []) {
                if (!(await childMatchesExpected(childId))) {
                  ok = false;
                  break;
                }
              }
            }
            if (!ok) {
              hadSkipped = true;
              continue;
            }
            inksToRestore.push({ stroke: s, prevTs: existing?.updatedAt ?? s.updatedAt ?? s.createdAt });
            restorableInkIds.add(s.id);
          }

          const safeDelInkIds: string[] = [];
          for (const id of unmappedDelIds) {
            if (!(await childMatchesExpected(id))) {
              hadSkipped = true;
              continue;
            }
            safeDelInkIds.push(id);
          }
          for (const [root, kids] of childrenByRoot) {
            if (restorableInkIds.has(root)) safeDelInkIds.push(...kids);
          }

          const notesToUpdate: Array<{ id: string; rects: NoteRecord['rects']; ts: number }> = [];
          const notesToPut: Array<NoteRecord> = [];
          for (const n of entry.beforeNotes) {
            const existing = await db.notes.get(n.id);
            const exp = latestExpectedNote.get(n.id);
            if (partialNoteSet.has(n.id)) {
              if (!existing) {
                hadSkipped = true;
                continue;
              }
              if (exp?.rects && !sameNoteRects(existing, { ...existing, rects: exp.rects })) {
                hadSkipped = true;
                continue;
              }
              const ts = safeRestoreTs('notes', n.id, at, existing.updatedAt ?? n.updatedAt ?? n.createdAt);
              notesToUpdate.push({ id: n.id, rects: n.rects, ts });
            } else if (existing) {
              if (entry.partialNoteIds === undefined) {
                const ts = safeRestoreTs('notes', n.id, at, existing.updatedAt ?? n.updatedAt ?? n.createdAt);
                notesToUpdate.push({ id: n.id, rects: n.rects, ts });
              } else if (exp && !exp.deleted && exp.rects && sameNoteRects(existing, { ...existing, rects: exp.rects })) {
                const ts = safeRestoreTs('notes', n.id, at, existing.updatedAt ?? n.updatedAt ?? n.createdAt);
                notesToUpdate.push({ id: n.id, rects: n.rects, ts });
              } else {
                hadSkipped = true;
              }
            } else {
              const ts = safeRestoreTs('notes', n.id, at, n.updatedAt ?? n.createdAt);
              notesToPut.push({ ...n, updatedAt: ts });
            }
          }

          // Targeted undo with dependent entries must be all-or-nothing so we never discard valid history.
          if (entryId !== undefined && dropIndices.size > 0 && hadSkipped) {
            return;
          }

          if (safeDelInkIds.length) {
            await db.inks.bulkDelete(safeDelInkIds);
            restoredAny = true;
          }
          if (inksToRestore.length) {
            await db.inks.bulkPut(
              inksToRestore.map((item) => ({
                ...item.stroke,
                updatedAt: safeRestoreTs('inks', item.stroke.id, at, item.prevTs),
              })),
            );
            restoredAny = true;
          }
          for (const u of notesToUpdate) {
            await db.notes.update(u.id, { rects: u.rects, updatedAt: u.ts });
            restoredAny = true;
          }
          if (notesToPut.length) {
            await db.notes.bulkPut(notesToPut);
            restoredAny = true;
          }
        });
        message = restoredAny ? '已恢复擦除的标注' : null;
        break;
      }
    }

    // For targeted undo that could not safely restore anything, preserve the entry and dependent history.
    if (message === null && entryId !== undefined) {
      return null;
    }

    // Remove entry (and any dependent later entries) ONLY after inverse DB write succeeded.
    const toRemove = message === null ? [idx] : [...dropIndices, idx].sort((a, b) => b - a);
    for (const i of toRemove) {
      if (i >= 0 && i < list.length) list.splice(i, 1);
    }
    if (list.length === 0) stacks.delete(docId);

    return message;
  });
}
