import { useEffect, useMemo, useState } from 'react';
import { findActiveOutlineId, loadPdfOutline, type OutlineNode } from '../lib/pdfOutline';
import type { PDFDocumentProxy } from '../pdf/loader';
import { useReader } from '../store/reader';
import { Icon } from './Icon';

const outlineCache = new WeakMap<PDFDocumentProxy, OutlineNode[]>();

export function OutlineSidebar() {
  const outlineOpen = useReader((s) => s.outlineOpen);
  const setOutlineOpen = useReader((s) => s.setOutlineOpen);
  const pdf = useReader((s) => s.pdf);
  const currentPage = useReader((s) => s.currentPage);
  const scrollTo = useReader((s) => s.scrollTo);

  const [loaded, setLoaded] = useState<{ pdf: PDFDocumentProxy; nodes: OutlineNode[] } | null>(null);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});

  const cachedNodes = pdf ? outlineCache.get(pdf) : undefined;
  const nodes = cachedNodes ?? (pdf && loaded?.pdf === pdf ? loaded.nodes : null);

  useEffect(() => {
    if (!outlineOpen || !pdf || outlineCache.has(pdf)) return;
    let cancelled = false;
    void loadPdfOutline(pdf).then((tree) => {
      outlineCache.set(pdf, tree);
      if (!cancelled) {
        setLoaded({ pdf, nodes: tree });
        setCollapsed({});
      }
    });
    return () => {
      cancelled = true;
    };
  }, [outlineOpen, pdf]);

  const activeId = useMemo(() => (nodes?.length ? findActiveOutlineId(nodes, currentPage) : null), [nodes, currentPage]);

  if (!outlineOpen || !pdf) return null;

  const isExpanded = (id: string, depth: number) => {
    if (id in collapsed) return !collapsed[id];
    return depth < 2;
  };

  const toggleNode = (id: string, depth: number) => {
    setCollapsed((prev) => ({ ...prev, [id]: isExpanded(id, depth) }));
  };

  const renderTree = (list: OutlineNode[], depth: number) =>
    list.map((node) => {
      const hasChildren = node.items.length > 0;
      const expanded = isExpanded(node.id, depth);
      const isActive = activeId === node.id;
      return (
        <div key={node.id}>
          <div
            className={`outline-item${isActive ? ' active' : ''}`}
            style={{ paddingLeft: 10 + depth * 14 }}
            onClick={() => {
              if (node.pageIndex !== null) scrollTo(node.pageIndex);
              if (hasChildren && !expanded) toggleNode(node.id, depth);
            }}
            title={node.title}
          >
            {hasChildren ? (
              <button
                className="outline-caret"
                aria-label={expanded ? '折叠子目录' : '展开子目录'}
                onClick={(e) => {
                  e.stopPropagation();
                  toggleNode(node.id, depth);
                }}
              >
                <Icon name={expanded ? 'down' : 'next'} size={12} />
              </button>
            ) : (
              <span className="outline-caret-spacer" />
            )}
            <span className="outline-title">{node.title}</span>
            {node.pageIndex !== null && <span className="outline-page">{node.pageIndex + 1}</span>}
          </div>
          {hasChildren && expanded && renderTree(node.items, depth + 1)}
        </div>
      );
    });

  return (
    <aside className="outline-sidebar" aria-label="PDF 目录大纲">
      <div className="outline-head">
        <span>目录大纲</span>
        <div className="spacer" />
        <button className="icon-btn sm-ico" title="关闭目录" onClick={() => setOutlineOpen(false)}>
          <Icon name="close" size={14} />
        </button>
      </div>
      <div className="outline-body">
        {nodes === null ? (
          <div className="empty" style={{ padding: '24px 12px' }}>
            <span className="spinner" />
          </div>
        ) : nodes.length === 0 ? (
          <div className="empty" style={{ padding: '24px 12px', fontSize: 12.5 }}>
            这份 PDF 未内嵌书签目录。<br />
            可使用右上角 <kbd className="kbd">Ctrl/Cmd + F</kbd> 搜索全文关键词。
          </div>
        ) : (
          renderTree(nodes, 0)
        )}
      </div>
    </aside>
  );
}
