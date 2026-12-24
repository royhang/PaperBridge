import { useLiveQuery } from 'dexie-react-hooks';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { db, uid, type ChatRecord } from '../../db/db';
import { openSettings } from '../../lib/nav';
import { buildPaperContext, type PageText } from '../../lib/bm25';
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
  selectApiChatHistory,
} from '../../lib/chatImage';
import { buildChatSystemPrompt, CHAT_MODE_TEMPERATURE } from '../../lib/chatPrompt';
import { splitStreamingMarkdown } from '../../lib/chatStream';
import { filterChatTurns, groupMessagesIntoTurns, type ChatTurn } from '../../lib/chatTurns';
import { getDocumentPages } from '../../pdf/loader';
import type { ChatImage, ChatMessage } from '../../providers/types';
import { describeError, getChatLLM, langLabel } from '../../services/translate';
import { useReader } from '../../store/reader';
import { useSettings } from '../../store/settings';
import { Icon } from '../Icon';
import { Markdown } from '../Markdown';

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

const StreamingMarkdown = memo(function StreamingMarkdown({ text }: { text: string }) {
  const { stable, tail } = useMemo(() => splitStreamingMarkdown(text), [text]);
  return (
    <>
      {stable && <Markdown text={stable} />}
      <Markdown text={tail} />
    </>
  );
});

interface ChatTurnCardProps {
  turn: ChatTurn;
  collapsed: boolean;
  flashed: boolean;
  onToggleCollapse: (key: string) => void;
  onPreviewImg: (img: ChatImage) => void;
}

const ChatThumbImg = memo(function ChatThumbImg({
  img,
  alt,
  className,
}: {
  img: ChatImage;
  alt: string;
  className?: string;
}) {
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
        className="msg-img-placeholder"
        style={box ? { width: box.width, height: box.height } : undefined}
        aria-label={alt}
      />
    );
  }
  return (
    <img
      src={cached}
      alt={alt}
      className={className}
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

  return (
    <section
      className={`chat-turn${flashed ? ' flash' : ''}`}
      data-turn={turn.turnNumber}
      data-turn-key={turn.key}
    >
      {turn.user && (
        <div className="msg user">
          <div className="chat-turn-head">
            <span className="chat-turn-badge">Q{turn.turnNumber}</span>
            {turn.firstImagePage !== undefined && (
              <span className="chat-turn-meta">p.{turn.firstImagePage + 1} 图</span>
            )}
            <div className="spacer" />
            {hasAnswer && (
              <button
                type="button"
                className="chat-mini-btn"
                onClick={() => onToggleCollapse(turn.key)}
                title={collapsed ? '展开此轮回答' : '收起此轮回答，方便翻阅'}
              >
                {collapsed ? '展开' : '收起'}
              </button>
            )}
            {hasAnswer && (
              <button type="button" className="chat-mini-btn" onClick={copyAnswer} title="复制此轮回答">
                {copied ? '已复制' : '复制'}
              </button>
            )}
          </div>
          <div className="bubble">
            {turn.user.images && turn.user.images.length > 0 && (
              <div className="msg-images">
                {turn.user.images.map((img, j) => (
                  <button
                    key={j}
                    type="button"
                    className="msg-img-card"
                    title={img.pageIndex !== undefined ? `点击放大查看（第 ${img.pageIndex + 1} 页截图）` : '点击放大查看'}
                    onClick={() => onPreviewImg(img)}
                  >
                    <ChatThumbImg
                      img={img}
                      alt={img.pageIndex !== undefined ? `第 ${img.pageIndex + 1} 页图表` : '图表截图'}
                      className="msg-img-thumb"
                    />
                    {img.pageIndex !== undefined && <span className="chat-thumb-badge">p.{img.pageIndex + 1}</span>}
                  </button>
                ))}
              </div>
            )}
            {turn.quote && (
              <details className="chat-quote-box">
                <summary>引用原文</summary>
                <div className="chat-quote-text">{turn.quote}</div>
              </details>
            )}
            {turn.question && <div className="chat-user-text">{turn.question}</div>}
          </div>
        </div>
      )}
      {hasAnswer && (
        <div className="msg assistant">
          {!turn.user && (
            <div className="chat-turn-head assistant-only">
              <span className="chat-turn-badge">A{turn.turnNumber}</span>
              <div className="spacer" />
              <button type="button" className="chat-mini-btn" onClick={() => onToggleCollapse(turn.key)}>
                {collapsed ? '展开' : '收起'}
              </button>
              <button type="button" className="chat-mini-btn" onClick={copyAnswer}>
                {copied ? '已复制' : '复制'}
              </button>
            </div>
          )}
          <div className="bubble">
            {collapsed ? (
              <button type="button" className="chat-collapsed-bar" onClick={() => onToggleCollapse(turn.key)}>
                已收起回答（约 {turn.answerChars} 字）· 点击展开
              </button>
            ) : (
              turn.assistants.map((a, idx) => (
                <div key={idx} className={idx > 0 ? 'chat-ans-part' : undefined}>
                  <Markdown text={a.content} />
                </div>
              ))
            )}
          </div>
        </div>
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
  const chatMode = useSettings((s) => s.chatMode);
  const setSettings = useSettings((s) => s.set);
  const cropMode = useReader((s) => s.cropMode);
  const toggleCropMode = useReader((s) => s.toggleCropMode);
  const chats = useLiveQuery(
    async () =>
      docId
        ? (await db.chats.where('docId').equals(docId).toArray()).sort((a, b) => b.updatedAt - a.updatedAt)
        : [],
    [docId],
  );
  const [chatId, setChatId] = useState<string | null>(null);
  const [input, setInput] = useState('');
  const [pendingState, setPendingState] = useState<{ docId: string | null; images: ChatImage[] }>({ docId: null, images: [] });
  const [previewState, setPreviewState] = useState<{ docId: string | null; img: ChatImage } | null>(null);
  const [streaming, setStreaming] = useState<string | null>(null);
  const [streamStage, setStreamStage] = useState<'context' | 'waiting' | 'streaming' | null>(null);
  const [error, setError] = useState('');
  /** Whether to attach paper context (full text for normal papers, auto BM25 retrieval for 100+ page PDFs). */
  const [includeFullText, setIncludeFullText] = useState(true);
  const [navOpen, setNavOpen] = useState(false);
  const [navQuery, setNavQuery] = useState('');
  const [collapsedState, setCollapsedState] = useState<{ scope: string; keys: Record<string, boolean> }>({ scope: '', keys: {} });
  const [flashTurn, setFlashTurn] = useState<number | null>(null);
  const [isAtBottom, setIsAtBottom] = useState(true);
  const [activeTurn, setActiveTurn] = useState(1);

  const pendingImages = pendingState.docId === docId ? pendingState.images : [];
  const previewImg = previewState && previewState.docId === docId ? previewState.img : null;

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
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const docPagesRef = useRef<{ docId: string; pages: PageText[] } | null>(null);
  const docPagesPromiseRef = useRef<{ docId: string; promise: Promise<PageText[]> } | null>(null);
  const stickToBottomRef = useRef(true);
  const isAtBottomRef = useRef(true);
  const activeTurnRef = useRef(1);
  const streamRafRef = useRef(0);
  const scrollRafRef = useRef(0);
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sendRef = useRef<(text: string, forceFullText?: boolean, overrideImages?: ChatImage[]) => Promise<void>>(async () => {});

  const chat: ChatRecord | undefined = chats?.find((c) => c.id === chatId) ?? (chatId === null ? chats?.[0] : undefined);
  const messages = useMemo(() => chat?.messages ?? [], [chat]);
  const chatScope = `${docId ?? ''}:${chat?.id ?? ''}`;
  const collapsedKeys = useMemo(
    () => (collapsedState.scope === chatScope ? collapsedState.keys : {}),
    [collapsedState, chatScope],
  );

  const turns = useMemo(() => groupMessagesIntoTurns(messages), [messages]);
  const filteredTurns = useMemo(() => filterChatTurns(turns, navQuery), [turns, navQuery]);
  const allCollapsed = turns.length > 0 && turns.every((t) => !!collapsedKeys[t.key]);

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
      if (includeFullText) void ensureDocPages(pdf, docId).catch(() => {});
    };
    if (typeof requestIdleCallback === 'function') {
      const id = requestIdleCallback(run, { timeout: 1200 });
      return () => cancelIdleCallback(id);
    }
    const t = setTimeout(run, 250);
    return () => clearTimeout(t);
  }, [sideOpen, sideTab, docId, pdf, includeFullText, ensureDocPages]);

  useEffect(() => {
    if (!previewImg) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPreviewImg(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [previewImg, setPreviewImg]);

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

  // Only follow the bottom automatically when the user has not scrolled up to read earlier turns.
  useEffect(() => {
    const el = listRef.current;
    if (!el || !stickToBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [messages.length, streaming]);

  useEffect(
    () => () => {
      ctrlRef.current?.abort();
      if (streamRafRef.current) cancelAnimationFrame(streamRafRef.current);
      if (scrollRafRef.current) cancelAnimationFrame(scrollRafRef.current);
      if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    },
    [],
  );

  const onListScroll = useCallback(() => {
    if (scrollRafRef.current) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = 0;
      const el = listRef.current;
      if (!el) return;
      const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_THRESHOLD_PX;
      stickToBottomRef.current = nearBottom;
      if (isAtBottomRef.current !== nearBottom) {
        isAtBottomRef.current = nearBottom;
        setIsAtBottom(nearBottom);
      }

      const sections = el.getElementsByClassName('chat-turn');
      if (sections.length === 0) return;
      const probeTop = el.scrollTop + Math.min(80, el.clientHeight * 0.25);
      let lo = 0;
      let hi = sections.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if ((sections[mid] as HTMLElement).offsetTop <= probeTop) lo = mid;
        else hi = mid - 1;
      }
      const current = Number((sections[lo] as HTMLElement).dataset.turn) || 1;
      if (activeTurnRef.current !== current) {
        activeTurnRef.current = current;
        setActiveTurn(current);
      }
    });
  }, []);

  const scrollToBottom = useCallback((smooth = true) => {
    const el = listRef.current;
    if (!el) return;
    stickToBottomRef.current = true;
    isAtBottomRef.current = true;
    setIsAtBottom(true);
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
  }, []);

  const toggleCollapseTurn = useCallback(
    (key: string) => {
      setCollapsedState((s) => {
        const base = s.scope === chatScope ? s.keys : {};
        return { scope: chatScope, keys: { ...base, [key]: !base[key] } };
      });
    },
    [chatScope],
  );

  const toggleCollapseAll = useCallback(() => {
    if (allCollapsed) {
      setCollapsedState({ scope: chatScope, keys: {} });
      return;
    }
    const next: Record<string, boolean> = {};
    for (const t of turns) {
      if (t.assistants.length > 0) next[t.key] = true;
    }
    setCollapsedState({ scope: chatScope, keys: next });
  }, [allCollapsed, chatScope, turns]);

  const jumpToTurn = useCallback(
    (turnNumber: number, closeDrawer = false) => {
      const target = turns.find((t) => t.turnNumber === turnNumber);
      if (!target) return;
      if (collapsedKeys[target.key]) {
        setCollapsedState((s) => {
          const base = s.scope === chatScope ? s.keys : {};
          return { scope: chatScope, keys: { ...base, [target.key]: false } };
        });
      }
      if (closeDrawer) setNavOpen(false);
      stickToBottomRef.current = false;
      isAtBottomRef.current = false;
      setIsAtBottom(false);
      activeTurnRef.current = turnNumber;
      setActiveTurn(turnNumber);
      setFlashTurn(turnNumber);
      if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
      flashTimerRef.current = setTimeout(() => setFlashTurn(null), 1300);
      requestAnimationFrame(() => {
        const el = listRef.current;
        const sec = el?.querySelector<HTMLElement>(`[data-turn="${turnNumber}"]`);
        if (!el || !sec) return;
        const top = sec.offsetTop - 8;
        el.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
      });
    },
    [turns, collapsedKeys, chatScope],
  );

  const send = async (text: string, forceFullText?: boolean, overrideImages?: ChatImage[]) => {
    const attached = overrideImages ?? pendingImages;
    const trimmed = text.trim();
    // Synchronous lock: the controller is claimed before the first await.
    if (!docId || !pdf || (!trimmed && attached.length === 0) || ctrlRef.current) return;
    setError('');
    let llm;
    try {
      llm = getChatLLM();
    } catch (e) {
      setError(describeError(e));
      return;
    }
    preloadMarkdownBody();
    const useFull = forceFullText ?? includeFullText;
    if (forceFullText) setIncludeFullText(true);
    const ctrl = new AbortController();
    ctrlRef.current = ctrl;
    const s = useSettings.getState();
    const finalText = trimmed || '请结合论文内容详细解读这张图表。';
    const userMsg: ChatMessage = attached.length ? { role: 'user', content: finalText, images: attached } : { role: 'user', content: finalText };
    const history = [...messages, userMsg];
    const id = chat?.id ?? uid();
    let out = '';
    let requestHasImages = attached.length > 0;
    stickToBottomRef.current = true;
    isAtBottomRef.current = true;
    setIsAtBottom(true);
    setStreamStage(useFull ? 'context' : 'waiting');
    setStreaming('');
    if (!overrideImages) setPendingImages([]);
    setInput('');
    try {
      await db.chats.put({
        id,
        docId,
        title: chat?.title ?? finalText.slice(0, 40),
        messages: history,
        updatedAt: Date.now(),
      });
      setChatId(id);
      let paperContext = '';
      if (useFull) {
        const pages = await ensureDocPages(pdf, docId);
        const recentQuery = history
          .filter((m) => m.role === 'user')
          .slice(-2)
          .map((m) => m.content)
          .join('\n');
        const built = buildPaperContext(pages, {
          query: recentQuery,
          currentPage: (attached[0]?.pageIndex ?? useReader.getState().currentPage) + 1,
          fullLimit: CONTEXT_CHARS,
        });
        paperContext = `\n\n<paper>\n${built.context}\n</paper>`;
      }
      ctrl.signal.throwIfAborted();
      setStreamStage('waiting');
      const apiHistory = prepareMultimodalHistory(selectApiChatHistory(history));
      requestHasImages = apiHistory.some((m) => !!m.images?.length);
      const mode = s.chatMode ?? 'extended';
      const system = buildChatSystemPrompt({
        template: s.prompts.chatSystem,
        to: langLabel(s.targetLang),
        title,
        mode,
        paperContext,
        hasImages: requestHasImages,
      });
      for await (const d of llm.provider.chat({
        messages: [{ role: 'system', content: system }, ...apiHistory],
        signal: ctrl.signal,
        temperature: llm.cfg.temperature ?? CHAT_MODE_TEMPERATURE[mode],
      })) {
        out += d;
        if (!streamRafRef.current) {
          streamRafRef.current = requestAnimationFrame(() => {
            streamRafRef.current = 0;
            setStreamStage('streaming');
            setStreaming(out);
          });
        }
      }
    } catch (e) {
      if (!ctrl.signal.aborted) {
        setError(formatChatErrorWithVisionHint(describeError(e), requestHasImages));
      }
    } finally {
      if (streamRafRef.current) {
        cancelAnimationFrame(streamRafRef.current);
        streamRafRef.current = 0;
      }
      // update (not put): if the chat was deleted meanwhile it stays deleted
      if (out) await db.chats.update(id, { messages: [...history, { role: 'assistant', content: out }], updatedAt: Date.now() });
      setStreaming(null);
      setStreamStage(null);
      ctrlRef.current = null;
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

  const displayActiveTurn = Math.min(Math.max(1, activeTurn), Math.max(1, turns.length));
  const showFloatNav = turns.length >= 2 || (!isAtBottom && turns.length > 0);

  return (
    <>
      <div className="panel-head chat-panel-head">
        <select
          className="select chat-head-select"
          value={chat?.id ?? ''}
          onChange={(e) => {
            setChatId(e.target.value || '');
            setNavOpen(false);
          }}
          disabled={streaming !== null}
          aria-label="对话"
        >
          {!chat && <option value="">新对话</option>}
          {chats?.map((c) => (
            <option key={c.id} value={c.id}>
              {c.title}
            </option>
          ))}
        </select>
        <div className="spacer" />
        {turns.length > 0 && (
          <button
            type="button"
            className={`btn sm${navOpen ? ' primary' : ''}`}
            onClick={() => setNavOpen((v) => !v)}
            title="打开本对话目录与搜索，快速跳转到任意一轮问答"
          >
            <Icon name="list" size={13} /> 目录 {turns.length}
          </button>
        )}
        <button
          type="button"
          className="btn sm"
          onClick={() => {
            setChatId('');
            setNavOpen(false);
          }}
          disabled={streaming !== null}
        >
          <Icon name="plus" size={14} /> 新对话
        </button>
        {chat && (
          <button
            type="button"
            className="icon-btn sm-ico"
            disabled={streaming !== null}
            title="删除此对话"
            onClick={() => {
              if (confirm('删除此对话？')) {
                void db.chats.delete(chat.id);
                setChatId(null);
                setNavOpen(false);
              }
            }}
          >
            <Icon name="trash" size={15} />
          </button>
        )}
      </div>

      {navOpen && turns.length > 0 && (
        <div className="chat-nav-drawer">
          <div className="chat-nav-bar">
            <input
              type="text"
              className="input chat-nav-search"
              placeholder="搜索本对话的问题或回答…"
              value={navQuery}
              onChange={(e) => setNavQuery(e.target.value)}
            />
            {navQuery && (
              <button type="button" className="btn ghost sm" onClick={() => setNavQuery('')}>
                清除
              </button>
            )}
            <button type="button" className="btn sm" onClick={toggleCollapseAll}>
              {allCollapsed ? '全部展开' : '全部收起'}
            </button>
          </div>
          <div className="chat-nav-meta">
            {navQuery.trim() ? `命中 ${filteredTurns.length}/${turns.length} 轮` : `共 ${turns.length} 轮问答 · 点击跳转`}
          </div>
          <div className="chat-nav-list">
            {filteredTurns.length === 0 ? (
              <div className="hint" style={{ padding: '8px 4px', textAlign: 'center' }}>
                没有匹配的问答
              </div>
            ) : (
              filteredTurns.map(({ turn, matchedInAnswerOnly }) => (
                <button
                  key={turn.key}
                  type="button"
                  className={`chat-nav-item${displayActiveTurn === turn.turnNumber ? ' active' : ''}`}
                  onClick={() => jumpToTurn(turn.turnNumber, true)}
                >
                  <span className="chat-turn-badge">Q{turn.turnNumber}</span>
                  {turn.firstImagePage !== undefined && <span className="chat-nav-tag">p.{turn.firstImagePage + 1} 图</span>}
                  <span className="chat-nav-summary">{turn.summary}</span>
                  {matchedInAnswerOnly && <span className="chat-nav-tag hit">回答命中</span>}
                </button>
              ))
            )}
          </div>
        </div>
      )}

      <div className="chat-list-wrap">
        <div className="chat-list" ref={listRef} onScroll={onListScroll}>
          {messages.length === 0 && streaming === null && (
            <div className="empty" style={{ paddingTop: 16 }}>
              <p>{chatMode === 'extended' ? '基于论文内容提问，并结合领域知识做补充分析。' : '严格仅依据论文原文回答，适合严谨核查。'}</p>
              <div className="quick-actions" style={{ justifyContent: 'center' }}>
                {QUICK.map((q) => (
                  <button key={q.label} className="chip" onClick={() => void send(q.prompt, true)}>
                    {q.label}
                  </button>
                ))}
              </div>
            </div>
          )}
          {turns.map((turn) => (
            <ChatTurnCard
              key={turn.key}
              turn={turn}
              collapsed={!!collapsedKeys[turn.key]}
              flashed={flashTurn === turn.turnNumber}
              onToggleCollapse={toggleCollapseTurn}
              onPreviewImg={setPreviewImg}
            />
          ))}
          {streaming !== null && (
            <div className="msg assistant">
              <div className="bubble">
                {streaming ? (
                  <StreamingMarkdown text={streaming} />
                ) : (
                  <span className="hint">
                    <span className="spinner" /> {streamStage === 'context' ? '正在准备论文上下文…' : '正在思考…'}
                  </span>
                )}
              </div>
            </div>
          )}
          {error && (
            <div className="error-box">
              {error}
              {/尚未配置|切换为支持视觉的模型/.test(error) && (
                <div style={{ marginTop: 8 }}>
                  <button className="btn sm primary" onClick={() => openSettings('providers')}>
                    去设置
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        {showFloatNav && (
          <div className="chat-float-nav" role="navigation" aria-label="问答快速跳转">
            {turns.length >= 2 && (
              <>
                <button
                  type="button"
                  className="chat-float-btn"
                  disabled={displayActiveTurn <= 1}
                  title="上一轮提问"
                  onClick={() => jumpToTurn(Math.max(1, displayActiveTurn - 1))}
                >
                  ↑
                </button>
                <button
                  type="button"
                  className="chat-float-btn label"
                  title="展开/收起问答目录"
                  onClick={() => setNavOpen((v) => !v)}
                >
                  Q{displayActiveTurn}/{turns.length}
                </button>
                <button
                  type="button"
                  className="chat-float-btn"
                  disabled={displayActiveTurn >= turns.length}
                  title="下一轮提问"
                  onClick={() => jumpToTurn(Math.min(turns.length, displayActiveTurn + 1))}
                >
                  ↓
                </button>
              </>
            )}
            {!isAtBottom && (
              <button
                type="button"
                className={`chat-float-btn latest${streaming !== null ? ' live' : ''}`}
                title="回到底部最新内容"
                onClick={() => scrollToBottom(true)}
              >
                {streaming !== null ? '● 生成中 ↓' : '↓ 最新'}
              </button>
            )}
          </div>
        )}
      </div>

      <div className="chat-input">
        <div className="chat-controls">
          <div className="filter-group" role="group" aria-label="问答模式">
            <button
              type="button"
              className={`filter-pill${chatMode === 'extended' ? ' active' : ''}`}
              disabled={streaming !== null}
              aria-pressed={chatMode === 'extended'}
              title="默认模式：先依据论文原文作答并标页码；当原文未明说或涉及选型动机、背景对比时，结合领域知识补充分析并明确区分原文与推断"
              onClick={() => setSettings({ chatMode: 'extended' })}
            >
              原文 + 领域拓展
            </button>
            <button
              type="button"
              className={`filter-pill${chatMode === 'strict' ? ' active' : ''}`}
              disabled={streaming !== null}
              aria-pressed={chatMode === 'strict'}
              title="严谨查证模式：严格只依据论文原文作答并标页码；文中未提及则直接说明，不做外部推断"
              onClick={() => setSettings({ chatMode: 'strict' })}
            >
              严格仅原文
            </button>
          </div>
          <button
            type="button"
            className={`filter-pill chat-toggle-pill${includeFullText ? ' active' : ''}`}
            disabled={streaming !== null}
            title={
              includeFullText
                ? '当前会附带论文全文作为上下文（回答跨段落问题更准确；点击切换为仅发送引用段落以节省 token）'
                : '当前仅发送你引用/输入的段落与对话历史（省 90%+ token、响应更快；点击切换为附带全文）'
            }
            onClick={() => setIncludeFullText((v) => !v)}
          >
            {includeFullText ? '✓ 附带全文上下文' : '仅当前引用（省 Token）'}
          </button>
          <button
            type="button"
            className={`filter-pill chat-toggle-pill${cropMode ? ' active' : ''}`}
            disabled={!pdf || streaming !== null}
            title="在左侧 PDF 页面上拖拽框选架构图 / 表格 / 曲线截图提问"
            onClick={toggleCropMode}
          >
            <Icon name="crop" size={12} /> {cropMode ? '正在框选…' : '框选图表'}
          </button>
        </div>
        {pendingImages.length > 0 && (
          <>
            <div className="chat-attachments">
              {pendingImages.map((img, idx) => (
                <div key={idx} className="chat-thumb">
                  <button
                    type="button"
                    className="chat-thumb-btn"
                    title="点击放大查看"
                    onClick={() => setPreviewImg(img)}
                  >
                    <img src={imageDataUrl(img)} alt={`待发送图表 ${idx + 1}`} decoding="async" />
                    {img.pageIndex !== undefined && <span className="chat-thumb-badge">p.{img.pageIndex + 1}</span>}
                  </button>
                  <button
                    type="button"
                    className="chat-thumb-rm"
                    title="移除截图"
                    aria-label="移除截图"
                    onClick={() => setPendingImages((prev) => prev.filter((_, k) => k !== idx))}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
            <div className="quick-actions">
              {FIGURE_QUICK_PROMPTS.map((q) => (
                <button key={q.label} className="chip" disabled={streaming !== null} onClick={() => void send(q.prompt)}>
                  <Icon name="sparkle" size={11} /> {q.label}
                </button>
              ))}
            </div>
          </>
        )}
        {messages.length > 0 && pendingImages.length === 0 && (
          <div className="quick-actions">
            {QUICK.slice(0, 4).map((q) => (
              <button key={q.label} className="chip" disabled={streaming !== null} onClick={() => void send(q.prompt, true)}>
                {q.label}
              </button>
            ))}
          </div>
        )}
        <div className="chat-compose">
          <textarea
            ref={inputRef}
            className="textarea"
            placeholder={
              pendingImages.length > 0
                ? '针对截图提问，或点上方快捷分析…'
                : chatMode === 'extended'
                  ? '输入问题（Enter 发送，Shift+Enter 换行，支持粘贴截图）'
                  : '按论文原文查证提问（Enter 发送，Shift+Enter 换行）'
            }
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
          {streaming !== null ? (
            <button type="button" className="icon-btn" title="停止" onClick={() => ctrlRef.current?.abort()}>
              <Icon name="stop" />
            </button>
          ) : (
            <button
              type="button"
              className="icon-btn"
              title="发送"
              onClick={() => void send(input)}
              disabled={!input.trim() && pendingImages.length === 0}
            >
              <Icon name="send" />
            </button>
          )}
        </div>
      </div>
      {previewImg && (
        <div className="img-lightbox" role="dialog" aria-modal="true" onClick={() => setPreviewImg(null)}>
          <div className="img-lightbox-inner" onClick={(e) => e.stopPropagation()}>
            <div className="img-lightbox-head">
              <span className="hint">
                {previewImg.pageIndex !== undefined ? `第 ${previewImg.pageIndex + 1} 页 · 图表截图` : '图表截图'}
                {previewImg.width && previewImg.height ? ` (${previewImg.width}×${previewImg.height})` : ''}
              </span>
              <button type="button" className="icon-btn sm-ico" title="关闭 (Esc)" onClick={() => setPreviewImg(null)}>
                <Icon name="close" size={15} />
              </button>
            </div>
            <img src={imageDataUrl(previewImg)} alt="图表大图预览" />
          </div>
        </div>
      )}
    </>
  );
}
