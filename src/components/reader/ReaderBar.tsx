import { useRef, useState, type ReactNode } from 'react';
import { openSettings } from '../../lib/nav';
import { pauseFullText, resumeFullText, runFullText, stopFullText } from '../../services/fulltext';
import { usePdfExport } from '../../store/pdfExport';
import { useReader, type ViewMode } from '../../store/reader';
import { useSettings } from '../../store/settings';
import { useTabs } from '../../store/tabs';
import { useTheme } from '../../theme/runtime';
import { Icon, type IconName } from '../../ui/Icon';
import { Menu, MenuItem, MenuLine } from '../../ui/Menu';
import { Seg } from '../../ui/Seg';
import { AppStatus } from '../shell/AppStatus';
import { DocsMenu } from '../shell/DocsMenu';
import { useSyncState } from '../shell/useSyncState';
import { setImmersed } from './immersed';
import { PageBox, ZoomBox, ZoomSteps } from './PageTools';

/** 工具栏上的按钮：风格决定画图标还是写字。 */
function BarTool({ icon, label, tip, on, menu, disabled, onClick, className = '', buttonRef }: {
  icon: IconName;
  label: string;
  tip?: string;
  on?: boolean;
  menu?: boolean;
  disabled?: boolean;
  onClick: () => void;
  className?: string;
  buttonRef?: React.Ref<HTMLButtonElement>;
}) {
  return (
    <button
      ref={buttonRef}
      type="button"
      className={`tool dual ${className}`}
      aria-label={label}
      aria-pressed={menu ? undefined : on}
      aria-expanded={menu ? on : undefined}
      aria-haspopup={menu ? 'menu' : undefined}
      data-tip={tip ?? label}
      disabled={disabled}
      onClick={onClick}
    >
      <Icon name={icon} />
      <span className="t">{label}</span>
    </button>
  );
}

function ViewSwitch() {
  const mode = useReader((s) => s.viewMode);
  const setMode = useReader((s) => s.setViewMode);
  return (
    <Seg<ViewMode>
      label="看原文还是译文"
      value={mode}
      onChange={setMode}
      options={[
        { value: 'original', label: '原文' },
        { value: 'dual', label: '双栏', tip: '左边原文，右边译文', className: mode === 'dual' ? undefined : 'hide-phone' },
        { value: 'translated', label: '译文' },
      ]}
    />
  );
}

function TranslateButton() {
  const running = useReader((s) => s.fullTextRunning);
  const paused = useReader((s) => s.fullTextPaused);
  const done = useReader((s) => Object.values(s.pageStates).filter((p) => p.status === 'done' || p.status === 'skipped').length);
  const total = useReader((s) => s.pdf?.numPages ?? 0);
  if (!running) {
    return (
      <button
        type="button"
        className="btn sm bar-translate"
        data-tip="从当前页开始翻译全文，保留原来的排版"
        disabled={!total}
        onClick={() => {
          const r = useReader.getState();
          if (r.viewMode === 'original') r.setViewMode(window.innerWidth < 760 ? 'translated' : 'dual');
          void runFullText();
        }}
      >
        <Icon name="translate" size="sm" />
        <span>翻译全文</span>
      </button>
    );
  }
  return (
    <div className="bar-job" role="group" aria-label="全文翻译">
      <button type="button" className="tool" data-tip={paused ? '继续翻译' : '暂停翻译（已译内容保留）'} aria-label={paused ? '继续翻译' : '暂停翻译'} onClick={() => (paused ? resumeFullText() : pauseFullText())}>
        <Icon name={paused ? 'play' : 'pause'} size="sm" />
        <span className="num">
          {done} / {total}
        </span>
      </button>
      <button type="button" className="tool sm" data-tip="停止翻译" aria-label="停止翻译" onClick={() => stopFullText()}>
        <Icon name="stop" size="sm" />
      </button>
    </div>
  );
}

function TitleButton() {
  const title = useReader((s) => s.title);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button ref={ref} type="button" className="bar-title" title={title} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <b className="clip">{title}</b>
        <Icon name="down" size="sm" />
      </button>
      <DocsMenu open={open} onClose={() => setOpen(false)} anchor={ref} />
    </>
  );
}

function MoreMenu({ open, onClose, anchor }: { open: boolean; onClose: () => void; anchor: React.RefObject<HTMLButtonElement | null> }) {
  const docId = useReader((s) => s.docId);
  const { outlineOpen, searchOpen, toolsOpen, cropMode, focusMode, viewMode, fit, scale } = useReader();
  const r = useReader.getState();
  const crop = useSettings((s) => s.look.crop);
  const setLook = useSettings((s) => s.setLook);
  const { nav, tools } = useTheme((s) => s.layout);
  const job = usePdfExport((s) => (docId ? s.jobs[docId] : undefined));
  const sync = useSyncState();
  return (
    <Menu open={open} onClose={onClose} anchor={anchor} align="end" label="更多">
      {/* 这几样在宽屏上有单独的按钮，窄屏才收进来 */}
      <div className="only-narrow">
        <MenuItem icon="outline" checked={outlineOpen} onSelect={r.toggleOutline}>
          目录
        </MenuItem>
        <MenuItem icon="search" checked={searchOpen} onSelect={() => (searchOpen ? r.closeSearch() : r.openSearch())}>
          查找
        </MenuItem>
        <MenuItem icon="pen" checked={toolsOpen} onSelect={() => r.setToolsOpen(!toolsOpen)}>
          标注
        </MenuItem>
        <div className="only-phone">
          <MenuItem icon="copy" checked={viewMode === 'dual'} onSelect={() => r.setViewMode(viewMode === 'dual' ? 'original' : 'dual')}>
            双栏
          </MenuItem>
        </div>
        <MenuLine />
        {tools === 'bar' && (
          <div className="menu-tools">
            <span className="grow">页码</span>
            <PageBox onGo={onClose} />
          </div>
        )}
      </div>
      <MenuItem icon="crop" checked={cropMode} onSelect={r.toggleCropMode}>
        框选截图提问（论文 / 右侧栏）
      </MenuItem>
      <MenuItem icon="maximize" checked={focusMode} onSelect={() => setImmersed(!focusMode)}>
        沉浸阅读
      </MenuItem>
      <MenuLine />
      {/* 工具栏窄了，缩放的按钮会先收掉，这里总有一份 */}
      <div className="menu-tools">
        <span className="grow">缩放</span>
        <ZoomSteps>
          <span className="zoom-v num">{Math.round(scale * 100)}%</span>
        </ZoomSteps>
      </div>
      <MenuItem checked={fit === 'auto'} onSelect={() => r.setFit('auto')}>
        自适应窗口
      </MenuItem>
      <MenuItem checked={fit === 'width'} onSelect={() => r.setFit('width')}>
        适应宽度
      </MenuItem>
      <MenuItem checked={crop} onSelect={() => setLook({ crop: !crop })}>
        自动裁切页边距
      </MenuItem>
      <MenuLine />
      <MenuItem icon="download" note={job?.status === 'running' ? `${Math.round(job.frac * 100)}%` : undefined} disabled={!docId} onSelect={() => docId && usePdfExport.getState().openDialog(docId)}>
        导出 PDF
      </MenuItem>
      {nav === 'bar' && (
        <>
          <MenuItem icon="cloud" note={sync.label || (sync.tone === 'off' ? '未登录' : undefined)} onSelect={() => openSettings('sync')}>
            云同步
          </MenuItem>
          <MenuItem icon="settings" onSelect={() => openSettings('providers')}>
            设置
          </MenuItem>
        </>
      )}
    </Menu>
  );
}

function Group({ at, children }: { at: 'start' | 'mid' | 'end'; children: ReactNode }) {
  return <div className={`bar-g bar-${at}`}>{children}</div>;
}

export function ReaderBar() {
  const { nav, tools, title: titleAt } = useTheme((s) => s.layout);
  const ready = useReader((s) => !!s.pdf);
  const outlineOpen = useReader((s) => s.outlineOpen);
  const searchOpen = useReader((s) => s.searchOpen);
  const toolsOpen = useReader((s) => s.toolsOpen);
  const sideOpen = useReader((s) => s.sideOpen);
  const r = useReader.getState();
  const [more, setMore] = useState(false);
  const moreRef = useRef<HTMLButtonElement>(null);
  const tabbed = nav === 'tabs';
  const centered = titleAt === 'center' && !tabbed;
  const numbers = tools === 'bar' && (
    <div className="bar-num hide-narrow">
      <PageBox />
      <ZoomBox />
    </div>
  );

  return (
    <header className={`readerbar${nav === 'bar' ? ' zone-top' : ''}`}>
      <Group at="start">
        {nav === 'bar' && (
          <button type="button" className="tool bar-back" aria-label="返回文库" onClick={() => useTabs.getState().activateLibrary()}>
            <Icon name="back" />
            <span>文库</span>
          </button>
        )}
        <BarTool icon="outline" label="目录" on={outlineOpen} disabled={!ready} onClick={r.toggleOutline} className="hide-narrow" />
        {centered && <ViewSwitch />}
        {!centered && !tabbed && <TitleButton />}
        {tabbed && numbers}
      </Group>
      <Group at="mid">{centered ? <TitleButton /> : <ViewSwitch />}</Group>
      <Group at="end">
        {!tabbed && numbers}
        <TranslateButton />
        {tools === 'bar' && <BarTool icon="pen" label="标注" on={toolsOpen} disabled={!ready} onClick={() => r.setToolsOpen(!toolsOpen)} className="hide-narrow" />}
        <BarTool icon="search" label="查找" tip="查找 (Ctrl/Cmd+F)" on={searchOpen} disabled={!ready} onClick={() => (searchOpen ? r.closeSearch() : r.openSearch())} className="hide-narrow" />
        {nav === 'bar' && <AppStatus quiet />}
        <BarTool icon="sidebar" label="右栏" on={sideOpen} onClick={r.toggleSide} />
        <BarTool buttonRef={moreRef} icon="more" label="更多" menu on={more} disabled={!ready} onClick={() => setMore((v) => !v)} />
        <MoreMenu open={more} onClose={() => setMore(false)} anchor={moreRef} />
      </Group>
    </header>
  );
}
