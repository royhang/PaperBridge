import { useLiveQuery } from 'dexie-react-hooks';
import { useMemo, useState } from 'react';
import { db } from '../db/db';
import { useEscape } from '../lib/useEscape';
import { summarizeDiagnostics } from '../pdfout/diagnostics';
import type { PdfMode } from '../pdfout/translatePdf';
import { download, exportDocPdf } from '../services/export';
import { locateDiagIssue } from '../services/fulltext';
import { describeError } from '../services/translate';
import { usePdfExport } from '../store/pdfExport';
import { useReader } from '../store/reader';
import { Icon } from './Icon';

type Range = 'all' | 'current' | 'custom';

const safeName = (s: string) => s.replace(/[\\/:*?"<>|\n\r]+/g, ' ').trim().slice(0, 80) || 'paper';

export function PdfExportDialog({ docId, onClose }: { docId: string; onClose: () => void }) {
  const readerDocId = useReader((s) => s.docId);
  const readerTitle = useReader((s) => s.title);
  const readerPdf = useReader((s) => s.pdf);
  const readerCurrent = useReader((s) => s.currentPage);
  const doc = useLiveQuery(() => db.docs.get(docId), [docId]);
  const noteCount = useLiveQuery(() => db.notes.where('docId').equals(docId).count(), [docId]) ?? 0;
  const inkCount = useLiveQuery(() => db.inks.where('docId').equals(docId).count(), [docId]) ?? 0;
  const commentCount = useLiveQuery(
    async () => (await db.notes.where('docId').equals(docId).toArray()).filter((n) => n.comment?.trim()).length,
    [docId],
  ) ?? 0;

  const isReaderDoc = readerDocId === docId;
  const title = (isReaderDoc ? readerTitle : doc?.title) || doc?.title || '未命名文献';
  const numPages = Math.max(1, (isReaderDoc ? readerPdf?.numPages : undefined) ?? doc?.pageCount ?? 1);
  const current = Math.min(numPages - 1, Math.max(0, isReaderDoc ? readerCurrent : (doc?.lastPage ?? 0)));

  const job = usePdfExport((s) => s.jobs[docId]);
  const running = job?.status === 'running';

  const [mode, setMode] = useState<PdfMode>(job?.mode ?? 'mono');
  const [range, setRange] = useState<Range>('all');
  const [from, setFrom] = useState(job ? job.from + 1 : 1);
  const [customTo, setCustomTo] = useState<number | null>(job ? job.to + 1 : null);
  const [downloadingOrig, setDownloadingOrig] = useState(false);
  const [origMsg, setOrigMsg] = useState('');
  const [origError, setOrigError] = useState('');
  const [showDiag, setShowDiag] = useState(false);
  const [includeHighlights, setIncludeHighlights] = useState(true);
  const [includeInk, setIncludeInk] = useState(true);
  const [includeComments, setIncludeComments] = useState(false);

  const annOpts = { includeHighlights, includeInk, includeComments };

  const to = Math.min(numPages, Math.max(1, customTo ?? numPages));

  useEscape(onClose);

  const downloadOriginal = async () => {
    setDownloadingOrig(true);
    setOrigMsg('');
    setOrigError('');
    try {
      const record = doc ?? (await db.docs.get(docId));
      await exportDocPdf(
        record ?? { id: docId, title, fileName: `${safeName(title)}.pdf`, hasPdf: true, hash: '' },
        (m) => setOrigMsg(m),
        { annotations: annOpts },
      );
      setOrigMsg('已开始下载原文 PDF');
    } catch (e) {
      setOrigMsg('');
      setOrigError(describeError(e));
    } finally {
      setDownloadingOrig(false);
    }
  };

  const start = (autoDownload: boolean) => {
    setOrigError('');
    const [a, b] =
      range === 'all'
        ? [0, numPages - 1]
        : range === 'current'
          ? [current, current]
          : [Math.min(from, to) - 1, Math.max(from, to) - 1];
    void usePdfExport.getState().startExport({
      docId,
      title,
      mode,
      from: Math.max(0, a),
      to: Math.min(numPages - 1, b),
      autoDownload,
      annotations: annOpts,
    });
  };

  const error = origError || job?.error || '';
  const result = job?.status === 'done' ? job.result : undefined;
  const diagSummary = useMemo(
    () => (result?.diagnostics?.length ? summarizeDiagnostics(result.diagnostics) : null),
    [result],
  );

  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="pb-dialog" style={{ width: 'min(520px, 100%)' }} role="dialog" aria-label="下载 / 导出 PDF">
        <div className="dialog-head">
          下载 / 导出 PDF
          <div className="spacer" />
          <button className="icon-btn" onClick={onClose} title={running ? '关闭窗口（导出将在后台继续）' : '关闭'}>
            <Icon name="close" />
          </button>
        </div>
        <div className="settings-content">
          <div
            className="row"
            style={{
              justifyContent: 'space-between',
              padding: '10px 12px',
              borderRadius: 8,
              border: '1px solid var(--border)',
              background: 'var(--bg-subtle, rgba(128,128,128,0.06))',
              marginBottom: 14,
              gap: 12,
            }}
          >
            <div>
              <div style={{ fontWeight: 600, fontSize: 13 }}>下载原文 PDF</div>
              <div className="hint" style={{ marginTop: 2 }}>
                {origMsg || '直接将原始文献 PDF 保存到本地设备（无需等待）'}
              </div>
            </div>
            <button className="btn primary sm" disabled={downloadingOrig || running} onClick={() => void downloadOriginal()}>
              <Icon name="download" size={14} /> {downloadingOrig ? '准备中…' : '下载原文'}
            </button>
          </div>

          <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 6 }}>导出保版式译文 PDF</div>
          <p className="hint" style={{ marginTop: 0 }}>
            用译文替换原文，保留原有排版：图片、表格、公式和版式不变，正文段落换成译文（行内公式保留原字形）。与阅读器里的「全文翻译」共用译文缓存，已经翻过的页不再消耗 token。
          </p>
          <div className="field">
            <label>输出</label>
            <div className="row" style={{ flexWrap: 'wrap', gap: 16 }}>
              <label className="row" style={{ gap: 6 }}>
                <input type="radio" checked={mode === 'mono'} onChange={() => setMode('mono')} disabled={running} /> 仅译文
              </label>
              <label className="row" style={{ gap: 6 }}>
                <input type="radio" checked={mode === 'side'} onChange={() => setMode('side')} disabled={running} /> 左右对照（原文 | 译文 拼在同一页）
              </label>
              <label className="row" style={{ gap: 6 }}>
                <input type="radio" checked={mode === 'dual'} onChange={() => setMode('dual')} disabled={running} /> 双语交替（原文页、译文页交替）
              </label>
            </div>
          </div>
          <div className="field">
            <label>页面范围</label>
            <div className="row" style={{ flexWrap: 'wrap', gap: 16 }}>
              <label className="row" style={{ gap: 6 }}>
                <input type="radio" checked={range === 'all'} onChange={() => setRange('all')} disabled={running} /> 全部（{numPages} 页）
              </label>
              <label className="row" style={{ gap: 6 }}>
                <input type="radio" checked={range === 'current'} onChange={() => setRange('current')} disabled={running} /> 当前页（第 {current + 1} 页）
              </label>
              <label className="row" style={{ gap: 6 }}>
                <input type="radio" checked={range === 'custom'} onChange={() => setRange('custom')} disabled={running} />
                <input
                  className="input"
                  style={{ width: 64 }}
                  type="number"
                  min={1}
                  max={numPages}
                  value={from}
                  disabled={running}
                  onFocus={() => setRange('custom')}
                  onChange={(e) => setFrom(Math.max(1, Math.min(numPages, Number(e.target.value) || 1)))}
                  aria-label="起始页"
                />
                –
                <input
                  className="input"
                  style={{ width: 64 }}
                  type="number"
                  min={1}
                  max={numPages}
                  value={to}
                  disabled={running}
                  onFocus={() => setRange('custom')}
                  onChange={(e) => setCustomTo(Math.max(1, Math.min(numPages, Number(e.target.value) || 1)))}
                  aria-label="结束页"
                />
              </label>
            </div>
            {mode === 'mono' && range !== 'all' && <div className="hint">范围外的页面保留原文。</div>}
          </div>

          <div className="field">
            <label>批注内容（同步作用于「下载原文」与「译文 PDF」）</label>
            <div className="row" style={{ flexWrap: 'wrap', gap: 14 }}>
              <label className="row" style={{ gap: 6 }}>
                <input type="checkbox" checked={includeHighlights} onChange={(e) => setIncludeHighlights(e.target.checked)} disabled={running} />
                包含高亮标记{noteCount > 0 ? ` (${noteCount})` : ''}
              </label>
              <label className="row" style={{ gap: 6 }}>
                <input type="checkbox" checked={includeInk} onChange={(e) => setIncludeInk(e.target.checked)} disabled={running} />
                包含手写笔迹{inkCount > 0 ? ` (${inkCount})` : ''}
              </label>
              <label className="row" style={{ gap: 6 }}>
                <input type="checkbox" checked={includeComments} onChange={(e) => setIncludeComments(e.target.checked)} disabled={running} />
                包含文字评论{commentCount > 0 ? ` (${commentCount})` : ''}
              </label>
            </div>
            {(noteCount > 0 || inkCount > 0) && (
              <div className="hint">原文批注烧录至原文页，译文批注烧录至译文页，跨软件打开与打印均清晰保留。</div>
            )}
          </div>

          <div className="row" style={{ marginTop: 4, flexWrap: 'wrap' }}>
            {running ? (
              <>
                <button
                  className="btn primary"
                  onClick={() => {
                    usePdfExport.getState().setAutoDownload(docId, true);
                    onClose();
                  }}
                >
                  <Icon name="download" size={14} /> {job.autoDownload ? '后台静默继续' : '转入后台并自动下载'}
                </button>
                <button className="btn" onClick={() => usePdfExport.getState().cancelExport(docId)}>
                  <Icon name="stop" size={14} /> 停止
                </button>
                <div className="progress" style={{ minWidth: 90 }}>
                  <div style={{ width: `${Math.round(job.frac * 100)}%` }} />
                </div>
                <span className="hint" style={{ whiteSpace: 'nowrap' }}>
                  {job.msg} ({Math.round(job.frac * 100)}%)
                </span>
              </>
            ) : (
              <>
                <button
                  className="btn primary"
                  onClick={() => {
                    start(true);
                    onClose();
                  }}
                  title="关闭弹窗并在后台导出，完成后自动下载到本地"
                >
                  <Icon name="download" size={14} /> 后台静默下载
                </button>
                <button className="btn" onClick={() => start(false)}>
                  <Icon name="translate" size={14} /> {result ? '重新生成并预览' : '生成并预览'}
                </button>
              </>
            )}
          </div>

          {running && (
            <div className="hint" style={{ marginTop: 8 }}>
              {job.autoDownload
                ? '关闭此窗口不会中断导出，完成后将自动静默下载。'
                : '关闭此窗口后导出仍会在后台继续；如需完成后自动下载，点击「转入后台并自动下载」。'}
            </div>
          )}

          {error && (
            <div className="error-box" style={{ marginTop: 12 }}>
              {error}
            </div>
          )}

          {result && job && (
            <div style={{ marginTop: 14 }}>
              <div className="hint" style={{ marginBottom: 8 }}>
                已生成：{result.stats.pages} 页、{result.stats.paragraphs} 段、{result.stats.formulas} 处行内公式，{(result.blob.size / 1048576).toFixed(1)} MB
                {result.stats.overflow > 0 && `；${result.stats.overflow} 段译文过长无法排入版面（已保留原文）`}
                {diagSummary && diagSummary.byStatus.placeholder > 0 && `；${diagSummary.byStatus.placeholder} 段公式占位符异常`}
                {diagSummary && diagSummary.byStatus.numbers > 0 && `；${diagSummary.byStatus.numbers} 段数字异常`}
                {diagSummary && diagSummary.byStatus.short > 0 && `；${diagSummary.byStatus.short} 段译文过短`}
                {result.stats.skippedPages.length > 0 && `；跳过旋转页 ${result.stats.skippedPages.map((p) => p + 1).join('、')}`}
              </div>
              {diagSummary && diagSummary.issueCount > 0 && (
                <div style={{ marginBottom: 10 }}>
                  <button className="btn sm" onClick={() => setShowDiag((v) => !v)}>
                    {showDiag ? '收起质量报告' : `查看质量报告（${diagSummary.issueCount} 处待核查）`}
                  </button>
                  {showDiag && (
                    <div
                      style={{
                        marginTop: 8,
                        maxHeight: 190,
                        overflowY: 'auto',
                        display: 'grid',
                        gap: 6,
                        padding: 8,
                        borderRadius: 8,
                        border: '1px solid var(--border)',
                        background: 'var(--bg-sunken)',
                      }}
                    >
                      {diagSummary.issues.map((iss) => (
                        <div key={`${iss.pageIndex}-${iss.blockId}`} style={{ fontSize: 12, borderBottom: '1px solid var(--border)', paddingBottom: 6 }}>
                          <div className="row" style={{ gap: 6, marginBottom: 3 }}>
                            <span style={{ fontWeight: 600 }}>p.{iss.pageIndex + 1}</span>
                            <span className="badge">{iss.label}</span>
                            <div className="spacer" />
                            {isReaderDoc && (
                              <button
                                className="btn ghost sm"
                                onClick={() => {
                                  void locateDiagIssue(iss.pageIndex, iss.paraId);
                                  onClose();
                                }}
                              >
                                在阅读器定位
                              </button>
                            )}
                          </div>
                          {iss.translation && (
                            <div className="hint" style={{ whiteSpace: 'pre-wrap', lineHeight: 1.45 }}>
                              未能排入的译文：{iss.translation}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
              {job.autoDownload && (
                <div className="hint" style={{ marginBottom: 8 }}>
                  已自动触发下载；若浏览器未自动保存，可点击下方按钮手动下载或预览。
                </div>
              )}
              <div className="row">
                <a className="btn" style={{ textDecoration: 'none' }} href={result.url} target="_blank" rel="noreferrer">
                  <Icon name="book" size={14} /> 预览
                </a>
                <button className="btn primary" onClick={() => download(job.fileName, result.blob, 'application/pdf')}>
                  <Icon name="download" size={14} /> 下载
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
