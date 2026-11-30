export function isTouchTabletOrMobile(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  if (window.matchMedia?.('(pointer: coarse)').matches) return true;
  if (/iPad|iPhone|iPod|Android/i.test(navigator.userAgent)) return true;
  // iPadOS desktop-class Safari reports MacIntel with multi-touch points
  return navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;
}

/**
 * Cap per-page canvas backing resolution to balance sharpness and GPU/WebKit memory.
 * Desktop keeps up to 3x DPR (max 16M px); touch tablets (iPadOS) cap at 2x DPR (max 4.5M px)
 * so dual-column pages do not exceed Safari's canvas memory limit.
 */
export function computeCanvasDpr(
  cssWidth: number,
  cssHeight: number,
  rawDpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1,
  touch = isTouchTabletOrMobile(),
): number {
  const maxDpr = touch ? 2 : 3;
  const maxPixels = touch ? 4_500_000 : 16_000_000;
  let dpr = Math.min(Math.max(rawDpr || 1, 1), maxDpr);
  const area = Math.max(1, cssWidth * cssHeight);
  if (area * dpr * dpr > maxPixels) {
    dpr = Math.max(1, Math.sqrt(maxPixels / area));
  }
  return dpr;
}

export function viewerRootMargin(touch = isTouchTabletOrMobile()): string {
  return touch ? '650px 0px' : '1200px 0px';
}

export function maxWarmPdfs(touch = isTouchTabletOrMobile()): number {
  return touch ? 2 : 6;
}
