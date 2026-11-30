import { describe, expect, it } from 'vitest';
import { computeCanvasDpr, maxWarmPdfs, viewerRootMargin } from '../perf';

describe('perf helpers', () => {
  it('computes desktop canvas DPR up to 3x and caps extreme areas at 16M pixels', () => {
    expect(computeCanvasDpr(800, 1000, 3, false)).toBe(3);
    expect(computeCanvasDpr(800, 1000, 2, false)).toBe(2);
    // 2000 * 2500 = 5M CSS px -> 3x would be 45M px; capped to sqrt(16M/5M) ~= 1.788
    const dpr = computeCanvasDpr(2000, 2500, 3, false);
    expect(dpr).toBeCloseTo(Math.sqrt(16_000_000 / 5_000_000), 4);
  });

  it('caps touch tablet / iPadOS canvas DPR at 2x and 4.5M pixels without dropping below 1', () => {
    expect(computeCanvasDpr(600, 800, 3, true)).toBe(2);
    expect(computeCanvasDpr(600, 800, 1, true)).toBe(1);
    // 1500 * 2000 = 3M CSS px -> 2x would be 12M px; capped to sqrt(4.5M/3M) ~= 1.2247
    const zoomedDpr = computeCanvasDpr(1500, 2000, 2, true);
    expect(zoomedDpr).toBeCloseTo(Math.sqrt(4_500_000 / 3_000_000), 4);
    expect(computeCanvasDpr(3000, 3000, 2, true)).toBe(1);
  });

  it('uses tighter rootMargin and warm PDF cache cap on touch tablets only', () => {
    expect(viewerRootMargin(true)).toBe('650px 0px');
    expect(viewerRootMargin(false)).toBe('1200px 0px');
    expect(maxWarmPdfs(true)).toBe(2);
    expect(maxWarmPdfs(false)).toBe(6);
  });
});
