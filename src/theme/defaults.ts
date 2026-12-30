import { contrast, fade, fromHex, mix, ok, readable } from './color';
import type { ScrollbarTone } from './look';
import type { Colors, CoreColors, OptionalColors, Shape } from './types';

export const SANS = `-apple-system, BlinkMacSystemFont, 'PingFang SC', 'Segoe UI', 'Microsoft YaHei UI', 'Microsoft YaHei', 'Noto Sans SC', 'Noto Sans CJK SC', sans-serif`;
export const SERIF = `'STIX Two Text Variable', 'Source Han Serif SC', 'Noto Serif SC', 'Noto Serif CJK SC', 'Songti SC', 'PB Noto Serif SC', serif`;
export const KAI = `'STIX Two Text Variable', 'Kaiti SC', 'STKaiti', 'KaiTi', 'LXGW WenKai', 'PB Noto Serif SC', serif`;
export const MONO = `ui-monospace, SFMono-Regular, Menlo, Consolas, 'Noto Sans Mono CJK SC', monospace`;

export const DEFAULT_SHAPE: Shape = {
  rCtl: 8,
  rBtn: 8,
  rField: 9,
  rRow: 8,
  rItem: 8,
  rBox: 12,
  rCard: 12,
  rDialog: 16,
  rPane: 20,
  rChip: 8,
  rCheck: 5,
  rSeg: 6,
  rPage: 2,

  h: 32,
  hRow: 34,
  hItem: 62,
  hBar: 54,
  hTop: 54,
  hHead: 54,

  padBtn: 15,
  padTool: 7,
  padPane: 24,
  padMain: 24,
  padDesk: 24,
  gap: 0,

  icon: 18,
  iconW: 1.75,
  edgeW: 0,
  lineW: 0,

  fs1: 13,
  fs2: 14,
  fs3: 16,
  fs4: 21,
  fsTitle: 15,
  fsItem: 15,
  lead: 1.8,
  w: 400,
  w2: 500,
  w3: 600,
  wItem: 500,
  fontUi: SANS,
  fontHead: SANS,
  fontQuote: SERIF,

  segPad: 3,
  segGap: 0,
  segX: 13,
  tabLine: 0,
  swW: 38,
  swH: 22,
  swDotOff: 16,
  swDotOn: 16,
  swEdge: 0,

  askPad: '0',
  askR: '0',
  askAlign: 'flex-start',
  askW: 600,

  t1: 140,
  t2: 200,
  t3: 300,
  ease: 'cubic-bezier(0.3, 0, 0.2, 1)',
  easeOut: 'cubic-bezier(0.16, 1, 0.3, 1)',
  popFrom: 'translateY(-4px) scale(0.98)',
};

const NONE = 'transparent';
const NO_SHADOW = '0 0 transparent';

const DOTS = {
  light: { dotRed: '#d64d48', dotOrange: '#e07b2c', dotYellow: '#e3ae00', dotGreen: '#3da863', dotBlue: '#4a8fe0', dotPink: '#e0608f', dotPurple: '#8a6bd6' },
  dark: { dotRed: '#ec8680', dotOrange: '#eda262', dotYellow: '#e3bd4a', dotGreen: '#6cc58a', dotBlue: '#7db1ee', dotPink: '#ee8db0', dotPurple: '#ad95ea' },
};

const STATUS = {
  light: { ok: '#2c7a49', okBg: '#e6f4e9', warn: '#8a5a05', warnBg: '#fcf1d8', err: '#b5332d', errBg: '#fbe9e7' },
  dark: { ok: '#8fd0a4', okBg: '#22352a', warn: '#e5bd6a', warnBg: '#3b3120', err: '#f19a93', errBg: '#3f2927' },
};

const SCROLL_ALPHAS: Record<ScrollbarTone, { light: [number, number, number]; dark: [number, number, number] }> = {
  soft: { light: [0.26, 0.42, 0.58], dark: [0.24, 0.38, 0.54] },
  normal: { light: [0.42, 0.58, 0.74], dark: [0.38, 0.54, 0.70] },
  strong: { light: [0.58, 0.74, 0.88], dark: [0.54, 0.70, 0.85] },
};

export function scrollColors(ink: string, dark: boolean, tone: ScrollbarTone = 'normal') {
  const [idle, hover, active] = SCROLL_ALPHAS[tone][dark ? 'dark' : 'light'];
  const tint = (a: number) => (ink.startsWith('#') ? fade(ink, a) : ink);
  return {
    scrollThumb: tint(idle),
    scrollThumbHover: tint(hover),
    scrollThumbActive: tint(active),
  };
}

export function completeColors(core: CoreColors & Partial<OptionalColors>, dark: boolean): Colors {
  const mode = dark ? 'dark' : 'light';
  const line = core.line ?? NONE;
  const primary = core.primary ?? core.accent;
  const segOn = core.segOn ?? core.select;
  const segInk = core.segInk ?? core.selectInk;
  const err = core.err ?? STATUS[mode].err;
  const top = core.top ?? core.bar;
  const topHover = core.topHover ?? core.hover;
  const topGrounds = [top];
  const hoverMatch = /^rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)$/.exec(topHover);
  if (top.startsWith('#') && hoverMatch) {
    const hoverHex = `#${hoverMatch.slice(1, 4).map((v) => Number(v).toString(16).padStart(2, '0')).join('')}`;
    topGrounds.push(mix(top, hoverHex, Number(hoverMatch[4])));
  } else if (topHover.startsWith('#')) {
    topGrounds.push(topHover);
  }
  const topErr =
    core.topErr ??
    (top.startsWith('#') && err.startsWith('#') && topGrounds.some((g) => contrast(err, g) < 4.5)
      ? readable(fromHex(err), topGrounds, 4.5)
      : err);
  return {
    top: core.bar,
    topInk: core.ink,
    topInk2: core.ink2,
    topHover: core.hover,
    topFill: core.segBg ?? core.fill,
    topSelect: core.select,
    topSelectInk: core.selectInk,
    topSegOn: segOn,
    topSegInk: segInk,
    topPrimary: primary,
    topPrimaryInk: core.primaryInk,
    hoverOn: contrast(core.primaryInk, '#000000') > contrast(core.primaryInk, '#ffffff') ? 'rgba(0, 0, 0, 0.13)' : 'rgba(255, 255, 255, 0.2)',
    topLine: line,
    topAccent: core.accent,
    topErr,
    line,
    rule: NONE,
    edge: NONE,
    primary,
    second: core.fill,
    secondInk: core.ink,
    chip: core.fill,
    chipLine: NONE,
    segBg: core.fill,
    segOn,
    segInk,
    segLine: NONE,
    segShadow: NO_SHADOW,
    tabInk: core.ink,
    swOff: core.fill2,
    swDot: '#ffffff',
    askBg: NONE,
    askInk: core.ink,
    askLine: NONE,
    star: DOTS[mode].dotYellow,
    progress: core.accent,
    selection: core.accent.startsWith('#') ? fade(core.accent, dark ? 0.34 : 0.22) : ok(60, 0.1, 250, 0.3),
    ...scrollColors(core.ink, dark, 'normal'),
    ...DOTS[mode],
    ...STATUS[mode],
    shPane: NO_SHADOW,
    shPage: NO_SHADOW,
    shField: NO_SHADOW,
    shBox: NO_SHADOW,
    ...core,
  };
}
