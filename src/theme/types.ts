import type { TopChoice } from './look';

export const STYLE_IDS = ['classic', 'plain', 'material', 'float', 'book', 'work', 'ink'] as const;
export type StyleId = (typeof STYLE_IDS)[number];

/** 布局。风格给默认值，界面按它决定摆法。 */
export interface Layout {
  /** 主导航：顶部标签页 / 一条顶栏 / 左侧竖栏 */
  nav: 'tabs' | 'bar' | 'rail';
  /** 目录和右栏：贴边 / 圆角分区 / 浮在论文上 */
  dock: 'flat' | 'pane' | 'float';
  /** 阅读工具栏：横贯整个窗口 / 只在论文上方 */
  bar: 'full' | 'main';
  /** 页码、缩放、标注：放在工具栏里 / 竖着放在纸边 */
  tools: 'bar' | 'strip';
  /** 论文标题在工具栏的左边还是中间（用标签页导航时不显示） */
  title: 'start' | 'center';
  /** 工具按钮画图标还是写字 */
  labels: 'icon' | 'text';
  icons: 'line' | 'material';
  /** 底部翻页条，整行翻，不把一行字切成两半 */
  pager: boolean;
  /** 窗口底部的状态栏 */
  status: boolean;
  /** 高亮：涂底色 / 画下划线 */
  marks: 'fill' | 'line';
}

/** 颜色。每种风格必须给全的。 */
export interface CoreColors {
  /** 窗口底色 */
  bg: string;
  /** 阅读工具栏、文库工具栏 */
  bar: string;
  /** 目录、分类树 */
  side: string;
  /** 文库列表、笔记、设置内容 */
  main: string;
  /** 右栏、详情 */
  panel: string;
  /** 论文背后 */
  desk: string;
  /** 菜单、弹窗 */
  pop: string;
  /** 输入框 */
  field: string;
  /** 正文、次要文字、只作装饰的浅字（图标、分隔符） */
  ink: string;
  ink2: string;
  ink3: string;
  /** 控件底和深一档的控件底 */
  fill: string;
  fill2: string;
  /** 鼠标移上去叠的一层 */
  hover: string;
  /** 选中 */
  select: string;
  selectInk: string;
  accent: string;
  primaryInk: string;
  /** 菜单、弹窗里的分隔线 */
  rule2: string;
  /** 弹窗背后的遮罩 */
  scrim: string;
  /** 提示条 */
  invert: string;
  invertInk: string;
  /** 跟随风格时的论文纸 */
  paper: string;
  paperInk: string;
  shPop: string;
  shDialog: string;
}

/** 颜色。不写就用 defaults.ts 里的默认值。 */
export interface OptionalColors {
  /** 顶栏（标签页那一条、单栏导航、侧边导航、浮岛）。顶栏颜色单独可调，所以是独立的一组。 */
  top: string;
  topInk: string;
  topInk2: string;
  topHover: string;
  topFill: string;
  topSelect: string;
  topSelectInk: string;
  topSegOn: string;
  topSegInk: string;
  topPrimary: string;
  topPrimaryInk: string;
  /** 主按钮上，鼠标移上去叠的一层。默认往离字色更远的方向走，字只会更清楚 */
  hoverOn: string;
  topLine: string;
  topAccent: string;
  topErr: string;
  /** 分区之间的线、行与行之间的线、控件描边 */
  line: string;
  rule: string;
  edge: string;
  primary: string;
  second: string;
  secondInk: string;
  chip: string;
  chipLine: string;
  segBg: string;
  segOn: string;
  segInk: string;
  segLine: string;
  segShadow: string;
  tabInk: string;
  swOff: string;
  swDot: string;
  /** 提问气泡 */
  askBg: string;
  askInk: string;
  askLine: string;
  star: string;
  progress: string;
  selection: string;
  scrollThumb: string;
  scrollThumbHover: string;
  scrollThumbActive: string;
  dotRed: string;
  dotOrange: string;
  dotYellow: string;
  dotGreen: string;
  dotBlue: string;
  dotPink: string;
  dotPurple: string;
  ok: string;
  okBg: string;
  warn: string;
  warnBg: string;
  err: string;
  errBg: string;
  shPane: string;
  shPage: string;
  shField: string;
  shBox: string;
}

export type Colors = CoreColors & OptionalColors;

/** 形状、尺寸、字和动效。数字的单位是 px，时间是 ms。 */
export interface Shape {
  rCtl: number;
  rBtn: number;
  rField: number;
  rRow: number;
  rItem: number;
  rBox: number;
  rCard: number;
  rDialog: number;
  rPane: number;
  rChip: number;
  rCheck: number;
  rSeg: number;
  rPage: number;

  /** 按钮和输入框、目录和菜单的一行、文库的一行、阅读工具栏、顶栏、右栏的标签行 */
  h: number;
  hRow: number;
  hItem: number;
  hBar: number;
  hTop: number;
  hHead: number;

  padBtn: number;
  padTool: number;
  /** 右栏内容、文库工具栏、论文四周 */
  padPane: number;
  padMain: number;
  padDesk: number;
  /** 分区之间的空隙 */
  gap: number;

  icon: number;
  iconW: number;
  edgeW: number;
  lineW: number;

  fs1: number;
  fs2: number;
  fs3: number;
  fs4: number;
  fsTitle: number;
  fsItem: number;
  lead: number;
  w: number;
  w2: number;
  w3: number;
  wItem: number;
  fontUi: string;
  fontHead: string;
  fontQuote: string;

  segPad: number;
  segGap: number;
  segX: number;
  tabLine: number;
  swW: number;
  swH: number;
  swDotOff: number;
  swDotOn: number;
  swEdge: number;

  askPad: string;
  askR: string;
  askAlign: 'flex-start' | 'flex-end';
  askW: number;

  /** 悬停、弹出、分区开合 */
  t1: number;
  t2: number;
  t3: number;
  ease: string;
  easeOut: string;
  /** 菜单弹出时从哪里长出来 */
  popFrom: string;
}

/** 算颜色时的输入。 */
export interface Palette {
  dark: boolean;
  /** 主题色：色相 0–359，浓淡 0–1.5（1 是这种风格的标准浓度） */
  h: number;
  s: number;
  /** 自己调的底色：色相和浓度。没调过就是 undefined。 */
  nh?: number;
  nc?: number;
  /** 浅色界面里最亮的面。平时就是纯白；阅读界面跟着纸色走时，带一点纸的颜色 */
  white: string;
  material?: MaterialRoles;
}

/** Material 3 的颜色角色，由主题色按 Google 的算法预先算好。 */
export type MaterialRole =
  | 'p' | 'op' | 'pc' | 'opc' | 'sc' | 'osc' | 'tc' | 'otc'
  | 's' | 's0' | 's1' | 's2' | 's3' | 's4' | 'on' | 'onv' | 'o' | 'ov' | 'is' | 'ios' | 'e' | 'ec';
export type MaterialRoles = Record<MaterialRole, string>;

export interface Accent {
  h: number;
  s: number;
}

export interface StyleDef {
  id: StyleId;
  name: string;
  desc: string;
  layout: Layout;
  /** 现成的主题色，第一个是默认。空数组表示这种风格不用主题色。 */
  accents: { name: string; h: number; s: number }[];
  /** 哪些可以调 */
  tunes: { strength: boolean; base: boolean; top: boolean; corner: boolean };
  /** 顶栏默认上什么色，不写就不上色 */
  top?: TopChoice;
  shape: Partial<Shape>;
  colors: (p: Palette) => CoreColors & Partial<OptionalColors>;
}
