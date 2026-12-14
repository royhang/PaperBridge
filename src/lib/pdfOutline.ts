import type { PDFDocumentProxy } from '../pdf/loader';

export interface OutlineNode {
  id: string;
  title: string;
  pageIndex: number | null;
  items: OutlineNode[];
}

type RawOutlineItem = Awaited<ReturnType<PDFDocumentProxy['getOutline']>>[number];

async function resolveDestPageIndex(pdf: PDFDocumentProxy, dest: RawOutlineItem['dest']): Promise<number | null> {
  if (!dest) return null;
  try {
    const resolved = typeof dest === 'string' ? await pdf.getDestination(dest) : dest;
    if (!Array.isArray(resolved) || resolved.length === 0) return null;
    const ref = resolved[0];
    if (typeof ref === 'number') {
      return ref >= 0 && ref < pdf.numPages ? ref : null;
    }
    if (ref && typeof ref === 'object') {
      const idx = await pdf.getPageIndex(ref as Parameters<PDFDocumentProxy['getPageIndex']>[0]);
      return idx >= 0 && idx < pdf.numPages ? idx : null;
    }
  } catch {
    return null;
  }
  return null;
}

async function convertItems(
  pdf: PDFDocumentProxy,
  items: RawOutlineItem[] | null | undefined,
  prefix: string,
  depth: number,
): Promise<OutlineNode[]> {
  if (!items?.length || depth > 12) return [];
  const out: OutlineNode[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const id = `${prefix}.${i}`;
    const [pageIndex, children] = await Promise.all([
      resolveDestPageIndex(pdf, item.dest),
      convertItems(pdf, item.items, id, depth + 1),
    ]);
    const title = String(item.title ?? '').trim() || '(未命名章节)';
    out.push({ id, title, pageIndex, items: children });
  }
  return out;
}

/** Load and resolve the PDF's native embedded bookmark outline tree. */
export async function loadPdfOutline(pdf: PDFDocumentProxy): Promise<OutlineNode[]> {
  try {
    const raw = await pdf.getOutline();
    if (!raw?.length) return [];
    return await convertItems(pdf, raw, 'o', 0);
  } catch {
    return [];
  }
}

/** Return the id of the deepest/latest outline node active at `currentPage` (0-based). */
export function findActiveOutlineId(nodes: OutlineNode[], currentPage: number): string | null {
  let activeId: string | null = null;
  const walk = (list: OutlineNode[]) => {
    for (const node of list) {
      if (node.pageIndex !== null && node.pageIndex <= currentPage) {
        activeId = node.id;
      }
      if (node.items.length) walk(node.items);
    }
  };
  walk(nodes);
  return activeId;
}
