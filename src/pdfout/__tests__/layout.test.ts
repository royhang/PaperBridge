import { describe, expect, it } from 'vitest';
import type { PageTextModel, RuleOp, ShowOp } from '../engine';
import { analyzePage, findGutters } from '../layout';
import { buildJob, type Job } from '../translatePdf';

let nextId = 1;
function makeOp(text: string, x: number, y: number, extra: Partial<ShowOp> = {}): ShowOp {
  const size = extra.size ?? 10;
  const index = extra.index ?? nextId++;
  return {
    index,
    owner: '',
    opIndex: index,
    id: `#${index}`,
    x,
    y,
    width: extra.width ?? Math.max(4, text.length * size * 0.45),
    size,
    rotated: false,
    fontRes: 'F1',
    baseFont: 'Times-Roman',
    text,
    op: 'Tj',
    tfSize: size,
    state: { Tc: 0, Tw: 0, Tz: 100, Ts: 0, Tr: 0, fill: [0, 0, 0] },
    trm: [size, 0, 0, size, x, y],
    raw: `(${text})`,
    ...extra,
  };
}

function makeModel(ops: ShowOp[], extra: Partial<PageTextModel> = {}): PageTextModel {
  return {
    pageIndex: 0,
    rotate: 0,
    view: [0, 0, 612, 792],
    ops,
    rules: [],
    graphics: [],
    formUses: {},
    ...extra,
  };
}

/**
 * Synthesizes an IEEE Transactions (TASE) first page:
 * - Centered 2-line 22pt title spanning the full page
 * - Centered 11pt author line spanning the full page
 * - Left column [48..300]: 9pt bold Abstract + Note to Practitioners + 8pt footnotes
 * - Right column [312..564] (12pt IEEE gutter!): 9pt bold continuation + centered small-caps "I. Introduction"
 *   + 28pt drop-cap "P" on line 2's baseline + small-caps "ETROLEUM" + 2 indented lines + full-width body lines
 *   (including one right-col line at the EXACT same baseline as a left-col Abstract line!)
 * - Full-width copyright + IEEE Xplore watermark at the bottom (6 full-width lines crossing the gutter)
 */
function buildIeeeFirstPage(headingSmallCapsText: string): { model: PageTextModel; dropCapOp: ShowOp } {
  const ops: ShowOp[] = [];
  const bold = { baseFont: 'Times-Bold', size: 9 };

  // Full-width centered title (2 lines, nearly equal width) & authors
  ops.push(makeOp('A Reinforcement Learning Based Large-Scale', 92, 735, { size: 22, width: 428 }));
  ops.push(makeOp('Refinery Production Scheduling Algorithm', 102, 710, { size: 22, width: 408 }));
  ops.push(makeOp('Yuandong Chen, Jinliang Ding, Senior Member, IEEE, and Qingda Chen, Member, IEEE', 112, 682, { size: 11, width: 388 }));

  // Left column [48..300]: Abstract (9pt bold, pitch 10.5pt)
  const abstractLines = [
    'Abstract—Refinery production scheduling is a mixed-integer',
    'programming problem, which exists the issue of combina-',
    'torial explosion. Thus, solving a large-scale refinery production',
    'scheduling problem is time-consuming. This article proposes an',
    'approximate solution framework based on reinforcement learning',
    '(RL) for large-scale long-time refinery production scheduling',
    'problems to rapidly obtain a satisfactory solution. In the pro-',
    'posed algorithm, the Proximal Policy Optimization algorithm',
    'is used to process the continuous action. To address the cold',
    'start issue of RL in refinery scheduling problem, we present',
    'an initialization method for the actor of agent, which utilizes',
    'the operation knowledge of tractable small-scale problems to',
    'initialize the actor network, and the agent is trained in the',
    'environment of large-scale problems. Hence, the convergence',
    'of the RL algorithm is greatly accelerated. In addition, the',
    'product flowrate concept is used to express the state, making', // y = 650 - 15*10.5 = 492.5 -> exact match with right col!
    'the scheduling agent scalable in terms of scheduling horizon.',
    'Experimental studies show, to large-scale refinery scheduling',
    'problems, the proposed algorithm can obtain better solutions',
    'than that of the CPLEX solver and the existing evolutionary',
    'algorithm in a much shorter solving time of the two methods.',
  ];
  abstractLines.forEach((line, i) => {
    const y = 650 - i * 10.5;
    ops.push(makeOp(line, 48, y, { ...bold, width: i === abstractLines.length - 1 ? 235 : 252 }));
  });

  // Left column footnotes (8pt, pitch 9.2pt — different pitch from right column)
  for (let i = 0; i < 14; i++) {
    ops.push(makeOp(`Manuscript received 27 June 2023; footnote detail line ${i + 1} for IEEE TASE.`, 48, 330 - i * 9.2, { size: 8, width: 252 }));
  }

  // Right column [312..564]: top continuation + Index Terms
  ops.push(makeOp('more and more things will be integrated into one model, leading', 312, 650, { ...bold, width: 252 }));
  ops.push(makeOp('to the traditional solver cannot meet the application needs.', 312, 639.5, { ...bold, width: 240 }));
  ops.push(makeOp('Index Terms—Large-scale optimization, reinforcement learn-', 312, 618, { ...bold, width: 252 }));
  ops.push(makeOp('ing, refinery, scheduling.', 312, 607.5, { ...bold, width: 115 }));

  // Right column: centered small-caps "I. INTRODUCTION" / "I. Introduction" (non-bold, 10pt cap + 7.8pt small caps)
  ops.push(makeOp('I.', 398, 578, { size: 10, width: 9 }));
  ops.push(makeOp('I', 413, 578, { size: 10, width: 4 }));
  ops.push(makeOp(headingSmallCapsText, 417, 578, { size: 7.8, width: 61 }));

  // Right column: Drop-cap "P" (28pt, baseline sits on line 2 = 550.5!) + Line 1 (562.5) + Line 2 (550.5) + Line 3+
  const dropCapOp = makeOp('P', 312, 550.5, { size: 28, width: 18 });
  ops.push(dropCapOp);
  // Line 1 (indented right of P): small-caps "ETROLEUM" (7.8pt) + regular body text (10pt)
  ops.push(makeOp('ETROLEUM', 333, 562.5, { size: 7.8, width: 44 }));
  ops.push(makeOp('refinery industry plays a key role in the', 380, 562.5, { size: 10, width: 184 }));
  // Line 2 (indented right of P, exact same baseline as drop-cap P!)
  ops.push(makeOp('national economy, which provides the main produc-', 333, 550.5, { size: 10, width: 231 }));
  // Lines 3..8 (full right-column width [312..564], pitch 12pt; Line 6 at 502.5 is within 0.5pt of Abstract line 15 at 503.0!)
  const introBody: [number, string][] = [
    [538.5, 'tion energy and supplies a wide range of daily necessities.'],
    [526.5, 'The petroleum refinery system is very complex, involving'],
    [514.5, 'multi-kind material flows and different stages (i.e. crude oil'],
    [502.5, 'processing, component processing, blending, and distribution'], // collides vertically (0.5pt) with Abstract!
    [490.5, 'process), bearing interaction of quality and energy, and uti-'],
    [478.5, 'lizing multi-quality components and multi-level energies [1].'],
  ];
  for (const [y, text] of introBody) {
    ops.push(makeOp(text, 312, y, { size: 10, width: 252 }));
  }
  // Additional right column lines so column density matches a real page
  for (let i = 0; i < 16; i++) {
    ops.push(makeOp(`Furthermore, discrete-time modeling handles scheduling horizon step ${i + 1}.`, 312, 445 - i * 12, { size: 10, width: 252 }));
  }

  // Bottom full-width IEEE copyright + Xplore watermark (3 more lines crossing the gutter -> 6 total)
  ops.push(makeOp('1545-5955 © 2023 IEEE. Personal use is permitted, but republication/redistribution requires IEEE permission.', 90, 55, { size: 7.5, width: 430 }));
  ops.push(makeOp('See https://www.ieee.org/publications/rights/index.html for more information.', 155, 45, { size: 7.5, width: 300 }));
  ops.push(makeOp('Authorized licensed use limited to: East China Univ of Science and Tech. Restrictions apply.', 110, 30, { size: 7.5, width: 390 }));

  return { model: makeModel(ops), dropCapOp };
}

describe('IEEE 2-column first page layout', () => {
  it('detects the 12pt gutter despite full-width title/authors/footer and unaligned column pitches', () => {
    const { model } = buildIeeeFirstPage('ntroduction');
    const gutters = findGutters(model.ops);
    expect(gutters.length).toBeGreaterThanOrEqual(1);
    expect(gutters.some(([g0, g1]) => g0 >= 299 && g1 <= 313 && g1 - g0 >= 8)).toBe(true);
  });

  it('keeps Abstract and Introduction strictly separated across the gutter, folds drop-cap P, protects heading and authors', () => {
    for (const scText of ['NTRODUCTION', 'ntroduction']) {
      const { model, dropCapOp } = buildIeeeFirstPage(scText);
      const layout = analyzePage(model, { pageIndex: 0 });

      // 1. Title is classified as title (not overshadowed by 28pt drop-cap P) and centered across the page
      const title = layout.blocks.find((b) => b.kind === 'title');
      expect(title, scText).toBeDefined();
      expect(title!.align).toBe('center');
      expect(title!.lines.map((l) => l.text).join(' ')).toContain('Reinforcement Learning');

      // 2. Authors are kept untranslated as 'author'
      const authors = layout.blocks.find((b) => b.kind === 'author');
      expect(authors, scText).toBeDefined();
      expect(authors!.translate).toBe(false);
      expect(authors!.lines[0].text).toContain('Yuandong Chen');

      // 3. Abstract stays intact in the left column (no stolen "product flowrate..." line)
      const abstract = layout.blocks.find((b) => b.lines[0].text.startsWith('Abstract—'));
      expect(abstract, scText).toBeDefined();
      const abstractText = abstract!.lines.map((l) => l.text).join(' ');
      expect(abstractText).toContain('product flowrate concept is used to express the state, making');
      expect(abstractText).toContain('the scheduling agent scalable');
      expect(abstractText).not.toContain('processing, component processing');
      expect(abstract!.box.x1).toBeLessThanOrEqual(305);

      // 4. "I. INTRODUCTION" / "I. Introduction" is its own centered heading block with zero formula placeholders
      const heading = layout.blocks.find((b) => b.kind === 'heading' && /^I\.\s+I/i.test(b.lines[0].text));
      expect(heading, scText).toBeDefined();
      expect(heading!.lines).toHaveLength(1);
      expect(heading!.align).toBe('center');
      const headingJob = buildJob(heading!) as Job;
      expect(typeof headingJob).toBe('object');
      expect(headingJob.formulas).toHaveLength(0);
      expect(headingJob.source).toBe(`I. I${scText}`);

      // 5. Drop-cap "P" folds into ONE clean right-column body paragraph starting with "PETROLEUM refinery..."
      const intro = layout.blocks.find((b) => b.kind === 'body' && b.lines[0].text.startsWith('PETROLEUM refinery'));
      expect(intro, scText).toBeDefined();
      expect(intro!.box.x0).toBeCloseTo(312, 0);
      expect(intro!.size).toBe(10);
      expect(intro!.ops).toContain(dropCapOp);
      const introJob = buildJob(intro!) as Job;
      expect(typeof introJob).toBe('object');
      expect(introJob.formulas).toHaveLength(0);
      expect(introJob.source).toMatch(/^PETROLEUM refinery industry plays a key role in the national economy, which provides the main production energy/);
      expect(introJob.source).toContain('processing, component processing, blending, and distribution');
      expect(introJob.source).not.toContain('product flowrate');
    }
  });

  it('inserts a space for article drop-cap "A" before a regular lowercase word', () => {
    const ops: ShowOp[] = [
      makeOp('A', 72, 688, { size: 26, width: 18 }),
      makeOp('novel reinforcement learning method is proposed', 96, 700, { size: 10, width: 220 }),
      makeOp('for solving large-scale industrial scheduling', 96, 688, { size: 10, width: 220 }),
      makeOp('problems efficiently under strict time budgets.', 72, 676, { size: 10, width: 244 }),
    ];
    const layout = analyzePage(makeModel(ops), { pageIndex: 1 });
    expect(layout.blocks).toHaveLength(1);
    const job = buildJob(layout.blocks[0]) as Job;
    expect(job.source).toBe('A novel reinforcement learning method is proposed for solving large-scale industrial scheduling problems efficiently under strict time budgets.');
  });

  it('does not detect false gutters on a single-column page', () => {
    const ops: ShowOp[] = [];
    for (let i = 0; i < 30; i++) {
      ops.push(makeOp(`This is a standard single-column academic paper line number ${i + 1} with normal width.`, 72, 720 - i * 14, { size: 10, width: 468 }));
    }
    expect(findGutters(ops)).toEqual([]);
  });
});

describe('Nomenclature / borderless key-value tables', () => {
  it('keeps keys untranslated, splits every definition row into its own left-aligned cell with full column width, preserves subheadings and oblique variables', () => {
    const ops: ShowOp[] = [];
    const oblique = { size: 8.5, trm: [8.5, 0, 1.8, 8.5, 0, 0] as [number, number, number, number, number, number] };

    // Left page column [42..294]: key x=42, definition value x=104..294
    ops.push(makeOp('Parameters', 42, 720, { size: 8.5, width: 44, trm: [8.5, 0, 1.8, 8.5, 42, 720] }));
    ops.push(makeOp('CPt', 42, 706, { size: 8.5, baseFont: 'CMMI8', width: 16 }));
    ops.push(makeOp('total operation cost of crude oil process in', 104, 706, { size: 8.5, width: 185 }));
    ops.push(makeOp('time period', 104, 696, { size: 8.5, width: 44 }));
    ops.push(makeOp('t', 151, 696, { ...oblique, width: 4, trm: [8.5, 0, 1.8, 8.5, 151, 696] }));

    ops.push(makeOp('ECj,t', 42, 684, { size: 8.5, baseFont: 'CMMI8', width: 22 }));
    ops.push(makeOp('unit comprehensive energy consumption', 104, 684, { size: 8.5, width: 175 }));
    ops.push(makeOp('of unit', 104, 674, { size: 8.5, width: 28 }));
    ops.push(makeOp('j', 135, 674, { ...oblique, width: 4, trm: [8.5, 0, 1.8, 8.5, 135, 674] }));
    ops.push(makeOp('in period', 143, 674, { size: 8.5, width: 34 }));
    ops.push(makeOp('t', 180, 674, { ...oblique, width: 4, trm: [8.5, 0, 1.8, 8.5, 180, 674] }));

    ops.push(makeOp('NPV', 42, 662, { size: 8.5, width: 18 }));
    ops.push(makeOp('net present value of the refinery plan', 104, 662, { size: 8.5, width: 165 }));

    ops.push(makeOp('CA', 42, 650, { size: 8.5, width: 14 }));
    ops.push(makeOp('cost of changeovers between charging tanks', 104, 650, { size: 8.5, width: 180 }));

    ops.push(makeOp('Igg,n,t', 42, 638, { size: 8.5, baseFont: 'CMMI8', width: 26 }));
    ops.push(makeOp('inventory amount of charging tank', 104, 638, { size: 8.5, width: 140 }));
    ops.push(makeOp('g', 247, 638, { ...oblique, width: 5, trm: [8.5, 0, 1.8, 8.5, 247, 638] }));
    ops.push(makeOp('in', 255, 638, { size: 8.5, width: 8 }));
    ops.push(makeOp('event', 104, 628, { size: 8.5, width: 24 }));
    ops.push(makeOp('n', 131, 628, { ...oblique, width: 5, trm: [8.5, 0, 1.8, 8.5, 131, 628] }));

    ops.push(makeOp('H', 42, 616, { size: 8.5, width: 8 }));
    ops.push(makeOp('total production horizon', 104, 616, { size: 8.5, width: 105 }));

    // Right page column [312..564]: key x=312, value x=374..564 + Problem statement prose below
    ops.push(makeOp('TVb', 312, 720, { size: 8.5, baseFont: 'CMMI8', width: 18 }));
    ops.push(makeOp('beginning time of unloading operation in', 374, 720, { size: 8.5, width: 188 }));
    ops.push(makeOp('event', 374, 710, { size: 8.5, width: 24 }));
    ops.push(makeOp('n', 401, 710, { ...oblique, width: 5, trm: [8.5, 0, 1.8, 8.5, 401, 710] }));

    ops.push(makeOp('Vi,j,t', 312, 698, { size: 8.5, baseFont: 'CMMI8', width: 20 }));
    ops.push(makeOp('consumed amount of material', 374, 698, { size: 8.5, width: 120 }));
    ops.push(makeOp('i', 497, 698, { ...oblique, width: 4, trm: [8.5, 0, 1.8, 8.5, 497, 698] }));
    ops.push(makeOp('in unit', 504, 698, { size: 8.5, width: 28 }));
    ops.push(makeOp('j', 535, 698, { ...oblique, width: 4, trm: [8.5, 0, 1.8, 8.5, 535, 698] }));
    ops.push(makeOp('during period', 374, 688, { size: 8.5, width: 56 }));
    ops.push(makeOp('t', 433, 688, { ...oblique, width: 4, trm: [8.5, 0, 1.8, 8.5, 433, 688] }));

    ops.push(makeOp('VOi,j,t', 312, 676, { size: 8.5, baseFont: 'CMMI8', width: 24 }));
    ops.push(makeOp('produced amount of material', 374, 676, { size: 8.5, width: 120 }));
    ops.push(makeOp('i', 497, 676, { ...oblique, width: 4, trm: [8.5, 0, 1.8, 8.5, 497, 676] }));
    ops.push(makeOp('in unit', 504, 676, { size: 8.5, width: 28 }));
    ops.push(makeOp('j', 535, 676, { ...oblique, width: 4, trm: [8.5, 0, 1.8, 8.5, 535, 676] }));

    ops.push(makeOp('VPi,j,p,t', 312, 664, { size: 8.5, baseFont: 'CMMI8', width: 28 }));
    ops.push(makeOp('material property', 374, 664, { size: 8.5, width: 72 }));
    ops.push(makeOp('p', 449, 664, { ...oblique, width: 5, trm: [8.5, 0, 1.8, 8.5, 449, 664] }));
    ops.push(makeOp('in period', 374, 654, { size: 8.5, width: 38 }));
    ops.push(makeOp('s', 415, 654, { ...oblique, width: 5, trm: [8.5, 0, 1.8, 8.5, 415, 654] }));

    // Regular prose section below the right nomenclature column
    ops.push(makeOp('2. Problem statement', 312, 620, { size: 10, baseFont: 'Times-Bold', width: 110 }));
    ops.push(makeOp('We define the integrated multi-period optimization model for refinery planning.', 312, 602, { size: 9.5, width: 252 }));
    ops.push(makeOp('The network topology of the integrated refinery processes is shown below.', 312, 590, { size: 9.5, width: 252 }));

    const layout = analyzePage(makeModel(ops), { pageIndex: 2 });

    // Every symbol key (both math-font and plain-text like NPV/CA/H) is kept untranslated
    for (const sym of ['CPt', 'ECj,t', 'NPV', 'CA', 'Igg,n,t', 'H', 'TVb', 'Vi,j,t', 'VOi,j,t', 'VPi,j,p,t']) {
      const b = layout.blocks.find((x) => x.lines.some((l) => l.text.includes(sym)));
      expect(b, sym).toBeDefined();
      expect(b!.translate, sym).toBe(false);
    }

    // Section subheading "Parameters" still translates
    const paramsHeading = layout.blocks.find((x) => x.lines.some((l) => l.text === 'Parameters'));
    expect(paramsHeading).toBeDefined();
    expect(paramsHeading!.translate).toBe(true);

    // Every definition is its own separate left-aligned cell block with full value column width
    const cells = layout.blocks.filter((x) => x.kind === 'cell');
    expect(cells.length).toBe(10);
    for (const c of cells) {
      expect(c.translate).toBe(true);
      expect(c.align).toBe('left');
      expect(c.limit.x1).toBeGreaterThan(c.box.x0 + 140);
    }

    // Wrapped continuation lines stay inside their own row and keep inline oblique variables as {vN} formulas
    const ecCell = cells.find((c) => c.lines[0].text.startsWith('unit comprehensive energy consumption'));
    expect(ecCell).toBeDefined();
    expect(ecCell!.lines).toHaveLength(2);
    const ecJob = buildJob(ecCell!) as Job;
    expect(typeof ecJob).toBe('object');
    expect(ecJob.formulas.length).toBe(2);
    expect(ecJob.source).toContain('{v0}');
    expect(ecJob.source).toContain('{v1}');

    const hCell = cells.find((c) => c.lines[0].text === 'total production horizon');
    expect(hCell).toBeDefined();
    expect(hCell!.limit.x1).toBeGreaterThan(280);

    // Problem statement prose stays a regular body block
    const prose = layout.blocks.find((x) => x.kind === 'body' && x.lines[0].text.startsWith('We define'));
    expect(prose).toBeDefined();
    expect(prose!.translate).toBe(true);
  });

  it('protects symbol keys and separates rows inside ruled/shaded Nomenclature boxes', () => {
    // Reproduces Elsevier / ChERD Page-2 grey Nomenclature box bounded by top and bottom rules.
    const rules: RuleOp[] = [
      { index: 1, x: 308, y: 245, w: 256, h: 0.6 },
      { index: 2, x: 308, y: 80, w: 256, h: 0.6 },
    ];
    const ops: ShowOp[] = [
      // Title sitting right above the top rule
      makeOp('Nomenclature', 402, 248, { size: 9, baseFont: 'Times-Bold', width: 64 }),
      // Subheading inside box
      makeOp('Indices/Sets', 312, 232, { size: 8.5, baseFont: 'Times-Bold', width: 52 }),
      // Key-value rows inside the ruled box (with spaces around ∈, plus short acronyms IC / IF_j / IP)
      makeOp('g', 312, 220, { size: 8.5, baseFont: 'CMMI8', width: 5 }),
      makeOp('∈', 320, 220, { size: 8.5, baseFont: 'CMSY8', width: 6 }),
      makeOp('CT', 329, 220, { size: 8.5, width: 12 }),
      makeOp('charging tanks', 372, 220, { size: 8.5, width: 62 }),

      makeOp('i', 312, 208, { size: 8.5, baseFont: 'CMMI8', width: 4 }),
      makeOp('∈', 319, 208, { size: 8.5, baseFont: 'CMSY8', width: 6 }),
      makeOp('I', 328, 208, { size: 8.5, width: 5 }),
      makeOp('materials', 372, 208, { size: 8.5, width: 40 }),

      makeOp('j', 312, 196, { size: 8.5, baseFont: 'CMMI8', width: 4 }),
      makeOp('∈', 319, 196, { size: 8.5, baseFont: 'CMSY8', width: 6 }),
      makeOp('J', 328, 196, { size: 8.5, width: 6 }),
      makeOp('refining units', 372, 196, { size: 8.5, width: 56 }),

      makeOp('v', 312, 184, { size: 8.5, baseFont: 'CMMI8', width: 5 }),
      makeOp('∈', 320, 184, { size: 8.5, baseFont: 'CMSY8', width: 6 }),
      makeOp('V', 329, 184, { size: 8.5, width: 6 }),
      makeOp('crude oil vessels', 372, 184, { size: 8.5, width: 70 }),

      makeOp('IC', 312, 172, { size: 8.5, width: 10 }),
      makeOp('set of component oils', 372, 172, { size: 8.5, width: 88 }),

      makeOp('IF', 312, 160, { size: 8.5, width: 10 }),
      makeOp('j', 322, 158, { size: 6, baseFont: 'CMMI6', width: 3 }),
      makeOp('set of feed streams of unit j', 372, 160, { size: 8.5, width: 112 }),

      makeOp('IP', 312, 148, { size: 8.5, width: 10 }),
      makeOp('set of final products', 372, 148, { size: 8.5, width: 82 }),
    ];

    const layout = analyzePage(makeModel(ops, { rules }), { pageIndex: 1 });
    expect(layout.regions.some((r) => r.kind === 'table')).toBe(true);

    // All 7 symbol keys inside the ruled Nomenclature box must stay untouched (translate === false)
    for (const sym of ['g ∈ CT', 'i ∈ I', 'j ∈ J', 'v ∈ V', 'IC', 'IF', 'IP']) {
      const b = layout.blocks.find((x) => x.region === 'table' && x.lines.some((l) => l.text.includes(sym)));
      expect(b, sym).toBeDefined();
      expect(b!.translate, sym).toBe(false);
    }

    // Indices/Sets + all 7 definitions stay as 8 separate translatable cells (never merged across rows)
    const cells = layout.blocks.filter((x) => x.region === 'table' && x.kind === 'cell');
    expect(cells.length).toBe(8);
    expect(cells.map((c) => c.lines.map((l) => l.text).join(' '))).toEqual(
      expect.arrayContaining([
        'Indices/Sets',
        'charging tanks',
        'materials',
        'refining units',
        'crude oil vessels',
        'set of component oils',
        'set of feed streams of unit j',
        'set of final products',
      ]),
    );
  });

  it('does not merge body rows of a text-only ruled table as multi-line headers', () => {
    const rules: RuleOp[] = [
      { index: 1, x: 50, y: 500, w: 300, h: 0.6 },
      { index: 2, x: 50, y: 480, w: 300, h: 0.6 }, // midrule under header
      { index: 3, x: 50, y: 420, w: 300, h: 0.6 },
    ];
    const ops: ShowOp[] = [
      makeOp('Component', 60, 486, { size: 9, baseFont: 'Times-Bold', width: 60 }),
      makeOp('Description', 180, 486, { size: 9, baseFont: 'Times-Bold', width: 60 }),
      makeOp('Encoder', 60, 466, { size: 9, width: 42 }),
      makeOp('Extracts visual features', 180, 466, { size: 9, width: 110 }),
      makeOp('Decoder', 60, 455, { size: 9, width: 42 }),
      makeOp('Generates target tokens', 180, 455, { size: 9, width: 110 }),
      makeOp('Loss', 60, 444, { size: 9, width: 24 }),
      makeOp('Optimizes cross entropy', 180, 444, { size: 9, width: 110 }),
    ];
    const layout = analyzePage(makeModel(ops, { rules }), { pageIndex: 0 });
    const cells = layout.blocks.filter((x) => x.region === 'table' && x.kind === 'cell');
    // 2 header cells + 6 body cells = 8 distinct cells (no body rows merged together!)
    expect(cells.length).toBe(8);
  });
});
