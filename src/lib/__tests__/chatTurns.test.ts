import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '../../providers/types';
import { filterChatTurns, groupMessagesIntoTurns, parseQuotedUserContent } from '../chatTurns';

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
});
