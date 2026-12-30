import { contrast, fade, fromHex, inkOn, mix, ok, readable } from './color';
import { completeColors, DEFAULT_SHAPE, KAI, MONO, SANS, scrollColors, SERIF } from './defaults';
import { sanitizeFontName, type Look, type Mode, type PaperId, type ScrollbarTone, type TopChoice, type Tune, type UiFontChoice } from './look';
import { paperVars, resolvePaper } from './paper';
import { STYLES } from './styles';
import { materialRoles } from './styles/material';
import type { Accent, Colors, Layout, Palette, Shape, StyleDef, StyleId } from './types';

export interface ThemeInput {
  mode: Mode;
  paper: PaperId;
  readSize: number;
  look: Look;
}

export interface Env {
  systemDark: boolean;
  /** 触屏：按钮和行高要够手指点 */
  touch: boolean;
  reducedMotion: boolean;
}

export type Vars = Record<string, string>;

export interface Theme {
  style: StyleId;
  dark: boolean;
  paperDark: boolean;
  layout: Layout;
  /** 有没有动画 */
  animated: boolean;
  figures: Look['figures'];
  crop: boolean;
  vars: Vars;
  /** 阅读界面跟着纸色走时，阅读页自己的一套颜色 */
  reader: { dark: boolean; vars: Vars } | null;
  /** 顶栏颜色，手机和平板的状态栏跟着它 */
  chrome: string;
}

const kebab = (key: string) => `--${key.replace(/([a-z])([A-Z0-9])/g, '$1-$2').toLowerCase()}`;
const px = (v: number) => `${Math.round(v * 100) / 100}px`;

export const isDark = (mode: Mode, systemDark: boolean) => mode === 'dark' || (mode === 'system' && systemDark);

export const accentOf = (style: StyleDef, tune?: Tune): Accent => tune?.accent ?? style.accents[0] ?? { h: 260, s: 0 };

type Tinted = Exclude<TopChoice, 'none'>;

export function topGround(choice: Tinted, accent: Accent, dark: boolean): string {
  if (choice === 'accent') return dark ? ok(37, 0.085 * accent.s, accent.h) : ok(45, 0.125 * accent.s, accent.h);
  if (choice === 'tint') return dark ? ok(29, 0.035 * accent.s, accent.h) : ok(89, 0.045 * accent.s, accent.h);
  if (choice === 'dark') return dark ? ok(15, 0.008, 258) : ok(30, 0.013, 258);
  return ok(dark ? Math.min(choice.l, 42) : choice.l, choice.c, choice.h);
}

function topColors(choice: Tinted, colors: Colors, accent: Accent, dark: boolean, layout: Layout): Partial<Colors> {
  const ground = topGround(choice, accent, dark);
  const ink = inkOn(ground, fromHex(ground).h);
  const soft = mix(ink, ground, 0.24);
  const joined = layout.nav === 'tabs';
  // 悬停和选中要在底色上再垫一层。对比有余量时垫字的颜色；中等深浅的底色没有余量，改垫反方向的，字只会更清楚。
  const spare = contrast(ink, ground) > 10.5;
  const bright = contrast(ink, '#000000') > contrast(ink, '#ffffff');
  const wash = (a: number) => (spare ? fade(ink, a) : bright ? fade('#000000', a * 1.3) : fade('#ffffff', a * 2.6));
  const topHover = wash(0.1);
  const hoverMatch = /^rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)$/.exec(topHover);
  const topGrounds = hoverMatch
    ? [ground, mix(ground, `#${hoverMatch.slice(1, 4).map((v) => Number(v).toString(16).padStart(2, '0')).join('')}`, Number(hoverMatch[4]))]
    : [ground];
  const errTry = readable(bright ? { l: 76, c: 0.11, h: 22 } : { l: 48, c: 0.17, h: 25 }, topGrounds, 4.5);
  const topErr = topGrounds.every((g) => contrast(errTry, g) >= 4.5) ? errTry : ink;
  return {
    top: ground,
    topInk: ink,
    topInk2: contrast(soft, ground) >= 4.5 ? soft : ink,
    topHover,
    topFill: wash(0.12),
    topSelect: joined ? colors.bar : wash(0.2),
    topSelectInk: joined ? colors.ink : ink,
    topSegOn: wash(0.2),
    topSegInk: ink,
    topPrimary: ink,
    topPrimaryInk: ground,
    topLine: 'transparent',
    topAccent: ink,
    topErr,
  };
}

const DENSITY = { compact: { h: -3, row: -3, item: -6, bar: -4 }, normal: { h: 0, row: 0, item: 0, bar: 0 }, roomy: { h: 4, row: 5, item: 10, bar: 6 } };
const SCROLLBAR_SIZE = {
  thin: { w: 9, pad: 2, min: 40, ff: 'thin' },
  normal: { w: 12, pad: 2, min: 52, ff: 'auto' },
  wide: { w: 15, pad: 2, min: 64, ff: 'auto' },
} as const;
const FONTS = { sans: SANS, serif: SERIF, kai: KAI };
const UI_FONTS = { sans: SANS, serif: SERIF, kai: KAI, mono: MONO };

function resolveUiFont(choice: UiFontChoice | undefined, fallback: string): string | null {
  if (!choice) return null;
  if (typeof choice === 'string') return UI_FONTS[choice];
  const clean = sanitizeFontName(choice.custom);
  if (!clean) return null;
  const quoted = clean
    .split(', ')
    .map((name) => `'${name}'`)
    .join(', ');
  return `${quoted}, ${fallback}`;
}

function shapeVars(style: StyleDef, input: ThemeInput, env: Env): Vars {
  const { look } = input;
  const s: Shape = { ...DEFAULT_SHAPE, ...style.shape };
  const d = DENSITY[look.density];
  const grow = look.uiScale;
  const out: Vars = {};
  const height = (v: number, extra: number, least: number) => {
    const scaled = v * (1 + (grow - 1) * 0.6) + extra;
    return px(env.touch ? Math.max(least, scaled + 4) : scaled);
  };
  for (const [key, value] of Object.entries(s)) {
    if (typeof value === 'string') out[kebab(key)] = value;
    else if (/^r[A-Z]/.test(key)) out[kebab(key)] = px(value * look.corner);
    else if (/^fs/.test(key)) out[kebab(key)] = px(value * grow);
    else if (/^w\d?$|^wItem$|^askW$|^lead$|^iconW$/.test(key)) out[kebab(key)] = String(value);
    else if (/^t\d$/.test(key)) out[kebab(key)] = `${env.reducedMotion || look.motion === 'off' ? 0 : look.motion === 'less' ? Math.min(value, 120) : value}ms`;
    else out[kebab(key)] = px(value);
  }
  out['--h'] = height(s.h, d.h, 36);
  out['--h-row'] = height(s.hRow, d.row, 40);
  out['--h-item'] = height(s.hItem, d.item, 48);
  out['--h-bar'] = height(s.hBar, d.bar, 48);
  out['--h-top'] = height(s.hTop, d.bar, 46);
  out['--h-head'] = height(s.hHead, d.bar, 46);
  if (look.motion === 'less' || env.reducedMotion) out['--pop-from'] = 'none';
  const customFont = resolveUiFont(look.tunes[style.id]?.font, s.fontUi);
  const fontUi = customFont ?? s.fontUi;
  const fontHead = customFont ?? s.fontHead;
  out['--font-ui'] = fontUi;
  out['--font-head'] = fontHead;
  out['--font-read'] = look.readFont === 'auto' ? fontUi : FONTS[look.readFont];
  out['--fs-read'] = px(input.readSize);
  out['--font-mono'] = MONO;
  if (look.readLead) out['--lead'] = String(look.readLead);
  const sb = SCROLLBAR_SIZE[look.scrollbarSize];
  out['--scroll-w'] = px(sb.w);
  out['--scroll-pad'] = px(sb.pad);
  out['--scroll-min'] = px(sb.min);
  out['--scroll-ff'] = sb.ff;
  return out;
}

/** tint 是纸的颜色：阅读界面跟着纸色走时，底色和最亮的面都带一点它。 */
function colorsFor(style: StyleDef, tune: Tune | undefined, dark: boolean, tint?: { h: number; c: number }, scrollbarTone: ScrollbarTone = 'normal'): Colors {
  const accent = accentOf(style, tune);
  const base = tint ? { h: tint.h, c: Math.min(0.028, tint.c * 0.7) } : tune?.base;
  const p: Palette = { dark, h: accent.h, s: accent.s, nh: base?.h, nc: base?.c, white: tint ? ok(98.6, Math.min(0.016, tint.c * 0.5), tint.h) : '#ffffff' };
  if (style.id === 'material') p.material = materialRoles(accent.h, dark, base?.h);
  const completed = completeColors(style.colors(p), dark);
  const colors = { ...completed, ...scrollColors(completed.ink, dark, scrollbarTone) };
  const top = tune?.top ?? style.top ?? 'none';
  return top === 'none' || !style.tunes.top ? colors : { ...colors, ...topColors(top, colors, accent, dark, style.layout) };
}

function colorVars(colors: Colors): Vars {
  return Object.fromEntries(Object.entries(colors).map(([k, v]) => [kebab(k), v]));
}

/** 选主题色时那个圆点的颜色：就是换上以后按钮的颜色。 */
export function accentSwatch(id: StyleId, accent: Accent, dark: boolean): string {
  return colorsFor(STYLES[id], { accent }, dark).primary;
}

/** 只要颜色和形状，不管布局：设置里的小样用它画。 */
export function previewVars(id: StyleId, input: ThemeInput, env: Env): Vars {
  const style = STYLES[id];
  const dark = isDark(input.mode, env.systemDark);
  const colors = colorsFor(style, input.look.tunes[id], dark, undefined, input.look.scrollbarTone);
  const paper = resolvePaper(input.paper, input.look.paper, colors, dark);
  return { ...shapeVars(style, input, env), ...colorVars(colors), ...paperVars(paper, id === 'ink') };
}

export function resolveTheme(input: ThemeInput, env: Env): Theme {
  const { look } = input;
  const style = STYLES[look.style];
  const tune = look.tunes[look.style];
  const dark = isDark(input.mode, env.systemDark);
  const gray = look.style === 'ink';
  const colors = colorsFor(style, tune, dark, undefined, look.scrollbarTone);
  const paper = resolvePaper(input.paper, look.paper, colors, dark);
  const page = paperVars(paper, gray);
  const vars = { ...shapeVars(style, input, env), ...colorVars(colors), ...page };

  const follow = (look.followPaper ?? look.style === 'classic') && input.paper !== 'auto' && !gray;
  let reader: Theme['reader'] = null;
  if (follow) {
    const tint = fromHex(paper.color);
    // 深色纸把周围也变暗。反过来不成立：选了深色界面的人，不想因为纸浅周围就亮起来
    const around = dark || paper.dark;
    reader = { dark: around, vars: { ...colorVars(colorsFor(style, tune, around, tint.c > 0.008 ? tint : undefined, look.scrollbarTone)), ...page } };
  }
  // 正在看的论文，标签和下面的工具栏连成一片
  vars['--tab-doc'] = (reader?.vars ?? vars)['--top-select'];
  vars['--tab-doc-ink'] = (reader?.vars ?? vars)['--top-select-ink'];

  return {
    style: look.style,
    dark,
    paperDark: paper.dark,
    layout: look.marks === 'auto' ? style.layout : { ...style.layout, marks: look.marks },
    animated: vars['--t-2'] !== '0ms',
    figures: look.figures,
    crop: look.crop,
    vars,
    reader,
    chrome: colors.top.startsWith('#') ? colors.top : colors.desk,
  };
}

