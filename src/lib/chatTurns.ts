import type { ChatMessage } from '../providers/types';

export interface ChatTurn {
  /** 1-based Q&A turn index (Q1, Q2, ...). */
  turnNumber: number;
  key: string;
  user?: ChatMessage;
  quote: string;
  question: string;
  assistants: ChatMessage[];
  summary: string;
  searchText: string;
  imageCount: number;
  firstImagePage?: number;
  answerChars: number;
}

/**
 * Split leading contiguous Markdown quote lines (`> ...`) produced by PDF selection handoff
 * from the user's actual question body.
 */
export function parseQuotedUserContent(content: string): { quote: string; body: string } {
  const lines = content.split(/\r?\n/);
  let i = 0;
  const quoteLines: string[] = [];
  while (i < lines.length && /^>\s?/.test(lines[i])) {
    quoteLines.push(lines[i].replace(/^>\s?/, ''));
    i++;
  }
  if (quoteLines.length === 0) return { quote: '', body: content.trim() };
  while (i < lines.length && lines[i].trim() === '') i++;
  return {
    quote: quoteLines.join('\n').trim(),
    body: lines.slice(i).join('\n').trim(),
  };
}

function makeSummary(question: string, quote: string, hasImage: boolean): string {
  const raw = (question || quote || (hasImage ? '[图表提问]' : '对话')).replace(/\s+/g, ' ').trim();
  return raw.length > 52 ? `${raw.slice(0, 52)}…` : raw;
}

/** Group flat chat messages into chronological Q&A turns for navigation, folding, and search. */
export function groupMessagesIntoTurns(messages: ChatMessage[]): ChatTurn[] {
  const turns: ChatTurn[] = [];
  let current: ChatTurn | null = null;

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === 'user') {
      const { quote, body } = parseQuotedUserContent(m.content);
      const imageCount = m.images?.length ?? 0;
      const firstImagePage = m.images?.find((img) => img.pageIndex !== undefined)?.pageIndex;
      current = {
        turnNumber: turns.length + 1,
        key: `turn-${i}`,
        user: m,
        quote,
        question: body,
        assistants: [],
        summary: makeSummary(body, quote, imageCount > 0),
        searchText: '',
        imageCount,
        firstImagePage,
        answerChars: 0,
      };
      turns.push(current);
    } else if (m.role === 'assistant') {
      if (!current) {
        current = {
          turnNumber: turns.length + 1,
          key: `turn-${i}`,
          quote: '',
          question: '',
          assistants: [],
          summary: makeSummary(m.content, '', false),
          searchText: '',
          imageCount: 0,
          answerChars: 0,
        };
        turns.push(current);
      }
      current.assistants.push(m);
      current.answerChars += m.content.length;
    }
  }

  for (const t of turns) {
    const assistantText = t.assistants.map((a) => a.content).join('\n');
    t.searchText = `${t.question}\n${t.quote}\n${assistantText}`.toLowerCase();
  }
  return turns;
}

/** Filter Q&A turns by multi-keyword case-insensitive query across question, quote, and answers. */
export function filterChatTurns(
  turns: ChatTurn[],
  query: string,
): Array<{ turn: ChatTurn; matchedInAnswerOnly: boolean }> {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (!tokens.length) {
    return turns.map((turn) => ({ turn, matchedInAnswerOnly: false }));
  }
  const out: Array<{ turn: ChatTurn; matchedInAnswerOnly: boolean }> = [];
  for (const turn of turns) {
    if (!tokens.every((tok) => turn.searchText.includes(tok))) continue;
    const userSide = `${turn.question}\n${turn.quote}`.toLowerCase();
    const matchedInUser = tokens.every((tok) => userSide.includes(tok));
    out.push({ turn, matchedInAnswerOnly: !matchedInUser });
  }
  return out;
}

/**
 * Decide whether the chat scroll container should remain pinned to the bottom.
 * Stays pinned when `scrollHeight` grows asynchronously (lazy Markdown/KaTeX/images)
 * and only disengages when the user actually scrolls upward.
 */
export function resolveStickToBottom(opts: {
  nearBottom: boolean;
  prevStick: boolean;
  scrollTop: number;
  prevScrollTop: number;
}): boolean {
  if (opts.nearBottom) return true;
  if (!opts.prevStick) return false;
  return opts.scrollTop >= opts.prevScrollTop - 2;
}

/** Compute scrollTop for the start of the latest Q&A turn, clamped to scrollable bounds. */
export function computeLatestTurnTop(opts: {
  latestTurnOffsetTop: number;
  scrollHeight: number;
  clientHeight: number;
  margin?: number;
}): number {
  const maxScroll = Math.max(0, opts.scrollHeight - opts.clientHeight);
  const desired = Math.max(0, opts.latestTurnOffsetTop - (opts.margin ?? 8));
  return Math.min(desired, maxScroll);
}

/** True when the scroll container is already positioned near the start of the latest Q&A turn. */
export function isNearLatestTurnStart(opts: {
  scrollTop: number;
  latestTurnTop: number;
  threshold?: number;
}): boolean {
  return Math.abs(opts.scrollTop - opts.latestTurnTop) <= (opts.threshold ?? 48);
}
