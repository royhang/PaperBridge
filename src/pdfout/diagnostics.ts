import type { BlockKind, Box } from './layout';
import type { BlockStatus, PageDiag } from './translatePdf';

export type IssueKind = 'overflow' | 'placeholder' | 'numbers' | 'short' | 'empty' | 'identical';

const ISSUE_SET = new Set<BlockStatus>(['overflow', 'placeholder', 'numbers', 'short', 'empty', 'identical']);

export const RETRYABLE_ISSUE_SET = new Set<IssueKind>(['placeholder', 'numbers', 'short', 'empty', 'identical']);

export const ISSUE_LABELS: Record<IssueKind, string> = {
  overflow: '排版溢出（保留原文）',
  placeholder: '公式占位符异常',
  numbers: '数字丢失',
  short: '译文过短',
  empty: '译文为空',
  identical: '与原文相同',
};

export interface DiagnosticIssue {
  pageIndex: number;
  blockId: string;
  paraId: string;
  order: number;
  kind: BlockKind;
  status: IssueKind;
  label: string;
  reason?: string;
  source: string;
  translation?: string;
  box: Box;
}

export interface DiagnosticSummary {
  pagesAnalyzed: number;
  drawn: number;
  intentionalKept: number;
  issueCount: number;
  retryableCount: number;
  byStatus: Record<IssueKind, number>;
  issues: DiagnosticIssue[];
}

export function summarizeDiagnostics(diags: Iterable<PageDiag>): DiagnosticSummary {
  const byStatus: Record<IssueKind, number> = {
    overflow: 0,
    placeholder: 0,
    numbers: 0,
    short: 0,
    empty: 0,
    identical: 0,
  };
  let pagesAnalyzed = 0;
  let drawn = 0;
  let intentionalKept = 0;
  const issues: DiagnosticIssue[] = [];

  for (const page of diags) {
    pagesAnalyzed++;
    for (const block of page.blocks) {
      if (block.status === 'drawn') {
        drawn++;
        continue;
      }
      if (block.status === 'kept') {
        intentionalKept++;
        continue;
      }
      if (ISSUE_SET.has(block.status)) {
        const status = block.status as IssueKind;
        byStatus[status]++;
        issues.push({
          pageIndex: page.pageIndex,
          blockId: block.id,
          paraId: `${page.pageIndex}-${block.order}`,
          order: block.order,
          kind: block.kind,
          status,
          label: ISSUE_LABELS[status],
          reason: block.reason,
          source: block.source,
          translation: block.translation,
          box: block.box,
        });
      }
    }
  }

  issues.sort((a, b) => a.pageIndex - b.pageIndex || a.order - b.order);
  const retryableCount =
    byStatus.placeholder + byStatus.numbers + byStatus.short + byStatus.empty + byStatus.identical;

  return {
    pagesAnalyzed,
    drawn,
    intentionalKept,
    issueCount: issues.length,
    retryableCount,
    byStatus,
    issues,
  };
}
