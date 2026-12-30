import type { NRect } from '../db/db';
import type { ChatImage } from '../providers/types';
import {
  MAX_CHAT_IMAGE_DIM,
  canvasToChatImage,
  computeScaledDimensions,
  drawCropAnnotations,
  type CropAnnotationBox,
} from './chatImage';
import { desktop } from './desktop';

const MAX_INLINE_FONT_BYTES = 512 * 1024;
const fontDataUrlCache = new Map<string, string | null>();
const FONT_FACE_RE = /@font-face\s*\{[^}]*\}/gi;
const FONT_FAMILY_RE = /font-family\s*:\s*(['"]?)([^;'"]+)\1/i;
const SRC_DECL_RE = /src\s*:\s*([^;]+);?/i;
const URL_ENTRY_RE = /url\(\s*(['"]?)([^'")]+)\1\s*\)(?:\s*format\(\s*(['"]?)([^'")]+)\3\s*\))?/gi;

export interface ViewportCropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Convert a normalized rect inside `bounds` into clamped integer CSS-viewport pixel bounds. */
export function computeViewportCropRect(
  bounds: { left: number; top: number; width: number; height: number },
  rect: NRect,
  viewport?: { width: number; height: number },
): ViewportCropRect {
  const vw = viewport?.width ?? (typeof window !== 'undefined' ? window.innerWidth : bounds.left + bounds.width);
  const vh = viewport?.height ?? (typeof window !== 'undefined' ? window.innerHeight : bounds.top + bounds.height);
  const rawX = bounds.left + rect.x * bounds.width;
  const rawY = bounds.top + rect.y * bounds.height;
  const rawW = rect.w * bounds.width;
  const rawH = rect.h * bounds.height;
  const x = Math.max(0, Math.min(Math.max(0, Math.floor(vw) - 1), Math.floor(rawX)));
  const y = Math.max(0, Math.min(Math.max(0, Math.floor(vh) - 1), Math.floor(rawY)));
  const width = Math.max(1, Math.min(Math.max(1, Math.floor(vw) - x), Math.ceil(rawX + rawW) - x));
  const height = Math.max(1, Math.min(Math.max(1, Math.floor(vh) - y), Math.ceil(rawY + rawH) - y));
  return { x, y, width, height };
}

/**
 * Filter and rewrite `@font-face` blocks for standalone SVG `<foreignObject>` rendering:
 * - skips `KaTeX_*` faces when `!includeKatex`
 * - prefers `.woff2` sources to keep the serialized SVG compact
 * - rewrites URLs to base64 `data:` URLs via `resolveUrl`, dropping unresolvable external URLs
 */
export async function rewriteCssFontFaceUrls(
  cssText: string,
  resolveUrl: (url: string) => Promise<string | null>,
  includeKatex: boolean,
): Promise<string> {
  const matches = [...cssText.matchAll(FONT_FACE_RE)];
  if (!matches.length) return cssText;

  let out = '';
  let lastIndex = 0;
  for (const m of matches) {
    const start = m.index ?? 0;
    const block = m[0];
    out += cssText.slice(lastIndex, start);
    lastIndex = start + block.length;

    const fam = FONT_FAMILY_RE.exec(block)?.[2]?.trim() ?? '';
    if (!includeKatex && /^katex/i.test(fam)) continue;

    const srcMatch = SRC_DECL_RE.exec(block);
    if (!srcMatch) {
      out += block;
      continue;
    }

    const entries = [...srcMatch[1].matchAll(URL_ENTRY_RE)].map((em) => ({
      raw: em[0],
      url: em[2].trim(),
      format: em[4]?.trim() ?? '',
    }));
    if (!entries.length) {
      out += block;
      continue;
    }

    const woff2Entries = entries.filter((e) => /\.woff2(?:[?#]|$)/i.test(e.url) || /woff2/i.test(e.format));
    const chosen = woff2Entries.length ? woff2Entries : entries;
    const resolvedParts: string[] = [];
    for (const entry of chosen) {
      if (/^data:/i.test(entry.url)) {
        resolvedParts.push(entry.raw);
        continue;
      }
      const dataUrl = await resolveUrl(entry.url);
      if (!dataUrl) continue;
      resolvedParts.push(entry.format ? `url("${dataUrl}") format("${entry.format}")` : `url("${dataUrl}")`);
    }
    if (!resolvedParts.length) continue;
    out += block.replace(srcMatch[0], `src: ${resolvedParts.join(', ')};`);
  }
  out += cssText.slice(lastIndex);
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, Math.min(i + chunk, bytes.length)));
  }
  return btoa(bin);
}

function isSameOriginUrl(rawUrl: string, baseHref = location.href): URL | null {
  try {
    const resolved = new URL(rawUrl, baseHref);
    return resolved.origin === location.origin ? resolved : null;
  } catch {
    return null;
  }
}

async function fetchAsDataUrl(rawUrl: string, maxBytes?: number, baseHref = location.href): Promise<string | null> {
  const url = isSameOriginUrl(rawUrl, baseHref);
  if (!url) return null;
  const res = await fetch(url.href, { credentials: 'same-origin' });
  if (!res.ok) return null;
  const declaredLen = Number(res.headers.get('content-length') || 0);
  if (maxBytes !== undefined && declaredLen > maxBytes) return null;

  let bytes: Uint8Array;
  if (maxBytes !== undefined && res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
    bytes = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      bytes.set(c, offset);
      offset += c.byteLength;
    }
  } else {
    const buf = await res.arrayBuffer();
    if (maxBytes !== undefined && buf.byteLength > maxBytes) return null;
    bytes = new Uint8Array(buf);
  }
  const mime = res.headers.get('content-type')?.split(';')[0]?.trim() || 'application/octet-stream';
  return `data:${mime};base64,${bytesToBase64(bytes)}`;
}

async function resolveFontDataUrl(rawUrl: string, baseHref = location.href): Promise<string | null> {
  if (/^data:/i.test(rawUrl)) return rawUrl;
  const url = isSameOriginUrl(rawUrl, baseHref);
  if (!url) return null;
  if (fontDataUrlCache.has(url.href)) return fontDataUrlCache.get(url.href) ?? null;
  try {
    const dataUrl = await fetchAsDataUrl(url.href, MAX_INLINE_FONT_BYTES, baseHref);
    fontDataUrlCache.set(url.href, dataUrl);
    return dataUrl;
  } catch {
    fontDataUrlCache.set(url.href, null);
    return null;
  }
}

function waitTwoFrames(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });
}

function isOpaqueCssColor(bg: string): boolean {
  if (!bg || bg === 'transparent') return false;
  const rgba = /^rgba\(\s*[^,]+,\s*[^,]+,\s*[^,]+,\s*([0-9.]+)\s*\)$/i.exec(bg);
  if (rgba) return Number(rgba[1]) >= 0.99;
  const slashAlpha = /^rgba?\([^)]*\/\s*([0-9.]+)(%?)\s*\)$/i.exec(bg);
  if (slashAlpha) {
    const a = slashAlpha[2] ? Number(slashAlpha[1]) / 100 : Number(slashAlpha[1]);
    return a >= 0.99;
  }
  return true;
}

function resolveOpaqueBackground(el: HTMLElement): string {
  let cur: HTMLElement | null = el;
  while (cur) {
    const bg = getComputedStyle(cur).backgroundColor;
    if (isOpaqueCssColor(bg)) return bg;
    cur = cur.parentElement;
  }
  return '#ffffff';
}

async function collectInlinedCss(includeKatex: boolean): Promise<string> {
  const parts: string[] = [];
  for (const sheet of Array.from(document.styleSheets)) {
    let rules: CSSRuleList;
    try {
      rules = sheet.cssRules;
    } catch {
      continue;
    }
    let css = '';
    for (const rule of Array.from(rules)) {
      css += `${rule.cssText}\n`;
    }
    if (!css) continue;
    const baseHref = sheet.href || location.href;
    parts.push(await rewriteCssFontFaceUrls(css, (u) => resolveFontDataUrl(u, baseHref), includeKatex));
  }
  return parts.join('\n');
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('无法渲染侧边栏截图'));
    img.src = src;
  });
}

function copyAncestorShell(rootEl: HTMLElement, child: HTMLElement): HTMLElement {
  const ancestors: HTMLElement[] = [];
  let cur = rootEl.parentElement;
  while (cur) {
    ancestors.push(cur);
    cur = cur.parentElement;
  }
  let node: HTMLElement = child;
  for (const anc of ancestors) {
    const tag = anc.tagName.toLowerCase();
    const shell = document.createElement(tag === 'html' || tag === 'body' ? 'div' : tag);
    if (anc.id) shell.setAttribute('id', anc.id);
    if (anc.className && typeof anc.className === 'string') shell.setAttribute('class', anc.className);
    for (const attr of Array.from(anc.attributes)) {
      if (attr.name.startsWith('data-') || attr.name === 'dir' || attr.name === 'lang') {
        shell.setAttribute(attr.name, attr.value);
      }
    }
    // Preserve inline CSS custom properties (e.g. theme tokens, --pane, --lead-w, --trail-w)
    for (let i = 0; i < anc.style.length; i++) {
      const prop = anc.style[i];
      if (prop.startsWith('--')) {
        shell.style.setProperty(prop, anc.style.getPropertyValue(prop));
      }
    }
    shell.style.display = 'contents';
    shell.appendChild(node);
    node = shell;
  }
  return node;
}

async function syncClonedSubtree(origRoot: HTMLElement, cloneRoot: HTMLElement): Promise<void> {
  const pairs: [Element, Element][] = [];
  const walk = (orig: Element, cloned: Element) => {
    pairs.push([orig, cloned]);
    const oKids = Array.from(orig.children);
    const cKids = Array.from(cloned.children);
    for (let i = 0, j = 0; i < oKids.length && j < cKids.length; i++) {
      if (oKids[i].classList.contains('crop-layer')) continue;
      walk(oKids[i], cKids[j]);
      j++;
    }
  };
  walk(origRoot, cloneRoot);

  // Process bottom-up so wrapping scrolled children never invalidates parent child indices
  for (let idx = pairs.length - 1; idx >= 0; idx--) {
    const [orig, cloned] = pairs[idx];
    if (orig instanceof HTMLTextAreaElement && cloned instanceof HTMLTextAreaElement) {
      cloned.textContent = orig.value;
      cloned.value = orig.value;
      continue;
    }
    if (orig instanceof HTMLInputElement && cloned instanceof HTMLInputElement) {
      cloned.setAttribute('value', orig.value);
      if (orig.checked) cloned.setAttribute('checked', 'checked');
      else cloned.removeAttribute('checked');
      continue;
    }
    if (orig instanceof HTMLSelectElement && cloned instanceof HTMLSelectElement) {
      const oOpts = orig.options;
      const cOpts = cloned.options;
      for (let i = 0; i < oOpts.length && i < cOpts.length; i++) {
        if (oOpts[i].selected) cOpts[i].setAttribute('selected', 'selected');
        else cOpts[i].removeAttribute('selected');
      }
      continue;
    }
    if (orig instanceof HTMLCanvasElement && cloned instanceof HTMLCanvasElement) {
      try {
        const img = document.createElement('img');
        img.src = orig.toDataURL('image/png');
        img.className = cloned.className;
        img.setAttribute('style', cloned.getAttribute('style') ?? '');
        const r = orig.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          img.style.width = `${r.width}px`;
          img.style.height = `${r.height}px`;
        }
        cloned.replaceWith(img);
      } catch {
        // leave tainted canvas untouched
      }
      continue;
    }
    if (orig instanceof HTMLImageElement && cloned instanceof HTMLImageElement) {
      const src = orig.currentSrc || orig.getAttribute('src') || '';
      if (src && !/^data:/i.test(src)) {
        try {
          const inlined = await fetchAsDataUrl(src);
          if (inlined) cloned.setAttribute('src', inlined);
        } catch {
          // ignore cross-origin or failed image inline
        }
      }
      continue;
    }
    if (orig instanceof HTMLElement && cloned instanceof HTMLElement && (orig.scrollTop > 0 || orig.scrollLeft > 0)) {
      const r = orig.getBoundingClientRect();
      const cs = getComputedStyle(orig);
      const inner = document.createElement('div');
      inner.setAttribute('data-pb-scroll-inner', '1');
      inner.style.display = cs.display === 'inline' ? 'block' : cs.display;
      inner.style.flexDirection = cs.flexDirection;
      inner.style.flexWrap = cs.flexWrap;
      inner.style.gap = cs.gap;
      inner.style.alignItems = cs.alignItems;
      inner.style.justifyContent = cs.justifyContent;
      inner.style.paddingTop = cs.paddingTop;
      inner.style.paddingRight = cs.paddingRight;
      inner.style.paddingBottom = cs.paddingBottom;
      inner.style.paddingLeft = cs.paddingLeft;
      inner.style.boxSizing = 'border-box';
      inner.style.width = '100%';
      inner.style.transform = `translate(${-orig.scrollLeft}px, ${-orig.scrollTop}px)`;
      while (cloned.firstChild) inner.appendChild(cloned.firstChild);
      cloned.appendChild(inner);
      cloned.style.width = `${r.width}px`;
      cloned.style.height = `${r.height}px`;
      cloned.style.maxHeight = `${r.height}px`;
      cloned.style.overflow = 'hidden';
      cloned.style.padding = '0';
      cloned.style.boxSizing = 'border-box';
    }
  }
}

async function encodeDataUrlWithAnnotations(
  dataUrl: string,
  annotations?: readonly CropAnnotationBox[],
): Promise<ChatImage> {
  const img = await loadImage(dataUrl);
  try {
    await img.decode();
  } catch {
    // decode() can reject on some SVG/data URLs even when onload fired
  }
  const srcW = img.naturalWidth || img.width;
  const srcH = img.naturalHeight || img.height;
  const { width, height } = computeScaledDimensions(srcW, srcH, MAX_CHAT_IMAGE_DIM);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('无法创建 2D 画布上下文');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);
    drawCropAnnotations(ctx, width, height, annotations);
    return canvasToChatImage(canvas);
  } finally {
    canvas.width = canvas.height = 0;
  }
}

/**
 * Capture a cropped region of an arbitrary DOM container (e.g. the right sidebar).
 * Uses native Electron `capturePage` when available for pixel-exact output, and falls back
 * to a zero-dependency SVG `<foreignObject>` renderer on Web/PWA/iPadOS/Android.
 */
export async function captureDomRegion(opts: {
  rootEl: HTMLElement;
  rect: NRect;
  annotations?: readonly CropAnnotationBox[];
  onHideOverlay?: (hidden: boolean) => void;
}): Promise<ChatImage> {
  const { rootEl, rect, annotations, onHideOverlay } = opts;
  const bounds = rootEl.getBoundingClientRect();
  if (bounds.width <= 0 || bounds.height <= 0) {
    throw new Error('右侧栏区域尚未渲染完成，请稍候再试');
  }

  // Path A: Electron native pixel-exact viewport capture
  const captureRect = desktop()?.captureRect;
  if (captureRect) {
    onHideOverlay?.(true);
    try {
      await waitTwoFrames();
      const shot = await captureRect(computeViewportCropRect(bounds, rect));
      return await encodeDataUrlWithAnnotations(shot.dataUrl, annotations);
    } catch {
      // fall through to DOM SVG capture
    } finally {
      onHideOverlay?.(false);
    }
  }

  // Path B: Cross-platform Web / PWA / iPadOS / Android SVG <foreignObject> capture
  const cropX = Math.max(0, rect.x * bounds.width);
  const cropY = Math.max(0, rect.y * bounds.height);
  const cropW = Math.max(1, Math.min(bounds.width - cropX, rect.w * bounds.width));
  const cropH = Math.max(1, Math.min(bounds.height - cropY, rect.h * bounds.height));
  const bgColor = resolveOpaqueBackground(rootEl);

  const clone = rootEl.cloneNode(true) as HTMLElement;
  for (const overlay of Array.from(clone.querySelectorAll('.crop-layer'))) {
    overlay.remove();
  }
  await syncClonedSubtree(rootEl, clone);

  const includeKatex = Boolean(clone.querySelector('.katex'));
  const cssText = await collectInlinedCss(includeKatex);

  const rootWrapper = document.createElement('div');
  const rootCs = getComputedStyle(rootEl);
  rootWrapper.setAttribute('style', `position:relative;left:${-cropX}px;top:${-cropY}px;width:${bounds.width}px;height:${bounds.height}px;`);
  clone.style.position = 'relative';
  clone.style.width = `${bounds.width}px`;
  clone.style.height = `${bounds.height}px`;
  clone.style.margin = '0';
  clone.style.boxSizing = 'border-box';
  // Preserve inherited typography lost when body/html ancestors are replaced with div shells
  clone.style.fontFamily = rootCs.fontFamily;
  clone.style.fontSize = rootCs.fontSize;
  clone.style.lineHeight = rootCs.lineHeight;
  clone.style.color = rootCs.color;
  clone.style.letterSpacing = rootCs.letterSpacing;
  rootWrapper.appendChild(clone);

  const scopedTree = copyAncestorShell(rootEl, rootWrapper);
  const xhtmlRoot = document.createElementNS('http://www.w3.org/1999/xhtml', 'div');
  xhtmlRoot.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml');
  xhtmlRoot.setAttribute(
    'style',
    `position:relative;width:${cropW}px;height:${cropH}px;overflow:hidden;background:${bgColor};margin:0;padding:0;box-sizing:border-box;`,
  );
  const styleEl = document.createElement('style');
  styleEl.textContent = cssText;
  xhtmlRoot.appendChild(styleEl);
  xhtmlRoot.appendChild(scopedTree);

  const serializer = new XMLSerializer();
  const bodyXml = serializer.serializeToString(xhtmlRoot);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${cropW}" height="${cropH}" viewBox="0 0 ${cropW} ${cropH}"><foreignObject x="0" y="0" width="${cropW}" height="${cropH}">${bodyXml}</foreignObject></svg>`;
  const svgUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  const img = await loadImage(svgUrl);
  try {
    await img.decode();
  } catch {
    // ignore decode rejection after load
  }

  const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 2 : 2;
  const scale = Math.min(Math.max(1, dpr), 2, MAX_CHAT_IMAGE_DIM / Math.max(cropW, cropH));
  const outW = Math.max(1, Math.min(MAX_CHAT_IMAGE_DIM, Math.round(cropW * scale)));
  const outH = Math.max(1, Math.min(MAX_CHAT_IMAGE_DIM, Math.round(cropH * scale)));
  const canvas = document.createElement('canvas');
  canvas.width = outW;
  canvas.height = outH;
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('无法创建 2D 画布上下文');
    ctx.fillStyle = bgColor;
    ctx.fillRect(0, 0, outW, outH);
    ctx.drawImage(img, 0, 0, outW, outH);
    drawCropAnnotations(ctx, outW, outH, annotations);
    return canvasToChatImage(canvas);
  } finally {
    canvas.width = canvas.height = 0;
  }
}
