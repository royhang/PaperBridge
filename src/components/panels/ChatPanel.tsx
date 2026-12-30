import { useLiveQuery } from 'dexie-react-hooks';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { db, uid, withIdbRetry, type ChatRecord, type SubSessionFrame } from '../../db/db';
import {
  clearSubSessionStack,
  loadSubSessionForDoc,
  saveSubSessionStack,
  subSessionChatKey,
  updateSubSessionMessages,
} from '../../lib/subSessionStore';
import { openSettings } from '../../lib/nav';
import { useAndroidBack } from '../../lib/useAndroidBack';
import { buildPaperContext, type PageText } from '../../lib/bm25';
import {
  MAX_SUB_SESSION_DEPTH,
  OVERFLOW_RECOVERY_BUDGET_CHARS,
  RECENT_HISTORY_MESSAGES,
  SMART_CONTEXT_BUDGET_CHARS,
  buildCompactedChatHistory,
  buildCompactionMessages,
  buildNestedParentSummary,
  buildSubSessionChatHistory,
  compileInstantMemory,
  estimatePayloadTokens,
  estimateTextTokens,
  evaluateCompactionPlan,
  formatContextTraceSummary,
  isContextOverflowError,
  isImagePayloadOverflowError,
  normalizeMemorySummary,
  type ChatContextTrace,
  type SubSessionSeed,
} from '../../lib/chatContext';
import {
  FIGURE_QUICK_PROMPTS,
  MAX_PENDING_IMAGES,
  computeThumbBox,
  encodeImageFile,
  formatChatErrorWithVisionHint,
  getChatThumbUrl,
  imageDataUrl,
  peekChatThumbUrl,
  prepareMultimodalHistory,
} from '../../lib/chatImage';
import { buildChatSystemPrompt, CHAT_MODE_TEMPERATURE } from '../../lib/chatPrompt';
import { extractSelectionTextFromRange, formatQuotedFollowUp } from '../../lib/chatQuote';
import { createStreamSmoother } from '../../lib/chatStream';
import {
  computeLatestTurnTop,
  filterChatTurns,
  groupMessagesIntoTurns,
  isNearLatestTurnStart,
  resolveStickToBottom,
  type ChatTurn,
} from '../../lib/chatTurns';
import { isTouchTabletOrMobile } from '../../lib/perf';
import { StreamChannel } from '../../lib/streamChannel';
import { getDocumentPages } from '../../pdf/loader';
import type { ChatImage, ChatMessage } from '../../providers/types';
import { describeError, getChatLLM, langLabel } from '../../services/translate';
import { useReader } from '../../store/reader';
import { useSettings, type ChatContextMode } from '../../store/settings';
import { useTabs } from '../../store/tabs';
import { Dialog } from '../../ui/Dialog';
import { confirmAction } from '../../ui/feedback';
import { FloatingBar, TapButton } from '../../ui/FloatingBar';
import { Icon } from '../../ui/Icon';
import { Menu, MenuItem, MenuLine } from '../../ui/Menu';
import { Markdown, StreamingMarkdown } from '../Markdown';

const preloadMarkdownBody = () => void import('../MarkdownBody');

const QUICK = [
  { label: '总结全文', prompt: '请总结这篇论文：研究问题、方法、主要结果和结论。' },
  { label: '方法详解', prompt: '详细解释这篇论文的方法 / 模型 / 实验设计。' },
  { label: '创新与局限', prompt: '这篇论文的主要创新点和贡献是什么？有哪些局限或可改进之处？' },
  { label: '关键术语', prompt: '列出这篇论文的关键术语，并给出中英文对照与简短解释（表格）。' },
  { label: '相关工作', prompt: '梳理论文中提到的相关工作，并说明本文与它们的区别。' },
];

/** Leave room for the answer; ~4 chars per token is a rough upper bound for English. */
const CONTEXT_CHARS = 120_000;
const BOTTOM_THRESHOLD_PX = 64;
/** 中止时就拒绝，用来和自己停不下来的活赛跑 */
const aborted = (signal: AbortSignal) => new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
const getSectionTop = (el: HTMLElement, sec: HTMLElement) =>
  sec.offsetParent === el
    ? sec.offsetTop
    : Math.max(0, sec.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop);

const getLatestTurnTop = (el: HTMLElement): number => {
  const sections = el.getElementsByClassName('chat-turn');
  if (sections.length === 0) return Math.max(0, el.scrollHeight - el.clientHeight);
  const lastSec = sections[sections.length - 1] as HTMLElement;
  return computeLatestTurnTop({
    latestTurnOffsetTop: getSectionTop(el, lastSec),
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
  });
};

const EMPTY_SUB_STACK: SubSessionFrame[] = [];

const LiveAnswer = memo(function LiveAnswer({ channel, reading }: { channel: StreamChannel; reading: boolean }) {
  const text = useSyncExternalStore(channel.subscribe, channel.getSnapshot);
  return (
    <div className="answer live turn-text">
      {text ? (
        <StreamingMarkdown text={text} />
      ) : (
        <p className="line hint">
          <span className="spin" />
          {reading ? '正在读论文' : '正在想'}
        </p>
      )}
    </div>
  );
});

interface ChatTurnCardProps {
  turn: ChatTurn;
  collapsed: boolean;
  flashed: boolean;
  onToggleCollapse: (key: string) => void;
  onPreviewImg: (img: ChatImage) => void;
}

const ChatThumbImg = memo(function ChatThumbImg({ img, alt }: { img: ChatImage; alt: string }) {
  const box = computeThumbBox(img.width, img.height);
  const [resolved, setResolved] = useState<{ img: ChatImage; src: string } | null>(() => {
    const hit = peekChatThumbUrl(img);
    return hit ? { img, src: hit } : null;
  });

  const cached = resolved?.img === img ? resolved.src : peekChatThumbUrl(img);

  useEffect(() => {
    if (peekChatThumbUrl(img)) return;
    let cancelled = false;
    void getChatThumbUrl(img).then((url) => {
      if (!cancelled) setResolved({ img, src: url });
    });
    return () => {
      cancelled = true;
    };
  }, [img]);

  if (!cached) {
    return (
      <span
        className="shot-wait"
        style={box ? { width: box.width, height: box.height } : undefined}
        aria-label={alt}
      />
    );
  }
  return (
    <img
      src={cached}
      alt={alt}
      width={box?.width}
      height={box?.height}
      decoding="async"
      loading="eager"
    />
  );
});

const ChatTurnCard = memo(function ChatTurnCard({
  turn,
  collapsed,
  flashed,
  onToggleCollapse,
  onPreviewImg,
}: ChatTurnCardProps) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    },
    [],
  );

  const hasAnswer = turn.assistants.length > 0;
  const copyAnswer = () => {
    const text = turn.assistants.map((a) => a.content).join('\n\n');
    if (!text) return;
    void navigator.clipboard?.writeText(text).then(
      () => {
        setCopied(true);
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => setCopied(false), 1500);
      },
      () => {},
    );
  };

  const pageOf = (img: ChatImage) => (img.pageIndex === undefined ? '图表截图' : `第 ${img.pageIndex + 1} 页的图`);
  return (
    <section className={`chat-turn${flashed ? ' flash' : ''}`} data-turn={turn.turnNumber}>
      {turn.user && (
        <div className="ask turn-text">
          {turn.quote && <blockquote className="quote">{turn.quote}</blockquote>}
          {turn.user.images && turn.user.images.length > 0 && (
            <div className="shots">
              {turn.user.images.map((img, j) => (
                <button key={j} type="button" className="shot" aria-label={`放大${pageOf(img)}`} onClick={() => onPreviewImg(img)}>
                  <ChatThumbImg img={img} alt={pageOf(img)} />
                </button>
              ))}
            </div>
          )}
          {turn.question && <h3>{turn.question}</h3>}
        </div>
      )}
      {hasAnswer &&
        (collapsed ? (
          <button type="button" className="link answer-fold" onClick={() => onToggleCollapse(turn.key)}>
            展开回答，约 {turn.answerChars} 字
          </button>
        ) : (
          <div className="answer turn-text">
            {turn.assistants.map((a, i) => (
              <Markdown key={i} text={a.content} />
            ))}
          </div>
        ))}
      {hasAnswer && !collapsed && (
        <footer>
          <button type="button" className="link" onClick={copyAnswer}>
            {copied ? '已复制' : '复制'}
          </button>
          <button type="button" className="link" onClick={() => onToggleCollapse(turn.key)}>
            收起
          </button>
        </footer>
      )}
    </section>
  );
});

export function ChatPanel() {
  const docId = useReader((s) => s.docId);
  const pdf = useReader((s) => s.pdf);
  const title = useReader((s) => s.title);
  const sideOpen = useReader((s) => s.sideOpen);
  const sideTab = useReader((s) => s.sideTab);
  const docActive = useTabs((s) => s.active.kind === 'doc' && s.active.docId === docId);
  const chatVisible = docActive && sideOpen && sideTab === 'chat';
  const chatMode = useSettings((s) => s.chatMode);
  const chatContextMode = useSettings((s) => s.chatContextMode ?? 'full');
  const chatCompactionMode = useSettings((s) => s.chatCompactionMode ?? 'llm');
  const cropMode = useReader((s) => s.cropMode);
  const toggleCropMode = useReader((s) => s.toggleCropMode);
  const chatsResult = useLiveQuery(
    async () => {
      if (!docId) return { docId: null as string | null, list: [] as ChatRecord[] };
      const list = await withIdbRetry(async () => {
        if ((await db.chats.count()) === 0) return [];
        return (await db.chats.where('docId').equals(docId).toArray()).sort((a, b) => b.updatedAt - a.updatedAt);
      }, 'loadChats');
      return { docId, list };
    },
    [docId],
  );
  const chats = docId && chatsResult?.docId === docId ? chatsResult.list : undefined;
  const [selectedChat, setSelectedChat] = useState<{ docId: string; chatId: string } | null>(null);
  const rawChatId = selectedChat?.docId === docId ? selectedChat.chatId : null;
  const setChatId = useCallback(
    (next: string | null) => {
      setSelectedChat(docId && next !== null ? { docId, chatId: next } : null);
    },
    [docId],
  );
  const [input, setInput] = useState('');
  const [pendingState, setPendingState] = useState<{ docId: string | null; images: ChatImage[] }>({ docId: null, images: [] });
  const [previewState, setPreviewState] = useState<{ docId: string | null; img: ChatImage } | null>(null);
  const [channel] = useState(() => new StreamChannel());
  const [stage, setStage] = useState<'context' | 'waiting' | null>(null);
  const busy = stage !== null;
  const [error, setError] = useState('');
  const [navOpen, setNavOpen] = useState(false);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [compactingChatId, setCompactingChatId] = useState<string | null>(null);
  const [lastTrace, setLastTrace] = useState<{ chatId: string; trace: ChatContextTrace } | null>(null);
  const [pinnedDraft, setPinnedDraft] = useState<{ chatId: string; value: string; saved?: boolean } | null>(null);
  const [navQuery, setNavQuery] = useState('');
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [flashTurn, setFlashTurn] = useState<number | null>(null);
  const [latestNavState, setLatestNavState] = useState<'at' | 'above' | 'below'>('at');
  const [activeTurn, setActiveTurn] = useState(1);
  const [chatSelState, setChatSelState] = useState<{ scope: string; text: string; turn: number; x: number; top: number; bottom: number } | null>(null);
  const [subState, setSubState] = useState<{ parentKey: string; stack: SubSessionFrame[] } | null>(null);
  const [answered, setAnswered] = useState<{ chatId: string; messages: ChatMessage[] } | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLButtonElement>(null);
  const chatSelTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [hydration, setHydration] = useState<{ docId: string; ok: boolean } | null>(null);
  const hydratedDocRef = useRef<string | null>(null);
  const subOpSeqRef = useRef(0);
  const subRevRef = useRef<Record<string, number>>({});

  const pendingImages = pendingState.docId === docId ? pendingState.images : [];
  const previewImg = previewState && previewState.docId === docId ? previewState.img : null;

  useAndroidBack(() => setNavOpen(false), navOpen && chatVisible);
  useAndroidBack(() => setMemoryOpen(false), memoryOpen && chatVisible);

  const setPendingImages = useCallback(
    (updater: ChatImage[] | ((prev: ChatImage[]) => ChatImage[])) => {
      setPendingState((s) => {
        const base = s.docId === docId ? s.images : [];
        const next = typeof updater === 'function' ? updater(base) : updater;
        return { docId, images: next };
      });
    },
    [docId],
  );
  const setPreviewImg = useCallback(
    (img: ChatImage | null) => {
      setPreviewState(img ? { docId, img } : null);
    },
    [docId],
  );

  const ctrlRef = useRef<AbortController | null>(null);
  const compactCtrlRef = useRef<AbortController | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listInnerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const docPagesRef = useRef<{ docId: string; pages: PageText[] } | null>(null);
  const docPagesPromiseRef = useRef<{ docId: string; promise: Promise<PageText[]> } | null>(null);
  const pinModeRef = useRef<'none' | 'bottom' | 'latest-start'>('latest-start');
  const pinnedAnchorTopRef = useRef<number | null>(null);
  const smoothNavRef = useRef<{ targetTop: number; until: number } | null>(null);
  const busyRef = useRef(busy);
  const stickToBottomRef = useRef(false);
  const latestNavRef = useRef<'at' | 'above' | 'below'>('at');
  const prevScrollTopRef = useRef(0);
  const programmaticScrollRef = useRef(false);
  const activeTurnRef = useRef(1);
  const backScrollRef = useRef<number | null>(null);
  useEffect(() => {
    busyRef.current = busy;
  }, [busy]);
  const scrollRafRef = useRef(0);
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sendRef = useRef<(text: string, forceFullText?: boolean, overrideImages?: ChatImage[]) => Promise<void>>(async () => {});

  const chat: ChatRecord | undefined = chats?.find((c) => c.id === rawChatId) ?? (rawChatId === null ? chats?.[0] : undefined);
  const currentParentKey = docId && chat?.id ? subSessionChatKey(docId, chat.id) : '';
  const subStack = subState && currentParentKey && subState.parentKey === currentParentKey ? subState.stack : EMPTY_SUB_STACK;
  const subDepth = subStack.length;
  const subSession = subStack.at(-1);
  const subReady = !docId || (chats !== undefined && hydration?.docId === docId && hydration.ok);

  useEffect(() => {
    if (!docId) {
      hydratedDocRef.current = null;
      return;
    }
    if (hydratedDocRef.current === docId) return;
    let cancelled = false;
    const targetDocId = docId;
    const seq = subOpSeqRef.current;
    void loadSubSessionForDoc(targetDocId)
      .then((rec) => {
        if (cancelled) return;
        hydratedDocRef.current = targetDocId;
        setHydration({ docId: targetDocId, ok: true });
        if (subOpSeqRef.current !== seq) return;
        if (rec && rec.stack.length > 0) {
          subRevRef.current[rec.chatKey] = rec.revision ?? 0;
          setSelectedChat((prev) => (prev?.docId === targetDocId ? prev : { docId: targetDocId, chatId: rec.chatId }));
          setSubState({ parentKey: rec.chatKey, stack: rec.stack });
        }
      })
      .catch((e) => {
        if (cancelled) return;
        hydratedDocRef.current = targetDocId;
        setHydration({ docId: targetDocId, ok: false });
        setError(`恢复子会话失败：${describeError(e)}`);
      });
    return () => {
      cancelled = true;
    };
  }, [docId]);

  const stored = useMemo(() => chat?.messages ?? [], [chat]);
  // 刚写完的回答先接在后面显示，从库里读到它了再换过去；中间来的别的更新还没有它，不能算数
  const ahead = answered && answered.chatId === chat?.id && answered.messages.length > stored.length;
  if (answered && !ahead) setAnswered(null);
  const messages = ahead ? answered.messages : stored;
  const chatScope = subSession?.id ?? `${docId ?? ''}:${chat?.id ?? ''}`;
  const storedRules = chat?.pinnedRules ?? '';
  const editingRules = pinnedDraft && pinnedDraft.chatId === chat?.id;
  // 存好了、也从库里读回来了，输入框就跟着库走，别处改了也看得到
  if (editingRules && pinnedDraft.saved && pinnedDraft.value === storedRules) setPinnedDraft(null);
  const pinnedRules = editingRules ? pinnedDraft.value : storedRules;

  // 界面上显示的是当前这一层：主会话，或者最里面的子会话
  const shown = subSession?.messages ?? messages;
  const turns = useMemo(() => groupMessagesIntoTurns(shown).map((t) => ({ ...t, key: `${chatScope}/${t.key}` })), [shown, chatScope]);
  const filteredTurns = useMemo(() => filterChatTurns(turns, navQuery), [turns, navQuery]);
  const allCollapsed = turns.length > 0 && turns.every((t) => collapsed[t.key]);
  const chatSel = chatSelState && chatSelState.scope === chatScope ? chatSelState : null;

  const captureChatSelection = useCallback(() => {
    const listEl = listRef.current;
    const sel = window.getSelection();
    if (!listEl || !sel || sel.rangeCount === 0 || sel.isCollapsed) {
      setChatSelState(null);
      return;
    }
    const range = sel.getRangeAt(0);
    if (!listEl.contains(range.startContainer) || !listEl.contains(range.endContainer)) {
      setChatSelState(null);
      return;
    }
    const anchorEl = (
      range.startContainer.nodeType === Node.ELEMENT_NODE ? range.startContainer : range.startContainer.parentElement
    ) as HTMLElement | null;
    if (!anchorEl || anchorEl.closest('input, textarea, button') || !anchorEl.closest('.turn-text')) {
      setChatSelState(null);
      return;
    }
    const text = extractSelectionTextFromRange(range, sel.toString());
    if (!text) {
      setChatSelState(null);
      return;
    }
    const rawRect = range.getBoundingClientRect();
    const rect = rawRect.width > 0 || rawRect.height > 0 ? rawRect : range.getClientRects()[0];
    if (!rect || (rect.width === 0 && rect.height === 0)) return;
    const turn = Number(anchorEl.closest<HTMLElement>('[data-turn]')?.dataset.turn);
    setChatSelState({ scope: chatScope, text, turn, x: rect.left + rect.width / 2, top: rect.top, bottom: rect.bottom });
  }, [chatScope]);

  const quoteIntoInput = useCallback((text: string) => {
    setChatSelState(null);
    window.getSelection()?.removeAllRanges();
    let caretPos = 0;
    setInput((cur) => {
      const next = formatQuotedFollowUp(text, cur);
      caretPos = next.length;
      return next;
    });
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      try {
        el.setSelectionRange(caretPos, caretPos);
      } catch {
        /* ignore */
      }
      el.scrollTop = el.scrollHeight;
    });
  }, []);

  useEffect(() => {
    const onSelectionChange = () => {
      const listEl = listRef.current;
      const sel = window.getSelection();
      if (!listEl || !sel || sel.rangeCount === 0 || sel.isCollapsed) {
        if (chatSelTimerRef.current) {
          clearTimeout(chatSelTimerRef.current);
          chatSelTimerRef.current = null;
        }
        setChatSelState(null);
        return;
      }
      const range = sel.getRangeAt(0);
      if (!listEl.contains(range.startContainer) || !listEl.contains(range.endContainer)) {
        if (chatSelTimerRef.current) {
          clearTimeout(chatSelTimerRef.current);
          chatSelTimerRef.current = null;
        }
        setChatSelState(null);
        return;
      }
      if (!isTouchTabletOrMobile()) return;
      if (chatSelTimerRef.current) clearTimeout(chatSelTimerRef.current);
      chatSelTimerRef.current = setTimeout(() => {
        chatSelTimerRef.current = null;
        captureChatSelection();
      }, 140);
    };
    document.addEventListener('selectionchange', onSelectionChange);
    return () => {
      document.removeEventListener('selectionchange', onSelectionChange);
      if (chatSelTimerRef.current) {
        clearTimeout(chatSelTimerRef.current);
        chatSelTimerRef.current = null;
      }
    };
  }, [captureChatSelection]);

  const dropChatSel = () => {
    setChatSelState(null);
    window.getSelection()?.removeAllRanges();
  };
  useAndroidBack(dropChatSel, !!chatSel);
  useEffect(() => {
    if (!chatSel) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && dropChatSel();
    const onResize = () => setChatSelState(null);
    window.addEventListener('keydown', onKey);
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onResize);
    };
  }, [chatSel]);

  const enterSubSession = (selectedText: string, turnNumber: number) => {
    if (!docId || !subReady || !chat?.id) {
      dropChatSel();
      setError('当前对话尚未就绪，暂无法开启子会话');
      return;
    }
    if (subDepth >= MAX_SUB_SESSION_DEPTH) {
      dropChatSel();
      setError('无法再增加新的子会话（已达 100 层上限）');
      return;
    }
    const source = turns.find((t) => t.turnNumber === turnNumber) ?? turns.at(-1);
    const covered = chat?.memoryCoveredCount ?? 0;
    const sourceMsgs = new Set<ChatMessage>([...(source?.user ? [source.user] : []), ...(source?.assistants ?? [])]);
    const uncoveredParent = messages.slice(covered).filter((m) => !sourceMsgs.has(m));
    const seed: SubSessionSeed = {
      selectedText,
      parentPinnedRules: subSession ? subSession.seed.parentPinnedRules : pinnedRules,
      parentMemorySummary: subSession
        ? buildNestedParentSummary(subSession.seed, subSession.messages)
        : compileInstantMemory({
            prevSummary: chat?.memorySummary,
            slice: uncoveredParent,
            startTurnNumber: Math.floor(covered / 2) + 1,
            maxChars: 900,
          }),
      sourceTurnQuestion: source?.question || source?.quote,
      sourceTurnAnswer: source?.assistants.map((a) => a.content).join('\n\n'),
    };
    const back = { scrollTop: listRef.current?.scrollTop ?? 0, input, images: pendingImages };
    subOpSeqRef.current += 1;
    const nextStack: SubSessionFrame[] = [...subStack, { id: uid(), seed, messages: [], back }];
    const parentChatId = chat.id;
    const parentKey = subSessionChatKey(docId, parentChatId);
    const expectedRevision = subRevRef.current[parentKey] ?? 0;
    if (expectedRevision >= 0) subRevRef.current[parentKey] = expectedRevision + 1;
    // Pin parent chatId so remote sync reordering cannot swap the chat underneath an active sub-session
    setSelectedChat({ docId, chatId: parentChatId });
    setSubState({ parentKey, stack: nextStack });
    void saveSubSessionStack(docId, parentChatId, nextStack, { expectedRevision })
      .then((ok) => {
        if (!ok) {
          // Lock out subsequent stale writes until reload or full exit
          subRevRef.current[parentKey] = -1;
          setError('子会话状态已在其他窗口变更，请刷新后重试');
        }
      })
      .catch((e) => {
        subRevRef.current[parentKey] = -1;
        setError(`子会话没能存到本机：${describeError(e)}`);
      });
    dropChatSel();
    setNavOpen(false);
    setMemoryOpen(false);
    setError('');
    setInput('');
    setPendingImages([]);
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  /** 退到第 depth 层，0 是主会话。退出的几层就此清空，正在输出的回答也停下。 */
  const leaveSubSession = (depth: number) => {
    if (depth < 0 || depth >= subStack.length) return;
    const { back } = subStack[depth];
    ctrlRef.current?.abort();
    ctrlRef.current = null;
    backScrollRef.current = back.scrollTop;
    subOpSeqRef.current += 1;
    const nextStack = subStack.slice(0, depth);
    setSubState(nextStack.length > 0 ? { parentKey: currentParentKey, stack: nextStack } : null);
    if (docId && chat?.id) {
      if (nextStack.length === 0) {
        delete subRevRef.current[currentParentKey];
        void clearSubSessionStack(docId, chat.id).catch((e) => {
          setError(`退出子会话时清理本机记录失败：${describeError(e)}`);
        });
      } else {
        const expectedRevision = subRevRef.current[currentParentKey] ?? 0;
        if (expectedRevision >= 0) subRevRef.current[currentParentKey] = expectedRevision + 1;
        void saveSubSessionStack(docId, chat.id, nextStack, { expectedRevision })
          .then((ok) => {
            if (!ok) {
              // Lock out subsequent stale writes until reload or full exit
              subRevRef.current[currentParentKey] = -1;
              setError('子会话已在其他窗口退出或变更，请刷新后查看');
            }
          })
          .catch((e) => {
            subRevRef.current[currentParentKey] = -1;
            setError(`更新子会话状态失败：${describeError(e)}`);
          });
      }
    }
    dropChatSel();
    setStage(null);
    setError('');
    setInput(back.input);
    setPendingImages(back.images);
  };
  useAndroidBack(() => leaveSubSession(subDepth - 1), subDepth > 0 && chatVisible);

  const ensureDocPages = useCallback(
    (targetPdf: NonNullable<typeof pdf>, targetDocId: string): Promise<PageText[]> => {
      if (docPagesRef.current?.docId === targetDocId) return Promise.resolve(docPagesRef.current.pages);
      if (docPagesPromiseRef.current?.docId === targetDocId) return docPagesPromiseRef.current.promise;
      const promise = getDocumentPages(targetPdf, targetDocId)
        .then((pages) => {
          docPagesRef.current = { docId: targetDocId, pages };
          return pages;
        })
        .finally(() => {
          if (docPagesPromiseRef.current?.docId === targetDocId) docPagesPromiseRef.current = null;
        });
      docPagesPromiseRef.current = { docId: targetDocId, promise };
      return promise;
    },
    [],
  );

  // Pre-warm Markdown/KaTeX chunk and extracted PDF text during idle time while the Chat tab is open.
  useEffect(() => {
    if (!sideOpen || sideTab !== 'chat' || !docId || !pdf) return;
    const run = () => {
      preloadMarkdownBody();
      if (chatContextMode !== 'none') void ensureDocPages(pdf, docId).catch(() => {});
    };
    if (typeof requestIdleCallback === 'function') {
      const id = requestIdleCallback(run, { timeout: 1200 });
      return () => cancelIdleCallback(id);
    }
    const t = setTimeout(run, 250);
    return () => clearTimeout(t);
  }, [sideOpen, sideTab, docId, pdf, chatContextMode, ensureDocPages]);

  useEffect(() => {
    let alive = true;
    const apply = () => {
      if (!alive) return;
      const h = useReader.getState().handoff;
      if (h?.target !== 'chat') return;
      useReader.getState().consumeHandoff();
      if (h.image) {
        const img = h.image;
        if (h.autoSend && h.text.trim() && !ctrlRef.current) {
          void sendRef.current(h.text, undefined, [img]);
          return;
        }
        setPendingState((s) => {
          const activeDocId = useReader.getState().docId;
          const base = s.docId === activeDocId ? s.images : [];
          return { docId: activeDocId, images: [...base, img].slice(-MAX_PENDING_IMAGES) };
        });
        if (h.text) {
          setInput((v) => (v.trim() ? v : h.text));
        }
        setTimeout(() => inputRef.current?.focus(), 0);
        return;
      }
      setInput((v) => `> ${h.text.replace(/\n/g, '\n> ')}\n\n${v}`);
      setTimeout(() => inputRef.current?.focus(), 0);
    };
    const unsub = useReader.subscribe(apply);
    queueMicrotask(apply);
    return () => {
      alive = false;
      unsub();
    };
  }, []);

  const syncLatestNavState = useCallback((el: HTMLElement) => {
    const targetTop = getLatestTurnTop(el);
    const next: 'at' | 'above' | 'below' = isNearLatestTurnStart({
      scrollTop: el.scrollTop,
      latestTurnTop: targetTop,
    })
      ? 'at'
      : el.scrollTop < targetTop
        ? 'above'
        : 'below';
    if (latestNavRef.current !== next) {
      latestNavRef.current = next;
      setLatestNavState(next);
    }
  }, []);

  const snapToLatest = useCallback(() => {
    const el = listRef.current;
    if (!el) return;
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
    const targetTop = pinModeRef.current === 'bottom' ? maxScroll : getLatestTurnTop(el);
    programmaticScrollRef.current = true;
    el.scrollTop = targetTop;
    pinnedAnchorTopRef.current = el.scrollTop;
    prevScrollTopRef.current = el.scrollTop;
    syncLatestNavState(el);
    const latestTurn = Math.max(1, el.getElementsByClassName('chat-turn').length);
    if (activeTurnRef.current !== latestTurn) {
      activeTurnRef.current = latestTurn;
      setActiveTurn(latestTurn);
    }
  }, [syncLatestNavState]);

  const cancelAutoScroll = useCallback(() => {
    smoothNavRef.current = null;
    backScrollRef.current = null;
    pinModeRef.current = 'none';
    pinnedAnchorTopRef.current = null;
    stickToBottomRef.current = false;
  }, []);

  const onListScroll = useCallback(() => {
    const elNow = listRef.current;
    if (programmaticScrollRef.current && elNow) {
      programmaticScrollRef.current = false;
      syncLatestNavState(elNow);
      pinnedAnchorTopRef.current = elNow.scrollTop;
      prevScrollTopRef.current = elNow.scrollTop;
      return;
    }
    setChatSelState((prev) => (prev ? null : prev));
    if (scrollRafRef.current) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = 0;
      const el = listRef.current;
      if (!el) return;
      const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
      const nearBottom = maxScroll - el.scrollTop <= BOTTOM_THRESHOLD_PX;
      const movingDown = el.scrollTop > prevScrollTopRef.current + 0.5;
      const smooth = smoothNavRef.current;
      if (smooth) {
        if (Math.abs(el.scrollTop - smooth.targetTop) <= 2 || Date.now() > smooth.until) {
          smoothNavRef.current = null;
          pinnedAnchorTopRef.current = el.scrollTop;
        }
      } else {
        const nextStick = resolveStickToBottom({
          nearBottom,
          prevStick: stickToBottomRef.current,
          scrollTop: el.scrollTop,
          prevScrollTop: pinnedAnchorTopRef.current ?? prevScrollTopRef.current,
        });
        const movedFromAnchor =
          pinnedAnchorTopRef.current === null
            ? Math.abs(el.scrollTop - prevScrollTopRef.current) > 2
            : Math.abs(el.scrollTop - pinnedAnchorTopRef.current) > 2;
        if (movedFromAnchor) {
          if (pinModeRef.current === 'latest-start') {
            pinModeRef.current = 'none';
            pinnedAnchorTopRef.current = null;
          } else if (pinModeRef.current === 'bottom' && !nextStick) {
            pinModeRef.current = 'none';
            pinnedAnchorTopRef.current = null;
          }
        }
        if (busyRef.current && movingDown && nextStick && nearBottom) {
          pinModeRef.current = 'bottom';
          pinnedAnchorTopRef.current = el.scrollTop;
        }
      }
      stickToBottomRef.current = pinModeRef.current === 'bottom';
      prevScrollTopRef.current = el.scrollTop;
      syncLatestNavState(el);

      const sections = el.getElementsByClassName('chat-turn');
      if (sections.length === 0) return;
      const probeTop = el.scrollTop + Math.min(80, el.clientHeight * 0.25);
      // 贴着底就算最后一轮，哪怕它很短、上面还露着前一轮
      let hi = sections.length - 1;
      let lo = nearBottom ? hi : 0;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (getSectionTop(el, sections[mid] as HTMLElement) <= probeTop) lo = mid;
        else hi = mid - 1;
      }
      const current = Number((sections[lo] as HTMLElement).dataset.turn) || 1;
      if (activeTurnRef.current !== current) {
        activeTurnRef.current = current;
        setActiveTurn(current);
      }
    });
  }, [syncLatestNavState]);

  // Snap to the start of the latest turn (or bottom while streaming) ONLY when Q&A opens or conversation changes.
  // 从子会话退出来时例外：回到进去之前的位置。
  useLayoutEffect(() => {
    if (!chatVisible) return;
    const el = listRef.current;
    smoothNavRef.current = null;
    if (el && backScrollRef.current !== null) {
      const target = backScrollRef.current;
      const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
      programmaticScrollRef.current = true;
      el.scrollTop = target;
      prevScrollTopRef.current = el.scrollTop;
      pinnedAnchorTopRef.current = el.scrollTop;
      pinModeRef.current = 'none';
      stickToBottomRef.current = false;
      // Keep pending back-scroll if parent content hasn't finished expanding yet
      if (maxScroll >= target - 2) backScrollRef.current = null;
      syncLatestNavState(el);
      return;
    }
    pinModeRef.current = busyRef.current ? 'bottom' : 'latest-start';
    stickToBottomRef.current = pinModeRef.current === 'bottom';
    snapToLatest();
    const raf = requestAnimationFrame(() => {
      if (pinModeRef.current === 'none') return;
      snapToLatest();
    });
    return () => cancelAnimationFrame(raf);
  }, [chatVisible, chatScope, snapToLatest, syncLatestNavState]);

  const pinActiveTarget = useCallback(() => {
    const el = listRef.current;
    if (!el) return;
    if (backScrollRef.current !== null) {
      const target = backScrollRef.current;
      const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
      if (Math.abs(el.scrollTop - target) >= 1) {
        programmaticScrollRef.current = true;
        el.scrollTop = target;
        prevScrollTopRef.current = el.scrollTop;
        pinnedAnchorTopRef.current = el.scrollTop;
      }
      if (maxScroll >= target - 2) backScrollRef.current = null;
      syncLatestNavState(el);
      return;
    }
    if (pinModeRef.current === 'none') {
      syncLatestNavState(el);
      return;
    }
    const targetTop = pinModeRef.current === 'bottom' ? Math.max(0, el.scrollHeight - el.clientHeight) : getLatestTurnTop(el);
    if (Math.abs(el.scrollTop - targetTop) >= 1) {
      programmaticScrollRef.current = true;
      el.scrollTop = targetTop;
      pinnedAnchorTopRef.current = el.scrollTop;
      prevScrollTopRef.current = el.scrollTop;
    }
    syncLatestNavState(el);
  }, [syncLatestNavState]);

  // Keep pinned target accurate as content OR viewport height changes (composer, drawer, async images/KaTeX).
  useEffect(() => {
    if (!chatVisible || typeof ResizeObserver === 'undefined') return;
    const inner = listInnerRef.current;
    const outer = listRef.current;
    if (!inner && !outer) return;
    const ro = new ResizeObserver(() => {
      pinActiveTarget();
    });
    if (inner) ro.observe(inner);
    if (outer) ro.observe(outer);
    return () => ro.disconnect();
  }, [chatVisible, pinActiveTarget]);

  // Keep pinned to active target on new messages; never yank user when streaming finishes.
  useEffect(() => {
    if (!chatVisible) return;
    if (!busy && pinModeRef.current === 'bottom') {
      pinModeRef.current = 'none';
      stickToBottomRef.current = false;
      pinnedAnchorTopRef.current = null;
    }
    if (pinModeRef.current !== 'none') snapToLatest();
    else if (listRef.current) syncLatestNavState(listRef.current);
  }, [shown.length, busy, chatVisible, snapToLatest, syncLatestNavState]);

  useEffect(
    () => () => {
      ctrlRef.current?.abort();
      compactCtrlRef.current?.abort();
      if (scrollRafRef.current) cancelAnimationFrame(scrollRafRef.current);
      if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    },
    [],
  );

  const scrollToLatestStart = useCallback(
    (smooth = true) => {
      const latest = turns.at(-1);
      if (latest && collapsed[latest.key]) {
        setCollapsed((c) => ({ ...c, [latest.key]: false }));
      }
      requestAnimationFrame(() => {
        const el = listRef.current;
        if (!el) return;
        const targetTop = getLatestTurnTop(el);
        pinModeRef.current = 'latest-start';
        stickToBottomRef.current = false;
        pinnedAnchorTopRef.current = targetTop;
        smoothNavRef.current = smooth ? { targetTop, until: Date.now() + 900 } : null;
        prevScrollTopRef.current = targetTop;
        if (latest) {
          activeTurnRef.current = latest.turnNumber;
          setActiveTurn(latest.turnNumber);
        }
        el.scrollTo({ top: targetTop, behavior: smooth ? 'smooth' : 'auto' });
      });
    },
    [turns, collapsed],
  );

  const toggleCollapseTurn = useCallback((key: string) => setCollapsed((c) => ({ ...c, [key]: !c[key] })), []);
  const toggleCollapseAll = () => setCollapsed((c) => ({ ...c, ...Object.fromEntries(turns.map((t) => [t.key, !allCollapsed])) }));

  const jumpToTurn = useCallback(
    (turnNumber: number, closeDrawer = false) => {
      const target = turns.find((t) => t.turnNumber === turnNumber);
      if (!target) return;
      setCollapsed((c) => (c[target.key] ? { ...c, [target.key]: false } : c));
      if (closeDrawer) setNavOpen(false);
      smoothNavRef.current = null;
      pinModeRef.current = 'none';
      pinnedAnchorTopRef.current = null;
      stickToBottomRef.current = false;
      activeTurnRef.current = turnNumber;
      setActiveTurn(turnNumber);
      setFlashTurn(turnNumber);
      if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
      flashTimerRef.current = setTimeout(() => setFlashTurn(null), 1300);
      requestAnimationFrame(() => {
        const el = listRef.current;
        const sec = el?.querySelector<HTMLElement>(`[data-turn="${turnNumber}"]`);
        if (!el || !sec) return;
        const top = Math.max(0, getSectionTop(el, sec) - 8);
        smoothNavRef.current = { targetTop: top, until: Date.now() + 900 };
        el.scrollTo({ top, behavior: 'smooth' });
      });
    },
    [turns],
  );

  const runCompaction = useCallback(
    async (
      targetChatId: string,
      fullMessages: ChatMessage[],
      prevSummary: string | undefined,
      prevCovered: number,
      manual: boolean,
      cacheFriendlyOverride?: boolean,
    ) => {
      const s = useSettings.getState();
      const plan = evaluateCompactionPlan(fullMessages, prevCovered, {
        mode: s.chatCompactionMode ?? 'llm',
        manual,
        cacheFriendly: cacheFriendlyOverride ?? (s.chatContextMode ?? 'full') === 'full',
      });
      if (!plan.shouldCompact) return;
      const slice = fullMessages.slice(prevCovered, plan.targetCoveredCount);
      const save = async (memorySummary: string) => {
        const latest = await db.chats.get(targetChatId);
        if (
          !memorySummary ||
          !latest ||
          (latest.memoryCoveredCount ?? 0) >= plan.targetCoveredCount ||
          latest.messages.length < plan.targetCoveredCount
        ) {
          return;
        }
        await db.chats.update(targetChatId, {
          memorySummary,
          memoryCoveredCount: plan.targetCoveredCount,
          updatedAt: Date.now(),
        });
      };
      if (s.chatCompactionMode === 'instant') {
        await save(compileInstantMemory({ prevSummary, slice, startTurnNumber: Math.floor(prevCovered / 2) + 1 }));
        return;
      }
      if (compactCtrlRef.current) return;
      let llm;
      try {
        llm = getChatLLM();
      } catch (e) {
        if (manual) setError(describeError(e));
        return;
      }
      const ctrl = new AbortController();
      compactCtrlRef.current = ctrl;
      setCompactingChatId(targetChatId);
      let summaryOut = '';
      try {
        for await (const d of llm.provider.chat({
          messages: buildCompactionMessages({
            title,
            to: langLabel(s.targetLang),
            prevSummary,
            slice,
          }),
          signal: ctrl.signal,
          temperature: 0.1,
        })) {
          summaryOut += d;
        }
        if (!ctrl.signal.aborted) await save(normalizeMemorySummary(summaryOut));
      } catch (e) {
        if (manual && !ctrl.signal.aborted) {
          setError(`记忆压缩失败：${describeError(e)}`);
        }
      } finally {
        if (compactCtrlRef.current === ctrl) {
          compactCtrlRef.current = null;
          setCompactingChatId(null);
        }
      }
    },
    [title],
  );

  const send = async (text: string, forceFullText?: boolean, overrideImages?: ChatImage[]) => {
    const attached = overrideImages ?? pendingImages;
    const trimmed = text.trim();
    // Synchronous lock: the controller is claimed before the first await.
    if (!docId || !pdf || !subReady || (!trimmed && attached.length === 0) || ctrlRef.current) return;
    subOpSeqRef.current += 1;
    setError('');
    let llm;
    try {
      llm = getChatLLM();
    } catch (e) {
      setError(describeError(e));
      return;
    }
    preloadMarkdownBody();
    const sub = subSession;
    const effectiveCtxMode: ChatContextMode = forceFullText ? 'full' : chatContextMode;
    const ctrl = new AbortController();
    ctrlRef.current = ctrl;
    const smoother = createStreamSmoother((displayed) => channel.set(displayed));
    ctrl.signal.addEventListener('abort', smoother.stop);
    const s = useSettings.getState();
    const mode = s.chatMode ?? 'extended';
    const finalText = trimmed;
    const fallbackTitle = attached[0]?.pageIndex !== undefined ? `第 ${attached[0].pageIndex + 1} 页截图` : '截图提问';
    const userMsg: ChatMessage = attached.length ? { role: 'user', content: finalText, images: attached } : { role: 'user', content: finalText };
    const history = [...shown, userMsg];
    const id = chat?.id ?? uid();
    const existingMemorySummary = chat?.memorySummary;
    const existingMemoryCovered = chat?.memoryCoveredCount ?? 0;
    const currentPage = (attached[0]?.pageIndex ?? useReader.getState().currentPage) + 1;
    const recentQuery = sub
      ? `${sub.seed.selectedText}\n${finalText}`
      : history
          .filter((m) => m.role === 'user')
          .slice(-2)
          .map((m) => m.content)
          .join('\n');
    const targetDocId = docId;
    const targetChatId = chat?.id ?? '';
    const targetParentKey = targetDocId && targetChatId ? subSessionChatKey(targetDocId, targetChatId) : '';
    const saveSub = (next: ChatMessage[]) => {
      if (!sub) return;
      subOpSeqRef.current += 1;
      setSubState((prev) => {
        if (!prev || prev.parentKey !== targetParentKey) return prev;
        if (!prev.stack.some((f) => f.id === sub.id)) return prev;
        return {
          ...prev,
          stack: prev.stack.map((f) => (f.id === sub.id ? { ...f, messages: next } : f)),
        };
      });
      if (targetDocId && targetChatId) {
        void updateSubSessionMessages(targetDocId, targetChatId, sub.id, next).catch((e) => {
          setError(`子会话消息没能存到本机：${describeError(e)}`);
        });
      }
    };
    let out = '';
    let requestHasImages = attached.length > 0;
    let usedPaperMode: ChatContextTrace['paperMode'] = 'none';
    pinModeRef.current = 'bottom';
    stickToBottomRef.current = true;
    channel.set('');
    setStage(effectiveCtxMode !== 'none' ? 'context' : 'waiting');
    if (!overrideImages) setPendingImages([]);
    setInput('');
    try {
      if (sub) {
        saveSub(history);
      } else {
        await db.chats.put({
          id,
          docId,
          title: chat?.title ?? (finalText.slice(0, 40) || fallbackTitle),
          messages: history,
          updatedAt: Date.now(),
          ...(existingMemorySummary ? { memorySummary: existingMemorySummary } : {}),
          ...(existingMemoryCovered > 0 ? { memoryCoveredCount: existingMemoryCovered } : {}),
          ...(pinnedRules ? { pinnedRules } : {}),
        });
        setChatId(id);
      }
      ctrl.signal.throwIfAborted();
      const pages = effectiveCtxMode !== 'none' ? await Promise.race([ensureDocPages(pdf, docId), aborted(ctrl.signal)]) : null;

      const buildAttempt = (opts: {
        ctxMode: ChatContextMode;
        ragBudget: number;
        frontPages: number;
        recentPrior: number;
        stripCurrentImages: boolean;
        recoveredFromOverflow: boolean;
      }) => {
        let paperContext = '';
        let paperMode: ChatContextTrace['paperMode'] = 'none';
        let selectedPages: number[] = [];
        let totalPages = pages?.length ?? 0;
        if (opts.ctxMode !== 'none' && pages) {
          const built = buildPaperContext(pages, {
            query: recentQuery,
            currentPage,
            fullLimit: CONTEXT_CHARS,
            ragBudget: opts.ragBudget,
            forceRetrieval: opts.ctxMode === 'smart',
            frontPages: opts.frontPages,
          });
          paperContext = `\n\n<paper>\n${built.context}\n</paper>`;
          paperMode = built.mode === 'full' ? 'full' : 'smart';
          selectedPages = built.selectedPages;
          totalPages = built.totalPages;
        }
        const cacheFriendly = paperMode === 'full' && !opts.recoveredFromOverflow;
        const compacted = sub
          ? buildSubSessionChatHistory(history, sub.seed, {
              recentPrior: opts.recentPrior,
              stripCurrentImages: opts.stripCurrentImages,
            })
          : buildCompactedChatHistory(history, {
              memorySummary: existingMemorySummary,
              memoryCoveredCount: existingMemoryCovered,
              pinnedRules,
              ...(cacheFriendly ? { cacheFriendly: true } : { recentPrior: opts.recentPrior }),
              stripCurrentImages: opts.stripCurrentImages,
            });
        const apiHistory = prepareMultimodalHistory(compacted.apiMessages);
        const system = buildChatSystemPrompt({
          template: s.prompts.chatSystem,
          to: langLabel(s.targetLang),
          title,
          mode,
          paperContext,
          hasImages: apiHistory.some((m) => !!m.images?.length),
        });
        const historyTokens = estimatePayloadTokens(apiHistory);
        const trace: ChatContextTrace = {
          paperMode,
          selectedPages,
          totalPages,
          paperTokens: estimateTextTokens(paperContext),
          historyTokens,
          estimatedTokens: estimateTextTokens(system) + historyTokens,
          checkpointTurns: existingMemorySummary ? Math.floor(existingMemoryCovered / 2) : 0,
          recentTurns: Math.ceil(Math.max(0, history.length - 1 - compacted.recentStartIndex) / 2),
          prunedOldImages: compacted.prunedOldImages,
          recoveredFromOverflow: opts.recoveredFromOverflow,
          compactionMode: s.chatCompactionMode,
        };
        return { messages: [{ role: 'system' as const, content: system }, ...apiHistory], trace };
      };

      const run = async (opts: Parameters<typeof buildAttempt>[0]): Promise<ChatContextTrace['paperMode']> => {
        const attempt = buildAttempt(opts);
        if (!sub) setLastTrace({ chatId: id, trace: attempt.trace });
        setStage('waiting');
        for await (const d of llm.provider.chat({
          messages: attempt.messages,
          signal: ctrl.signal,
          temperature: llm.cfg.temperature ?? CHAT_MODE_TEMPERATURE[mode],
        })) {
          out += d;
          smoother.push(d);
        }
        return attempt.trace.paperMode;
      };

      try {
        usedPaperMode = await run({
          ctxMode: effectiveCtxMode,
          ragBudget: effectiveCtxMode === 'smart' ? SMART_CONTEXT_BUDGET_CHARS : 52_000,
          frontPages: effectiveCtxMode === 'smart' ? 1 : 3,
          recentPrior: RECENT_HISTORY_MESSAGES,
          stripCurrentImages: false,
          recoveredFromOverflow: false,
        });
      } catch (e) {
        const reason = describeError(e);
        if (out || ctrl.signal.aborted || !isContextOverflowError(reason)) throw e;
        const stripCurrentImages = isImagePayloadOverflowError(reason) || effectiveCtxMode === 'none';
        requestHasImages &&= !stripCurrentImages;
        usedPaperMode = await run({
          ctxMode: effectiveCtxMode === 'none' ? 'none' : 'smart',
          ragBudget: OVERFLOW_RECOVERY_BUDGET_CHARS,
          frontPages: 1,
          recentPrior: 0,
          stripCurrentImages,
          recoveredFromOverflow: true,
        });
      }
    } catch (e) {
      if (!ctrl.signal.aborted) {
        setError(formatChatErrorWithVisionHint(describeError(e), requestHasImages));
      }
    }
    if (!ctrl.signal.aborted && out) {
      await smoother.finish(180);
    }
    smoother.stop();
    ctrl.signal.removeEventListener('abort', smoother.stop);
    const nextMessages: ChatMessage[] = [...history, { role: 'assistant', content: out }];
    if (out && sub) saveSub(nextMessages);
    if (out && !sub) {
      setAnswered({ chatId: id, messages: nextMessages });
      try {
        // update (not put): if the chat was deleted meanwhile it stays deleted
        await db.chats.update(id, { messages: nextMessages, updatedAt: Date.now() });
        void runCompaction(id, nextMessages, existingMemorySummary, existingMemoryCovered, false, usedPaperMode === 'full');
      } catch (e) {
        setError(`这条回答没能存到本机：${describeError(e)}`);
      }
    }
    // 退出子会话会放下还没停稳的这一次，那时可能已经问了新的
    if (ctrlRef.current === ctrl) {
      ctrlRef.current = null;
      setStage(null);
    }
  };
  useEffect(() => {
    sendRef.current = send;
  });

  const onPasteImage = async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files: Blob[] = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (it.kind === 'file' && it.type.startsWith('image/')) {
        const f = it.getAsFile();
        if (f) files.push(f);
      }
    }
    if (!files.length) return;
    e.preventDefault();
    try {
      const encoded = await Promise.all(files.slice(0, MAX_PENDING_IMAGES).map((f) => encodeImageFile(f)));
      setPendingImages((prev) => [...prev, ...encoded].slice(-MAX_PENDING_IMAGES));
    } catch (err) {
      setError(describeError(err));
    }
  };

  useEffect(() => {
    if (!pinnedDraft || pinnedDraft.saved) return;
    const t = setTimeout(async () => {
      await db.chats.update(pinnedDraft.chatId, { pinnedRules: pinnedDraft.value, updatedAt: Date.now() });
      setPinnedDraft((d) => (d === pinnedDraft ? { ...d, saved: true } : d));
    }, 400);
    return () => clearTimeout(t);
  }, [pinnedDraft]);

  const displayActiveTurn = Math.min(Math.max(1, activeTurn), Math.max(1, turns.length));
  const showFloatNav = turns.length >= 2 || (latestNavState !== 'at' && turns.length > 0);
  const coveredCount = chat?.memoryCoveredCount ?? 0;
  const canCompact = useMemo(
    () => evaluateCompactionPlan(messages, coveredCount, { mode: chatCompactionMode, manual: true }).shouldCompact,
    [messages, coveredCount, chatCompactionMode],
  );
  const coveredTurns = Math.floor(coveredCount / 2);
  const trace = lastTrace && lastTrace.chatId === chat?.id ? lastTrace.trace : null;

  const startNew = () => {
    subOpSeqRef.current += 1;
    setSubState(null);
    setChatId('');
    setNavOpen(false);
    setMemoryOpen(false);
  };
  const removeChat = async () => {
    if (!chat || !(await confirmAction({ title: '删除此对话？', body: `「${chat.title}」删除后无法恢复。`, confirm: '删除', danger: true }))) return;
    compactCtrlRef.current?.abort();
    subOpSeqRef.current += 1;
    setSubState(null);
    void db.chats.delete(chat.id);
    if (docId) {
      delete subRevRef.current[subSessionChatKey(docId, chat.id)];
      void clearSubSessionStack(docId, chat.id).catch((e) => {
        setError(`清理子会话失败：${describeError(e)}`);
      });
    }
    setChatId(null);
    setNavOpen(false);
    setMemoryOpen(false);
  };
  const forget = () => {
    if (!chat) return;
    compactCtrlRef.current?.abort();
    void db.chats.update(chat.id, { memorySummary: '', memoryCoveredCount: 0, updatedAt: Date.now() });
  };
  const quick = pendingImages.length ? FIGURE_QUICK_PROMPTS.map((q) => ({ ...q, full: false })) : subSession ? [] : QUICK.map((q) => ({ ...q, full: true }));

  return (
    <>
      {subSession ? (
        <div className="panel-opts">
          <button type="button" className="btn quiet sm" onClick={() => leaveSubSession(subDepth - 1)}>
            <Icon name="back" size="sm" />
            {subDepth === 1 ? '返回主会话' : `返回第 ${subDepth - 1} 层`}
          </button>
          <span className="hint grow clip">{subDepth === 1 ? '临时子会话' : `第 ${subDepth} 层子会话`} · 退出自动清空</span>
          {subDepth > 1 && (
            <button type="button" className="btn quiet sm" onClick={() => leaveSubSession(0)}>
              回主会话
            </button>
          )}
        </div>
      ) : (
        <div className="panel-opts">
          <select
            className="select ghost grow"
            value={chat?.id ?? ''}
            onChange={(e) => {
              subOpSeqRef.current += 1;
              setSubState(null);
              setChatId(e.target.value || '');
              setNavOpen(false);
              setMemoryOpen(false);
            }}
            disabled={busy}
            aria-label="对话"
          >
            {!chat && <option value="">新对话</option>}
            {chats?.map((c) => (
              <option key={c.id} value={c.id}>
                {c.title}
              </option>
            ))}
          </select>
          <button type="button" className="tool" aria-label="新对话" data-tip="新对话" disabled={busy || !chat} onClick={startNew}>
            <Icon name="plus" />
          </button>
          {chat && (
            <>
              <button ref={menuRef} type="button" className="tool" aria-label="这段对话" data-tip="这段对话" aria-haspopup="menu" aria-expanded={menuOpen} onClick={() => setMenuOpen((v) => !v)}>
                {compactingChatId === chat.id ? <span className="spin" /> : <Icon name="more" />}
              </button>
              <Menu open={menuOpen} onClose={() => setMenuOpen(false)} anchor={menuRef} align="end" label="这段对话">
                <MenuItem
                  icon="search"
                  checked={navOpen}
                  disabled={!turns.length}
                  onSelect={() => {
                    setNavOpen((v) => !v);
                    setMemoryOpen(false);
                  }}
                >
                  找一轮问答
                </MenuItem>
                <MenuItem disabled={!turns.length} onSelect={toggleCollapseAll}>
                  {allCollapsed ? '展开全部回答' : '收起全部回答'}
                </MenuItem>
                <MenuItem
                  icon="memory"
                  checked={memoryOpen}
                  note={chat.pinnedRules?.trim() ? '有要求' : undefined}
                  onSelect={() => {
                    setMemoryOpen((v) => !v);
                    setNavOpen(false);
                  }}
                >
                  记忆和要求
                </MenuItem>
                <MenuItem icon="settings" onSelect={() => openSettings('translate')}>
                  问答设置
                </MenuItem>
                <MenuLine />
                <MenuItem icon="trash" danger disabled={busy} onSelect={() => void removeChat()}>
                  删除对话
                </MenuItem>
              </Menu>
            </>
          )}
        </div>
      )}

      {memoryOpen && chat && (
        <div className="drawer scroll">
          <div className="line">
            <label className="hint grow" htmlFor="chat-rules">
              这段对话里，每次回答都要遵守的要求
            </label>
            <button type="button" className="tool sm" aria-label="关闭" onClick={() => setMemoryOpen(false)}>
              <Icon name="close" size="sm" />
            </button>
          </div>
          <textarea
            id="chat-rules"
            className="textarea"
            rows={2}
            placeholder="比如：推导不要跳步，先给结论再证明"
            value={pinnedRules}
            disabled={busy}
            onChange={(e) => setPinnedDraft({ chatId: chat.id, value: e.target.value })}
          />
          <p className="hint">
            {chat.memorySummary
              ? `前 ${coveredTurns} 轮已经压成要点，提问时带上要点和最近一轮原文。`
              : chatCompactionMode === 'instant'
                ? '对话长一点以后，前面的问答会在本机压成要点，提问时带上要点和最近一轮原文。'
                : '对话长了以后，会请模型在后台把前面的问答写成摘要，提问时带上摘要和最近一轮原文。'}
          </p>
          {chat.memorySummary && <div className="drawer-text scroll">{chat.memorySummary}</div>}
          {(canCompact || chat.memorySummary) && (
            <div className="line">
              {canCompact && (
                <button
                  type="button"
                  className="btn sm"
                  disabled={busy || compactingChatId !== null}
                  onClick={() => void runCompaction(chat.id, messages, chat.memorySummary, coveredCount, true)}
                >
                  {compactingChatId === chat.id ? '正在压缩' : '现在就压缩'}
                </button>
              )}
              {chat.memorySummary && (
                <button type="button" className="btn quiet sm" disabled={busy} onClick={forget}>
                  清空记忆
                </button>
              )}
            </div>
          )}
          {trace && <p className="hint">{formatContextTraceSummary(trace)}</p>}
        </div>
      )}

      {navOpen && turns.length > 0 && (
        <div className="drawer">
          <div className="search">
            <Icon name="search" size="sm" />
            <input autoFocus placeholder="找问过的、答过的" aria-label="找一轮问答" value={navQuery} onChange={(e) => setNavQuery(e.target.value)} />
            <button type="button" className="tool" aria-label="关闭" onClick={() => setNavOpen(false)}>
              <Icon name="close" size="sm" />
            </button>
          </div>
          <div className="drawer-list scroll">
            {filteredTurns.map(({ turn, matchedInAnswerOnly }) => (
              <button key={turn.key} type="button" className="row" aria-current={displayActiveTurn === turn.turnNumber || undefined} onClick={() => jumpToTurn(turn.turnNumber, true)}>
                <span className="row-t">{turn.summary}</span>
                {matchedInAnswerOnly && <small>回答里有</small>}
              </button>
            ))}
            {!filteredTurns.length && <p className="hint">没有找到</p>}
          </div>
        </div>
      )}

      <div className="chat">
        <div
          className="panel-body scroll"
          ref={listRef}
          onScroll={onListScroll}
          onWheel={cancelAutoScroll}
          onTouchStart={cancelAutoScroll}
          onPointerDown={cancelAutoScroll}
          onKeyDown={cancelAutoScroll}
          onMouseUp={() => setTimeout(captureChatSelection, 0)}
        >
          <div ref={listInnerRef}>
            {shown.length === 0 && !busy && (
              <div className="empty">
                <Icon name="chat" size="lg" />
                <p>
                  {subSession
                    ? `已带入${subDepth === 1 ? '主会话' : '上层会话'}上下文与所选内容，直接输入问题即可追问。`
                    : chatMode === 'extended'
                      ? '问这篇论文的任何问题。先依据原文回答，原文没讲的再补充背景知识。'
                      : '只依据原文回答，原文没讲的会直说。'}
                </p>
              </div>
            )}
            {turns.map((turn) => (
              <ChatTurnCard key={turn.key} turn={turn} collapsed={!!collapsed[turn.key]} flashed={flashTurn === turn.turnNumber} onToggleCollapse={toggleCollapseTurn} onPreviewImg={setPreviewImg} />
            ))}
            {busy && shown.at(-1)?.role === 'user' && <LiveAnswer channel={channel} reading={stage === 'context'} />}
            {error && (
              <div className="note-box err">
                <Icon name="err" />
                <div>
                  {error}
                  {/尚未配置|切换为支持视觉的模型/.test(error) && (
                    <button type="button" className="btn sm" onClick={() => openSettings('providers')}>
                      去设置
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
        {showFloatNav && (
          <div className="chat-nav" role="navigation" aria-label="在问答之间跳转">
            {turns.length >= 2 && (
              <>
                <button type="button" className="tool sm" aria-label="上一个问题" data-tip="上一个问题" disabled={displayActiveTurn <= 1} onClick={() => jumpToTurn(Math.max(1, displayActiveTurn - 1))}>
                  <Icon name="up" size="sm" />
                </button>
                <span className="num">
                  {displayActiveTurn} / {turns.length}
                </span>
                <button type="button" className="tool sm" aria-label="下一个问题" data-tip="下一个问题" disabled={displayActiveTurn >= turns.length} onClick={() => jumpToTurn(Math.min(turns.length, displayActiveTurn + 1))}>
                  <Icon name="down" size="sm" />
                </button>
              </>
            )}
            {latestNavState !== 'at' && (
              <button
                type="button"
                className="btn quiet sm"
                data-tip="回到最新一轮问答开头"
                onClick={() => scrollToLatestStart(true)}
              >
                {busy && latestNavState === 'above' ? '正在回答' : '回到最新'}
              </button>
            )}
          </div>
        )}
      </div>

      <div className="panel-foot">
        {quick.length > 0 && (
          <div className="chips">
            {quick.map((q) => (
              <button key={q.label} type="button" className="chip" disabled={busy || !subReady} onClick={() => void send(q.prompt, q.full || undefined)}>
                {q.label}
              </button>
            ))}
          </div>
        )}
        <div className="composer">
          {pendingImages.length > 0 && (
            <div className="shots">
              {pendingImages.map((img, idx) => (
                <div key={idx} className="shot-new">
                  <button type="button" className="shot" aria-label="放大截图" onClick={() => setPreviewImg(img)}>
                    <img src={imageDataUrl(img)} alt={`要发送的第 ${idx + 1} 张截图`} decoding="async" />
                  </button>
                  <button type="button" className="shot-x" aria-label="移除截图" onClick={() => setPendingImages((prev) => prev.filter((_, k) => k !== idx))}>
                    <Icon name="close" size="sm" />
                  </button>
                </div>
              ))}
            </div>
          )}
          <textarea
            ref={inputRef}
            aria-label="提问"
            placeholder={pendingImages.length ? '问这张图' : subSession ? '接着问选中的内容' : '问这篇论文'}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onPaste={(e) => void onPasteImage(e)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void send(input);
              }
            }}
          />
          <div>
            <button type="button" className="tool" aria-label="框选截图提问" data-tip="框选截图提问（支持论文与右侧栏），也可直接粘贴截图" aria-pressed={cropMode} disabled={!pdf || busy} onClick={toggleCropMode}>
              <Icon name="crop" />
            </button>
            {busy ? (
              <button type="button" className="send" aria-label="停止回答" data-tip="停止" onClick={() => ctrlRef.current?.abort()}>
                <Icon name="stop" />
              </button>
            ) : (
              <button type="button" className="send" aria-label="发送" data-tip="发送 (Enter)" disabled={!subReady || (!input.trim() && !pendingImages.length)} onClick={() => void send(input)}>
                <Icon name="send" />
              </button>
            )}
          </div>
        </div>
      </div>

      {chatSel && (
        <FloatingBar x={chatSel.x} top={chatSel.top} bottom={chatSel.bottom} label="选中的文字">
          <TapButton className="tool" onTap={() => quoteIntoInput(chatSel.text)}>
            引用提问
          </TapButton>
          <TapButton
            className="tool"
            data-tip={subDepth < MAX_SUB_SESSION_DEPTH ? '开启临时子会话深入追问（退出后自动清空）' : '已达 100 层上限，无法再增加新的子会话'}
            disabled={busy || subDepth >= MAX_SUB_SESSION_DEPTH}
            onTap={() => enterSubSession(chatSel.text, chatSel.turn)}
          >
            {subDepth < MAX_SUB_SESSION_DEPTH ? '子会话' : '无法再增加新的子会话'}
          </TapButton>
          <TapButton
            className="tool"
            aria-label="复制"
            data-tip="复制"
            onTap={() => {
              void navigator.clipboard.writeText(chatSel.text);
              setChatSelState(null);
              window.getSelection()?.removeAllRanges();
            }}
          >
            <Icon name="copy" />
          </TapButton>
        </FloatingBar>
      )}
      <Dialog
        open={!!previewImg}
        onClose={() => setPreviewImg(null)}
        size="lg"
        className="shot-view"
        title={previewImg?.pageIndex !== undefined ? `第 ${previewImg.pageIndex + 1} 页的截图` : '截图'}
      >
        {previewImg && <img src={imageDataUrl(previewImg)} alt="放大的截图" />}
      </Dialog>
    </>
  );
}
