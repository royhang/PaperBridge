import { useLiveQuery } from 'dexie-react-hooks';
import { useEffect, useMemo, useRef, useState } from 'react';
import { db, type DocRecord } from '../db/db';
import { authorsShort } from '../library/format';
import { desktop } from '../lib/desktop';
import { openSettings } from '../lib/nav';
import { usePwaInstall } from '../lib/pwa';
import { toggleAppTheme, useResolvedDark, useSystemDark } from '../lib/theme';
import { syncNow } from '../services/sync';
import { checkForUpdates, type UpdateInfo } from '../services/update';
import { usePdfExport } from '../store/pdfExport';
import { useReader } from '../store/reader';
import { useSettings } from '../store/settings';
import { useSync } from '../store/sync';
import { useTabs } from '../store/tabs';
import { Icon } from './Icon';

export function TabBar() {
  const tabs = useTabs((s) => s.tabs);
  const lastDocId = useTabs((s) => s.lastDocId);
  const watchedIdsKey = useMemo(() => {
    const ids = new Set(tabs.map((t) => t.docId));
    if (lastDocId) ids.add(lastDocId);
    return [...ids].sort().join('\0');
  }, [tabs, lastDocId]);
  const watched = useLiveQuery(async () => {
    if (!watchedIdsKey) return { key: '', docs: [] as (DocRecord | undefined)[] };
    const docs = await db.docs.bulkGet(watchedIdsKey.split('\0'));
    return { key: watchedIdsKey, docs };
  }, [watchedIdsKey]);
  const active = useTabs((s) => s.active);
  const activateLibrary = useTabs((s) => s.activateLibrary);
  const activateNotes = useTabs((s) => s.activateNotes);
  const activateDoc = useTabs((s) => s.activateDoc);
  const closeTab = useTabs((s) => s.closeTab);
  const closeOthers = useTabs((s) => s.closeOthers);
  const closeAll = useTabs((s) => s.closeAll);
  const moveTab = useTabs((s) => s.moveTab);
  const pruneMissing = useTabs((s) => s.pruneMissing);
  const fullTextJobs = useReader((s) => s.fullTextJobs);
  const theme = useSettings((s) => s.theme);
  const sysDark = useSystemDark();
  const isDark = useResolvedDark(theme);
  const setSettings = useSettings((s) => s.set);
  const syncUser = useSync((s) => s.username);
  const syncToken = useSync((s) => s.token);
  const syncStatus = useSync((s) => s.status);
  const syncProgress = useSync((s) => s.progress);
  const blobProgress = useSync((s) => s.blobProgress);
  const pendingUploads = useSync((s) => s.pendingUploads);
  const syncErr = useSync((s) => s.lastError);
  const lastSyncAt = useSync((s) => s.lastSyncAt);
  const webUpdateReady = usePwaInstall((s) => s.webUpdateReady);
  const applyWebUpdate = usePwaInstall((s) => s.applyWebUpdate);
  const exportJobs = usePdfExport((s) => s.jobs);

  const stripRef = useRef<HTMLDivElement>(null);
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [overIdx, setOverIdx] = useState<number | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  // Desktop client: check GitHub Release silently once every 12h
  useEffect(() => {
    if (!desktop()) return;
    void checkForUpdates().then((info) => info?.hasUpdate && setUpdateInfo(info)).catch(() => {});
  }, []);

  const uploadList = useMemo(() => Object.values(pendingUploads ?? {}), [pendingUploads]);
  const failedUploadCount = useMemo(() => uploadList.filter((u) => u.status === 'failed').length, [uploadList]);
  const pendingUploadCount = uploadList.length;

  const docMap = useMemo(() => {
    const m = new Map<string, DocRecord>();
    for (const d of watched?.docs ?? []) {
      if (d) m.set(d.id, d);
    }
    return m;
  }, [watched]);

  const exportBanner = useMemo(() => {
    const visible = Object.values(exportJobs).filter((j) => j.bannerVisible);
    if (!visible.length) return null;
    const running = visible.filter((j) => j.status === 'running').sort((a, b) => b.startedAt - a.startedAt);
    if (running.length) return { primary: running[0], runningCount: running.length };
    const errored = visible.filter((j) => j.status === 'error').sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0));
    if (errored.length) return { primary: errored[0], runningCount: 0 };
    const done = visible.filter((j) => j.status === 'done').sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0));
    return done.length ? { primary: done[0], runningCount: 0 } : null;
  }, [exportJobs]);

  // Automatically close tabs whose document was deleted or moved to trash (locally or via cloud sync)
  useEffect(() => {
    if (!watched || watched.key !== watchedIdsKey || !watchedIdsKey) return;
    const activeIds = new Set<string>();
    for (const d of watched.docs) {
      if (d && !d.deletedAt) activeIds.add(d.id);
    }
    pruneMissing(activeIds);
  }, [watched, watchedIdsKey, pruneMissing]);

  // Keep active tab scrolled into view
  const activeDocId = active.kind === 'doc' ? active.docId : null;
  useEffect(() => {
    if (!activeDocId || !stripRef.current) return;
    const el = stripRef.current.querySelector<HTMLElement>(`[data-tab-id="${CSS.escape(activeDocId)}"]`);
    el?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activeDocId]);

  // Dismiss tab overflow menu on outside click
  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenuOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [menuOpen]);

  return (
    <header className="tabbar" role="tablist" aria-label="工作区标签页">
      <div className="tabbar-brand" onClick={activateLibrary} title="PaperBridge · 我的文库">
        <div className="brand-mark" aria-hidden="true">
          <svg viewBox="0 0 64 64" width="24" height="24" style={{ display: 'block' }}>
            <defs>
              <linearGradient id="pb-brand-bg" x1="0" y1="1" x2="1" y2="0">
                <stop offset="0%" stopColor="#0a1638" />
                <stop offset="55%" stopColor="#173896" />
                <stop offset="100%" stopColor="#2e6cf6" />
              </linearGradient>
              <linearGradient id="pb-brand-page" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="#ffffff" stopOpacity="0.96" />
                <stop offset="100%" stopColor="#cbd8f7" stopOpacity="0.72" />
              </linearGradient>
            </defs>
            <rect width="64" height="64" rx="14.5" fill="url(#pb-brand-bg)" />
            <rect x="13" y="16" width="17.5" height="32" rx="3" fill="url(#pb-brand-page)" />
            <rect x="33.5" y="16" width="17.5" height="32" rx="3" fill="url(#pb-brand-page)" opacity="0.86" />
            <rect x="16.5" y="36" width="10.5" height="2.2" rx="1.1" fill="#ffffff" opacity="0.92" />
            <rect x="16.5" y="40.5" width="7.5" height="2.2" rx="1.1" fill="#ffffff" opacity="0.78" />
            <rect x="37" y="36" width="10.5" height="2.2" rx="1.1" fill="#ffffff" opacity="0.92" />
            <rect x="37" y="40.5" width="7.5" height="2.2" rx="1.1" fill="#ffffff" opacity="0.78" />
            <path d="M21.8 31.5 C21.8 20.5 42.2 20.5 42.2 31.5" fill="none" stroke="#ffffff" strokeWidth="3.6" strokeLinecap="round" />
          </svg>
        </div>
      </div>

      {/* Pinned Library tab (like Zotero's My Library tab) */}
      <button
        role="tab"
        aria-selected={active.kind === 'library'}
        className={`wtab pinned${active.kind === 'library' ? ' active' : ''}`}
        onClick={activateLibrary}
        title="我的文库 (Alt+1)"
      >
        <Icon name="library" size={14} />
        <span className="wtab-label">我的文库</span>
      </button>

      {/* Pinned Notes overview tab */}
      <button
        role="tab"
        aria-selected={active.kind === 'notes'}
        className={`wtab pinned${active.kind === 'notes' ? ' active' : ''}`}
        onClick={activateNotes}
        title="全部笔记汇总"
      >
        <Icon name="notes" size={14} />
        <span className="wtab-label hide-sm">笔记</span>
      </button>

      {tabs.length > 0 && <div className="tabbar-sep" />}

      {/* Scrollable multi-document tab strip */}
      <div
        ref={stripRef}
        className="tabbar-strip"
        onWheel={(e) => {
          if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && stripRef.current) {
            stripRef.current.scrollLeft += e.deltaY;
          }
        }}
      >
        {tabs.map((t, i) => {
          const d = docMap.get(t.docId);
          const title = d?.title || t.title;
          const isActive = active.kind === 'doc' && active.docId === t.docId;
          const jobStatus = fullTextJobs[t.docId];
          const isRunning = jobStatus === 'running';
          const isPaused = jobStatus === 'paused';
          const tip = [title, d ? authorsShort(d.meta.authors) : '', d?.meta.year].filter(Boolean).join(' · ');
          return (
            <div
              key={t.docId}
              data-tab-id={t.docId}
              role="tab"
              aria-selected={isActive}
              tabIndex={0}
              draggable
              className={`wtab doc${isActive ? ' active' : ''}${overIdx === i && dragIdx !== i ? ' drop-over' : ''}`}
              title={`${tip}\n中键点击关闭 · Alt+${i + 2 <= 9 ? i + 2 : '[/]'}`}
              onClick={() => activateDoc(t.docId)}
              onAuxClick={(e) => {
                if (e.button === 1) {
                  e.preventDefault();
                  closeTab(t.docId);
                }
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  activateDoc(t.docId);
                }
              }}
              onDragStart={(e) => {
                setDragIdx(i);
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', t.docId);
              }}
              onDragOver={(e) => {
                if (dragIdx === null) return;
                e.preventDefault();
                setOverIdx(i);
              }}
              onDragEnd={() => {
                if (dragIdx !== null && overIdx !== null && dragIdx !== overIdx) moveTab(dragIdx, overIdx);
                setDragIdx(null);
                setOverIdx(null);
              }}
            >
              {isRunning ? (
                <span className="spinner wtab-spin" title="正在后台翻译" />
              ) : isPaused ? (
                <span className="wtab-ico" title="翻译已暂停">
                  <Icon name="pause" size={12} />
                </span>
              ) : (
                <span className="wtab-ico">
                  <Icon name="filePdf" size={13} />
                </span>
              )}
              <span className="wtab-label">{title}</span>
              <button
                className="wtab-close"
                title="关闭标签页"
                aria-label={`关闭 ${title}`}
                onClick={(e) => {
                  e.stopPropagation();
                  closeTab(t.docId);
                }}
              >
                <Icon name="close" size={12} />
              </button>
            </div>
          );
        })}
      </div>

      {/* Tab manager menu & global actions */}
      <div className="tabbar-actions">
        {webUpdateReady && (
          <button
            className="update-pill"
            onClick={() => void applyWebUpdate()}
            title="服务器已部署新版本，点击立即刷新加载最新版"
          >
            有新版 · 刷新
          </button>
        )}
        {updateInfo?.hasUpdate && (
          <a
            className="update-pill hide-sm"
            href={updateInfo.url}
            target="_blank"
            rel="noreferrer"
            title={`发现新版本 v${updateInfo.latest}，点击前往下载`}
          >
            新版本 v{updateInfo.latest}
          </a>
        )}
        {exportBanner && (
          <button
            className={`sync-pill ${
              exportBanner.primary.status === 'running'
                ? 'busy'
                : exportBanner.primary.status === 'error'
                  ? 'err'
                  : 'on'
            }`}
            title={
              exportBanner.primary.status === 'running'
                ? `正在后台导出「${exportBanner.primary.title}」：${exportBanner.primary.msg}（点击查看详情）`
                : exportBanner.primary.status === 'error'
                  ? `导出失败（${exportBanner.primary.title}）：${exportBanner.primary.error}（点击查看，右键关闭）`
                  : `${exportBanner.primary.autoDownload ? '已自动下载' : '已生成'}「${exportBanner.primary.fileName}」（点击预览/下载，右键关闭）`
            }
            onClick={() => usePdfExport.getState().openDialog(exportBanner.primary.docId)}
            onContextMenu={(e) => {
              e.preventDefault();
              if (exportBanner.primary.status !== 'running') {
                usePdfExport.getState().hideBanner(exportBanner.primary.docId);
              }
            }}
          >
            {exportBanner.primary.status === 'running' ? (
              <span className="spinner wtab-spin" />
            ) : (
              <Icon name="download" size={13} />
            )}
            <span className="hide-sm">
              {exportBanner.primary.status === 'running'
                ? exportBanner.runningCount > 1
                  ? `导出 PDF (${exportBanner.runningCount})`
                  : `导出 ${Math.round(exportBanner.primary.frac * 100)}%`
                : exportBanner.primary.status === 'error'
                  ? '导出失败'
                  : exportBanner.primary.autoDownload
                    ? '已自动下载'
                    : 'PDF 已就绪'}
            </span>
          </button>
        )}
        <button
          className={`sync-pill${
            syncStatus === 'error' || failedUploadCount > 0
              ? ' err'
              : syncToken && (syncStatus === 'syncing' || pendingUploadCount > 0)
                ? ' busy'
                : syncToken
                  ? ' on'
                  : ''
          }`}
          title={
            syncToken
              ? syncStatus === 'syncing'
                ? syncProgress || '正在同步题录与笔记…'
                : syncStatus === 'error'
                  ? `同步失败：${syncErr}（点击查看）`
                  : failedUploadCount > 0
                    ? `题录已同步，但有 ${failedUploadCount} 个 PDF 上传失败（点击打开同步设置重试）`
                    : pendingUploadCount > 0
                      ? `题录已同步 · ${blobProgress || `正在上传 ${pendingUploadCount} 个 PDF 附件…`}（点击查看）`
                      : `已登录 @${syncUser} · 题录与附件已全部同步${lastSyncAt ? ` · 上次同步 ${new Date(lastSyncAt).toLocaleTimeString()}` : ''}（点击立即同步，右键打开同步设置）`
              : '未登录（仅本地模式）：文献与笔记仅保存在本机浏览器，不占用服务器存储与中转代理；点击登录云同步'
          }
          onClick={() => {
            if (!syncToken || syncStatus === 'error' || pendingUploadCount > 0) openSettings('sync');
            else void syncNow();
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            openSettings('sync');
          }}
        >
          {syncStatus === 'syncing' || (pendingUploadCount > 0 && failedUploadCount === 0) ? (
            <span className="spinner wtab-spin" />
          ) : (
            <Icon name="cloud" size={14} />
          )}
          <span className="hide-sm">
            {syncToken
              ? syncStatus === 'syncing'
                ? '同步中'
                : failedUploadCount > 0
                  ? `${failedUploadCount} 个PDF未传`
                  : pendingUploadCount > 0
                    ? `上传中(${pendingUploadCount})`
                    : `@${syncUser}`
              : '未登录·本地'}
          </span>
        </button>
        {tabs.length > 0 && (
          <div className="tabbar-menu-wrap" ref={menuRef}>
            <button
              className={`icon-btn tabbar-btn${menuOpen ? ' active' : ''}`}
              title={`已打开 ${tabs.length} 篇文献`}
              onClick={() => setMenuOpen((v) => !v)}
            >
              <span className="tab-count">{tabs.length}</span>
              <Icon name="down" size={13} />
            </button>
            {menuOpen && (
              <div className="tab-popover">
                <div className="tab-popover-head">已打开的文献 ({tabs.length})</div>
                <div className="tab-popover-list">
                  {tabs.map((t) => {
                    const d = docMap.get(t.docId);
                    const title = d?.title || t.title;
                    const isActive = active.kind === 'doc' && active.docId === t.docId;
                    const jobStatus = fullTextJobs[t.docId];
                    return (
                      <div
                        key={t.docId}
                        className={`tab-popover-item${isActive ? ' active' : ''}`}
                        onClick={() => {
                          activateDoc(t.docId);
                          setMenuOpen(false);
                        }}
                      >
                        {jobStatus === 'running' ? (
                          <span className="spinner wtab-spin" title="正在后台翻译" />
                        ) : jobStatus === 'paused' ? (
                          <Icon name="pause" size={12} />
                        ) : (
                          <Icon name="filePdf" size={13} />
                        )}
                        <span className="tab-popover-title">{title}</span>
                        <button
                          className="wtab-close"
                          title="关闭"
                          onClick={(e) => {
                            e.stopPropagation();
                            closeTab(t.docId);
                          }}
                        >
                          <Icon name="close" size={12} />
                        </button>
                      </div>
                    );
                  })}
                </div>
                <div className="tab-popover-foot">
                  {activeDocId && tabs.length > 1 && (
                    <button
                      onClick={() => {
                        closeOthers(activeDocId);
                        setMenuOpen(false);
                      }}
                    >
                      关闭其他标签页
                    </button>
                  )}
                  <button
                    className="danger"
                    onClick={() => {
                      closeAll();
                      setMenuOpen(false);
                    }}
                  >
                    关闭全部文献标签
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
        <button
          className="icon-btn tabbar-btn"
          title={isDark ? '切换为浅色模式（当前：深色）' : '切换为深色模式（当前：浅色）'}
          aria-label={isDark ? '切换为浅色模式' : '切换为深色模式'}
          onClick={() => setSettings({ theme: toggleAppTheme(theme, sysDark), pdfTheme: 'auto' })}
        >
          <Icon name={isDark ? 'moon' : 'sun'} size={15} />
        </button>
        <button className="icon-btn tabbar-btn" title="设置" onClick={() => openSettings('providers')}>
          <Icon name="settings" size={15} />
        </button>
      </div>
    </header>
  );
}
