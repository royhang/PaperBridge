import { STYLE_IDS, type Accent, type StyleId } from './types';

export type Mode = 'system' | 'light' | 'dark';

/** 论文纸：跟随风格、六种现成的、自己调。前几个名字沿用旧版，别的设备上的旧版本同步过去也认得。 */
export const PAPERS = [
  { id: 'auto', name: '跟随风格' },
  { id: 'original', name: '白' },
  { id: 'parchment', name: '羊皮纸' },
  { id: 'green', name: '豆沙绿' },
  { id: 'dim', name: '柔光灰' },
  { id: 'dark', name: '夜间' },
  { id: 'custom', name: '自己调' },
] as const;
export type PaperId = (typeof PAPERS)[number]['id'];

/** 滚动条粗细（同时决定滑块最小长度）。 */
export const SCROLLBAR_SIZES = ['thin', 'normal', 'wide'] as const;
export type ScrollbarSize = (typeof SCROLLBAR_SIZES)[number];

/** 滚动条未悬停时的显眼程度。 */
export const SCROLLBAR_TONES = ['soft', 'normal', 'strong'] as const;
export type ScrollbarTone = (typeof SCROLLBAR_TONES)[number];

/** 顶栏颜色：不上色、主题色、淡主题色、深色，或者自己调的一种颜色。 */
export type TopChoice = 'none' | 'accent' | 'tint' | 'dark' | { l: number; c: number; h: number };
const NAMED_TOPS = ['none', 'accent', 'tint', 'dark'] as const;

/** 每种风格的界面字体：黑体、宋体、楷体、等宽，或用户指定的本机字体名。 */
export const UI_FONT_PRESETS = ['sans', 'serif', 'kai', 'mono'] as const;
export type UiFontPreset = (typeof UI_FONT_PRESETS)[number];
export type UiFontChoice = UiFontPreset | { custom: string };

/** 过滤自定义字体名称，仅保留安全的字体族名列表。 */
export function sanitizeFontName(raw: string): string {
  return raw
    .split(/[,，]/)
    .map((part) => part.replace(/['"\\;{}()/*<>@:\r\n\t]/g, '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(0, 4)
    .join(', ')
    .slice(0, 80);
}

/** 每种风格各记各的配色与界面字体。没有的项跟随风格。 */
export interface Tune {
  accent?: Accent;
  base?: { h: number; c: number };
  top?: TopChoice;
  font?: UiFontChoice;
}

export interface Look {
  style: StyleId;
  tunes: Partial<Record<StyleId, Tune>>;
  /** 自己调的论文纸：色相、深浅（0–60 是浅色纸，60 以上是深色纸） */
  paper: { h: number; depth: number };
  /** 阅读界面跟着纸色走。null 是跟随风格。 */
  followPaper: boolean | null;
  /** 深色纸上的图片：照片保持原色、图表反色 / 都保持原色 / 都反色 */
  figures: 'auto' | 'keep' | 'invert';
  /** 裁掉页边 */
  crop: boolean;
  marks: 'auto' | 'fill' | 'line';
  readFont: 'auto' | 'sans' | 'serif' | 'kai';
  /** 译文和问答的行距，0 是跟随风格 */
  readLead: number;
  uiScale: number;
  density: 'compact' | 'normal' | 'roomy';
  /** 圆角，1 是风格本来的 */
  corner: number;
  scrollbarSize: ScrollbarSize;
  scrollbarTone: ScrollbarTone;
  motion: 'full' | 'less' | 'off';
}

export const DEFAULT_LOOK: Look = {
  style: 'classic',
  tunes: {},
  paper: { h: 95, depth: 24 },
  followPaper: null,
  figures: 'auto',
  crop: true,
  marks: 'auto',
  readFont: 'auto',
  readLead: 0,
  uiScale: 1,
  density: 'normal',
  corner: 1,
  scrollbarSize: 'normal',
  scrollbarTone: 'normal',
  motion: 'full',
};

const num = (v: unknown, min: number, max: number, fallback: number) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;
const oneOf = <T>(v: unknown, list: readonly T[], fallback: T) => (list.includes(v as T) ? (v as T) : fallback);
const obj = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : null);

function readTune(raw: unknown): Tune {
  const t = obj(raw);
  const out: Tune = {};
  const accent = obj(t?.accent);
  const base = obj(t?.base);
  const top = obj(t?.top);
  const font = obj(t?.font);
  if (accent) out.accent = { h: num(accent.h, 0, 360, 260), s: num(accent.s, 0, 1.6, 1) };
  if (base) out.base = { h: num(base.h, 0, 360, 260), c: num(base.c, 0, 0.05, 0.01) };
  if (top) out.top = { l: num(top.l, 0, 100, 30), c: num(top.c, 0, 0.25, 0.02), h: num(top.h, 0, 360, 260) };
  else if (NAMED_TOPS.includes(t?.top as (typeof NAMED_TOPS)[number])) out.top = t!.top as (typeof NAMED_TOPS)[number];
  if (font && typeof font.custom === 'string') {
    const clean = sanitizeFontName(font.custom);
    if (clean) out.font = { custom: clean };
  } else if (UI_FONT_PRESETS.includes(t?.font as UiFontPreset)) {
    out.font = t!.font as UiFontPreset;
  }
  return out;
}

/** 存储里、备份文件里读出来的外观设置可能缺项或者来自别的版本，逐项核对后再用。 */
export function readLook(raw: unknown): Look {
  const r = obj(raw);
  if (!r) return DEFAULT_LOOK;
  const d = DEFAULT_LOOK;
  const tunes = obj(r.tunes) ?? {};
  const paper = obj(r.paper);
  return {
    style: oneOf(r.style, STYLE_IDS, d.style),
    tunes: Object.fromEntries(STYLE_IDS.filter((id) => tunes[id]).map((id) => [id, readTune(tunes[id])])),
    paper: { h: num(paper?.h, 0, 360, d.paper.h), depth: num(paper?.depth, 0, 100, d.paper.depth) },
    followPaper: typeof r.followPaper === 'boolean' ? r.followPaper : null,
    figures: oneOf(r.figures, ['auto', 'keep', 'invert'] as const, d.figures),
    crop: typeof r.crop === 'boolean' ? r.crop : d.crop,
    marks: oneOf(r.marks, ['auto', 'fill', 'line'] as const, d.marks),
    readFont: oneOf(r.readFont, ['auto', 'sans', 'serif', 'kai'] as const, d.readFont),
    readLead: r.readLead === 0 ? 0 : num(r.readLead, 1.4, 2.4, d.readLead),
    uiScale: num(r.uiScale, 0.85, 1.4, d.uiScale),
    density: oneOf(r.density, ['compact', 'normal', 'roomy'] as const, d.density),
    corner: num(r.corner, 0, 2, d.corner),
    scrollbarSize: oneOf(r.scrollbarSize, SCROLLBAR_SIZES, d.scrollbarSize),
    scrollbarTone: oneOf(r.scrollbarTone, SCROLLBAR_TONES, d.scrollbarTone),
    motion: oneOf(r.motion, ['full', 'less', 'off'] as const, d.motion),
  };
}
