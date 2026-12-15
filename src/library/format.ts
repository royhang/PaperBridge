import type { ReadStatus } from '../db/db';
import type { Author, PaperMeta } from './types';

export const STATUS_LABEL: Record<ReadStatus, string> = { unread: '未读', reading: '在读', done: '已读' };

const isCJK = (s: string) => /\p{Script=Han}/u.test(s);

export function authorName(a: Author): string {
  if (isCJK(a.family + a.given)) return a.family + a.given;
  return [a.given, a.family].filter(Boolean).join(' ');
}

/** "Vaswani et al." / "Vaswani & Shazeer" / "张三 等" */
export function authorsShort(authors: Author[]): string {
  if (!authors.length) return '';
  const first = authors[0];
  const cjk = isCJK(first.family + first.given);
  const fam = (a: Author) => (cjk ? authorName(a) : a.family || a.given);
  if (authors.length === 1) return fam(first);
  if (authors.length === 2) return `${fam(first)}${cjk ? '、' : ' & '}${fam(authors[1])}`;
  return `${fam(first)} ${cjk ? '等' : 'et al.'}`;
}

/** Editable text form: one author per line or ';'-separated "Family, Given". */
export function authorsToText(authors: Author[]): string {
  return authors.map((a) => (a.given ? `${a.family}, ${a.given}` : a.family)).join('; ');
}

export function textToAuthors(text: string): Author[] {
  return text
    .split(/[;\n]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      if (s.includes(',')) {
        const [family, ...rest] = s.split(',');
        return { family: family.trim(), given: rest.join(',').trim() };
      }
      if (isCJK(s) && !s.includes(' ')) return { family: s.slice(0, 1), given: s.slice(1) };
      const parts = s.split(/\s+/);
      return { family: parts.pop() ?? '', given: parts.join(' ') };
    });
}

export function venueLine(m: PaperMeta): string {
  return [m.venue, m.year].filter(Boolean).join(' · ');
}

const pad2 = (n: number) => String(n).padStart(2, '0');

function isSameLocalDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/** Format a Unix ms timestamp as `YYYY-MM-DD HH:mm` in local time, or `''` when missing/invalid. */
export function formatFullDateTime(ts?: number): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** Compact local timestamp for library lists (`今天 HH:mm`, `昨天 HH:mm`, `MM-DD HH:mm`, or `YYYY-MM-DD`). */
export function formatShortTime(ts?: number, now = Date.now()): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return '—';
  const d = new Date(ts);
  const ref = new Date(now);
  if (Number.isNaN(d.getTime()) || Number.isNaN(ref.getTime())) return '—';
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  if (isSameLocalDay(d, ref)) return `今天 ${hm}`;
  const yesterday = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate() - 1);
  if (isSameLocalDay(d, yesterday)) return `昨天 ${hm}`;
  if (d.getFullYear() === ref.getFullYear()) return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hm}`;
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
