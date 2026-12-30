import { useRef } from 'react';
import { useReader, type SideTab } from '../store/reader';
import { Icon } from '../ui/Icon';
import { Tabs } from '../ui/Seg';
import { CropLayer } from './CropLayer';
import { ErrorBoundary } from './ErrorBoundary';
import { ChatPanel } from './panels/ChatPanel';
import { GlossaryPanel } from './panels/GlossaryPanel';
import { NotesPanel } from './panels/NotesPanel';
import { ParallelPanel } from './panels/ParallelPanel';
import { TranslatePanel } from './panels/TranslatePanel';

const TABS: { value: SideTab; label: string }[] = [
  { value: 'translate', label: '翻译' },
  { value: 'parallel', label: '对照' },
  { value: 'chat', label: '问答' },
  { value: 'notes', label: '笔记' },
  { value: 'glossary', label: '术语' },
];

export function SidePanel() {
  const tab = useReader((s) => s.sideTab);
  const { setSideTab, toggleSide } = useReader.getState();
  const sideBodyRef = useRef<HTMLDivElement>(null);
  return (
    <>
      <header className="pane-head">
        <Tabs label="右栏" value={tab} options={TABS} onChange={setSideTab} />
        <button type="button" className="tool" aria-label="收起右栏" data-tip="收起右栏" onClick={toggleSide}>
          <Icon name="close" />
        </button>
      </header>
      <div className="side-body" ref={sideBodyRef}>
        {/* 翻译和问答一直留着，切到别的标签时正在写的回答不会断 */}
        <div className="panel" hidden={tab !== 'translate'}>
          <ErrorBoundary fallbackTitle="翻译面板渲染异常">
            <TranslatePanel />
          </ErrorBoundary>
        </div>
        <div className="panel" hidden={tab !== 'chat'}>
          <ErrorBoundary fallbackTitle="问答面板渲染异常">
            <ChatPanel />
          </ErrorBoundary>
        </div>
        {tab === 'parallel' && (
          <div className="panel">
            <ErrorBoundary fallbackTitle="对照面板渲染异常">
              <ParallelPanel />
            </ErrorBoundary>
          </div>
        )}
        {tab === 'notes' && (
          <div className="panel">
            <ErrorBoundary fallbackTitle="笔记面板渲染异常">
              <NotesPanel />
            </ErrorBoundary>
          </div>
        )}
        {tab === 'glossary' && (
          <div className="panel">
            <ErrorBoundary fallbackTitle="术语面板渲染异常">
              <GlossaryPanel />
            </ErrorBoundary>
          </div>
        )}
        <CropLayer pageIndex={-1} layer="side" domRootRef={sideBodyRef} />
      </div>
    </>
  );
}
