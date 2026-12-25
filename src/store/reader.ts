import { create } from 'zustand';
import type { PDFDocumentProxy } from '../pdf/loader';
import { clampReaderScale } from '../lib/fitWidth';
import type { PdfSearchMatch } from '../lib/pdfSearch';
import type { PageDiag } from '../pdfout/translatePdf';
import type { ChatImage } from '../providers/types';
import { db, type InkTarget, type NRect } from '../db/db';
import type { ReaderSnapshot } from './tabs';

export type SideTab = 'translate' | 'parallel' | 'chat' | 'notes' | 'glossary';
export type InkTool = 'none' | 'pen' | 'highlighter' | 'eraser';

export interface SelectionInfo {
  text: string;
  pageIndex: number;
  layer?: InkTarget;
  rects: NRect[];
  /** Selection spans pages — highlight would only cover one page, so it's disabled. */
  multiPage?: boolean;
  /** Viewport position for the floating toolbar (`bottom` used on touch/iPadOS to avoid native callout). */
  anchor: { x: number; y: number; bottom?: number };
}

/** A request for the side panel's translate tab. */
export interface TranslateJob {
  id: number;
  text: string;
  mode: 'translate' | 'explain';
  pageIndex?: number;
  layer?: InkTarget;
  rects?: NRect[];
}

export interface PinnedSelection {
  pageIndex: number;
  layer?: InkTarget;
  rects: NRect[];
}

export interface CropDraft {
  pageIndex: number;
  layer: InkTarget;
  rect: NRect;
}

export type ParaStatus = 'pending' | 'running' | 'done' | 'error';

/** How the reader shows the document: original only, original | translation, translation only. */
export type ViewMode = 'original' | 'dual' | 'translated';

/** Layout-preserving translated rendering of one page. */
export interface PageState {
  status: 'queued' | 'running' | 'done' | 'error' | 'skipped';
  /** one-page PDF with the translation typeset in place (status 'done') */
  bytes?: Uint8Array;
  msg?: string;
  /** paragraphs translated / total (while queued/running) */
  done?: number;
  total?: number;
}

export interface ParaState {
  status: ParaStatus;
  translation?: string;
  error?: string;
  manual?: boolean;
  staleReason?: 'glossary' | 'model';
}

interface ReaderStore {
  docId: string | null;
  title: string;
  pdf: PDFDocumentProxy | null;
  scale: number;
  fitWidth: boolean;
  sideResizing: boolean;
  currentPage: number;
  sideTab: SideTab;
  sideOpen: boolean;
  selection: SelectionInfo | null;
  /** Temporary highlight kept on the PDF after triggering translate/explain/chat/glossary so the user can compare left & right. */
  pinnedSelection: PinnedSelection | null;
  job: TranslateJob | null;
  /** Paragraph id highlighted on the PDF (hover/click from the parallel panel). */
  focusParagraph: { id: string; pageIndex: number } | null;
  /** Requested scroll target; the viewer consumes it. */
  scrollTarget: { pageIndex: number; y?: number; nonce: number } | null;
  /** Full-text translation state per paragraph id. */
  paraStates: Record<string, ParaState>;
  fullTextRunning: boolean;
  fullTextPaused: boolean;
  fullTextError: string;
  /** Live per-document background/foreground translation job states (`docId -> status`). */
  fullTextJobs: Record<string, 'running' | 'paused'>;
  setDocFullTextStatus: (docId: string, status: 'running' | 'paused' | null) => void;
  /** Bumped whenever translation settings change, so views re-read the cache. */
  transVersion: number;
  resetTranslations: () => void;
  /** Bump transVersion without clearing already-rendered pages (e.g. after cloud sync delivers new translations). */
  bumpTransVersion: () => void;
  /** Per page translated PDF (rendered in the 双栏 / 译文 views). */
  pageStates: Record<number, PageState>;
  /** Per-block translation/typesetting diagnostics published by each translated page. */
  pageDiags: Record<number, PageDiag>;
  viewMode: ViewMode;
  /** Text or cropped figure handed from the PDF viewer to the glossary / chat panels. */
  handoff: { target: 'glossary' | 'chat'; text: string; image?: ChatImage; autoSend?: boolean; nonce: number } | null;
  /** Region-crop mode for sending PDF figures/tables/charts to multimodal chat. */
  cropMode: boolean;
  cropDraft: CropDraft | null;
  /** Apple Pencil / stylus freehand annotation tool state. */
  inkTool: InkTool;
  penColor: string;
  hlColor: string;
  penWidth: number;
  /** Palm rejection: on touch/iPadOS, only Apple Pencil (`pointerType === 'pen'`) draws while fingers scroll/pinch. */
  pencilOnly: boolean;
  /** Immersive reading mode: collapses the top tab bar to maximize reading & Apple Pencil canvas on iPadOS/laptop. */
  focusMode: boolean;
  /** Left PDF outline/bookmarks sidebar visibility. */
  outlineOpen: boolean;
  /** In-PDF search bar & results state. */
  searchOpen: boolean;
  searchQuery: string;
  searchCaseSensitive: boolean;
  searchMatches: PdfSearchMatch[];
  searchActiveIndex: number;
  searchIndexing: boolean;
  searchFocusNonce: number;

  setInkTool: (t: InkTool) => void;
  setCropMode: (b: boolean) => void;
  toggleCropMode: () => void;
  setCropDraft: (d: CropDraft | null) => void;
  setPenColor: (c: string) => void;
  setHlColor: (c: string) => void;
  setPenWidth: (w: number) => void;
  setPencilOnly: (b: boolean) => void;
  setFocusMode: (b: boolean) => void;
  toggleFocusMode: () => void;
  setOutlineOpen: (b: boolean) => void;
  toggleOutline: () => void;
  openSearch: () => void;
  closeSearch: () => void;
  setSearchQuery: (q: string) => void;
  setSearchCaseSensitive: (b: boolean) => void;
  setSearchResults: (matches: PdfSearchMatch[], activeIndex?: number) => void;
  setSearchActiveIndex: (i: number) => void;
  setSearchIndexing: (b: boolean) => void;
  handoffTo: (target: 'glossary' | 'chat', text: string, pin?: PinnedSelection) => void;
  handoffImageToChat: (image: ChatImage, prompt?: string, autoSend?: boolean) => void;
  consumeHandoff: () => void;
  open: (docId: string, title: string, pdf: PDFDocumentProxy, page: number, snapshot?: ReaderSnapshot, initialViewMode?: ViewMode) => void;
  close: () => void;
  setScale: (s: number) => void;
  setFitWidth: (b: boolean) => void;
  setSideResizing: (b: boolean) => void;
  applyFitScale: (s: number) => void;
  setCurrentPage: (p: number) => void;
  setSideTab: (t: SideTab) => void;
  toggleSide: () => void;
  setSelection: (s: SelectionInfo | null) => void;
  setPinnedSelection: (p: PinnedSelection | null) => void;
  startJob: (text: string, mode: TranslateJob['mode'], pageIndex?: number, rects?: NRect[], layer?: InkTarget) => void;
  setFocusParagraph: (f: ReaderStore['focusParagraph']) => void;
  scrollTo: (pageIndex: number, y?: number) => void;
  setParaState: (id: string, s: ParaState) => void;
  setParaStates: (m: Record<string, ParaState>) => void;
  setFullTextRunning: (b: boolean) => void;
  setFullTextPaused: (b: boolean) => void;
  setFullTextError: (msg: string) => void;
  setPageState: (page: number, s: PageState) => void;
  setPageDiag: (page: number, diag: PageDiag) => void;
  setViewMode: (m: ViewMode) => void;
}

let jobSeq = 0;
let scrollSeq = 0;

export const useReader = create<ReaderStore>()((set) => ({
  docId: null,
  title: '',
  pdf: null,
  scale: 1.3,
  fitWidth: false,
  sideResizing: false,
  currentPage: 0,
  sideTab: 'translate',
  sideOpen: typeof window === 'undefined' ? true : window.innerWidth >= 900,
  selection: null,
  pinnedSelection: null,
  job: null,
  focusParagraph: null,
  scrollTarget: null,
  paraStates: {},
  fullTextRunning: false,
  fullTextPaused: false,
  fullTextError: '',
  fullTextJobs: {},
  transVersion: 0,
  resetTranslations: () =>
    set((s) => ({
      paraStates: {},
      pageStates: {},
      pageDiags: {},
      fullTextJobs: {},
      fullTextRunning: false,
      fullTextPaused: false,
      fullTextError: '',
      transVersion: s.transVersion + 1,
    })),
  bumpTransVersion: () => set((s) => ({ transVersion: s.transVersion + 1 })),
  pageStates: {},
  pageDiags: {},
  viewMode: 'original',
  handoff: null,
  cropMode: false,
  cropDraft: null,
  inkTool: 'none',
  penColor: '#e11d48',
  hlColor: '#facc15',
  penWidth: 2.2,
  // Default stylus palm rejection ON for tablets (iPad / Android tablets >= 600px short edge),
  // OFF for phones so Android/iOS phone users can annotate directly with their finger.
  pencilOnly:
    typeof window !== 'undefined' &&
    !!window.matchMedia?.('(pointer: coarse)').matches &&
    Math.min(window.screen?.width || window.innerWidth, window.screen?.height || window.innerHeight) >= 600,
  focusMode: false,
  outlineOpen: false,
  searchOpen: false,
  searchQuery: '',
  searchCaseSensitive: false,
  searchMatches: [],
  searchActiveIndex: -1,
  searchIndexing: false,
  searchFocusNonce: 0,

  setInkTool: (inkTool) =>
    set((s) => ({
      inkTool,
      selection: null,
      ...(inkTool !== 'none' ? { cropMode: false, cropDraft: null } : { cropDraft: s.cropDraft }),
    })),
  setCropMode: (cropMode) =>
    set((s) => ({
      cropMode,
      cropDraft: null,
      ...(cropMode ? { inkTool: 'none' as InkTool, selection: null } : { inkTool: s.inkTool }),
    })),
  toggleCropMode: () =>
    set((s) => {
      const next = !s.cropMode;
      return {
        cropMode: next,
        cropDraft: null,
        ...(next ? { inkTool: 'none' as InkTool, selection: null } : {}),
      };
    }),
  setCropDraft: (cropDraft) => set({ cropDraft }),
  setPenColor: (penColor) => set({ penColor }),
  setHlColor: (hlColor) => set({ hlColor }),
  setPenWidth: (penWidth) => set({ penWidth }),
  setPencilOnly: (pencilOnly) => set({ pencilOnly }),
  setFocusMode: (focusMode) => set({ focusMode }),
  toggleFocusMode: () => set((s) => ({ focusMode: !s.focusMode })),
  setOutlineOpen: (outlineOpen) => set({ outlineOpen }),
  toggleOutline: () => set((s) => ({ outlineOpen: !s.outlineOpen })),
  openSearch: () => set((s) => ({ searchOpen: true, searchFocusNonce: s.searchFocusNonce + 1 })),
  closeSearch: () =>
    set({
      searchOpen: false,
      searchQuery: '',
      searchMatches: [],
      searchActiveIndex: -1,
      searchIndexing: false,
    }),
  setSearchQuery: (searchQuery) => set({ searchQuery }),
  setSearchCaseSensitive: (searchCaseSensitive) => set({ searchCaseSensitive }),
  setSearchResults: (searchMatches, activeIndex) =>
    set((s) => ({
      searchMatches,
      searchActiveIndex:
        activeIndex !== undefined
          ? activeIndex
          : searchMatches.length === 0
            ? -1
            : Math.min(Math.max(0, s.searchActiveIndex), searchMatches.length - 1),
    })),
  setSearchActiveIndex: (searchActiveIndex) => set({ searchActiveIndex }),
  setSearchIndexing: (searchIndexing) => set({ searchIndexing }),

  handoffTo: (target, text, pin) =>
    set((s) => ({
      handoff: { target, text, nonce: ++jobSeq },
      sideTab: target,
      sideOpen: true,
      pinnedSelection: pin ?? s.pinnedSelection,
    })),
  handoffImageToChat: (image, prompt = '', autoSend = false) =>
    set({
      handoff: { target: 'chat', text: prompt, image, autoSend, nonce: ++jobSeq },
      sideTab: 'chat',
      sideOpen: true,
      cropMode: false,
      cropDraft: null,
    }),
  consumeHandoff: () => set({ handoff: null }),
  open: (docId, title, pdf, page, snapshot, initialViewMode) =>
    set((s) => {
      const keepTrans = snapshot && snapshot.transVersion === s.transVersion;
      return {
        docId,
        title,
        pdf,
        currentPage: page,
        scale: snapshot?.scale ?? s.scale,
        fitWidth: snapshot?.fitWidth ?? s.fitWidth,
        viewMode: snapshot?.viewMode ?? initialViewMode ?? 'original',
        sideTab: snapshot?.sideTab ?? s.sideTab,
        sideOpen: snapshot?.sideOpen ?? s.sideOpen,
        selection: null,
        pinnedSelection: null,
        cropMode: false,
        cropDraft: null,
        job: null,
        paraStates: keepTrans ? snapshot.paraStates : {},
        pageStates: keepTrans ? snapshot.pageStates : {},
        pageDiags: keepTrans ? (snapshot.pageDiags ?? {}) : {},
        focusParagraph: null,
        fullTextRunning: !!s.fullTextJobs[docId],
        fullTextPaused: s.fullTextJobs[docId] === 'paused',
        fullTextError: '',
        outlineOpen: false,
        searchOpen: false,
        searchQuery: '',
        searchMatches: [],
        searchActiveIndex: -1,
        searchIndexing: false,
        scrollTarget: page > 0 ? { pageIndex: page, nonce: ++scrollSeq } : null,
      };
    }),
  close: () =>
    set({
      docId: null,
      pdf: null,
      title: '',
      selection: null,
      pinnedSelection: null,
      cropMode: false,
      cropDraft: null,
      job: null,
      paraStates: {},
      pageStates: {},
      pageDiags: {},
      fullTextRunning: false,
      fullTextPaused: false,
      fullTextError: '',
      sideResizing: false,
      outlineOpen: false,
      searchOpen: false,
      searchQuery: '',
      searchMatches: [],
      searchActiveIndex: -1,
      searchIndexing: false,
    }),
  setScale: (scale) => set({ scale: clampReaderScale(scale), fitWidth: false }),
  setFitWidth: (fitWidth) => set({ fitWidth }),
  setSideResizing: (sideResizing) => set({ sideResizing }),
  applyFitScale: (scale) => set({ scale: clampReaderScale(scale) }),
  setCurrentPage: (currentPage) => set({ currentPage }),
  setSideTab: (sideTab) => set({ sideTab, sideOpen: true }),
  toggleSide: () => set((s) => ({ sideOpen: !s.sideOpen })),
  setSelection: (selection) => set({ selection }),
  setPinnedSelection: (pinnedSelection) => set({ pinnedSelection }),
  startJob: (text, mode, pageIndex, rects, layer) =>
    set((s) => ({
      job: { id: ++jobSeq, text, mode, pageIndex, rects, layer },
      sideTab: 'translate',
      sideOpen: true,
      pinnedSelection: pageIndex !== undefined && rects?.length ? { pageIndex, rects, layer } : s.pinnedSelection,
    })),
  setFocusParagraph: (focusParagraph) => set({ focusParagraph }),
  scrollTo: (pageIndex, y) => set({ scrollTarget: { pageIndex, y, nonce: ++scrollSeq } }),
  setParaState: (id, st) => set((s) => ({ paraStates: { ...s.paraStates, [id]: st } })),
  setParaStates: (m) => set((s) => ({ paraStates: { ...s.paraStates, ...m } })),
  setDocFullTextStatus: (docId, status) =>
    set((s) => {
      const next = { ...s.fullTextJobs };
      if (status === null) delete next[docId];
      else next[docId] = status;
      if (s.docId !== docId) return { fullTextJobs: next };
      return {
        fullTextJobs: next,
        fullTextRunning: status !== null,
        fullTextPaused: status === 'paused',
      };
    }),
  setFullTextRunning: (fullTextRunning) =>
    set((s) => {
      const next = { ...s.fullTextJobs };
      if (s.docId) {
        if (fullTextRunning) next[s.docId] = s.fullTextPaused ? 'paused' : 'running';
        else delete next[s.docId];
      }
      return fullTextRunning
        ? { fullTextRunning, fullTextJobs: next }
        : { fullTextRunning, fullTextPaused: false, fullTextJobs: next };
    }),
  setFullTextPaused: (fullTextPaused) =>
    set((s) => {
      const next = { ...s.fullTextJobs };
      if (s.docId && s.fullTextRunning) {
        next[s.docId] = fullTextPaused ? 'paused' : 'running';
      }
      return { fullTextPaused, fullTextJobs: next };
    }),
  setFullTextError: (fullTextError) => set({ fullTextError }),
  setPageState: (page, st) => set((s) => ({ pageStates: { ...s.pageStates, [page]: st } })),
  setPageDiag: (page, diag) => set((s) => ({ pageDiags: { ...s.pageDiags, [page]: diag } })),
  setViewMode: (viewMode) =>
    set((s) => {
      if (s.docId && s.viewMode !== viewMode) {
        void db.docs.update(s.docId, { lastViewMode: viewMode, updatedAt: Date.now() }).catch(() => {});
      }
      return { viewMode };
    }),
}));

/** Decide which view mode a paper should open in: honor snapshot / explicit lastViewMode (including 'original'), otherwise auto-show translation if cached. */
export function resolveInitialViewMode(opts: {
  snapshotViewMode?: ViewMode;
  savedViewMode?: ViewMode;
  cachedTranslationsCount: number;
  isNarrowScreen: boolean;
}): ViewMode {
  if (opts.snapshotViewMode) return opts.snapshotViewMode;
  if (opts.savedViewMode) return opts.savedViewMode;
  if (opts.cachedTranslationsCount >= 3) {
    return opts.isNarrowScreen ? 'translated' : 'dual';
  }
  return 'original';
}
