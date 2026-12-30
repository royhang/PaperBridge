import type { InkTarget, NRect } from '../db/db';
import type { PDFDocumentProxy } from '../pdf/loader';
import type { ChatImage, ChatMessage } from '../providers/types';

export const MAX_CHAT_IMAGE_DIM = 1600;
export const THUMB_MAX_DIM = 360;
export const THUMB_JPEG_QUALITY = 0.82;
export const MAX_THUMB_CACHE_ENTRIES = 120;
export const MAX_PENDING_IMAGES = 4;
export const MAX_HISTORY_IMAGES = 4;
export const MAX_PRIOR_HISTORY_MESSAGES = 4;
export const MIN_CROP_PX = 16;
export const MIN_ANNOTATION_PX = 8;
export const JPEG_QUALITY = 0.88;

export interface CropAnnotationBox {
  x: number;
  y: number;
  w: number;
  h: number;
  color: string;
}

export const CROP_BOX_COLORS = [
  { hex: '#ef4444', label: '红框' },
  { hex: '#2563eb', label: '蓝框' },
  { hex: '#16a34a', label: '绿框' },
  { hex: '#f59e0b', label: '黄框' },
] as const;

export const FIGURE_QUICK_PROMPTS = [
  {
    label: '解释架构',
    prompt: '请结合论文上下文详细解释这张架构/流程图：说明各个模块的作用、输入输出与数据流向，以及关键设计亮点。',
  },
  {
    label: '分析实验表',
    prompt: '请分析这张实验结果表格：总结评测指标、对比基线、本文方法的核心优势与消融结论，并指出值得注意的数据细节。',
  },
  {
    label: '解读曲线趋势',
    prompt: '请解读这张实验曲线/统计图：说明横纵坐标含义、各方法随变量变化的趋势、关键拐点或异常，以及得出的核心结论。',
  },
] as const;

const DATA_URL_RE = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/;
const VISION_UNSUPPORTED_RE =
  /image_url|vision|multimodal|does not support image|content must be a string|expected string|unknown variant[^]*image_url|image input|不支持图片|多模态/i;

/** Normalize two pointer points inside a container into clamped `[0, 1]` coordinates and pixel size. */
export function normalizeCropRect(
  startX: number,
  startY: number,
  endX: number,
  endY: number,
  containerW: number,
  containerH: number,
): { rect: NRect; pxW: number; pxH: number } {
  const safeW = Math.max(1, containerW);
  const safeH = Math.max(1, containerH);
  const x0 = Math.max(0, Math.min(safeW, Math.min(startX, endX)));
  const y0 = Math.max(0, Math.min(safeH, Math.min(startY, endY)));
  const x1 = Math.max(0, Math.min(safeW, Math.max(startX, endX)));
  const y1 = Math.max(0, Math.min(safeH, Math.max(startY, endY)));
  const pxW = x1 - x0;
  const pxH = y1 - y0;
  return {
    rect: {
      x: x0 / safeW,
      y: y0 / safeH,
      w: pxW / safeW,
      h: pxH / safeH,
    },
    pxW,
    pxH,
  };
}

/**
 * Normalize two pointer points in container coordinates into a `[0, 1]` box clamped inside `cropRect`,
 * along with its pixel size in container space.
 */
export function normalizeSubRectInCrop(
  startX: number,
  startY: number,
  endX: number,
  endY: number,
  containerW: number,
  containerH: number,
  cropRect: NRect,
): { rect: NRect; pxW: number; pxH: number } {
  const safeW = Math.max(1, containerW);
  const safeH = Math.max(1, containerH);
  const cropLeft = cropRect.x * safeW;
  const cropTop = cropRect.y * safeH;
  const cropPxW = Math.max(1, cropRect.w * safeW);
  const cropPxH = Math.max(1, cropRect.h * safeH);
  const clampX = (v: number) => Math.max(cropLeft, Math.min(cropLeft + cropPxW, v));
  const clampY = (v: number) => Math.max(cropTop, Math.min(cropTop + cropPxH, v));
  const cx0 = clampX(startX);
  const cx1 = clampX(endX);
  const cy0 = clampY(startY);
  const cy1 = clampY(endY);
  const x0 = Math.min(cx0, cx1);
  const x1 = Math.max(cx0, cx1);
  const y0 = Math.min(cy0, cy1);
  const y1 = Math.max(cy0, cy1);
  const pxW = x1 - x0;
  const pxH = y1 - y0;
  return {
    rect: {
      x: (x0 - cropLeft) / cropPxW,
      y: (y0 - cropTop) / cropPxH,
      w: pxW / cropPxW,
      h: pxH / cropPxH,
    },
    pxW,
    pxH,
  };
}

/** Draw crop-relative annotation rectangles onto a rendered crop canvas with proportional crisp borders. */
export function drawCropAnnotations(
  ctx: Pick<CanvasRenderingContext2D, 'save' | 'restore' | 'strokeRect' | 'strokeStyle' | 'lineWidth' | 'lineJoin'>,
  width: number,
  height: number,
  annotations?: readonly CropAnnotationBox[],
): void {
  if (!annotations?.length || width <= 0 || height <= 0) return;
  const lineWidth = Math.max(3, Math.min(7, Math.round(Math.min(width, height) * 0.018)));
  const half = lineWidth / 2;
  ctx.save();
  ctx.lineWidth = lineWidth;
  ctx.lineJoin = 'miter';
  for (const box of annotations) {
    if (!(box.w > 0 && box.h > 0)) continue;
    const x0 = Math.max(half, Math.min(width - half, box.x * width));
    const y0 = Math.max(half, Math.min(height - half, box.y * height));
    const x1 = Math.max(half, Math.min(width - half, (box.x + box.w) * width));
    const y1 = Math.max(half, Math.min(height - half, (box.y + box.h) * height));
    const rw = Math.max(1, x1 - x0);
    const rh = Math.max(1, y1 - y0);
    ctx.strokeStyle = box.color || '#ef4444';
    ctx.strokeRect(x0, y0, rw, rh);
  }
  ctx.restore();
}

/** Scale dimensions proportionally so the longest side is at most `maxDim`, never upscaling. */
export function computeScaledDimensions(
  srcW: number,
  srcH: number,
  maxDim = MAX_CHAT_IMAGE_DIM,
): { width: number; height: number } {
  const w = Math.max(1, srcW);
  const h = Math.max(1, srcH);
  const longest = Math.max(w, h);
  const ratio = longest > maxDim ? maxDim / longest : 1;
  return {
    width: Math.max(1, Math.round(w * ratio)),
    height: Math.max(1, Math.round(h * ratio)),
  };
}

/**
 * Compute offscreen PDF render scale and pixel bounds for a cropped PDF-point box.
 * Avoids forcing a 1.5x minimum floor so large/wide pages scale down cleanly instead of clipping at `maxDim`.
 */
export function computePdfCropRenderPlan(
  cropPdfW: number,
  cropPdfH: number,
  maxDim = MAX_CHAT_IMAGE_DIM,
): { renderScale: number; width: number; height: number } {
  const safeW = Math.max(1, cropPdfW);
  const safeH = Math.max(1, cropPdfH);
  const renderScale = Math.min(3, maxDim / Math.max(safeW, safeH));
  return {
    renderScale,
    width: Math.max(1, Math.min(maxDim, Math.round(safeW * renderScale))),
    height: Math.max(1, Math.min(maxDim, Math.round(safeH * renderScale))),
  };
}

export function parseImageDataUrl(dataUrl: string): Pick<ChatImage, 'mimeType' | 'data'> | null {
  const m = DATA_URL_RE.exec(dataUrl.trim());
  if (!m) return null;
  return {
    mimeType: m[1] as ChatImage['mimeType'],
    data: m[2],
  };
}

export function imageDataUrl(img: ChatImage): string {
  return `data:${img.mimeType};base64,${img.data}`;
}

/** Compute displayed thumbnail box preserving aspect ratio without upscaling. */
export function computeThumbBox(
  width?: number,
  height?: number,
  maxW = 180,
  maxH = 130,
): { width: number; height: number } | null {
  if (!(width && width > 0 && height && height > 0)) return null;
  const ratio = Math.min(1, maxW / width, maxH / height);
  return {
    width: Math.max(1, Math.round(width * ratio)),
    height: Math.max(1, Math.round(height * ratio)),
  };
}

/** Cheap deterministic fingerprint so cached thumbnails survive Dexie object recreation. */
export function chatImageKey(img: ChatImage): string {
  const { mimeType, data } = img;
  return `${mimeType}:${data.length}:${data.slice(0, 48)}:${data.slice(-48)}`;
}

const thumbCache = new Map<string, string>();
const thumbInflight = new Map<string, Promise<string>>();

function setThumbCache(key: string, url: string) {
  if (thumbCache.has(key)) thumbCache.delete(key);
  thumbCache.set(key, url);
  while (thumbCache.size > MAX_THUMB_CACHE_ENTRIES) {
    const oldest = thumbCache.keys().next().value;
    if (oldest === undefined) break;
    thumbCache.delete(oldest);
  }
}

/** Synchronously return a cached (or already-small) thumbnail data URL, or `null` if downscaling is needed. */
export function peekChatThumbUrl(img: ChatImage): string | null {
  if (img.width && img.height && Math.max(img.width, img.height) <= THUMB_MAX_DIM) {
    return imageDataUrl(img);
  }
  const key = chatImageKey(img);
  const hit = thumbCache.get(key);
  if (!hit) return null;
  // Refresh LRU order.
  thumbCache.delete(key);
  thumbCache.set(key, hit);
  return hit;
}

/** Decode and downscale a large base64 chat image into a cached 2x-retina thumbnail data URL. */
export function getChatThumbUrl(img: ChatImage, maxDim = THUMB_MAX_DIM): Promise<string> {
  if (maxDim === THUMB_MAX_DIM) {
    const immediate = peekChatThumbUrl(img);
    if (immediate) return Promise.resolve(immediate);
  }
  const key = maxDim === THUMB_MAX_DIM ? chatImageKey(img) : `${chatImageKey(img)}@${maxDim}`;
  const hit = thumbCache.get(key);
  if (hit) {
    thumbCache.delete(key);
    thumbCache.set(key, hit);
    return Promise.resolve(hit);
  }
  const inflight = thumbInflight.get(key);
  if (inflight) return inflight;

  const fullUrl = imageDataUrl(img);
  if (typeof document === 'undefined' || typeof HTMLCanvasElement === 'undefined') {
    return Promise.resolve(fullUrl);
  }

  const job = (async () => {
    const canvas = document.createElement('canvas');
    try {
      let srcW = 0;
      let srcH = 0;
      if (typeof createImageBitmap === 'function' && typeof fetch === 'function') {
        const blob = await fetch(fullUrl).then((r) => r.blob());
        const bmp = await createImageBitmap(blob);
        try {
          srcW = bmp.width;
          srcH = bmp.height;
          if (Math.max(srcW, srcH) <= maxDim) {
            setThumbCache(key, fullUrl);
            return fullUrl;
          }
          const { width, height } = computeScaledDimensions(srcW, srcH, maxDim);
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          if (!ctx) return fullUrl;
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, width, height);
          ctx.drawImage(bmp, 0, 0, width, height);
        } finally {
          bmp.close();
        }
      } else {
        const el = await new Promise<HTMLImageElement>((resolve, reject) => {
          const im = new Image();
          im.onload = () => resolve(im);
          im.onerror = () => reject(new Error('无法解码缩略图'));
          im.src = fullUrl;
        });
        srcW = el.naturalWidth || el.width;
        srcH = el.naturalHeight || el.height;
        if (Math.max(srcW, srcH) <= maxDim) {
          setThumbCache(key, fullUrl);
          return fullUrl;
        }
        const { width, height } = computeScaledDimensions(srcW, srcH, maxDim);
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) return fullUrl;
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(el, 0, 0, width, height);
      }
      const thumbUrl = canvas.toDataURL('image/jpeg', THUMB_JPEG_QUALITY);
      const out = parseImageDataUrl(thumbUrl) ? thumbUrl : fullUrl;
      setThumbCache(key, out);
      return out;
    } catch {
      setThumbCache(key, fullUrl);
      return fullUrl;
    } finally {
      canvas.width = canvas.height = 0;
      thumbInflight.delete(key);
    }
  })();

  thumbInflight.set(key, job);
  return job;
}

/**
 * Select at most `maxPrior` prior history messages plus the current user message for API requests,
 * dropping any leading orphaned `assistant` message so providers requiring a `user` start stay valid.
 */
export function selectApiChatHistory(
  history: ChatMessage[],
  maxPrior = MAX_PRIOR_HISTORY_MESSAGES,
): ChatMessage[] {
  const limit = Math.max(0, maxPrior) + 1;
  const sliced = history.length > limit ? history.slice(-limit) : history.slice();
  let start = 0;
  while (start < sliced.length - 1 && sliced[start].role === 'assistant') {
    start++;
  }
  return start > 0 ? sliced.slice(start) : sliced;
}

/**
 * Budget multimodal images sent in API chat history so old screenshots don't blow up token costs,
 * while preserving the full visual history inside local storage and chat bubbles.
 */
export function prepareMultimodalHistory(messages: ChatMessage[], maxImages = MAX_HISTORY_IMAGES): ChatMessage[] {
  let remaining = Math.max(0, maxImages);
  const out = new Array<ChatMessage>(messages.length);
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m.images?.length) {
      out[i] = m;
      continue;
    }
    if (remaining <= 0) {
      out[i] = {
        role: m.role,
        content: m.content.trim() ? m.content : '[已省略较早对话中的截图]',
      };
      continue;
    }
    const kept = m.images.slice(-remaining);
    remaining -= kept.length;
    out[i] = { ...m, images: kept };
  }
  return out;
}

export function isVisionUnsupportedError(message: string): boolean {
  return VISION_UNSUPPORTED_RE.test(message);
}

export function formatChatErrorWithVisionHint(message: string, hasImages: boolean): string {
  if (!hasImages || !isVisionUnsupportedError(message)) return message;
  return `${message}\n提示：当前问答模型可能不支持图片输入，请在「设置 → API 服务」中将问答模型切换为支持视觉的模型（如 GPT-4o / Claude / Gemini / Qwen-VL）。`;
}

export function canvasToChatImage(
  canvas: HTMLCanvasElement,
  meta?: Omit<ChatImage, 'mimeType' | 'data' | 'width' | 'height'>,
): ChatImage {
  const dataUrl = canvas.toDataURL('image/jpeg', JPEG_QUALITY);
  const parsed = parseImageDataUrl(dataUrl);
  if (!parsed) throw new Error('图表截图编码失败');
  return {
    ...parsed,
    width: canvas.width,
    height: canvas.height,
    ...meta,
  };
}

function cropFromRenderedCanvas(
  sourceCanvas: HTMLCanvasElement,
  rect: NRect,
  pageIndex: number,
  layer: InkTarget,
  annotations?: readonly CropAnnotationBox[],
): ChatImage {
  const sx = Math.max(0, Math.floor(rect.x * sourceCanvas.width));
  const sy = Math.max(0, Math.floor(rect.y * sourceCanvas.height));
  const sw = Math.max(1, Math.min(sourceCanvas.width - sx, Math.ceil(rect.w * sourceCanvas.width)));
  const sh = Math.max(1, Math.min(sourceCanvas.height - sy, Math.ceil(rect.h * sourceCanvas.height)));
  const { width, height } = computeScaledDimensions(sw, sh);
  const out = document.createElement('canvas');
  out.width = width;
  out.height = height;
  try {
    const ctx = out.getContext('2d');
    if (!ctx) throw new Error('无法创建 2D 画布上下文');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(sourceCanvas, sx, sy, sw, sh, 0, 0, width, height);
    drawCropAnnotations(ctx, width, height, annotations);
    return canvasToChatImage(out, { pageIndex, layer });
  } finally {
    out.width = out.height = 0;
  }
}

/**
 * Capture a cropped PDF region as a crisp JPEG `ChatImage`.
 * Prefers high-DPI offscreen PDF.js crop rendering on original pages so axis labels and small table numbers stay sharp
 * regardless of current zoom, and falls back cleanly to the rendered `<canvas>`.
 */
export async function capturePdfRegion(opts: {
  pdf?: PDFDocumentProxy | null;
  pageIndex: number;
  layer: InkTarget;
  rect: NRect;
  sourceCanvas?: HTMLCanvasElement | null;
  annotations?: readonly CropAnnotationBox[];
}): Promise<ChatImage> {
  const { pdf, pageIndex, layer, rect, sourceCanvas, annotations } = opts;
  if (layer === 'original' && pdf) {
    try {
      const page = await pdf.getPage(pageIndex + 1);
      const baseVp = page.getViewport({ scale: 1 });
      const cropPdfW = Math.max(1, rect.w * baseVp.width);
      const cropPdfH = Math.max(1, rect.h * baseVp.height);
      const { renderScale, width: outW, height: outH } = computePdfCropRenderPlan(cropPdfW, cropPdfH);
      const offsetX = -Math.round(rect.x * baseVp.width * renderScale);
      const offsetY = -Math.round(rect.y * baseVp.height * renderScale);
      const cropVp = page.getViewport({ scale: renderScale, offsetX, offsetY });
      const canvas = document.createElement('canvas');
      canvas.width = outW;
      canvas.height = outH;
      try {
        // Do not call getContext('2d') before page.render(): PDF.js v6 acquires a no-alpha context internally
        // and fills `background` before drawing.
        await page.render({ canvas, viewport: cropVp, background: '#ffffff' }).promise;
        if (annotations?.length) {
          const ctx = canvas.getContext('2d');
          if (ctx) drawCropAnnotations(ctx, outW, outH, annotations);
        }
        return canvasToChatImage(canvas, { pageIndex, layer });
      } finally {
        canvas.width = canvas.height = 0;
      }
    } catch (err) {
      if (!sourceCanvas || sourceCanvas.width === 0 || sourceCanvas.height === 0) throw err;
    }
  }
  if (!sourceCanvas || sourceCanvas.width === 0 || sourceCanvas.height === 0) {
    throw new Error('当前页面尚未渲染完成，请稍候再试');
  }
  return cropFromRenderedCanvas(sourceCanvas, rect, pageIndex, layer, annotations);
}

/** Decode a pasted or uploaded image blob into a size-capped JPEG `ChatImage`. */
export async function encodeImageFile(file: Blob): Promise<ChatImage> {
  const canvas = document.createElement('canvas');
  try {
    if (typeof createImageBitmap === 'function') {
      const bmp = await createImageBitmap(file);
      try {
        const { width, height } = computeScaledDimensions(bmp.width, bmp.height);
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('无法创建 2D 画布上下文');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(bmp, 0, 0, width, height);
        return canvasToChatImage(canvas);
      } finally {
        bmp.close();
      }
    }
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('无法解码图片'));
        el.src = url;
      });
      const { width, height } = computeScaledDimensions(img.naturalWidth || img.width, img.naturalHeight || img.height);
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('无法创建 2D 画布上下文');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, width, height);
      ctx.drawImage(img, 0, 0, width, height);
      return canvasToChatImage(canvas);
    } finally {
      URL.revokeObjectURL(url);
    }
  } finally {
    canvas.width = canvas.height = 0;
  }
}
