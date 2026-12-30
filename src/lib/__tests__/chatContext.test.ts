import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '../../providers/types';
import {
  CACHE_FRIENDLY_COMPACT_TRIGGER_MESSAGES,
  CACHE_FRIENDLY_COMPACT_TRIGGER_TOKENS,
  CACHE_FRIENDLY_MAX_EPOCH_MESSAGES,
  COMPACT_TRIGGER_TOKENS,
  MAX_INSTANT_MEMORY_CHARS,
  MAX_MEMORY_SUMMARY_CHARS,
  MAX_SUB_SESSION_DEPTH,
  buildCompactedChatHistory,
  buildCompactionMessages,
  buildNestedParentSummary,
  buildSubSessionChatHistory,
  compileInstantMemory,
  estimateImageTokens,
  estimatePayloadTokens,
  estimateTextTokens,
  evaluateCompactionPlan,
  formatContextTraceSummary,
  formatPriorImageStub,
  isContextOverflowError,
  isImagePayloadOverflowError,
  isStandingRuleText,
  normalizeMemorySummary,
  prunePriorMessage,
} from '../chatContext';

describe('DeepSeek Harness-inspired chatContext helpers', () => {
  it('estimates bilingual CJK, English, LaTeX, and image token costs accurately', () => {
    expect(estimateTextTokens('')).toBe(0);
    const zhTokens = estimateTextTokens('机器学习中的梯度与海森矩阵定义如下');
    const enTokens = estimateTextTokens('Gradient and Hessian matrix definitions');
    expect(zhTokens).toBeGreaterThan(enTokens);
    expect(estimateTextTokens('$\\overline{C}_1 = \\partial C_1$')).toBeGreaterThan(10);

    expect(estimateImageTokens({})).toBe(512);
    expect(estimateImageTokens({ width: 200, height: 200 })).toBe(255);
    expect(estimateImageTokens({ width: 1600, height: 1200 })).toBe(1200);
    expect(
      estimatePayloadTokens([
        { role: 'user', content: '解释图中结构', images: [{ mimeType: 'image/jpeg', data: 'AAA', width: 800, height: 600 }] },
      ]),
    ).toBeGreaterThan(600);
  });

  it('replaces prior screenshots with compact stubs without mutating source messages', () => {
    const img1 = { mimeType: 'image/jpeg' as const, data: 'AAA', pageIndex: 0 };
    const img2 = { mimeType: 'image/jpeg' as const, data: 'BBB', pageIndex: 2 };
    expect(formatPriorImageStub([img1])).toBe('[此前已发送 p.1 截图]');
    expect(formatPriorImageStub([img1, img2])).toBe('[此前已发送 p.1、p.3 共 2 张截图]');
    expect(formatPriorImageStub([{ mimeType: 'image/jpeg', data: 'CCC' }])).toBe('[此前已发送 1 张截图]');

    const src: ChatMessage = { role: 'user', content: '解释图中模块', images: [img1] };
    const pruned = prunePriorMessage(src);
    expect(pruned.images).toBeUndefined();
    expect(pruned.content).toBe('[此前已发送 p.1 截图]\n解释图中模块');
    expect(src.images).toHaveLength(1);
  });

  it('prunes overly long prior assistant replies preserving head and conclusion tail', () => {
    const longAns = `开头定义：${'A'.repeat(900)}中间冗长推导${'B'.repeat(900)}最终结论：收敛阶为二阶。`;
    const pruned = prunePriorMessage({ role: 'assistant', content: longAns });
    expect(pruned.content.length).toBeLessThan(longAns.length);
    expect(pruned.content).toContain('开头定义：');
    expect(pruned.content).toContain('[较早回答的中间细节已折叠]');
    expect(pruned.content).toContain('最终结论：收敛阶为二阶。');
  });

  it('compiles zero-LLM instant memory preserving verbatim math, citations, and archiving oldest entries on budget overflow', () => {
    const img = { mimeType: 'image/jpeg' as const, data: 'IMG', pageIndex: 0 };
    const slice: ChatMessage[] = [
      { role: 'user', content: '> 原文引用\n\n这是什么符号？', images: [img] },
      { role: 'assistant', content: '图中符号为集合闭包 $\\overline{C}_1$ 与边界 $\\partial C_1$。因此两者在离散集合中相等 (p.1)。' },
      { role: 'user', content: '为什么闭而非开？' },
      { role: 'assistant', content: '整数集 $C_4=\\mathbb{Z}$ 的补集是开区间并集。所以它是闭集但非开集 (p.2)。' },
    ];
    const mem = compileInstantMemory({ slice, startTurnNumber: 1 });
    expect(mem).toContain('- Q1 [p.1 图] 这是什么符号？ →');
    expect(mem).toContain('$\\overline{C}_1$');
    expect(mem).toContain('(p.1)');
    expect(mem).toContain('- Q2 为什么闭而非开？ →');
    expect(mem).toContain('闭集但非开集');

    // Deduplicates identical lines & archives oldest when exceeding maxChars
    const dup = compileInstantMemory({ prevSummary: mem, slice, startTurnNumber: 1 });
    expect(dup).toBe(mem);

    const overflowed = compileInstantMemory({
      prevSummary: Array.from({ length: 10 }, (_, i) => `- Q${i + 1} 旧问题 ${'X'.repeat(60)}`).join('\n'),
      slice: [{ role: 'user', content: '最新问题' }, { role: 'assistant', content: '最新结论 $x^2=1$ (p.9)。' }],
      startTurnNumber: 11,
      maxChars: 300,
    });
    expect(overflowed).toContain('条记录已归档]');
    expect(overflowed).toContain('最新问题');
    expect(overflowed.length).toBeLessThanOrEqual(301);
  });

  it('projects checkpoint memory as a strict alternating [user, assistant] pair and supports overflow image offload', () => {
    const oldImg = { mimeType: 'image/jpeg' as const, data: 'OLD', pageIndex: 0 };
    const newImg = { mimeType: 'image/jpeg' as const, data: 'NEW', pageIndex: 4 };
    const history: ChatMessage[] = [
      { role: 'user', content: '超参数 alpha 和学习率怎么设置？', images: [oldImg] },
      { role: 'assistant', content: '论文 (p.3) 将 alpha 设为 3e-4。' },
      { role: 'user', content: '损失函数有哪些项？' },
      { role: 'assistant', content: '包含交叉熵与正则项。' },
      { role: 'user', content: '对比图 2 的曲线', images: [oldImg] },
      { role: 'assistant', content: '图 2 显示收敛速度提升明显。' },
      { role: 'user', content: '刚才说的学习率 alpha 在这个实验里还一样吗？', images: [newImg] },
    ];

    const res = buildCompactedChatHistory(history, {
      memorySummary: '- Q1 超参数 → alpha=3e-4 (p.3)',
      memoryCoveredCount: 0,
    });

    // Strict alternating pair at head + 1 prior turn (2 msgs) + current user turn = 5 messages
    expect(res.hasCheckpoint).toBe(true);
    expect(res.prunedOldImages).toBe(1);
    expect(res.apiMessages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user']);
    expect(res.apiMessages[0].content).toContain('<conversation_checkpoint');
    expect(res.apiMessages[0].content).toContain('alpha=3e-4');
    expect(res.apiMessages[0].content).toContain('Relevant earlier exchange:');
    expect(res.apiMessages[2].images).toBeUndefined();
    expect(res.apiMessages[2].content).toContain('[此前已发送 p.1 截图]');
    expect(res.apiMessages[4].images).toEqual([newImg]);

    // Overflow image offload strips current image only when explicitly requested
    const offloaded = buildCompactedChatHistory(history, {
      memorySummary: '- Q1 超参数',
      memoryCoveredCount: 4,
      recentPrior: 0,
      stripCurrentImages: true,
    });
    expect(offloaded.apiMessages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(offloaded.apiMessages[2].images).toBeUndefined();
    expect(offloaded.apiMessages[2].content).toContain('[当前截图已卸载以适配上下文上限]');
  });

  it('evaluates instant vs token-driven LLM compaction thresholds accurately', () => {
    const shortHistory: ChatMessage[] = [
      { role: 'user', content: '你好' },
      { role: 'assistant', content: '你好！' },
      { role: 'user', content: '问题 2' },
      { role: 'assistant', content: '回答 2' },
    ];
    expect(evaluateCompactionPlan(shortHistory, 0, { mode: 'instant' })).toMatchObject({
      shouldCompact: true,
      targetCoveredCount: 2,
      pendingCount: 2,
    });
    expect(evaluateCompactionPlan(shortHistory, 0, { mode: 'llm' })).toMatchObject({
      shouldCompact: false,
      targetCoveredCount: 2,
      pendingCount: 2,
    });
    expect(evaluateCompactionPlan(shortHistory, 0, { mode: 'llm', manual: true }).shouldCompact).toBe(true);

    const heavyHistory: ChatMessage[] = [
      { role: 'user', content: '推导定理 1' },
      { role: 'assistant', content: '长推导'.repeat(900) },
      { role: 'user', content: '追问' },
      { role: 'assistant', content: '简答' },
    ];
    const heavyPlan = evaluateCompactionPlan(heavyHistory, 0, { mode: 'llm' });
    expect(heavyPlan.pendingTokens).toBeGreaterThanOrEqual(COMPACT_TRIGGER_TOKENS);
    expect(heavyPlan.shouldCompact).toBe(true);
  });

  it('detects context/image overflow errors and formats single-line trace summaries', () => {
    expect(isContextOverflowError('400: maximum context length exceeded (context_length_exceeded)')).toBe(true);
    expect(isContextOverflowError('413 Payload Too Large')).toBe(true);
    expect(isContextOverflowError('429 Rate limit exceeded')).toBe(false);
    expect(isImagePayloadOverflowError('413 Request Entity Too Large')).toBe(true);
    expect(isImagePayloadOverflowError('400: prompt is too long')).toBe(false);

    const line = formatContextTraceSummary({
      paperMode: 'smart',
      selectedPages: [1, 3, 4],
      totalPages: 20,
      paperTokens: 2500,
      historyTokens: 600,
      estimatedTokens: 3120,
      checkpointTurns: 3,
      recentTurns: 1,
      prunedOldImages: 2,
      recoveredFromOverflow: true,
      compactionMode: 'instant',
    });
    expect(line).toBe('上次发送：智能检索 p.1, p.3, p.4 · 约 3.1k tokens · 记忆 3 轮 + 最近 1 轮 · 卸载旧图 2 张 · 已自动溢出降级重试');
  });

  it('builds compact pure-text compaction messages and normalizes fenced summaries', () => {
    const msgs = buildCompactionMessages({
      title: 'Attention',
      to: '简体中文',
      prevSummary: '- 已知 Q/K/V 定义',
      slice: [
        { role: 'user', content: '解释缩放因子', images: [{ mimeType: 'image/jpeg', data: 'X', pageIndex: 3 }] },
        { role: 'assistant', content: '防止点积过大导致梯度消失 (p.4)。' },
      ],
    });
    expect(msgs).toHaveLength(2);
    expect(msgs[0].role).toBe('system');
    expect(msgs[1].content).toContain('已知 Q/K/V 定义');
    expect(msgs[1].content).toContain('[此前已发送 p.4 截图]');
    expect(msgs[1].images).toBeUndefined();

    expect(normalizeMemorySummary('```markdown\n- 要点 1\n- 要点 2\n```')).toBe('- 要点 1\n- 要点 2');
    expect(normalizeMemorySummary('A'.repeat(2000)).length).toBeLessThanOrEqual(MAX_MEMORY_SUMMARY_CHARS + 1);
  });

  it('uses 1500-char memory budget and pins standing rules so they are never evicted on overflow', () => {
    expect(MAX_INSTANT_MEMORY_CHARS).toBe(1500);
    expect(MAX_MEMORY_SUMMARY_CHARS).toBe(1500);

    expect(isStandingRuleText('以后每次推导都不要跳步，并先给结论')).toBe(true);
    expect(isStandingRuleText('From now on always show full derivations')).toBe(true);
    expect(isStandingRuleText('这个公式的含义是什么？')).toBe(false);

    const slice: ChatMessage[] = [
      { role: 'user', content: '以后每次推导都不要跳步，并先给结论' },
      { role: 'assistant', content: '好的，后续回答会先给结论并展开完整推导。' },
      ...Array.from({ length: 15 }, (_, i) => [
        { role: 'user' as const, content: `第 ${i + 2} 个普通问题 ${'Q'.repeat(30)}` },
        { role: 'assistant' as const, content: `普通回答结论 ${i + 2} ${'A'.repeat(60)}` },
      ]).flat(),
    ];
    const mem = compileInstantMemory({ slice, startTurnNumber: 1, maxChars: 420 });
    expect(mem).toContain('[长期要求] 以后每次推导都不要跳步，并先给结论');
    expect(mem).toContain('条记录已归档]');
    expect(mem.length).toBeLessThanOrEqual(421);

    // Manual pinnedRules apply even on turn 1
    const firstTurn = buildCompactedChatHistory([{ role: 'user', content: '解释定理 1' }], {
      pinnedRules: '- 所有公式均给出变量说明',
    });
    expect(firstTurn.hasCheckpoint).toBe(true);
    expect(firstTurn.apiMessages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(firstTurn.apiMessages[0].content).toContain('所有公式均给出变量说明');

    // Uncovered standing rules in prior turns surface immediately before compaction
    const uncoveredRule = buildCompactedChatHistory(
      [
        { role: 'user', content: '以后回答一律先给结论' },
        { role: 'assistant', content: '好的。' },
        { role: 'user', content: '解释引理 2' },
        { role: 'assistant', content: '引理 2 给出上界。' },
        { role: 'user', content: '再看推论 3' },
      ],
      { memoryCoveredCount: 0 },
    );
    expect(uncoveredRule.apiMessages[0].content).toContain('以后回答一律先给结论');
  });

  it('builds hidden alternating sub-session checkpoint separating parent context and focused selection', () => {
    const oldImg = { mimeType: 'image/jpeg' as const, data: 'OLD', pageIndex: 2 };
    const curImg = { mimeType: 'image/jpeg' as const, data: 'CUR', pageIndex: 4 };
    const seed = {
      selectedText: '闭集等价于包含所有极限点',
      parentPinnedRules: '- 推导不要跳步',
      parentMemorySummary: '- Q1 已定义 C_4 = Z',
      sourceTurnQuestion: '这个为什么闭而非开？',
      sourceTurnAnswer: '补集是开区间并集，且闭集等价于包含所有极限点 (p.2)。',
    };

    const single = buildSubSessionChatHistory([{ role: 'user', content: '能举个反例吗？', images: [curImg] }], seed);
    expect(single.hasCheckpoint).toBe(true);
    expect(single.apiMessages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(single.apiMessages[0].content).toContain('推导不要跳步');
    expect(single.apiMessages[0].content).toContain('<parent_conversation_context>');
    expect(single.apiMessages[0].content).toContain('<focused_selection>');
    expect(single.apiMessages[0].content).toContain('闭集等价于包含所有极限点');
    expect(single.apiMessages[2].images).toEqual([curImg]);

    const subHistory: ChatMessage[] = [
      { role: 'user', content: '先解释极限点定义', images: [oldImg] },
      { role: 'assistant', content: '每个邻域都含集合中异于该点的点。' },
      { role: 'user', content: '孤立点算不算？' },
      { role: 'assistant', content: '孤立点不是极限点。' },
      { role: 'user', content: '再看这张图', images: [curImg] },
    ];
    const multi = buildSubSessionChatHistory(subHistory, seed, { stripCurrentImages: true });
    expect(multi.apiMessages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user']);
    expect(multi.apiMessages[0].content).toContain('<sub_session_memory>');
    expect(multi.apiMessages[0].content).toContain('极限点定义');
    expect(multi.apiMessages[4].images).toBeUndefined();
    expect(multi.apiMessages[4].content).toContain('[当前截图已卸载以适配上下文上限]');
    // Source array untouched
    expect(subHistory[0].images).toHaveLength(1);
    expect(subHistory[4].images).toHaveLength(1);
  });

  it('caps recursive sub-sessions at depth 100 and bounds nested parent summaries while keeping pinned rules', () => {
    expect(MAX_SUB_SESSION_DEPTH).toBe(100);

    let summary = '- [长期要求] 所有推导均不得跳步\n- Q1 主会话初始定义 C_4 = Z';
    for (let depth = 1; depth <= MAX_SUB_SESSION_DEPTH; depth++) {
      summary = buildNestedParentSummary(
        {
          selectedText: `第 ${depth} 层聚焦概念：${'K'.repeat(50)}`,
          parentMemorySummary: summary,
          parentPinnedRules: '- 所有推导均不得跳步',
        },
        [
          { role: 'user', content: `第 ${depth} 层问题 ${'Q'.repeat(80)}` },
          { role: 'assistant', content: `第 ${depth} 层结论：满足不等式 $a_${depth} \\le b_${depth}$ (p.${depth})。${'A'.repeat(120)}` },
        ],
        650,
      );
      expect(summary.length).toBeLessThanOrEqual(651);
      expect(summary).toContain('[长期要求] 所有推导均不得跳步');
      expect(summary).toContain(`[上层聚焦] 第 ${depth} 层聚焦概念`);
    }
    expect(summary).toContain(`第 ${MAX_SUB_SESSION_DEPTH} 层`);
    expect(summary).toContain('条记录已归档]');

    const emptyNested = buildNestedParentSummary({ selectedText: '   ' }, []);
    expect(emptyNested).toBe('');
  });

  it('formats image-only turns cleanly in instant memory without extra spaces', () => {
    const slice: ChatMessage[] = [
      { role: 'user', content: '', images: [{ mimeType: 'image/jpeg', data: 'IMG', pageIndex: 2 }] },
      { role: 'assistant', content: '该图展示了误差随迭代次数的衰减趋势 (p.3)。' },
      { role: 'user', content: '', images: [{ mimeType: 'image/jpeg', data: 'IMG2' }] },
    ];
    const mem = compileInstantMemory({ slice, startTurnNumber: 1 });
    expect(mem).toContain('- Q1 [p.3 图] → ');
    expect(mem).not.toContain('  →');
    expect(mem).toContain('- Q2 [图]');
    expect(mem).not.toMatch(/\[图\]\s+$/m);
  });

  it('keeps epoch history strictly append-only and defers compaction when cacheFriendly is enabled', () => {
    const turns: ChatMessage[] = [];
    let prevPrefix: ChatMessage[] | null = null;
    for (let i = 1; i <= 5; i++) {
      turns.push({ role: 'user', content: `问题 ${i}` });
      const res = buildCompactedChatHistory(turns, {
        memoryCoveredCount: 0,
        cacheFriendly: true,
      });
      expect(res.hasCheckpoint).toBe(false);
      expect(res.uncoveredCount).toBe(0);
      if (prevPrefix) {
        expect(res.apiMessages.slice(0, prevPrefix.length)).toEqual(prevPrefix);
      }
      prevPrefix = res.apiMessages.slice();
      turns.push({ role: 'assistant', content: `回答 ${i}` });
      prevPrefix.push({ role: 'assistant', content: `回答 ${i}` });
    }

    // With a frozen checkpoint covering the first 2 messages, subsequent turns remain strictly append-only
    const afterCompaction: ChatMessage[] = [
      { role: 'user', content: '旧问 1' },
      { role: 'assistant', content: '旧答 1' },
    ];
    let cpPrefix: ChatMessage[] | null = null;
    for (let i = 2; i <= 4; i++) {
      afterCompaction.push({ role: 'user', content: `新问 ${i}` });
      const res = buildCompactedChatHistory(afterCompaction, {
        memorySummary: '- Q1 旧问 1 → 旧答 1',
        memoryCoveredCount: 2,
        cacheFriendly: true,
      });
      expect(res.hasCheckpoint).toBe(true);
      expect(res.uncoveredCount).toBe(0);
      if (cpPrefix) {
        expect(res.apiMessages.slice(0, cpPrefix.length)).toEqual(cpPrefix);
      }
      cpPrefix = res.apiMessages.slice();
      afterCompaction.push({ role: 'assistant', content: `新答 ${i}` });
      cpPrefix.push({ role: 'assistant', content: `新答 ${i}` });
    }

    // Auto-compaction stays deferred during an active cache-friendly epoch
    const shortEpoch: ChatMessage[] = Array.from({ length: 8 }, (_, i) => ({
      role: i % 2 === 0 ? ('user' as const) : ('assistant' as const),
      content: `短消息 ${i}`,
    }));
    expect(evaluateCompactionPlan(shortEpoch, 0, { mode: 'instant', cacheFriendly: true }).shouldCompact).toBe(false);
    expect(evaluateCompactionPlan(shortEpoch, 0, { mode: 'instant', cacheFriendly: true, manual: true }).shouldCompact).toBe(true);

    // Triggers once message count or token budget hits the epoch threshold
    const longEpoch: ChatMessage[] = Array.from({ length: CACHE_FRIENDLY_COMPACT_TRIGGER_MESSAGES + 2 }, (_, i) => ({
      role: i % 2 === 0 ? ('user' as const) : ('assistant' as const),
      content: `消息 ${i}`,
    }));
    expect(evaluateCompactionPlan(longEpoch, 0, { mode: 'instant', cacheFriendly: true }).shouldCompact).toBe(true);

    // Four folded long turns (8 pending messages < 12) exceed the 4500-token epoch threshold
    const heavyEpoch: ChatMessage[] = [
      ...Array.from({ length: 4 }, (_, i) => [
        { role: 'user' as const, content: `长推导问题 ${i}` },
        { role: 'assistant' as const, content: '推'.repeat(2000) },
      ]).flat(),
      { role: 'user', content: '下一问' },
      { role: 'assistant', content: '答' },
    ];
    expect(evaluateCompactionPlan(heavyEpoch, 0, { mode: 'instant', cacheFriendly: true }).pendingTokens).toBeGreaterThanOrEqual(
      CACHE_FRIENDLY_COMPACT_TRIGGER_TOKENS,
    );
    expect(evaluateCompactionPlan(heavyEpoch, 0, { mode: 'instant', cacheFriendly: true }).shouldCompact).toBe(true);

    // Unified first-turn pinnedRules checkpoint stays byte-identical on turn 2+
    const r1 = buildCompactedChatHistory([{ role: 'user', content: '第 1 问' }], {
      pinnedRules: '- 不要跳步',
      cacheFriendly: true,
    });
    const r2 = buildCompactedChatHistory(
      [
        { role: 'user', content: '第 1 问' },
        { role: 'assistant', content: '第 1 答' },
        { role: 'user', content: '第 2 问' },
      ],
      { pinnedRules: '- 不要跳步', cacheFriendly: true },
    );
    expect(r2.apiMessages.slice(0, r1.apiMessages.length)).toEqual(r1.apiMessages);

    // Hard safety ceiling prevents unbounded history replay when compaction fails or memory is cleared
    const runaway: ChatMessage[] = Array.from({ length: CACHE_FRIENDLY_MAX_EPOCH_MESSAGES + 9 }, (_, i) => ({
      role: i % 2 === 0 ? ('user' as const) : ('assistant' as const),
      content: `消息 ${i}`,
    }));
    const bounded = buildCompactedChatHistory(runaway, {
      memoryCoveredCount: 0,
      cacheFriendly: true,
    });
    // Bounded sliding fallback: at most checkpoint pair (2) + recent prior turn (2) + current (1)
    expect(bounded.apiMessages.length).toBeLessThanOrEqual(5);
  });
});
