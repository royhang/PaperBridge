import { afterEach, describe, expect, it, vi } from 'vitest';
import { captureDomRegion, computeViewportCropRect, rewriteCssFontFaceUrls } from '../domCapture';

describe('domCapture helpers', () => {
  const origWindow = globalThis.window;
  const origDocument = globalThis.document;
  const origRAF = globalThis.requestAnimationFrame;
  const origImage = globalThis.Image;

  afterEach(() => {
    vi.restoreAllMocks();
    if (origWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else globalThis.window = origWindow;
    if (origDocument === undefined) delete (globalThis as { document?: unknown }).document;
    else globalThis.document = origDocument;
    if (origRAF === undefined) delete (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
    else globalThis.requestAnimationFrame = origRAF;
    if (origImage === undefined) delete (globalThis as { Image?: unknown }).Image;
    else globalThis.Image = origImage;
  });

  it('clamps and rounds computeViewportCropRect inside viewport bounds', () => {
    const rect = computeViewportCropRect(
      { left: 800, top: 100, width: 400, height: 600 },
      { x: 0.25, y: 0.5, w: 0.9, h: 0.8 },
      { width: 1024, height: 768 },
    );
    expect(rect).toEqual({ x: 900, y: 400, width: 124, height: 368 });
  });

  it('filters KaTeX faces when includeKatex=false, prefers woff2, and drops unresolvable fonts', async () => {
    const css = [
      `@font-face { font-family: 'KaTeX_Main'; src: url('/fonts/katex.woff2') format('woff2'), url('/fonts/katex.ttf') format('truetype'); }`,
      `@font-face { font-family: 'BodySans'; src: url('/fonts/body.woff2') format('woff2'), url('/fonts/body.woff') format('woff'); }`,
      `@font-face { font-family: 'MissingFont'; src: url('https://cdn.example.com/missing.woff2') format('woff2'); }`,
      `.box { color: red; }`,
    ].join('\n');

    const resolver = async (url: string) => {
      if (url.startsWith('https://')) return null;
      return `data:font/woff2;base64,QUJD`;
    };

    const noKatex = await rewriteCssFontFaceUrls(css, resolver, false);
    expect(noKatex).not.toContain('KaTeX_Main');
    expect(noKatex).toContain('data:font/woff2;base64,QUJD');
    expect(noKatex).not.toContain('body.woff');
    expect(noKatex).not.toContain('MissingFont');
    expect(noKatex).toContain('.box { color: red; }');

    const withKatex = await rewriteCssFontFaceUrls(css, resolver, true);
    expect(withKatex).toContain('KaTeX_Main');
    expect(withKatex).not.toContain('katex.ttf');
    expect(withKatex).toContain('data:font/woff2;base64,QUJD');
  });

  it('invokes Electron captureRect and always restores overlay visibility on success or error', async () => {
    const captureRect = vi.fn().mockResolvedValue({
      dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      width: 200,
      height: 100,
    });
    const fakeWin = {
      innerWidth: 1200,
      innerHeight: 800,
      paperbridgeDesktop: {
        proxyUrl: 'http://127.0.0.1:8787',
        proxyToken: 'tok',
        version: '2.6.14',
        platform: 'darwin',
        captureRect,
      },
    };
    globalThis.window = fakeWin as unknown as Window & typeof globalThis;
    globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    };

    class MockImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      naturalWidth = 200;
      naturalHeight = 100;
      width = 200;
      height = 100;
      set src(_v: string) {
        queueMicrotask(() => this.onload?.());
      }
      decode() {
        return Promise.resolve();
      }
    }
    globalThis.Image = MockImage as unknown as typeof Image;

    const fakeCtx = {
      fillStyle: '',
      fillRect: vi.fn(),
      drawImage: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      strokeRect: vi.fn(),
      strokeStyle: '',
      lineWidth: 1,
      lineJoin: 'miter',
    };
    globalThis.document = {
      createElement: (tag: string) => {
        if (tag === 'canvas') {
          return {
            width: 0,
            height: 0,
            getContext: () => fakeCtx,
            toDataURL: () => 'data:image/jpeg;base64,QUJDRA==',
          } as unknown as HTMLCanvasElement;
        }
        return {} as HTMLElement;
      },
    } as unknown as Document;

    const rootEl = {
      getBoundingClientRect: () => ({ left: 500, top: 60, width: 400, height: 600 }),
    } as unknown as HTMLElement;

    const visibilityCalls: boolean[] = [];
    const img = await captureDomRegion({
      rootEl,
      rect: { x: 0.1, y: 0.2, w: 0.5, h: 0.25 },
      onHideOverlay: (h) => visibilityCalls.push(h),
    });
    expect(captureRect).toHaveBeenCalledWith({ x: 540, y: 180, width: 200, height: 150 });
    expect(visibilityCalls).toEqual([true, false]);
    expect(img).toMatchObject({ mimeType: 'image/jpeg', data: 'QUJDRA==', width: 200, height: 100 });
    expect(img.pageIndex).toBeUndefined();
    expect(img.layer).toBeUndefined();

    // Error path: overlay must still be restored (false) in finally
    captureRect.mockRejectedValueOnce(new Error('capture boom'));
    const errCalls: boolean[] = [];
    await expect(
      captureDomRegion({
        rootEl,
        rect: { x: 0.1, y: 0.2, w: 0.5, h: 0.25 },
        onHideOverlay: (h) => errCalls.push(h),
      }),
    ).rejects.toThrow();
    expect(errCalls).toEqual([true, false]);
  });
});
