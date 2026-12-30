import { beforeAll, describe, expect, it } from 'vitest';
import { contrast, mix } from '../color';
import { DEFAULT_LOOK, PAPERS, type Look, type PaperId, type Tune } from '../look';
import { resolveTheme, type Vars } from '../resolve';
import { STYLES } from '../styles';
import { loadMaterial } from '../styles/material';
import { STYLE_IDS, type StyleId } from '../types';

const env = { systemDark: false, touch: false, reducedMotion: false };

const theme = (style: StyleId, dark: boolean, tune?: Tune, look: Partial<Look> = {}, paper: PaperId = 'auto') =>
  resolveTheme(
    { mode: dark ? 'dark' : 'light', paper, readSize: 15, look: { ...DEFAULT_LOOK, ...look, style, tunes: tune ? { [style]: tune } : {} } },
    env,
  );

/** 半透明的颜色盖在底色上以后实际看到的颜色。 */
function over(color: string, ground: string): string {
  if (color === 'transparent') return ground;
  const m = /^rgba\((\d+), (\d+), (\d+), ([\d.]+)\)$/.exec(color);
  if (!m) return color;
  const hex = `#${m.slice(1, 4).map((v) => Number(v).toString(16).padStart(2, '0')).join('')}`;
  return mix(ground, hex, Number(m[4]));
}

const SURFACES = ['--bar', '--side', '--main', '--panel', '--pop'];

function problems(v: Vars): string[] {
  const out: string[] = [];
  const base = v['--desk'].startsWith('#') ? v['--desk'] : v['--bg'];
  const ground = (name: string, under = base) => over(v[name], under);
  const check = (ink: string, on: string, min: number, label: string) => {
    const ratio = contrast(over(v[ink], on), on);
    if (ratio < min) out.push(`${ink} 在 ${label} 上只有 ${ratio.toFixed(2)}，要 ${min}`);
  };
  for (const s of SURFACES) {
    const g = ground(s);
    check('--ink', g, 7, s);
    check('--ink-2', g, 4.5, s);
    check('--ink', over(v['--hover'], g), 7, `${s} 悬停`);
    check('--ink', over(v['--fill'], g), 7, `${s} 上的控件`);
    check('--accent', g, 4.5, s);
    check('--err', g, 4.5, s);
    check('--select-ink', over(v['--select'], g), 4.5, `${s} 上的选中`);
    check('--second-ink', over(v['--second'], g), 4.5, `${s} 上的次按钮`);
    check('--ask-ink', over(v['--ask-bg'], g), 4.5, `${s} 上的提问`);
    check('--seg-ink', over(v['--seg-on'], over(v['--seg-bg'], g)), 4.5, `${s} 上的分段`);
  }
  check('--tab-ink', ground('--panel'), 4.5, '--panel');
  check('--primary-ink', v['--primary'], 4.5, '--primary');
  check('--invert-ink', v['--invert'], 7, '--invert');
  for (const k of ['ok', 'warn', 'err']) check(`--${k}`, v[`--${k}-bg`], 4.5, `--${k}-bg`);
  const top = ground('--top');
  check('--top-ink', top, 4.5, '--top');
  check('--top-ink-2', top, 4.5, '--top');
  check('--top-err', top, 4.5, '--top');
  check('--top-err', over(v['--top-hover'], top), 4.5, '--top 悬停');
  check('--top-ink', over(v['--top-hover'], top), 4.5, '--top 悬停');
  check('--top-ink', over(v['--top-fill'], top), 4.5, '--top 上的控件');
  check('--top-select-ink', over(v['--top-select'], top), 4.5, '--top 上的选中');
  check('--tab-doc-ink', over(v['--tab-doc'], top), 4.5, '正在看的标签');
  check('--top-seg-ink', over(v['--top-seg-on'], over(v['--top-fill'], top)), 4.5, '--top 上的分段');
  check('--top-primary-ink', over(v['--top-primary'], top), 4.5, '--top-primary');
  check('--paper-ink', v['--paper'], 7, '--paper');
  check('--paper-ink-2', v['--paper'], 4.5, '--paper');
  return out;
}

beforeAll(loadMaterial);

describe.each(STYLE_IDS)('%s 的字都看得清', (id) => {
  const def = STYLES[id];

  it.each([false, true])('现成的主题色（深色：%s）', (dark) => {
    const accents = def.accents.length ? def.accents : [undefined];
    for (const a of accents) {
      expect(problems(theme(id, dark, a && { accent: { h: a.h, s: a.s } }).vars), a?.name).toEqual([]);
    }
  });

  it.each([false, true])('随便怎么调颜色（深色：%s）', (dark) => {
    for (let h = 0; h < 360; h += 20) {
      for (const s of [0, 0.5, 1.6]) {
        const tune: Tune = {
          ...(def.accents.length ? { accent: { h, s: def.tunes.strength ? s : 1 } } : {}),
          ...(def.tunes.base ? { base: { h: (h + 140) % 360, c: 0.03 * (s / 1.6) } } : {}),
        };
        expect(problems(theme(id, dark, tune).vars), JSON.stringify(tune)).toEqual([]);
      }
    }
  });

  it.runIf(def.tunes.top).each([false, true])('随便怎么调顶栏（深色：%s）', (dark) => {
    const tops: Tune['top'][] = ['none', 'accent', 'tint', 'dark'];
    for (let l = 0; l <= 100; l += 5) for (const h of [20, 100, 200, 300]) tops.push({ l, c: 0.09, h });
    for (const top of tops) expect(problems(theme(id, dark, { top }).vars), JSON.stringify(top)).toEqual([]);
  });

  it('每种论文纸，浅色和深色界面都试', () => {
    for (const { id: paper } of PAPERS) {
      for (const dark of [false, true]) {
        for (const depth of paper === 'custom' ? [0, 30, 60, 61, 80, 100] : [24]) {
          const t = theme(id, dark, undefined, { paper: { h: 140, depth }, followPaper: true }, paper);
          expect(problems(t.reader ? { ...t.vars, ...t.reader.vars } : t.vars), `${paper} ${depth}`).toEqual([]);
        }
      }
    }
  });
});

describe('滚动条对比度与档位', () => {
  it('默认档位在所有风格的桌面与面板底色上清晰可见，且柔和 < 清晰 < 醒目', () => {
    const ratioOf = (v: Vars, token: string, surface: '--desk' | '--panel') => {
      const base = v['--desk'].startsWith('#') ? v['--desk'] : v['--bg'];
      const g = over(v[surface], base);
      return contrast(over(v[token], g), g);
    };
    for (const id of STYLE_IDS) {
      for (const dark of [false, true]) {
        const soft = theme(id, dark, undefined, { scrollbarTone: 'soft' }).vars;
        const normal = theme(id, dark, undefined, { scrollbarTone: 'normal' }).vars;
        const strong = theme(id, dark, undefined, { scrollbarTone: 'strong' }).vars;
        for (const surface of ['--desk', '--panel'] as const) {
          const label = `${id} dark=${dark} ${surface}`;
          const idleSoft = ratioOf(soft, '--scroll-thumb', surface);
          const idleNormal = ratioOf(normal, '--scroll-thumb', surface);
          const idleStrong = ratioOf(strong, '--scroll-thumb', surface);
          expect(idleNormal, `${label} idle`).toBeGreaterThanOrEqual(2.0);
          expect(ratioOf(normal, '--scroll-thumb-hover', surface), `${label} hover`).toBeGreaterThanOrEqual(3.0);
          expect(ratioOf(normal, '--scroll-thumb-active', surface), `${label} active`).toBeGreaterThanOrEqual(4.5);
          expect(idleSoft, `${label} soft<normal`).toBeLessThan(idleNormal);
          expect(idleNormal, `${label} normal<strong`).toBeLessThan(idleStrong);
        }
      }
    }
  });
});
