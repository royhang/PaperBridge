import { useEffect, useMemo, useRef, useState } from 'react';
import { isTranslatable } from '../../pdf/paragraphs';
import type { Paragraph } from '../../pdf/types';
import { summarizeDiagnostics, type DiagnosticIssue, type IssueKind } from '../../pdfout/diagnostics';
import { exportBilingual } from '../../services/export';
import {
  editDiagIssue,
  getRawParagraphTranslation,
  hydratePageFromCache,
  locateDiagIssue,
  pauseFullText,
  resumeFullText,
  retranslateAllRetryableIssues,
  retranslatePage,
  retryDiagIssue,
  retryParagraph,
  runFullText,
  setManualParagraphTranslation,
  stopFullText,
  unlockParagraphTranslation,
} from '../../services/fulltext';
import { useReader } from '../../store/reader';
import { Icon } from '../Icon';
import { LangBar } from './TranslatePanel';

export function ParallelPanel() {
  const pdf = useReader((s) => s.pdf);
  const docId = useReader((s) => s.docId);
  const title = useReader((s) => s.title);
  const currentPage = useReader((s) => s.currentPage);
  const running = useReader((s) => s.fullTextRunning);
  const paused = useReader((s) => s.fullTextPaused);
  const paraStates = useReader((s) => s.paraStates);
  const pageDiags = useReader((s) => s.pageDiags);
  const [follow, setFollow] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [retransPageBusy, setRetransPageBusy] = useState(false);
  const [diagOpen, setDiagOpen] = useState(false);
  const [diagFilter, setDiagFilter] = useState<'all' | IssueKind>('all');
  const [diagBusy, setDiagBusy] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const n = pdf?.numPages ?? 0;

  const diagSummary = useMemo(() => summarizeDiagnostics(Object.values(pageDiags)), [pageDiags]);
  const issueByParaId = useMemo(() => {
    const m = new Map<string, DiagnosticIssue>();
    for (const iss of diagSummary.issues) m.set(iss.paraId, iss);
    return m;
  }, [diagSummary.issues]);

  const states = Object.values(paraStates);
  const done = states.filter((s) => s.status === 'done').length;
  const errors = states.filter((s) => s.status === 'error').length;
  const total = states.length;

  // follow the PDF: scroll the list to the current page section
  useEffect(() => {
    if (!follow) return;
    const el = listRef.current?.querySelector<HTMLElement>(`[data-page-section="${currentPage}"]`);
    const list = listRef.current;
    if (el && list) list.scrollTo({ top: el.offsetTop - list.offsetTop - 4 });
  }, [currentPage, follow]);

  if (!pdf || !docId) return null;

  return (
    <div className="panel-col">
      <LangBar />
      <div className="panel-head">
        {!running ? (
          <button className="btn sm primary" onClick={() => void runFullText()}>
            <Icon name="play" size={14} />
            {done && done < total ? '继续翻译' : '翻译全文'}
          </button>
        ) : (
          <>
            <button
              className={`btn sm${paused ? ' primary' : ''}`}
              onClick={() => (paused ? resumeFullText() : pauseFullText())}
            >
              <Icon name={paused ? 'play' : 'pause'} size={14} />
              {paused ? '继续' : '暂停'}
            </button>
            <button className="btn sm" onClick={() => stopFullText()} title="停止翻译任务">
              <Icon name="stop" size={14} />
              停止
            </button>
          </>
        )}
        <button className="btn sm" disabled={running} onClick={() => void runFullText({ from: currentPage, to: currentPage })}>
          仅本页
        </button>
        <button
          className="btn sm"
          disabled={running || retransPageBusy}
          title="使用当前模型与术语重新翻译当前页（跳过已锁定的手动译文）"
          onClick={async () => {
            setRetransPageBusy(true);
            try {
              await retranslatePage(currentPage);
            } finally {
              setRetransPageBusy(false);
            }
          }}
        >
          {retransPageBusy ? '重译中…' : '重译本页'}
        </button>
        {total > 0 && (
          <>
            <div className="progress" title={`${done}/${total}`}>
              <div style={{ width: `${(done / Math.max(1, total)) * 100}%` }} />
            </div>
            <span className="hint">
              {done}/{total}
              {errors ? ` · ${errors} 失败` : ''}
            </span>
          </>
        )}
        <div className="spacer" />
        <label className="row hint" style={{ cursor: 'pointer' }} title="随 PDF 滚动">
          <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} /> 跟随
        </label>
        <select
          className="select"
          style={{ width: 'auto', minHeight: 26, padding: '0 4px', fontSize: 12 }}
          value=""
          disabled={exporting}
          onChange={async (e) => {
            const mode = e.target.value as 'bilingual' | 'translation';
            if (!mode) return;
            setExporting(true);
            try {
              const missing = await exportBilingual(pdf, docId, title, mode);
              if (missing) alert(`已导出。还有 ${missing} 段尚未翻译，导出中保留了原文。`);
            } finally {
              setExporting(false);
            }
          }}
          title="导出 Markdown"
        >
          <option value="">{exporting ? '导出中…' : '导出'}</option>
          <option value="bilingual">双语对照 .md</option>
          <option value="translation">仅译文 .md</option>
        </select>
      </div>
      <div className="panel" ref={listRef}>
        {diagSummary.pagesAnalyzed > 0 && (
          <QualityCenter
            summary={diagSummary}
            open={diagOpen}
            onToggle={() => setDiagOpen((v) => !v)}
            filter={diagFilter}
            onFilter={setDiagFilter}
            busy={diagBusy}
            onRetryAll={async () => {
              setDiagBusy(true);
              try {
                await retranslateAllRetryableIssues();
              } finally {
                setDiagBusy(false);
              }
            }}
          />
        )}
        {Array.from({ length: n }, (_, i) => (
          <PageSection key={i} pageIndex={i} root={listRef} issueByParaId={issueByParaId} />
        ))}
      </div>
    </div>
  );
}

function PageSection({
  pageIndex,
  root,
  issueByParaId,
}: {
  pageIndex: number;
  root: React.RefObject<HTMLDivElement | null>;
  issueByParaId: Map<string, DiagnosticIssue>;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [loaded, setLoaded] = useState<{ v: number; paras: Paragraph[]; error?: string } | null>(null);
  const [visible, setVisible] = useState(false);
  const transVersion = useReader((s) => s.transVersion);
  const paras = loaded?.paras ?? null;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver(([e]) => e.isIntersecting && setVisible(true), {
      root: root.current,
      rootMargin: '600px 0px',
    });
    io.observe(el);
    return () => io.disconnect();
  }, [root]);

  useEffect(() => {
    if (!visible || loaded?.v === transVersion) return;
    let off = false;
    hydratePageFromCache(pageIndex).then(
      (p) => !off && setLoaded({ v: transVersion, paras: p }),
      (e) => !off && setLoaded({ v: transVersion, paras: [], error: e instanceof Error ? e.message : String(e) }),
    );
    return () => {
      off = true;
    };
  }, [visible, loaded, pageIndex, transVersion]);

  return (
    <div ref={ref} data-page-section={pageIndex} style={{ minHeight: paras ? undefined : 120 }}>
      <div className="page-divider">第 {pageIndex + 1} 页</div>
      {paras === null && visible && <span className="spinner" />}
      {loaded?.error && <div className="error-box">本页文字解析失败：{loaded.error}</div>}
      {paras?.length === 0 && !loaded?.error && <div className="hint">（本页没有可翻译的文字，可能是扫描件或图片页）</div>}
      {paras?.filter(isTranslatable).map((p) => (
        <ParaItem key={p.id} p={p} issue={issueByParaId.get(p.id)} />
      ))}
    </div>
  );
}

function QualityCenter({
  summary,
  open,
  onToggle,
  filter,
  onFilter,
  busy,
  onRetryAll,
}: {
  summary: ReturnType<typeof summarizeDiagnostics>;
  open: boolean;
  onToggle: () => void;
  filter: 'all' | IssueKind;
  onFilter: (f: 'all' | IssueKind) => void;
  busy: boolean;
  onRetryAll: () => void;
}) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [savingId, setSavingId] = useState<string | null>(null);

  const shown = filter === 'all' ? summary.issues : summary.issues.filter((i) => i.status === filter);
  const parts: string[] = [];
  if (summary.byStatus.overflow > 0) parts.push(`溢出 ${summary.byStatus.overflow}`);
  if (summary.byStatus.placeholder > 0) parts.push(`公式 ${summary.byStatus.placeholder}`);
  if (summary.byStatus.numbers > 0) parts.push(`数字 ${summary.byStatus.numbers}`);
  if (summary.byStatus.short > 0) parts.push(`过短 ${summary.byStatus.short}`);
  const otherErr = summary.byStatus.empty + summary.byStatus.identical;
  if (otherErr > 0) parts.push(`其他 ${otherErr}`);

  return (
    <div className="diag-center">
      <div className="diag-bar" onClick={summary.issueCount > 0 ? onToggle : undefined} style={summary.issueCount > 0 ? { cursor: 'pointer' } : undefined}>
        <span style={{ fontWeight: 600 }}>译文质量</span>
        <span className="hint">
          已排入 {summary.drawn} 段 · 保留原文（公式/文献）{summary.intentionalKept} 段
          {summary.issueCount === 0 ? ' · ✓ 全部正常' : ` · ⚠ 待核查 ${summary.issueCount} 段${parts.length ? `（${parts.join(' / ')}）` : ''}`}
        </span>
        <div className="spacer" />
        {summary.issueCount > 0 && (
          <button
            className="btn sm"
            onClick={(e) => {
              e.stopPropagation();
              onToggle();
            }}
          >
            {open ? '收起' : '展开核查'}
          </button>
        )}
      </div>
      {open && summary.issueCount > 0 && (
        <div className="diag-body">
          <div className="row" style={{ flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
            <button className={`chip${filter === 'all' ? ' active' : ''}`} onClick={() => onFilter('all')}>
              全部 {summary.issueCount}
            </button>
            {(
              [
                ['overflow', '溢出'],
                ['placeholder', '公式异常'],
                ['numbers', '数字异常'],
                ['short', '过短'],
              ] as const
            )
              .filter(([k]) => summary.byStatus[k] > 0)
              .map(([k, lbl]) => (
                <button key={k} className={`chip${filter === k ? ' active' : ''}`} onClick={() => onFilter(k)}>
                  {lbl} {summary.byStatus[k]}
                </button>
              ))}
            <div className="spacer" />
            {summary.retryableCount > 0 && (
              <button className="btn sm primary" disabled={busy} onClick={onRetryAll}>
                {busy ? '重译中…' : `一键重译可修复项 (${summary.retryableCount})`}
              </button>
            )}
          </div>
          <div className="diag-list">
            {shown.map((iss) => {
              const key = `${iss.pageIndex}:${iss.blockId}`;
              const isEditing = editingId === key;
              return (
                <div key={key} className="diag-card">
                  <div className="row" style={{ gap: 6, marginBottom: 4 }}>
                    <span style={{ fontWeight: 600, fontSize: 12 }}>p.{iss.pageIndex + 1}</span>
                    <span className="badge diag-badge" title={iss.reason}>
                      {iss.label}
                    </span>
                    <div className="spacer" />
                    <button className="btn ghost sm" onClick={() => void locateDiagIssue(iss.pageIndex, iss.paraId)}>
                      定位
                    </button>
                    <button className="btn ghost sm" onClick={() => void retryDiagIssue(iss.pageIndex, iss.paraId)}>
                      重译
                    </button>
                    <button
                      className="btn ghost sm"
                      onClick={async () => {
                        const raw = await getRawParagraphTranslation(iss.pageIndex, iss.paraId);
                        setEditDraft(raw ?? iss.translation ?? '');
                        setEditingId(isEditing ? null : key);
                      }}
                    >
                      {isEditing ? '收起' : '手改/精简'}
                    </button>
                  </div>
                  <div className="hint" style={{ marginBottom: 3, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    原文：{iss.source}
                  </div>
                  {!isEditing && iss.translation && (
                    <div style={{ fontSize: 12, lineHeight: 1.5, whiteSpace: 'pre-wrap' }}>
                      未排入译文：{iss.translation}
                    </div>
                  )}
                  {isEditing && (
                    <div style={{ marginTop: 6 }}>
                      <textarea
                        className="textarea"
                        rows={3}
                        value={editDraft}
                        onChange={(e) => setEditDraft(e.target.value)}
                        placeholder="精简译文以适应原框体大小（保留 {v0} 占位符）…"
                      />
                      <div className="row" style={{ marginTop: 6, gap: 6 }}>
                        <button
                          className="btn sm primary"
                          disabled={savingId === key || !editDraft.trim()}
                          onClick={async () => {
                            setSavingId(key);
                            try {
                              await editDiagIssue(iss.pageIndex, iss.paraId, editDraft);
                              setEditingId(null);
                            } finally {
                              setSavingId(null);
                            }
                          }}
                        >
                          {savingId === key ? '排版中…' : '保存并锁定'}
                        </button>
                        <button className="btn sm ghost" onClick={() => setEditingId(null)}>
                          取消
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

function ParaItem({ p, issue }: { p: Paragraph; issue?: DiagnosticIssue }) {
  const st = useReader((s) => s.paraStates[p.id]);
  const focused = useReader((s) => s.focusParagraph?.id === p.id);
  const setFocus = useReader((s) => s.setFocusParagraph);
  const scrollTo = useReader((s) => s.scrollTo);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);

  const openEditor = async () => {
    const raw = await getRawParagraphTranslation(p.pageIndex, p.id);
    setDraft(raw || st?.translation || '');
    setEditing(true);
  };

  return (
    <div
      className={`para-item${focused ? ' focus' : ''}${p.kind === 'heading' ? ' heading' : ''}`}
      onMouseEnter={() => setFocus({ id: p.id, pageIndex: p.pageIndex })}
      onMouseLeave={() => setFocus(null)}
      onClick={() => scrollTo(p.pageIndex, p.bbox.y)}
    >
      <div className="src">{p.text}</div>
      {st?.status === 'done' && !editing && <div className="dst">{st.translation}</div>}
      {st?.status === 'done' && !editing && (
        <div
          className="row"
          style={{ marginTop: 4, gap: 6, flexWrap: 'wrap', fontSize: 11.5 }}
          onClick={(e) => e.stopPropagation()}
        >
          {issue && (
            <span className="badge diag-badge" title={issue.reason}>
              {issue.label}
            </span>
          )}
          {st.manual && (
            <span className="badge" style={{ color: 'var(--accent)' }} title="手动编辑并锁定，批量重译时不会被覆盖">
              已锁定
            </span>
          )}
          {!st.manual && st.staleReason === 'glossary' && (
            <span className="badge" style={{ color: 'var(--warning, #d97706)' }} title="术语表在翻译后发生过修改">
              术语过期
            </span>
          )}
          {!st.manual && st.staleReason === 'model' && (
            <span className="badge" title="由其他翻译模型或服务生成">
              旧模型
            </span>
          )}
          <div className="spacer" />
          <button className="btn ghost sm" onClick={() => void openEditor()} title="手动修改并锁定此段译文">
            编辑
          </button>
          {st.manual ? (
            <button className="btn ghost sm" onClick={() => void unlockParagraphTranslation(p)} title="解锁并恢复自动缓存">
              解锁
            </button>
          ) : (
            <button className="btn ghost sm" onClick={() => void retryParagraph(p, { bypassCache: true })} title="使用当前配置重新翻译此段">
              重译
            </button>
          )}
        </div>
      )}
      {editing && (
        <div style={{ marginTop: 6 }} onClick={(e) => e.stopPropagation()}>
          <textarea
            className="textarea"
            rows={3}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="输入修改后的译文（保留 {v0} 等公式占位符）…"
          />
          <div className="row" style={{ marginTop: 6, gap: 6 }}>
            <button
              className="btn sm primary"
              disabled={saving || !draft.trim()}
              onClick={async () => {
                setSaving(true);
                try {
                  await setManualParagraphTranslation(p, draft);
                  setEditing(false);
                } finally {
                  setSaving(false);
                }
              }}
            >
              {saving ? '保存中…' : '保存并锁定'}
            </button>
            <button className="btn sm ghost" onClick={() => setEditing(false)}>
              取消
            </button>
          </div>
        </div>
      )}
      {(st?.status === 'running' || st?.status === 'pending') && (
        <div className="status">
          {st.status === 'running' ? <span className="spinner" /> : null}
          {st.status === 'running' ? '翻译中…' : '排队中'}
        </div>
      )}
      {st?.status === 'error' && (
        <div className="status" style={{ color: 'var(--danger)' }}>
          {st.error}
          <button
            className="btn sm"
            onClick={(e) => {
              e.stopPropagation();
              void retryParagraph(p, { bypassCache: true });
            }}
          >
            重试
          </button>
        </div>
      )}
    </div>
  );
}
