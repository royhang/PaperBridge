import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useReader, type SideTab } from '../store/reader';
import { ErrorBoundary } from './ErrorBoundary';
import { ChatPanel } from './panels/ChatPanel';
import { GlossaryPanel } from './panels/GlossaryPanel';
import { NotesPanel } from './panels/NotesPanel';
import { ParallelPanel } from './panels/ParallelPanel';
import { TranslatePanel } from './panels/TranslatePanel';

const TABS: { id: SideTab; label: string }[] = [
  { id: 'translate', label: '翻译' },
  { id: 'parallel', label: '对照' },
  { id: 'chat', label: '问答' },
  { id: 'notes', label: '笔记' },
  { id: 'glossary', label: '术语' },
];

const WIDTH_KEY = 'paperbridge.sideWidth';

function loadWidth() {
  try {
    const v = Number(localStorage.getItem(WIDTH_KEY));
    if (v >= 300) return v;
  } catch {
    /* storage unavailable */
  }
  return Math.min(460, Math.round(window.innerWidth * 0.36));
}

export function SidePanel() {
  const open = useReader((s) => s.sideOpen);
  const tab = useReader((s) => s.sideTab);
  const setTab = useReader((s) => s.setSideTab);
  const [width, setWidth] = useState(loadWidth);
  const [dragging, setDragging] = useState(false);
  const asideRef = useRef<HTMLElement>(null);
  const widthRef = useRef(width);
  const startRef = useRef<{ x: number; w: number } | null>(null);

  useLayoutEffect(() => {
    if (dragging && asideRef.current) {
      asideRef.current.style.width = `${widthRef.current}px`;
    }
  }, [dragging]);

  useEffect(() => {
    if (!dragging) widthRef.current = width;
  }, [dragging, width]);

  useEffect(() => {
    if (!dragging) return;
    let raf = 0;
    const prevCursor = document.body.style.cursor;
    const prevSelect = document.body.style.userSelect;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    const applyDomWidth = () => {
      raf = 0;
      if (asideRef.current) asideRef.current.style.width = `${widthRef.current}px`;
    };

    const move = (e: PointerEvent) => {
      const s = startRef.current;
      if (!s) return;
      widthRef.current = Math.round(Math.max(300, Math.min(window.innerWidth * 0.7, s.w + (s.x - e.clientX))));
      if (!raf) raf = requestAnimationFrame(applyDomWidth);
    };

    const finish = () => {
      if (raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
      if (asideRef.current) asideRef.current.style.width = `${widthRef.current}px`;
      setWidth(widthRef.current);
      setDragging(false);
      useReader.getState().setSideResizing(false);
    };

    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
    window.addEventListener('blur', finish);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevSelect;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      window.removeEventListener('blur', finish);
      useReader.getState().setSideResizing(false);
    };
  }, [dragging]);

  useEffect(() => {
    if (dragging) return;
    try {
      localStorage.setItem(WIDTH_KEY, String(Math.round(width)));
    } catch {
      /* ignore */
    }
  }, [dragging, width]);

  if (!open) return null;
  return (
    <aside ref={asideRef} className="side" style={dragging ? undefined : { width }}>
      <div
        className={`side-resizer${dragging ? ' dragging' : ''}`}
        onPointerDown={(e) => {
          startRef.current = { x: e.clientX, w: widthRef.current };
          setDragging(true);
          useReader.getState().setSideResizing(true);
          e.preventDefault();
        }}
      />
      <nav className="tabs" role="tablist">
        {TABS.map((t) => (
          <button
            key={t.id}
            role="tab"
            aria-selected={tab === t.id}
            className={`tab${tab === t.id ? ' active' : ''}`}
            onClick={() => setTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </nav>
      {/* Keep chat & translate mounted so streaming continues when switching tabs */}
      <div className="panel-col" style={{ display: tab === 'translate' ? undefined : 'none' }}>
        <ErrorBoundary fallbackTitle="翻译面板渲染异常">
          <TranslatePanel />
        </ErrorBoundary>
      </div>
      <div className="panel-col" style={{ display: tab === 'chat' ? undefined : 'none' }}>
        <ErrorBoundary fallbackTitle="问答面板渲染异常">
          <ChatPanel />
        </ErrorBoundary>
      </div>
      {tab === 'parallel' && (
        <ErrorBoundary fallbackTitle="对照面板渲染异常">
          <ParallelPanel />
        </ErrorBoundary>
      )}
      {tab === 'notes' && (
        <ErrorBoundary fallbackTitle="笔记面板渲染异常">
          <NotesPanel />
        </ErrorBoundary>
      )}
      {tab === 'glossary' && (
        <ErrorBoundary fallbackTitle="术语面板渲染异常">
          <GlossaryPanel />
        </ErrorBoundary>
      )}
    </aside>
  );
}
