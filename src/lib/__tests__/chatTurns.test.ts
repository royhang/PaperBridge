import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '../../providers/types';
import {
  computeLatestTurnTop,
  filterChatTurns,
  groupMessagesIntoTurns,
  isNearLatestTurnStart,
  parseQuotedUserContent,
  resolveStickToBottom,
} from '../chatTurns';

describe('chatTurns helpers', () => {
  it('separates leading quoted PDF excerpts from user questions', () => {
    const parsed = parseQuotedUserContent('> Line 1\n> Line 2\n\nWhat does this mean?');
    expect(parsed).toEqual({ quote: 'Line 1\nLine 2', body: 'What does this mean?' });

    expect(parseQuotedUserContent('Plain question')).toEqual({ quote: '', body: 'Plain question' });
  });

  it('groups flat chat history into numbered Q&A turns with image metadata and orphan handling', () => {
    const messages: ChatMessage[] = [
      { role: 'assistant', content: 'Welcome note' },
      { role: 'user', content: '> Attention is all you need\n\n解释核心创新' },
      { role: 'assistant', content: '本文提出了自注意力机制。' },
      {
        role: 'user',
        content: '分析这张实验表',
        images: [{ mimeType: 'image/jpeg', data: 'QUJD', pageIndex: 4 }],
      },
      { role: 'assistant', content: 'Table 2 表明方法在 BLEU 上提升 2.1。' },
    ];
    const turns = groupMessagesIntoTurns(messages);
    expect(turns).toHaveLength(3);
    expect(turns[0].user).toBeUndefined();
    expect(turns[0].assistants[0].content).toBe('Welcome note');
    expect(turns[1].turnNumber).toBe(2);
    expect(turns[1].quote).toBe('Attention is all you need');
    expect(turns[1].question).toBe('解释核心创新');
    expect(turns[2].imageCount).toBe(1);
    expect(turns[2].firstImagePage).toBe(4);
    expect(turns[2].answerChars).toBe('Table 2 表明方法在 BLEU 上提升 2.1。'.length);
  });

  it('filters turns across question, quote, and answers with multi-token matching', () => {
    const turns = groupMessagesIntoTurns([
      { role: 'user', content: '解释架构' },
      { role: 'assistant', content: '包含编码器与解码器。' },
      { role: 'user', content: '实验结果如何？' },
      { role: 'assistant', content: 'ResNet-50 基线准确率 76.2%，本文提升至 81.4%。' },
    ]);

    const qMatch = filterChatTurns(turns, '架构');
    expect(qMatch).toHaveLength(1);
    expect(qMatch[0].turn.turnNumber).toBe(1);
    expect(qMatch[0].matchedInAnswerOnly).toBe(false);

    const aMatch = filterChatTurns(turns, 'resnet 81.4%');
    expect(aMatch).toHaveLength(1);
    expect(aMatch[0].turn.turnNumber).toBe(2);
    expect(aMatch[0].matchedInAnswerOnly).toBe(true);

    expect(filterChatTurns(turns, '不存在的关键词')).toHaveLength(0);
    expect(filterChatTurns(turns, '   ')).toHaveLength(2);
  });

  it('keeps sticky-bottom pinned during async content growth and releases when scrolling up', () => {
    expect(resolveStickToBottom({ nearBottom: true, prevStick: false, scrollTop: 500, prevScrollTop: 100 })).toBe(true);
    expect(resolveStickToBottom({ nearBottom: false, prevStick: false, scrollTop: 200, prevScrollTop: 200 })).toBe(false);
    expect(resolveStickToBottom({ nearBottom: false, prevStick: true, scrollTop: 180, prevScrollTop: 200 })).toBe(false);
    expect(resolveStickToBottom({ nearBottom: false, prevStick: true, scrollTop: 200, prevScrollTop: 200 })).toBe(true);
    expect(resolveStickToBottom({ nearBottom: false, prevStick: true, scrollTop: 260, prevScrollTop: 200 })).toBe(true);
  });

  it('groups image-only user messages cleanly with empty question and fallback summary', () => {
    const turns = groupMessagesIntoTurns([
      { role: 'user', content: '', images: [{ mimeType: 'image/jpeg', data: 'QUJD', pageIndex: 1 }] },
      { role: 'assistant', content: '图中展示的是网络结构。' },
    ]);
    expect(turns).toHaveLength(1);
    expect(turns[0].question).toBe('');
    expect(turns[0].summary).toBe('[图表提问]');
    expect(turns[0].imageCount).toBe(1);
    expect(turns[0].firstImagePage).toBe(1);
  });

  it('computes start of the latest Q&A turn and detects when away from it', () => {
    // Short latest turn near bottom clamps to maxScroll
    const shortTop = computeLatestTurnTop({ latestTurnOffsetTop: 1500, scrollHeight: 1700, clientHeight: 600 });
    expect(shortTop).toBe(1100);
    expect(isNearLatestTurnStart({ scrollTop: 1100, latestTurnTop: shortTop })).toBe(true);
    expect(isNearLatestTurnStart({ scrollTop: 800, latestTurnTop: shortTop })).toBe(false);

    // Long latest turn taller than viewport lands at the start of the turn, not the bottom
    const longTop = computeLatestTurnTop({ latestTurnOffsetTop: 900, scrollHeight: 2800, clientHeight: 600 });
    expect(longTop).toBe(892);
    expect(isNearLatestTurnStart({ scrollTop: 892, latestTurnTop: longTop })).toBe(true);
    expect(isNearLatestTurnStart({ scrollTop: 2200, latestTurnTop: longTop })).toBe(false);
    expect(isNearLatestTurnStart({ scrollTop: 200, latestTurnTop: longTop })).toBe(false);

    // Single very long turn: sitting at bottom is far from start so button can show
    const singleTop = computeLatestTurnTop({ latestTurnOffsetTop: 12, scrollHeight: 2400, clientHeight: 600 });
    expect(singleTop).toBe(4);
    expect(isNearLatestTurnStart({ scrollTop: 1800, latestTurnTop: singleTop })).toBe(false);

    // Non-scrollable short content
    const tinyTop = computeLatestTurnTop({ latestTurnOffsetTop: 12, scrollHeight: 300, clientHeight: 600 });
    expect(tinyTop).toBe(0);
    expect(isNearLatestTurnStart({ scrollTop: 0, latestTurnTop: tinyTop })).toBe(true);
  });
});
