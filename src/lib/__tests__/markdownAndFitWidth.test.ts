import { afterEach, describe, expect, it } from 'vitest';
import { computeFitPreviewTransform, computeFitWidthScale } from '../fitWidth';
import { normaliseMath, remarkKeepPunctuation } from '../markdownPlugins';
import { useReader } from '../../store/reader';

describe('normaliseMath', () => {
  it('converts display and inline LaTeX delimiters while leaving code blocks and inline code untouched', () => {
    const input = [
      'Text \\(x_i + y^2\\) and block:',
      '\\[L_{CE} = -\\sum y_i \\log p_i\\]',
      '',
      'Inline code: `\\(a_1\\)` and `\\[b_2\\]` and ``\\(c_3\\)``.',
      '',
      '```tex',
      '\\[not_math\\]',
      '\\(also_not_math\\)',
      '```',
      '',
      '| A | B |',
      '| --- | --- |',
      '| 1 | \\[z_i^2\\] |',
    ].join('\n');

    const out = normaliseMath(input);
    expect(out).toContain('$x_i + y^2$');
    expect(out).toContain('$$\nL_{CE} = -\\sum y_i \\log p_i\n$$');
    expect(out).toContain('`\\(a_1\\)`');
    expect(out).toContain('`\\[b_2\\]`');
    expect(out).toContain('``\\(c_3\\)``');
    expect(out).toContain('```tex\n\\[not_math\\]\n\\(also_not_math\\)\n```');
    expect(out).toContain('| 1 | $z_i^2$ |');
  });

  it('skips empty delimiters and multi-paragraph inline delimiters', () => {
    expect(normaliseMath('\\(\\) and \\[  \\]')).toBe('\\(\\) and \\[  \\]');
    expect(normaliseMath('\\(a\n\nb\\)')).toBe('\\(a\n\nb\\)');
  });

  it('fences multi-line $$ blocks so remark-math does not drop opening text or swallow trailing prose', () => {
    const input = '补集为\n$$\\mathbb{R}\\setminus\\mathbb{Z}\n=\\bigcup_{k\\in\\mathbb{Z}}(k,k+1).$$ 每个开区间 $(k,k+1)$ 都是开集。';
    expect(normaliseMath(input)).toBe(
      '补集为\n\n$$\n\\mathbb{R}\\setminus\\mathbb{Z}\n=\\bigcup_{k\\in\\mathbb{Z}}(k,k+1).\n$$\n\n每个开区间 $(k,k+1)$ 都是开集。',
    );
    expect(normaliseMath('$$\nx\n$$ 后文')).toBe('$$\nx\n$$\n\n后文');
    expect(normaliseMath('开球 $$B(k,\\varepsilon)$$ 中')).toBe('开球 $$B(k,\\varepsilon)$$ 中');
    expect(normaliseMath('价格 \\$$100$$')).toBe('价格 \\$$100$$');
    expect(normaliseMath('```\n$$\na\nb\n$$\n```')).toBe('```\n$$\na\nb\n$$\n```');
    expect(normaliseMath('`$$a\nb$$`')).toBe('`$$a\nb$$`');
    expect(normaliseMath('$$\nstreaming...')).toBe('$$\nstreaming...');
  });
});

describe('remarkKeepPunctuation', () => {
  const run = (after: string) => {
    const math = { type: 'inlineMath', value: 'q', data: { hName: 'code', hChildren: [{ type: 'text', value: 'q' }] } };
    const text = { type: 'text', value: after };
    remarkKeepPunctuation()({ type: 'root', children: [{ type: 'paragraph', children: [{ type: 'text', value: '得到 ' }, math, text] }] });
    expect(math.data.hChildren[0].value).toBe(math.value);
    return [math.value, text.value];
  };

  it('typesets closing punctuation together with the formula before it, and leaves other text alone', () => {
    expect(run('。接着')).toEqual(['q\\text{。}', '接着']);
    expect(run('），然后')).toEqual(['q\\text{），}', '然后']);
    expect(run(' 是')).toEqual(['q', ' 是']);
    expect(run('（见')).toEqual(['q', '（见']);
  });
});

describe('computeFitWidthScale & useReader fit mode', () => {
  afterEach(() => {
    useReader.setState({ scale: 1.3, fit: 'auto', sideResizing: false });
  });

  it('computes single and dual column scales with clamping and hidden-tab guard', () => {
    expect(computeFitWidthScale({ width: 0, pageWidth: 600, cols: 1 })).toBeNull();
    expect(computeFitWidthScale({ width: 100, pageWidth: 600, cols: 1 })).toBeNull();
    expect(computeFitWidthScale({ width: 900, pageWidth: 600, cols: 1 })).toBe(1.5);
    expect(computeFitWidthScale({ width: 915, pageWidth: 612, cols: 1 })).toBe(1.49);
    expect(computeFitWidthScale({ width: 900, pageWidth: 600, cols: 1, maxScale: 1.3 })).toBe(1.3);
    // dual: (1214 - 14) / (2 * 600) = 1
    expect(computeFitWidthScale({ width: 1214, pageWidth: 600, cols: 2 })).toBe(1);
    expect(computeFitWidthScale({ width: 5000, pageWidth: 400, cols: 1 })).toBe(4);
    expect(computeFitWidthScale({ width: 300, pageWidth: 1200, cols: 1 })).toBe(0.5);
  });

  it('keeps the fit mode on applyFitScale and leaves it on manual setScale', () => {
    const st = useReader.getState();
    st.setFit('width');
    st.applyFitScale(1.424);
    expect(useReader.getState().scale).toBe(1.42);
    expect(useReader.getState().fit).toBe('width');

    st.setScale(1.6);
    expect(useReader.getState().scale).toBe(1.6);
    expect(useReader.getState().fit).toBe('off');
  });

  it('computes centered GPU preview transforms for expanding and shrinking viewer widths', () => {
    expect(
      computeFitPreviewTransform({
        currentScale: 0,
        targetScale: 1.2,
        viewerWidth: 800,
        pagesWidth: 800,
        scrollLeft: 0,
        originY: 200,
      }),
    ).toBeNull();

    // Expanding: pagesWidth equals viewerWidth, dx = 0
    expect(
      computeFitPreviewTransform({
        currentScale: 1.0,
        targetScale: 1.25,
        viewerWidth: 1000,
        pagesWidth: 1000,
        scrollLeft: 0,
        originY: 240,
      }),
    ).toEqual({
      transform: 'translateX(0.0px) scale(1.2500)',
      transformOrigin: '50% 240.0px',
    });

    // Shrinking: pagesWidth > viewerWidth, dx shifts left to keep centered
    expect(
      computeFitPreviewTransform({
        currentScale: 1.5,
        targetScale: 1.0,
        viewerWidth: 700,
        pagesWidth: 1000,
        scrollLeft: 20,
        originY: 180.5,
      }),
    ).toEqual({
      transform: 'translateX(-130.0px) scale(0.6667)',
      transformOrigin: '50% 180.5px',
    });
  });

  it('tracks sideResizing and resets it on close()', () => {
    const st = useReader.getState();
    st.setSideResizing(true);
    expect(useReader.getState().sideResizing).toBe(true);
    st.setSideResizing(false);
    expect(useReader.getState().sideResizing).toBe(false);
    st.setSideResizing(true);
    st.close();
    expect(useReader.getState().sideResizing).toBe(false);
  });
});
