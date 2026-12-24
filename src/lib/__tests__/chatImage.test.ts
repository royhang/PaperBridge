import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '../../providers/types';
import {
  chatImageKey,
  computePdfCropRenderPlan,
  computeScaledDimensions,
  computeThumbBox,
  formatChatErrorWithVisionHint,
  getChatThumbUrl,
  imageDataUrl,
  isVisionUnsupportedError,
  normalizeCropRect,
  parseImageDataUrl,
  peekChatThumbUrl,
  prepareMultimodalHistory,
  selectApiChatHistory,
} from '../chatImage';

describe('chatImage helpers', () => {
  it('normalizes reverse and out-of-bounds drag coordinates into clamped [0,1] rects', () => {
    const res = normalizeCropRect(350, 260, -20, 60, 400, 500);
    expect(res.pxW).toBe(350);
    expect(res.pxH).toBe(200);
    expect(res.rect).toEqual({
      x: 0,
      y: 60 / 500,
      w: 350 / 400,
      h: 200 / 500,
    });
  });

  it('scales image dimensions proportionally without upscaling smaller crops', () => {
    expect(computeScaledDimensions(800, 600, 1600)).toEqual({ width: 800, height: 600 });
    expect(computeScaledDimensions(3200, 1600, 1600)).toEqual({ width: 1600, height: 800 });
    expect(computeScaledDimensions(1000, 2000, 1600)).toEqual({ width: 800, height: 1600 });
  });

  it('computes offscreen PDF crop scale without clipping large posters or wide tables', () => {
    expect(computePdfCropRenderPlan(300, 200)).toEqual({ renderScale: 3, width: 900, height: 600 });
    const medium = computePdfCropRenderPlan(700, 500);
    expect(medium.width).toBe(1600);
    expect(medium.height).toBe(1143);
    expect(medium.renderScale).toBeCloseTo(1600 / 700, 4);

    const wide = computePdfCropRenderPlan(2000, 1200);
    expect(wide.renderScale).toBeCloseTo(0.8, 4);
    expect(wide.width).toBe(1600);
    expect(wide.height).toBe(960);

    const largeTable = computePdfCropRenderPlan(1400, 900);
    expect(largeTable.renderScale).toBeCloseTo(1600 / 1400, 4);
    expect(largeTable.width).toBe(1600);
    expect(largeTable.height).toBe(1029);
  });

  it('parses and reconstructs image data URLs', () => {
    const parsed = parseImageDataUrl('data:image/jpeg;base64,/9j/4AAQ==');
    expect(parsed).toEqual({ mimeType: 'image/jpeg', data: '/9j/4AAQ==' });
    expect(imageDataUrl({ mimeType: parsed!.mimeType, data: parsed!.data })).toBe('data:image/jpeg;base64,/9j/4AAQ==');
    expect(parseImageDataUrl('data:text/plain;base64,SGVsbG8=')).toBeNull();
  });

  it('budgets recent multimodal images without mutating original messages', () => {
    const img = (tag: string) => ({ mimeType: 'image/jpeg' as const, data: tag });
    const history: ChatMessage[] = [
      { role: 'user', content: '', images: [img('a'), img('b')] },
      { role: 'assistant', content: 'first reply' },
      { role: 'user', content: 'Compare plot C', images: [img('c'), img('d'), img('e')] },
    ];
    const budgeted = prepareMultimodalHistory(history, 4);
    // Keeps newest 3 (c, d, e) + 1 from earlier turn (b)
    expect(budgeted[0].images).toEqual([img('b')]);
    expect(budgeted[2].images).toEqual([img('c'), img('d'), img('e')]);
    // Preserves source untouched
    expect(history[0].images).toHaveLength(2);

    const tighter = prepareMultimodalHistory(history, 2);
    expect(tighter[0]).toEqual({ role: 'user', content: '[已省略较早对话中的截图]' });
    expect(tighter[2].images).toEqual([img('d'), img('e')]);
  });

  it('detects vision-unsupported model errors and adds a helpful settings hint only when images were attached', () => {
    const raw = '400: messages[1].content must be a string, got array';
    expect(isVisionUnsupportedError(raw)).toBe(true);
    expect(isVisionUnsupportedError('429: Rate limit exceeded')).toBe(false);
    expect(formatChatErrorWithVisionHint(raw, false)).toBe(raw);
    expect(formatChatErrorWithVisionHint(raw, true)).toContain('切换为支持视觉的模型');
  });

  it('computes thumbnail boxes preserving aspect ratio without upscaling', () => {
    expect(computeThumbBox(undefined, 600)).toBeNull();
    expect(computeThumbBox(0, 600)).toBeNull();
    expect(computeThumbBox(120, 80)).toEqual({ width: 120, height: 80 });
    expect(computeThumbBox(1600, 800)).toEqual({ width: 180, height: 90 });
    expect(computeThumbBox(800, 1600)).toEqual({ width: 65, height: 130 });
  });

  it('generates stable thumbnail cache keys and handles fast-path / fallback safely', async () => {
    const a = { mimeType: 'image/jpeg' as const, data: 'A'.repeat(200), width: 1600, height: 900 };
    const b = { mimeType: 'image/jpeg' as const, data: 'B'.repeat(200), width: 1600, height: 900 };
    const small = { mimeType: 'image/png' as const, data: 'iVBOR', width: 200, height: 150 };

    expect(chatImageKey(a)).toBe(chatImageKey({ ...a }));
    expect(chatImageKey(a)).not.toBe(chatImageKey(b));
    expect(peekChatThumbUrl(small)).toBe(imageDataUrl(small));
    expect(await getChatThumbUrl(small)).toBe(imageDataUrl(small));
    expect(peekChatThumbUrl(a)).toBeNull();
    expect(await getChatThumbUrl(a)).toBe(imageDataUrl(a));
  });

  it('selects at most 4 prior messages plus current message and strips leading orphaned assistant turns', () => {
    const u = (n: number): ChatMessage => ({ role: 'user', content: `u${n}` });
    const a = (n: number): ChatMessage => ({ role: 'assistant', content: `a${n}` });

    // Short history kept intact
    const short = [u(1), a(1), u(2)];
    expect(selectApiChatHistory(short)).toEqual(short);

    // Long alternating history keeps 4 prior messages (2 Q&A turns) + current user message
    const long = [u(1), a(1), u(2), a(2), u(3), a(3), u(4)];
    expect(selectApiChatHistory(long)).toEqual([u(2), a(2), u(3), a(3), u(4)]);

    // Slice landing on an assistant message drops leading orphaned assistant turn
    const orphaned = [u(1), a(1), u(2), a(2), u(3), u(4), a(4), u(5)];
    expect(selectApiChatHistory(orphaned)).toEqual([u(3), u(4), a(4), u(5)]);
  });
});
