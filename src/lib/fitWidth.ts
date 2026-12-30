export const PAGE_GAP = 14;
/** 自动缩放时，单页放到这么大为止：10pt 的正文约 16px，再大反而要来回扫 */
export const COMFORT_SCALE = 1.62;
export const MIN_READER_SCALE = 0.5;
export const MAX_READER_SCALE = 4;

export function clampReaderScale(scale: number): number {
  return Math.min(MAX_READER_SCALE, Math.max(MIN_READER_SCALE, Math.round(scale * 100) / 100));
}

export function computeFitWidthScale(opts: {
  /** 论文区域里能用的宽度，已经去掉四周的留白 */
  width: number;
  pageWidth: number;
  cols: 1 | 2;
  maxScale?: number;
}): number | null {
  const { width, pageWidth, cols, maxScale = MAX_READER_SCALE } = opts;
  const free = width - (cols - 1) * PAGE_GAP;
  if (!(free > 100) || !(pageWidth > 0)) return null;
  const raw = Math.min(free / (cols * pageWidth), maxScale);
  return clampReaderScale(Math.floor(raw * 100 + 1e-9) / 100);
}

/**
 * Compute a GPU-composited CSS transform that visually previews `targetScale` while
 * continuously resizing the viewer without re-rendering pdf.js canvases on every pixel.
 */
export function computeFitPreviewTransform(opts: {
  currentScale: number;
  targetScale: number;
  viewerWidth: number;
  pagesWidth: number;
  scrollLeft: number;
  originY: number;
}): { transform: string; transformOrigin: string } | null {
  const { currentScale, targetScale, viewerWidth, pagesWidth, scrollLeft, originY } = opts;
  if (!(currentScale > 0) || !(targetScale > 0)) return null;
  const ratio = targetScale / currentScale;
  const dx = scrollLeft + (viewerWidth - pagesWidth) / 2;
  return {
    transform: `translateX(${dx.toFixed(1)}px) scale(${ratio.toFixed(4)})`,
    transformOrigin: `50% ${originY.toFixed(1)}px`,
  };
}
