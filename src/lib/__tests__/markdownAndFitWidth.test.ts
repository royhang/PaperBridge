import { afterEach, describe, expect, it } from 'vitest';
import { computeFitPreviewTransform, computeFitWidthScale } from '../fitWidth';
import { normaliseMath } from '../markdownPlugins';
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
});

describe('computeFitWidthScale & useReader fitWidth mode', () => {
  afterEach(() => {
    useReader.setState({ scale: 1.3, fitWidth: false, sideResizing: false });
  });

  it('computes single and dual column scales with clamping and hidden-tab guard', () => {
    expect(computeFitWidthScale({ viewerWidth: 0, pageWidth: 600, cols: 1 })).toBeNull();
    expect(computeFitWidthScale({ viewerWidth: 100, pageWidth: 600, cols: 1 })).toBeNull();
    expect(computeFitWidthScale({ viewerWidth: 936, pageWidth: 600, cols: 1 })).toBe(1.5);
    expect(computeFitWidthScale({ viewerWidth: 936, pageWidth: 600, cols: 1, maxScale: 1.3 })).toBe(1.3);
    // dual: (1250 - 36 - 14) / (2 * 600) = 1200 / 1200 = 1
    expect(computeFitWidthScale({ viewerWidth: 1250, pageWidth: 600, cols: 2 })).toBe(1);
    expect(computeFitWidthScale({ viewerWidth: 5000, pageWidth: 400, cols: 1 })).toBe(4);
    expect(computeFitWidthScale({ viewerWidth: 300, pageWidth: 1200, cols: 1 })).toBe(0.5);
  });

  it('keeps fitWidth sticky on applyFitScale and clears it on manual setScale', () => {
    const st = useReader.getState();
    st.setFitWidth(true);
    expect(useReader.getState().fitWidth).toBe(true);

    st.applyFitScale(1.424);
    expect(useReader.getState().scale).toBe(1.42);
    expect(useReader.getState().fitWidth).toBe(true);

    st.setScale(1.6);
    expect(useReader.getState().scale).toBe(1.6);
    expect(useReader.getState().fitWidth).toBe(false);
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
