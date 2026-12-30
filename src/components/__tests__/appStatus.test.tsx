import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PdfExportJob } from '../../store/pdfExport';
import type { BlobUploadItem } from '../../store/sync';

const mockSyncStore = vi.hoisted(() => ({
  username: 'alice',
  token: 'tok',
  status: 'ok' as 'idle' | 'syncing' | 'ok' | 'error',
  progress: '',
  blobProgress: '',
  pendingUploads: {} as Record<string, BlobUploadItem>,
  lastError: '',
  lastSyncAt: 0,
}));

const mockPwa = vi.hoisted(() => ({
  webUpdateReady: false,
  applyWebUpdate: vi.fn(),
}));

const mockPdfExport = vi.hoisted(() => ({
  jobs: {} as Record<string, PdfExportJob>,
  openDialog: vi.fn(),
  hideBanner: vi.fn(),
}));

vi.mock('../../store/sync', () => ({
  useSync: () => mockSyncStore,
}));

vi.mock('../../services/sync', () => ({
  syncNow: vi.fn(),
}));

vi.mock('../../lib/nav', () => ({
  openSettings: vi.fn(),
}));

vi.mock('../../lib/desktop', () => ({
  desktop: () => null,
}));

vi.mock('../../lib/pwa', () => ({
  usePwaInstall: (selector: (s: typeof mockPwa) => unknown) => selector(mockPwa),
}));

vi.mock('../../store/pdfExport', () => ({
  usePdfExport: Object.assign(
    (selector: (s: typeof mockPdfExport) => unknown) => selector(mockPdfExport),
    { getState: () => mockPdfExport },
  ),
}));

import { AppStatus } from '../shell/AppStatus';
import { nextQuietSyncLatch } from '../shell/useSyncState';

function makeUpload(hash: string, status: BlobUploadItem['status']): BlobUploadItem {
  return {
    hash,
    docId: `doc-${hash}`,
    title: `Paper ${hash}`,
    size: 1024,
    status,
    attempts: status === 'failed' ? 1 : 0,
    addedAt: 1,
  };
}

describe('AppStatus compact sync button & layout stability', () => {
  afterEach(() => {
    mockSyncStore.username = 'alice';
    mockSyncStore.token = 'tok';
    mockSyncStore.status = 'ok';
    mockSyncStore.progress = '';
    mockSyncStore.blobProgress = '';
    mockSyncStore.pendingUploads = {};
    mockSyncStore.lastError = '';
    mockSyncStore.lastSyncAt = 0;
    mockPwa.webUpdateReady = false;
    mockPdfExport.jobs = {};
  });

  it('always renders compact icon-only sync button with no .status-t across all states', () => {
    const cases: Array<{
      name: string;
      setup: () => void;
      tone: string;
      label: string;
      tipPart: string;
      expectSpin: boolean;
    }> = [
      {
        name: 'off',
        setup: () => {
          mockSyncStore.token = '';
        },
        tone: 'off',
        label: '数据仅保存在本机',
        tipPart: '数据仅保存在本机',
        expectSpin: false,
      },
      {
        name: 'on',
        setup: () => {
          mockSyncStore.status = 'ok';
        },
        tone: 'on',
        label: '@alice 已全部同步',
        tipPart: '@alice 已全部同步',
        expectSpin: false,
      },
      {
        name: 'syncing',
        setup: () => {
          mockSyncStore.status = 'syncing';
        },
        tone: 'busy',
        label: '同步中',
        tipPart: '正在同步题录和笔记',
        expectSpin: true,
      },
      {
        name: 'uploading blobs',
        setup: () => {
          mockSyncStore.status = 'ok';
          mockSyncStore.pendingUploads = {
            a: makeUpload('a', 'uploading'),
            b: makeUpload('b', 'queued'),
          };
        },
        tone: 'busy',
        label: '上传 2 个 PDF',
        tipPart: '正在上传 2 个 PDF',
        expectSpin: true,
      },
      {
        name: 'sync error',
        setup: () => {
          mockSyncStore.status = 'error';
          mockSyncStore.lastError = '网络超时';
        },
        tone: 'err',
        label: '同步失败',
        tipPart: '同步失败：网络超时',
        expectSpin: false,
      },
      {
        name: 'upload failed',
        setup: () => {
          mockSyncStore.status = 'ok';
          mockSyncStore.pendingUploads = {
            a: makeUpload('a', 'failed'),
            b: makeUpload('b', 'failed'),
          };
        },
        tone: 'err',
        label: '2 个 PDF 上传失败',
        tipPart: '2 个 PDF 上传失败',
        expectSpin: false,
      },
    ];

    for (const c of cases) {
      mockSyncStore.token = 'tok';
      mockSyncStore.status = 'ok';
      mockSyncStore.progress = '';
      mockSyncStore.blobProgress = '';
      mockSyncStore.pendingUploads = {};
      mockSyncStore.lastError = '';
      c.setup();

      const html = renderToStaticMarkup(<AppStatus />);
      expect(html, c.name).toContain('class="tool status compact"');
      expect(html, c.name).toContain(`data-tone="${c.tone}"`);
      expect(html, c.name).not.toContain('status-t');
      expect(html, c.name).toContain(`aria-label="${c.label}`);
      expect(html, c.name).toContain(c.tipPart);
      if (c.expectSpin) expect(html, c.name).toContain('class="spin"');
      else expect(html, c.name).not.toContain('class="spin"');
    }
  });

  it('hides routine sync button in quiet mode and only surfaces errors', () => {
    mockSyncStore.status = 'ok';
    expect(renderToStaticMarkup(<AppStatus quiet />)).toBe('');

    mockSyncStore.status = 'syncing';
    expect(renderToStaticMarkup(<AppStatus quiet />)).toBe('');

    mockSyncStore.status = 'ok';
    mockSyncStore.pendingUploads = { a: makeUpload('a', 'uploading') };
    expect(renderToStaticMarkup(<AppStatus quiet />)).toBe('');

    mockSyncStore.status = 'error';
    mockSyncStore.lastError = '500';
    mockSyncStore.pendingUploads = {};
    const errHtml = renderToStaticMarkup(<AppStatus quiet />);
    expect(errHtml).toContain('class="tool status compact"');
    expect(errHtml).toContain('data-tone="err"');
    expect(errHtml).not.toContain('status-t');
  });

  it('uses tabular-nums (.status-t.num) on running export status pill', () => {
    mockPdfExport.jobs = {
      d1: {
        id: 'j1',
        docId: 'd1',
        title: 'Demo Paper',
        mode: 'dual',
        from: 1,
        to: 10,
        fileName: 'demo.pdf',
        autoDownload: false,
        status: 'running',
        msg: '渲染中',
        frac: 0.42,
        bannerVisible: true,
        startedAt: 100,
      },
    };
    const html = renderToStaticMarkup(<AppStatus />);
    expect(html).toContain('class="status-t num"');
    expect(html).toContain('导出 42%');
  });

  it('latches quiet-mode visibility across error -> busy -> error retries and clears on on/off', () => {
    // Routine sync stays hidden
    expect(nextQuietSyncLatch('on', false)).toBe(false);
    expect(nextQuietSyncLatch('busy', false)).toBe(false);
    expect(nextQuietSyncLatch('on', false)).toBe(false);

    // Error latches visibility across retries until recovery or logout
    expect(nextQuietSyncLatch('err', false)).toBe(true);
    expect(nextQuietSyncLatch('busy', true)).toBe(true);
    expect(nextQuietSyncLatch('err', true)).toBe(true);
    expect(nextQuietSyncLatch('busy', true)).toBe(true);
    expect(nextQuietSyncLatch('on', true)).toBe(false);

    // Logout also clears latch
    expect(nextQuietSyncLatch('off', true)).toBe(false);
  });

  it('locks .status.compact geometry, maps --top-err, and stabilizes .status-t.num width in shell.css', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/styles/shell.css'), 'utf8');
    expect(css).toContain('--err: var(--top-err);');
    expect(css).toContain('.status.compact {');
    expect(css).toContain('width: max(var(--h), calc(var(--icon) + var(--pad-tool) * 2));');
    expect(css).toContain('padding: 0;');
    expect(css).toContain('contain: layout style;');
    expect(css).toContain(".status.compact[data-tone='err']::after {");
    expect(css).toContain('.status-t.num {');
    expect(css).toContain('min-width: 9.5ch;');
  });
});
