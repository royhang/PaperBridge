export const FIT_VIEWER_PAD_X = 36;
export const FIT_DUAL_GAP = 14;
export const MIN_READER_SCALE = 0.5;
export const MAX_READER_SCALE = 4;

export function clampReaderScale(scale: number): number {
  return Math.min(MAX_READER_SCALE, Math.max(MIN_READER_SCALE, Math.round(scale * 100) / 100));
}

export function computeFitWidthScale(opts: {
  viewerWidth: number;
  pageWidth: number;
  cols: 1 | 2;
  maxScale?: number;
}): number | null {
  const { viewerWidth, pageWidth, cols, maxScale } = opts;
  if (!(viewerWidth > 100) || !(pageWidth > 0)) return null;
  const avail = viewerWidth - FIT_VIEWER_PAD_X - (cols - 1) * FIT_DUAL_GAP;
  if (avail <= 100) return null;
  let raw = avail / (cols * pageWidth);
  if (maxScale !== undefined && Number.isFinite(maxScale)) {
    raw = Math.min(raw, maxScale);
  }
  return clampReaderScale(raw);
}
