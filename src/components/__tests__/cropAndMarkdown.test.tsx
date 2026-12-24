import { createRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CropDraft } from '../../store/reader';

const mockState = vi.hoisted(() => ({
  cropMode: false,
  cropDraft: null as CropDraft | null,
  setCropDraft: () => {},
  handoffImageToChat: () => {},
}));

vi.mock('../../store/reader', () => ({
  useReader: (selector: (s: typeof mockState) => unknown) => selector(mockState),
}));

import { CropLayer } from '../CropLayer';
import MarkdownBody from '../MarkdownBody';

describe('CropLayer & MarkdownBody render safety', () => {
  afterEach(() => {
    mockState.cropMode = false;
    mockState.cropDraft = null;
  });

  it('renders CropLayer safely when cropMode is active and cropDraft is null (white-screen regression)', () => {
    mockState.cropMode = true;
    mockState.cropDraft = null;
    const html = renderToStaticMarkup(
      <CropLayer pageIndex={0} layer="original" canvasHolderRef={createRef<HTMLDivElement>()} />,
    );
    expect(html).toContain('crop-layer');
    expect(html).not.toContain('crop-actions');
  });

  it('renders nothing when cropMode is false', () => {
    mockState.cropMode = false;
    mockState.cropDraft = null;
    const html = renderToStaticMarkup(
      <CropLayer pageIndex={0} layer="original" canvasHolderRef={createRef<HTMLDivElement>()} />,
    );
    expect(html).toBe('');
  });

  it('renders CropLayer action bar safely at left, center, right, and bottom edge rects', () => {
    const cases = [
      { x: 0.02, y: 0.1, w: 0.2, h: 0.2, cls: 'align-left' },
      { x: 0.3, y: 0.2, w: 0.4, h: 0.2, cls: 'crop-actions' },
      { x: 0.72, y: 0.15, w: 0.25, h: 0.2, cls: 'align-right' },
      { x: 0.2, y: 0.65, w: 0.6, h: 0.25, cls: 'above' },
    ];
    for (const c of cases) {
      mockState.cropMode = true;
      mockState.cropDraft = { pageIndex: 0, layer: 'original', rect: { x: c.x, y: c.y, w: c.w, h: c.h } };
      const html = renderToStaticMarkup(
        <CropLayer pageIndex={0} layer="original" canvasHolderRef={createRef<HTMLDivElement>()} />,
      );
      expect(html).toContain(c.cls);
      expect(html).toContain('解释架构');
      expect(html).toContain('分析实验表');
      expect(html).toContain('解读曲线趋势');
    }
  });

  it('wraps GFM tables in .md-table-wrap without leaking node attribute and renders KaTeX math in MarkdownBody', () => {
    const md = [
      'Inline math: $E=mc^2$ and bracket math: \\[x^2 + 1\\]',
      '',
      '| Method | Score |',
      '| --- | --- |',
      '| Ours | 91.2 |',
    ].join('\n');
    const html = renderToStaticMarkup(<MarkdownBody text={md} />);
    expect(html).toContain('md-table-wrap');
    expect(html).toContain('<table>');
    expect(html).not.toContain('node=');
    expect(html).toContain('katex');
    expect(html).toContain('katex-display');
    expect(html).toContain('91.2');
  });

  it('renders KaTeX subscripts/superscripts, safe inline sub/sup/br tags, and blocks unsafe HTML', () => {
    const md = [
      'KaTeX scripts: $x_{max}$ and $x^{t+1}$ and $L_{\\text{CE}}$.',
      '',
      'HTML tags: H<sub>2</sub>O, F<sub>1</sub>, 10<sup>-4</sup>, nested <sub>*i*</sub>.',
      '',
      'Unsafe: <script>alert(1)</script> <sub onclick="x">a</sub> and unmatched H<sub>2',
      '',
      'Link: [Paper](https://example.com)',
      '',
      '| Col | Val |',
      '| --- | --- |',
      '| A | line1<br>line2<br/>\\[x_i\\] |',
    ].join('\n');
    const html = renderToStaticMarkup(<MarkdownBody text={md} />);
    expect(html).toContain('katex');
    expect(html).toContain('<sub>2</sub>');
    expect(html).toContain('<sub>1</sub>');
    expect(html).toContain('<sup>-4</sup>');
    expect(html).toContain('<sub><em>i</em></sub>');
    expect(html).not.toContain('&lt;sub&gt;2&lt;/sub&gt;');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('onclick="x"');
    expect(html).toContain('&lt;sub onclick=&quot;x&quot;&gt;');
    expect(html).toContain('H&lt;sub&gt;2');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('<br/>');
  });
});
