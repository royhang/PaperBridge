/**
 * DeepSeek Harness (`dsh`)-inspired context engineering pipeline for Q&A sessions:
 *  - Token meter (`dsh-token-meter`): bilingual CJK / Latin / LaTeX / image token estimation
 *  - Deterministic pruner (`dsh-compaction-tool-result-pruner`): head+tail folding of long prior replies
 *  - Image offload (`dsh-compaction-image-offload`): prior screenshot stubs & overflow current-image offload
 *  - Dual compaction (`dsh-compaction-instant` default / `dsh-compaction-basic` LLM option)
 *  - Checkpoint projection (`surfaceOp: replace`): keep `system` pure & prefix-cacheable by projecting
 *    compressed memory as a strict alternating `[user, assistant]` checkpoint pair at the head of history
 *  - Traceability ledger: compact single-line summary of what was sent on the last request
 */
import type { ChatImage, ChatMessage } from '../providers/types';
import type { ChatCompactionMode } from '../store/settings';
import { tokenize } from './bm25';

export const RECENT_HISTORY_MESSAGES = 2;
export const COMPACT_TRIGGER_MESSAGES = 4;
export const COMPACT_MANUAL_MIN_MESSAGES = 2;
export const COMPACT_TRIGGER_TOKENS = 1400;
export const CACHE_FRIENDLY_COMPACT_TRIGGER_MESSAGES = 12;
export const CACHE_FRIENDLY_COMPACT_TRIGGER_TOKENS = 4500;
export const CACHE_FRIENDLY_MAX_EPOCH_MESSAGES = 20;
export const CACHE_FRIENDLY_MAX_EPOCH_TOKENS = 8000;
export const MAX_PRIOR_ASSISTANT_CHARS = 1200;
export const MAX_MEMORY_SUMMARY_CHARS = 1500;
export const MAX_INSTANT_MEMORY_CHARS = 1500;
export const SMART_CONTEXT_BUDGET_CHARS = 18_000;
export const OVERFLOW_RECOVERY_BUDGET_CHARS = 8_000;
export const MAX_SUB_SESSION_DEPTH = 100;

const CJK_RE = /[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]/g;
const MATH_SYNTAX_RE = /[\\^_{}$=<>|]/g;
const CONTEXT_OVERFLOW_RE =
  /context_length_exceeded|maximum context length|context window|too many tokens|prompt is too long|input is too long|request too large|payload too large|token limit|exceeds the maximum|max_tokens.*exceed|\b413\b/i;
const IMAGE_PAYLOAD_OVERFLOW_RE = /\b413\b|payload too large|request too large|image.*too large|too many images/i;
const FORMULA_RE = /\$\$[\s\S]+?\$\$|\$[^\n$]+\$/g;
const PAGE_CITE_RE = /\(\s*p\.\s*\d+\s*\)|第\s*\d+\s*页|\bp\.\s*\d+\b/gi;
const CONCLUSION_RE = /因此|所以|综上|结论|定义|证明|注意|therefore|conclusion|thus/i;
const STANDING_RULE_RE =
  /(?:以后|之后|接下来|后面|后续|从现在开始|从今往后|每次|每轮|所有回答|每个回答|一律|请始终|始终|一直|记住|别忘了|不要再|不要省略|保持这个|按这个格式|按这种风格|统一用|都用|请都|always|from now on|every response|every answer|in all future|remember to|do not skip)/i;

export interface ChatContextTrace {
  paperMode: 'smart' | 'full' | 'none';
  selectedPages: number[];
  totalPages: number;
  paperTokens: number;
  historyTokens: number;
  estimatedTokens: number;
  checkpointTurns: number;
  recentTurns: number;
  prunedOldImages: number;
  recoveredFromOverflow: boolean;
  compactionMode: ChatCompactionMode;
}

/** Estimate token count for bilingual Chinese/English/LaTeX text without external tokenizer dependencies. */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  const cjkCount = text.match(CJK_RE)?.length ?? 0;
  const mathCount = text.match(MATH_SYNTAX_RE)?.length ?? 0;
  const otherCount = Math.max(0, text.length - cjkCount - mathCount);
  return Math.ceil(cjkCount * 1.3 + mathCount * 0.7 + otherCount * 0.28);
}

/** Estimate visual tile token cost for an attached image. */
export function estimateImageTokens(img: Pick<ChatImage, 'width' | 'height'>): number {
  if (img.width && img.width > 0 && img.height && img.height > 0) {
    return Math.max(255, Math.min(1200, Math.ceil((img.width * img.height) / 750)));
  }
  return 512;
}

export function estimateMessageTokens(msg: ChatMessage): number {
  let total = 4 + estimateTextTokens(msg.content);
  if (msg.images?.length) {
    for (const img of msg.images) total += estimateImageTokens(img);
  }
  return total;
}

export function estimatePayloadTokens(messages: readonly ChatMessage[]): number {
  let total = 0;
  for (const m of messages) total += estimateMessageTokens(m);
  return total;
}

export function isContextOverflowError(message: string): boolean {
  return CONTEXT_OVERFLOW_RE.test(message);
}

export function isImagePayloadOverflowError(message: string): boolean {
  return IMAGE_PAYLOAD_OVERFLOW_RE.test(message);
}

export function formatPriorImageStub(images: readonly ChatImage[]): string {
  const pages = [...new Set(images.map((im) => im.pageIndex).filter((p): p is number => typeof p === 'number' && p >= 0))]
    .sort((a, b) => a - b)
    .map((p) => `p.${p + 1}`);
  if (pages.length === 1 && images.length === 1) return `[此前已发送 ${pages[0]} 截图]`;
  if (pages.length > 0) return `[此前已发送 ${pages.join('、')} 共 ${images.length} 张截图]`;
  return `[此前已发送 ${images.length} 张截图]`;
}

/** Denoise a prior history message for API requests without mutating stored messages. */
export function prunePriorMessage(msg: ChatMessage): ChatMessage {
  const hasImages = Boolean(msg.images?.length);
  let content = msg.content;
  if (msg.role === 'user' && hasImages) {
    const stub = formatPriorImageStub(msg.images!);
    content = content.trim() ? `${stub}\n${content}` : stub;
  } else if (msg.role === 'assistant' && content.length > MAX_PRIOR_ASSISTANT_CHARS) {
    const head = content.slice(0, 720).trimEnd();
    const tail = content.slice(-360).trimStart();
    content = `${head}\n\n…[较早回答的中间细节已折叠]…\n\n${tail}`;
  }
  return { role: msg.role, content };
}

function truncateText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars).trimEnd()}…`;
}

function stripLeadingQuotes(text: string): string {
  const lines = text.split(/\r?\n/);
  let i = 0;
  while (i < lines.length && (/^>\s?/.test(lines[i]) || lines[i].trim() === '')) i++;
  return lines.slice(i).join(' ').replace(/\s+/g, ' ').trim();
}

/** Detect whether a user message states a standing rule/preference for future answers. */
export function isStandingRuleText(text: string): boolean {
  const core = stripLeadingQuotes(text);
  return core.length >= 2 && STANDING_RULE_RE.test(core);
}

/** Extract the concise standing-rule clause(s) from a user message, stripped of leading quotes. */
export function extractStandingRuleLine(text: string): string {
  const core = stripLeadingQuotes(text);
  if (!core) return '';
  const clauses = core
    .split(/[。！？!?;\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const matched = clauses.filter((c) => STANDING_RULE_RE.test(c));
  return truncateText(matched.length > 0 ? matched.join('；') : core, 110);
}

function extractAnswerKeypoints(content: string): string {
  const clean = content.replace(/\r/g, '').trim();
  if (!clean) return '';

  const formulas: string[] = [];
  for (const m of clean.matchAll(FORMULA_RE)) {
    const f = m[0].replace(/\s+/g, ' ').trim();
    if (f.length >= 3 && f.length <= 64 && !formulas.includes(f)) {
      formulas.push(f);
      if (formulas.length >= 2) break;
    }
  }

  const cites: string[] = [];
  for (const m of clean.matchAll(PAGE_CITE_RE)) {
    const c = m[0].replace(/\s+/g, '').trim();
    if (!cites.includes(c)) {
      cites.push(c);
      if (cites.length >= 2) break;
    }
  }

  const sentences = clean
    .split(/[\n。；;！？!?]+/)
    .map((s) => s.replace(/^#+\s*/, '').replace(/\*\*/g, '').replace(/\s+/g, ' ').trim())
    .filter((s) => s.length >= 4);

  const primary = sentences[0] ?? '';
  const conclusion = sentences.slice(1).find((s) => CONCLUSION_RE.test(s) && s !== primary) ?? '';

  const parts: string[] = [];
  if (primary) parts.push(truncateText(primary, 92));
  if (conclusion) parts.push(truncateText(conclusion, 64));
  for (const f of formulas) {
    if (!parts.some((p) => p.includes(f))) parts.push(f);
  }
  const body = parts.join('；');
  const citeSuffix = cites.length > 0 && !cites.some((c) => body.includes(c)) ? ` (${cites.join(', ')})` : '';
  return truncateText(`${body}${citeSuffix}`, 175);
}

/**
 * Deterministic zero-LLM local compiler compaction (inspired by `dsh-compaction-instant`).
 * Extracts question core, verbatim LaTeX formulas, page citations, and conclusion sentences in <1ms.
 */
export function compileInstantMemory(opts: {
  prevSummary?: string;
  slice: readonly ChatMessage[];
  startTurnNumber?: number;
  maxChars?: number;
}): string {
  const maxChars = opts.maxChars ?? MAX_INSTANT_MEMORY_CHARS;
  let archivedCount = 0;
  const pinnedBullets: string[] = [];
  const regularBullets: string[] = [];

  if (opts.prevSummary?.trim()) {
    for (const rawLine of opts.prevSummary.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const archMatch = /^-\s*\[更早\s*(\d+)\s*条记录已归档\]/.exec(line);
      if (archMatch) {
        archivedCount += Number(archMatch[1]) || 0;
        continue;
      }
      if (/^-\s*\[长期要求\]/.test(line)) {
        if (!pinnedBullets.includes(line)) pinnedBullets.push(line);
      } else if (!regularBullets.includes(line)) {
        regularBullets.push(line);
      }
    }
  }

  let turnNo = Math.max(1, opts.startTurnNumber ?? 1);
  for (let i = 0; i < opts.slice.length; i++) {
    const m = opts.slice[i];
    if (m.role === 'user') {
      const next = opts.slice[i + 1];
      const assistant = next?.role === 'assistant' ? next : undefined;
      if (assistant) i++;

      if (isStandingRuleText(m.content)) {
        const ruleLine = extractStandingRuleLine(m.content);
        if (ruleLine) {
          const pinnedEntry = `- [长期要求] ${ruleLine}`;
          if (!pinnedBullets.includes(pinnedEntry)) pinnedBullets.push(pinnedEntry);
        }
      }

      const imgPages = m.images?.length
        ? [...new Set(m.images.map((im) => im.pageIndex).filter((p): p is number => typeof p === 'number' && p >= 0))]
            .sort((a, b) => a - b)
            .map((p) => `p.${p + 1}`)
        : [];
      const imgTag = m.images?.length
        ? imgPages.length > 0
          ? `[${imgPages.join('/')} 图] `
          : '[图] '
        : '';
      const qCore = truncateText(stripLeadingQuotes(m.content) || m.content.replace(/\s+/g, ' ').trim(), 65);
      const qLabel = qCore ? `${imgTag}${qCore}` : imgTag.trim() || '[图]';
      const aPoints = assistant ? extractAnswerKeypoints(assistant.content) : '';
      const entry = aPoints ? `- Q${turnNo} ${qLabel} → ${aPoints}` : `- Q${turnNo} ${qLabel}`;
      if (!regularBullets.includes(entry)) regularBullets.push(entry);
      turnNo++;
    } else if (m.role === 'assistant') {
      const aPoints = extractAnswerKeypoints(m.content);
      if (aPoints) {
        const entry = `- A${turnNo} ${aPoints}`;
        if (!regularBullets.includes(entry)) regularBullets.push(entry);
      }
      turnNo++;
    }
  }

  const render = () => {
    const lines: string[] = [...pinnedBullets];
    if (archivedCount > 0) lines.push(`- [更早 ${archivedCount} 条记录已归档]`);
    lines.push(...regularBullets);
    return lines.join('\n');
  };

  let out = render();
  // Never evict pinned standing rules while ordinary turn bullets remain.
  while (out.length > maxChars && regularBullets.length > 0) {
    regularBullets.shift();
    archivedCount++;
    out = render();
  }
  return truncateText(out, maxChars);
}

/**
 * Lightweight local BM25-style overlap recall over older turns not yet covered by `memorySummary`.
 * Returns the single best-matching snippet (or `''` when no term overlaps).
 */
export function recallUncoveredSnippet(uncovered: readonly ChatMessage[], query: string, maxChars = 600): string {
  if (!uncovered.length) return '';
  const qTerms = [...new Set(tokenize(query))];
  if (!qTerms.length) return '';

  const pairs: Array<{ user?: ChatMessage; assistant?: ChatMessage }> = [];
  for (let i = 0; i < uncovered.length; i++) {
    const m = uncovered[i];
    if (m.role === 'user') {
      const next = uncovered[i + 1];
      if (next?.role === 'assistant') {
        pairs.push({ user: m, assistant: next });
        i++;
      } else {
        pairs.push({ user: m });
      }
    } else if (m.role === 'assistant') {
      pairs.push({ assistant: m });
    }
  }

  let bestScore = 0;
  let bestPair: { user?: ChatMessage; assistant?: ChatMessage } | null = null;
  for (const p of pairs) {
    const text = `${p.user?.content ?? ''}\n${p.assistant?.content ?? ''}`;
    const docSet = new Set(tokenize(text));
    if (!docSet.size) continue;
    let hits = 0;
    for (const qt of qTerms) {
      if (docSet.has(qt)) hits++;
    }
    if (hits === 0) continue;
    const score = hits / Math.sqrt(qTerms.length) + hits * 0.1;
    if (score > bestScore) {
      bestScore = score;
      bestPair = p;
    }
  }

  if (!bestPair) return '';
  const parts: string[] = [];
  if (bestPair.user) {
    const u = prunePriorMessage(bestPair.user).content;
    if (u.trim()) parts.push(`问：${truncateText(u, 220)}`);
  }
  if (bestPair.assistant) {
    const remain = Math.max(120, maxChars - parts.join('\n').length - 8);
    parts.push(`答：${truncateText(bestPair.assistant.content, remain)}`);
  }
  return truncateText(parts.join('\n'), maxChars);
}

/**
 * Assemble the minimal API chat history with compacted memory projected as a strict alternating
 * `[user, assistant]` checkpoint pair at the head of `apiMessages` (keeping `system` pure).
 */
export function buildCompactedChatHistory(
  history: readonly ChatMessage[],
  opts?: {
    memorySummary?: string;
    memoryCoveredCount?: number;
    pinnedRules?: string;
    recentPrior?: number;
    stripCurrentImages?: boolean;
    cacheFriendly?: boolean;
  },
): {
  apiMessages: ChatMessage[];
  recentStartIndex: number;
  uncoveredCount: number;
  prunedOldImages: number;
  hasCheckpoint: boolean;
} {
  if (history.length === 0) {
    return { apiMessages: [], recentStartIndex: 0, uncoveredCount: 0, prunedOldImages: 0, hasCheckpoint: false };
  }

  const rawCurrent = history[history.length - 1];
  const current: ChatMessage =
    opts?.stripCurrentImages && rawCurrent.images?.length
      ? {
          role: rawCurrent.role,
          content: rawCurrent.content.trim()
            ? `[当前截图已卸载以适配上下文上限]\n${rawCurrent.content}`
            : '[当前截图已卸载以适配上下文上限]',
        }
      : rawCurrent;

  const manualRules = opts?.pinnedRules?.trim() ?? '';
  if (history.length === 1) {
    if (!manualRules) {
      return { apiMessages: [current], recentStartIndex: 0, uncoveredCount: 0, prunedOldImages: 0, hasCheckpoint: false };
    }
    return {
      apiMessages: [
        {
          role: 'user',
          content: `<conversation_checkpoint covered_messages="0">\n以下是更早对话轮次的压缩记忆（仅供参考，事实细节请以论文原文为准）：\n本会话用户指定的持久回答要求（后续每轮均须严格遵守）：\n${manualRules}\n</conversation_checkpoint>`,
        },
        {
          role: 'assistant',
          content: '已了解此前对话要点，我将结合论文原文继续回答。',
        },
        current,
      ],
      recentStartIndex: 0,
      uncoveredCount: 0,
      prunedOldImages: 0,
      hasCheckpoint: true,
    };
  }

  const prior = history.slice(0, -1);

  let recentStartIndex: number;
  if (opts?.cacheFriendly && opts?.recentPrior === undefined) {
    // Keep the epoch window append-only starting at `memoryCoveredCount` within a hard ceiling,
    // falling back to the bounded sliding window if compaction failed or memory was cleared.
    const safeEpochStart = Math.max(0, Math.min(opts?.memoryCoveredCount ?? 0, prior.length));
    const epochSlice = prior.slice(safeEpochStart);
    const epochTokens = estimatePayloadTokens(epochSlice.map(prunePriorMessage));
    if (
      epochSlice.length <= CACHE_FRIENDLY_MAX_EPOCH_MESSAGES &&
      epochTokens <= CACHE_FRIENDLY_MAX_EPOCH_TOKENS
    ) {
      recentStartIndex = safeEpochStart;
    } else {
      recentStartIndex = Math.max(0, prior.length - RECENT_HISTORY_MESSAGES);
    }
  } else {
    const recentPrior = Math.max(0, opts?.recentPrior ?? RECENT_HISTORY_MESSAGES);
    recentStartIndex = Math.max(0, prior.length - recentPrior);
  }
  // Never start the API history slice with an orphaned assistant turn.
  while (recentStartIndex < prior.length && prior[recentStartIndex].role === 'assistant') {
    recentStartIndex++;
  }

  const recentRaw = prior.slice(recentStartIndex);
  let prunedOldImages = 0;
  for (const m of recentRaw) {
    if (m.images?.length) prunedOldImages += m.images.length;
  }
  const prunedRecent = recentRaw.map(prunePriorMessage);

  const safeCovered = Math.max(0, Math.min(opts?.memoryCoveredCount ?? 0, recentStartIndex));
  const uncovered = prior.slice(safeCovered, recentStartIndex);
  const uncoveredRules: string[] = [];
  for (const m of uncovered) {
    if (m.role === 'user' && isStandingRuleText(m.content)) {
      const ruleLine = extractStandingRuleLine(m.content);
      if (ruleLine && !uncoveredRules.includes(ruleLine)) uncoveredRules.push(ruleLine);
    }
  }
  const recalled = uncovered.length > 0 ? recallUncoveredSnippet(uncovered, current.content) : '';
  const summary = opts?.memorySummary?.trim() ?? '';

  const ruleBlocks: string[] = [];
  if (manualRules) ruleBlocks.push(manualRules);
  for (const r of uncoveredRules) {
    if (!summary.includes(r)) ruleBlocks.push(`- ${r}`);
  }

  const sections: string[] = [];
  if (ruleBlocks.length > 0) {
    sections.push(`本会话用户指定的持久回答要求（后续每轮均须严格遵守）：\n${ruleBlocks.join('\n')}`);
  }
  if (summary) sections.push(summary);
  if (recalled) sections.push(`Relevant earlier exchange:\n${recalled}`);

  const checkpointPair: ChatMessage[] =
    sections.length > 0
      ? [
          {
            role: 'user',
            content: `<conversation_checkpoint covered_messages="${safeCovered}">\n以下是更早对话轮次的压缩记忆（仅供参考，事实细节请以论文原文为准）：\n${sections.join('\n\n')}\n</conversation_checkpoint>`,
          },
          {
            role: 'assistant',
            content: '已了解此前对话要点，我将结合论文原文继续回答。',
          },
        ]
      : [];

  return {
    apiMessages: [...checkpointPair, ...prunedRecent, current],
    recentStartIndex,
    uncoveredCount: uncovered.length,
    prunedOldImages,
    hasCheckpoint: checkpointPair.length > 0,
  };
}

export interface SubSessionSeed {
  selectedText: string;
  parentPinnedRules?: string;
  parentMemorySummary?: string;
  sourceTurnQuestion?: string;
  sourceTurnAnswer?: string;
}

/**
 * Compress a parent sub-session's seed + messages into a strictly bounded summary
 * for the next nested level (keeps pinned standing rules and prevents 5-level growth).
 */
export function buildNestedParentSummary(
  parentSeed: SubSessionSeed,
  parentMessages: readonly ChatMessage[],
  maxChars = 1000,
): string {
  const parts: string[] = [];
  if (parentSeed.parentMemorySummary?.trim()) {
    parts.push(parentSeed.parentMemorySummary.trim());
  }
  const focus = parentSeed.selectedText.replace(/\s+/g, ' ').trim();
  if (focus) {
    parts.push(`- [上层聚焦] ${truncateText(focus, 120)}`);
  }
  if (parentMessages.length > 0) {
    const subMem = compileInstantMemory({
      slice: parentMessages,
      maxChars: Math.max(300, Math.floor(maxChars * 0.6)),
    });
    if (subMem) parts.push(subMem);
  }
  const combined = parts.join('\n').trim();
  if (!combined) return '';
  return compileInstantMemory({ prevSummary: combined, slice: [], maxChars });
}

/**
 * Assemble an ephemeral sub-session API payload with parent context and the highlighted selection
 * clearly labeled inside a hidden checkpoint pair (never shown in the sub-session UI).
 */
export function buildSubSessionChatHistory(
  subHistory: readonly ChatMessage[],
  seed: SubSessionSeed,
  opts?: { recentPrior?: number; stripCurrentImages?: boolean },
): {
  apiMessages: ChatMessage[];
  recentStartIndex: number;
  prunedOldImages: number;
  hasCheckpoint: boolean;
} {
  if (subHistory.length === 0) {
    return { apiMessages: [], recentStartIndex: 0, prunedOldImages: 0, hasCheckpoint: false };
  }

  const rawCurrent = subHistory[subHistory.length - 1];
  const current: ChatMessage =
    opts?.stripCurrentImages && rawCurrent.images?.length
      ? {
          role: rawCurrent.role,
          content: rawCurrent.content.trim()
            ? `[当前截图已卸载以适配上下文上限]\n${rawCurrent.content}`
            : '[当前截图已卸载以适配上下文上限]',
        }
      : rawCurrent;

  const recentPrior = Math.max(0, opts?.recentPrior ?? RECENT_HISTORY_MESSAGES);
  const prior = subHistory.slice(0, -1);
  let recentStartIndex = Math.max(0, prior.length - recentPrior);
  while (recentStartIndex < prior.length && prior[recentStartIndex].role === 'assistant') {
    recentStartIndex++;
  }

  const recentRaw = prior.slice(recentStartIndex);
  let prunedOldImages = 0;
  for (const m of recentRaw) {
    if (m.images?.length) prunedOldImages += m.images.length;
  }
  const prunedRecent = recentRaw.map(prunePriorMessage);

  const olderSubSlice = prior.slice(0, recentStartIndex);
  const olderSubMemory =
    olderSubSlice.length > 0 ? compileInstantMemory({ slice: olderSubSlice, maxChars: 600 }) : '';

  const sections: string[] = [];
  if (seed.parentPinnedRules?.trim()) {
    sections.push(`本会话用户指定的持久回答要求（后续每轮均须严格遵守）：\n${seed.parentPinnedRules.trim()}`);
  }

  const parentParts: string[] = [];
  if (seed.parentMemorySummary?.trim()) {
    parentParts.push(seed.parentMemorySummary.trim());
  }
  if (seed.sourceTurnQuestion?.trim() || seed.sourceTurnAnswer?.trim()) {
    const turnLines: string[] = [];
    if (seed.sourceTurnQuestion?.trim()) turnLines.push(`问：${truncateText(seed.sourceTurnQuestion, 240)}`);
    if (seed.sourceTurnAnswer?.trim()) turnLines.push(`答：${truncateText(seed.sourceTurnAnswer, 700)}`);
    parentParts.push(`来源轮次摘要：\n${turnLines.join('\n')}`);
  }
  if (parentParts.length > 0) {
    sections.push(`<parent_conversation_context>\n${parentParts.join('\n\n')}\n</parent_conversation_context>`);
  }

  sections.push(
    `<focused_selection>\n用户在上层会话中框选并希望深入追问的重点片段（该上下文仅传给模型、不在页面重复展示；请直接结合上层会话背景与论文原文围绕此片段作答）：\n${truncateText(seed.selectedText, 1200)}\n</focused_selection>`,
  );

  if (olderSubMemory) {
    sections.push(`<sub_session_memory>\n${olderSubMemory}\n</sub_session_memory>`);
  }

  const checkpointPair: ChatMessage[] = [
    {
      role: 'user',
      content: `<sub_session_checkpoint>\n${sections.join('\n\n')}\n</sub_session_checkpoint>`,
    },
    {
      role: 'assistant',
      content: '已收到主会话背景及你框选的重点片段，我将围绕该片段继续为你解答。',
    },
  ];

  return {
    apiMessages: [...checkpointPair, ...prunedRecent, current],
    recentStartIndex,
    prunedOldImages,
    hasCheckpoint: true,
  };
}

/** Token-driven compaction trigger aligned with `dsh-token-meter` & `dsh-compaction-instant`. */
export function evaluateCompactionPlan(
  messages: readonly ChatMessage[],
  coveredCount: number,
  opts: { mode: ChatCompactionMode; manual?: boolean; recentPrior?: number; cacheFriendly?: boolean },
): { shouldCompact: boolean; targetCoveredCount: number; pendingCount: number; pendingTokens: number } {
  const recentPrior = Math.max(0, opts.recentPrior ?? RECENT_HISTORY_MESSAGES);
  let recentStart = Math.max(0, messages.length - recentPrior);
  while (recentStart > 0 && messages[recentStart]?.role === 'assistant') {
    recentStart--;
  }
  const safeCovered = Math.max(0, Math.min(coveredCount, recentStart));
  const pendingSlice = messages.slice(safeCovered, recentStart);
  const pendingTokens = estimatePayloadTokens(pendingSlice.map(prunePriorMessage));

  if (pendingSlice.length < COMPACT_MANUAL_MIN_MESSAGES) {
    return { shouldCompact: false, targetCoveredCount: recentStart, pendingCount: pendingSlice.length, pendingTokens };
  }
  const shouldCompact = opts.manual
    ? true
    : opts.cacheFriendly
      ? pendingSlice.length >= CACHE_FRIENDLY_COMPACT_TRIGGER_MESSAGES ||
        pendingTokens >= CACHE_FRIENDLY_COMPACT_TRIGGER_TOKENS
      : opts.mode === 'instant' || pendingTokens >= COMPACT_TRIGGER_TOKENS || pendingSlice.length >= 6;
  return { shouldCompact, targetCoveredCount: recentStart, pendingCount: pendingSlice.length, pendingTokens };
}

/** Build a tiny pure-text compaction prompt that merges previous memory + newly slid-out turns. */
export function buildCompactionMessages(opts: {
  title: string;
  to: string;
  prevSummary?: string;
  slice: readonly ChatMessage[];
}): ChatMessage[] {
  const system = `You maintain a compact, factual memory card for an academic Q&A session about the paper "${opts.title}". Output in ${opts.to} as concise bullet points ONLY (under 700 characters total, no preamble or markdown code fences). Preserve:
- Any standing user formatting, tone, or answering rules VERBATIM at the top prefixed with "- [长期要求] " (never drop them)
- Agreed notation, symbols, and concept definitions
- Key conclusions, formulas, and cited page numbers like (p.3)
- User focus areas or corrections
Drop greetings, filler, and verbose derivations.`;

  const transcript = opts.slice
    .map((m) => {
      const text = prunePriorMessage(m).content;
      const roleLabel = m.role === 'user' ? 'User' : 'Assistant';
      return `${roleLabel}: ${truncateText(text, 900)}`;
    })
    .join('\n\n');

  const userParts: string[] = [];
  if (opts.prevSummary?.trim()) {
    userParts.push(`Existing memory:\n${opts.prevSummary.trim()}`);
  }
  userParts.push(`New turns to fold in:\n${transcript}`);
  userParts.push('Return the updated merged memory card.');

  return [
    { role: 'system', content: system },
    { role: 'user', content: userParts.join('\n\n') },
  ];
}

/** Clean fences/whitespace and cap compacted memory length. */
export function normalizeMemorySummary(raw: string): string {
  const stripped = raw
    .trim()
    .replace(/^```[\w-]*\s*\n?/, '')
    .replace(/\n?```\s*$/, '')
    .trim();
  if (stripped.length <= MAX_MEMORY_SUMMARY_CHARS) return stripped;
  return `${stripped.slice(0, MAX_MEMORY_SUMMARY_CHARS).trimEnd()}…`;
}

function formatApproxTokens(tokens: number): string {
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(1)}k`;
  return `${tokens}`;
}

/** Format a compact single-line observability ledger for the「记忆」drawer. */
export function formatContextTraceSummary(trace: ChatContextTrace): string {
  const modeLabel =
    trace.paperMode === 'none'
      ? '仅引用'
      : trace.paperMode === 'full'
        ? `全文 (${trace.totalPages} 页)`
        : `智能检索 ${trace.selectedPages.map((p) => `p.${p}`).join(', ')}`;
  const parts = [
    `上次发送：${modeLabel}`,
    `约 ${formatApproxTokens(trace.estimatedTokens)} tokens`,
    trace.checkpointTurns > 0 ? `记忆 ${trace.checkpointTurns} 轮 + 最近 ${trace.recentTurns} 轮` : `最近 ${trace.recentTurns} 轮`,
  ];
  if (trace.prunedOldImages > 0) parts.push(`卸载旧图 ${trace.prunedOldImages} 张`);
  if (trace.recoveredFromOverflow) parts.push('已自动溢出降级重试');
  return parts.join(' · ');
}
