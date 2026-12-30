import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CropDraft } from '../../store/reader';

const mockState = vi.hoisted(() => ({
  cropMode: false,
  cropDraft: null as CropDraft | null,
  setCropMode: vi.fn(),
  setCropDraft: vi.fn(),
  handoffImageToChat: vi.fn(),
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
    mockState.setCropMode.mockClear();
    mockState.setCropDraft.mockClear();
    mockState.handoffImageToChat.mockClear();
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
      expect(html).toContain('发到问答');
      expect(html).toContain('取消框选并退出');
      expect(html).toContain('画框');
    }
  });

  it('renders right-sidebar CropLayer compactly without PDF figure quick prompt buttons', () => {
    mockState.cropMode = true;
    mockState.cropDraft = null;
    const emptyHtml = renderToStaticMarkup(
      <CropLayer pageIndex={-1} layer="side" domRootRef={createRef<HTMLDivElement>()} />,
    );
    expect(emptyHtml).toContain('crop-layer');
    expect(emptyHtml).not.toContain('crop-actions');

    mockState.cropDraft = { pageIndex: -1, layer: 'side', rect: { x: 0.1, y: 0.2, w: 0.7, h: 0.3 } };
    const html = renderToStaticMarkup(
      <CropLayer pageIndex={-1} layer="side" domRootRef={createRef<HTMLDivElement>()} />,
    );
    expect(html).toContain('发到问答');
    expect(html).toContain('画框');
    expect(html).toContain('取消框选并退出');
    expect(html).not.toContain('解释架构');
    expect(html).not.toContain('分析实验表');
    expect(html).not.toContain('解读曲线趋势');

    // Tall selection spanning nearly full height keeps toolbar inside the bottom edge
    mockState.cropDraft = { pageIndex: -1, layer: 'side', rect: { x: 0.1, y: 0.02, w: 0.8, h: 0.96 } };
    const tallHtml = renderToStaticMarkup(
      <CropLayer pageIndex={-1} layer="side" domRootRef={createRef<HTMLDivElement>()} />,
    );
    expect(tallHtml).toContain('calc(100% - 10px)');
    expect(tallHtml).toContain('crop-actions above');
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

  it('keeps rehype-katex rendered class names aligned with imported katex.min.css (overline/underline/accent/sizing)', () => {
    const html = renderToStaticMarkup(<MarkdownBody text="$C_1^\circ = \overline{C}_1 = \partial C_1$ and $\hat{x} + \underline{y}$" />);
    const css = readFileSync(resolve(process.cwd(), 'node_modules/katex/dist/katex.min.css'), 'utf8');
    // Guard against katex major/minor skew between rehype-katex renderer and bundled katex CSS.
    expect(html).toContain('overline-line');
    expect(html).toContain('underline-line');
    expect(html).toContain('accent-body');
    expect(css).toContain('.katex .overline .overline-line');
    expect(css).toContain('.katex .underline .underline-line');
    expect(css).toContain('.katex .accent .accent-body');
    expect(css).toContain('.katex .sizing');
    expect(html).toContain('class="sizing ');
    expect(html).not.toContain('katex-overline');
  });

  it('renders multi-line $$ blocks with opening/closing inline content without dropping text or swallowing headings', () => {
    const md = [
      '补集为',
      '$$\\mathbb{R}\\setminus\\mathbb{Z}',
      '=\\bigcup_{k\\in\\mathbb{Z}}(k,k+1).$$ 每个开区间 $(k,k+1)$ 都是开集。',
      '',
      '### 方法二：极限点都在集合内',
      '',
      '对任意 $\\varepsilon>0$，开球 $$B(k,\\varepsilon)=(k-\\varepsilon,k+\\varepsilon)$$ 中都包含非整数。',
    ].join('\n');
    const html = renderToStaticMarkup(<MarkdownBody text={md} />);
    expect(html).not.toContain('katex-error');
    expect(html).not.toContain('#cc0000');
    expect(html).not.toContain('data-katex-tex');
    expect(html).toContain('<h3>方法二：极限点都在集合内</h3>');
    expect(html).toContain('\\mathbb{R}\\setminus\\mathbb{Z}');
    expect(html).toContain('katex-display');
  });

  it('renders fenced ```math blocks as katex-display without wrapping in <pre> or leaking marker attributes', () => {
    const html = renderToStaticMarkup(<MarkdownBody text={'```math\na^2 + b^2 = c^2\n```'} />);
    expect(html).toContain('katex-display');
    expect(html).not.toContain('<pre>');
    expect(html).not.toContain('data-katex-tex');
  });
});
