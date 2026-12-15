import { describe, expect, it } from 'vitest';
import { formatFullDateTime, formatShortTime } from '../format';

describe('library timestamp formatters', () => {
  it('formats full local date-time cleanly and rejects missing/invalid timestamps', () => {
    expect(formatFullDateTime(undefined)).toBe('');
    expect(formatFullDateTime(0)).toBe('');
    expect(formatFullDateTime(-100)).toBe('');
    expect(formatFullDateTime(Number.NaN)).toBe('');

    const ts = new Date(2026, 2, 5, 8, 7).getTime();
    expect(formatFullDateTime(ts)).toBe('2026-03-05 08:07');
  });

  it('formats compact relative/calendar time labels across day, month, and year boundaries', () => {
    expect(formatShortTime(undefined)).toBe('—');
    expect(formatShortTime(0)).toBe('—');

    const now = new Date(2026, 0, 1, 14, 5).getTime(); // Jan 1, 2026 14:05
    const todayEarly = new Date(2026, 0, 1, 9, 3).getTime();
    const yesterdayNight = new Date(2025, 11, 31, 23, 45).getTime(); // Crosses year boundary!
    const earlierSameYear = new Date(2026, 0, 1, 14, 5).getTime();
    const refSummer = new Date(2026, 7, 20, 12, 0).getTime(); // Aug 20, 2026
    const springSameYear = new Date(2026, 2, 9, 6, 30).getTime();
    const prevYear = new Date(2025, 4, 18, 16, 20).getTime();

    expect(formatShortTime(todayEarly, now)).toBe('今天 09:03');
    expect(formatShortTime(yesterdayNight, now)).toBe('昨天 23:45');
    expect(formatShortTime(earlierSameYear, refSummer)).toBe('01-01 14:05');
    expect(formatShortTime(springSameYear, refSummer)).toBe('03-09 06:30');
    expect(formatShortTime(prevYear, refSummer)).toBe('2025-05-18');
  });
});
