import { useLiveQuery } from 'dexie-react-hooks';
import { useEffect, useRef, useState } from 'react';
import { db, uid, type ChatRecord } from '../../db/db';
import { openSettings } from '../../lib/nav';
import { buildPaperContext, type PageText } from '../../lib/bm25';
import { buildChatSystemPrompt, CHAT_MODE_TEMPERATURE } from '../../lib/chatPrompt';
import { getDocumentPages } from '../../pdf/loader';
import type { ChatMessage } from '../../providers/types';
import { describeError, getChatLLM, langLabel } from '../../services/translate';
import { useReader } from '../../store/reader';
import { useSettings } from '../../store/settings';
import { Icon } from '../Icon';
import { Markdown } from '../Markdown';

const QUICK = [
  { label: '总结全文', prompt: '请总结这篇论文：研究问题、方法、主要结果和结论。' },
  { label: '方法详解', prompt: '详细解释这篇论文的方法 / 模型 / 实验设计。' },
  { label: '创新与局限', prompt: '这篇论文的主要创新点和贡献是什么？有哪些局限或可改进之处？' },
  { label: '关键术语', prompt: '列出这篇论文的关键术语，并给出中英文对照与简短解释（表格）。' },
  { label: '相关工作', prompt: '梳理论文中提到的相关工作，并说明本文与它们的区别。' },
];

/** Leave room for the answer; ~4 chars per token is a rough upper bound for English. */
const CONTEXT_CHARS = 120_000;

export function ChatPanel() {
  const docId = useReader((s) => s.docId);
  const pdf = useReader((s) => s.pdf);
  const title = useReader((s) => s.title);
  const chatMode = useSettings((s) => s.chatMode);
  const setSettings = useSettings((s) => s.set);
  const chats = useLiveQuery(
    () => (docId ? db.chats.where('docId').equals(docId).reverse().sortBy('updatedAt') : []),
    [docId],
  );
  const [chatId, setChatId] = useState<string | null>(null);
  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState<string | null>(null);
  const [error, setError] = useState('');
  /** Whether to attach paper context (full text for normal papers, auto BM25 retrieval for 100+ page PDFs). */
  const [includeFullText, setIncludeFullText] = useState(true);
  const [contextMeta, setContextMeta] = useState<{ mode: 'full' | 'bm25'; usedChars: number; selected: number; total: number } | null>(null);
  const ctrlRef = useRef<AbortController | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const docPagesRef = useRef<{ docId: string; pages: PageText[] } | null>(null);

  const chat: ChatRecord | undefined = chats?.find((c) => c.id === chatId) ?? (chatId === null ? chats?.[0] : undefined);
  const messages = chat?.messages ?? [];

  useEffect(() => {
    let alive = true;
    const apply = () => {
      if (!alive) return;
      const h = useReader.getState().handoff;
      if (h?.target !== 'chat') return;
      setInput((v) => `> ${h.text.replace(/\n/g, '\n> ')}\n\n${v}`);
      useReader.getState().consumeHandoff();
      setTimeout(() => inputRef.current?.focus(), 0);
    };
    const unsub = useReader.subscribe(apply);
    queueMicrotask(apply);
    return () => {
      alive = false;
      unsub();
    };
  }, []);

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight });
  }, [messages.length, streaming]);

  useEffect(() => () => ctrlRef.current?.abort(), []);

  const send = async (text: string, forceFullText?: boolean) => {
    // Synchronous lock: the controller is claimed before the first await.
    if (!docId || !pdf || !text.trim() || ctrlRef.current) return;
    setError('');
    let llm;
    try {
      llm = getChatLLM();
    } catch (e) {
      setError(describeError(e));
      return;
    }
    const useFull = forceFullText ?? includeFullText;
    if (forceFullText) setIncludeFullText(true);
    const ctrl = new AbortController();
    ctrlRef.current = ctrl;
    const s = useSettings.getState();
    const userMsg: ChatMessage = { role: 'user', content: text.trim() };
    const history = [...messages, userMsg];
    const id = chat?.id ?? uid();
    let out = '';
    setStreaming('');
    setInput('');
    try {
      await db.chats.put({
        id,
        docId,
        title: chat?.title ?? text.trim().slice(0, 40),
        messages: history,
        updatedAt: Date.now(),
      });
      setChatId(id);
      let paperContext = '';
      if (useFull) {
        if (docPagesRef.current?.docId !== docId) {
          const pages = await getDocumentPages(pdf, docId);
          docPagesRef.current = { docId, pages };
        }
        const recentQuery = history
          .filter((m) => m.role === 'user')
          .slice(-2)
          .map((m) => m.content)
          .join('\n');
        const built = buildPaperContext(docPagesRef.current.pages, {
          query: recentQuery,
          currentPage: useReader.getState().currentPage + 1,
          fullLimit: CONTEXT_CHARS,
        });
        setContextMeta({ mode: built.mode, usedChars: built.usedChars, selected: built.selectedPages.length, total: built.totalPages });
        paperContext = `\n\n<paper>\n${built.context}\n</paper>`;
      }
      ctrl.signal.throwIfAborted();
      const mode = s.chatMode ?? 'extended';
      const system = buildChatSystemPrompt({
        template: s.prompts.chatSystem,
        to: langLabel(s.targetLang),
        title,
        mode,
        paperContext,
      });
      for await (const d of llm.provider.chat({
        messages: [{ role: 'system', content: system }, ...history.slice(-20)],
        signal: ctrl.signal,
        temperature: llm.cfg.temperature ?? CHAT_MODE_TEMPERATURE[mode],
      })) {
        out += d;
        setStreaming(out);
      }
    } catch (e) {
      if (!ctrl.signal.aborted) setError(describeError(e));
    } finally {
      // update (not put): if the chat was deleted meanwhile it stays deleted
      if (out) await db.chats.update(id, { messages: [...history, { role: 'assistant', content: out }], updatedAt: Date.now() });
      setStreaming(null);
      ctrlRef.current = null;
    }
  };

  return (
    <>
      <div className="panel-head">
        <select
          className="select"
          style={{ width: 'auto', maxWidth: 220, minHeight: 28, padding: '2px 6px' }}
          value={chat?.id ?? ''}
          onChange={(e) => setChatId(e.target.value || '')}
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
        <button className="btn sm" onClick={() => setChatId('')} disabled={streaming !== null}>
          <Icon name="plus" size={14} /> 新对话
        </button>
        {chat && (
          <button
            className="icon-btn"
            disabled={streaming !== null}
            title="删除此对话"
            onClick={() => {
              if (confirm('删除此对话？')) {
                void db.chats.delete(chat.id);
                setChatId(null);
              }
            }}
          >
            <Icon name="trash" size={15} />
          </button>
        )}
      </div>
      <div className="chat-list" ref={listRef}>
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
        {messages.map((m, i) => (
          <div key={i} className={`msg ${m.role}`}>
            <div className="bubble">{m.role === 'assistant' ? <Markdown text={m.content} /> : m.content}</div>
          </div>
        ))}
        {streaming !== null && (
          <div className="msg assistant">
            <div className="bubble">
              {streaming ? <Markdown text={streaming} /> : <span className="hint"><span className="spinner" /> 正在阅读论文…</span>}
            </div>
          </div>
        )}
        {error && (
          <div className="error-box">
            {error}
            {/尚未配置/.test(error) && (
              <div style={{ marginTop: 8 }}>
                <button className="btn sm primary" onClick={() => openSettings('providers')}>
                  去设置
                </button>
              </div>
            )}
          </div>
        )}
      </div>
      <div className="chat-input">
        <div className="row" style={{ gap: 6, marginBottom: 6, flexWrap: 'wrap', alignItems: 'center' }}>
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
            className={`filter-pill${includeFullText ? ' active' : ''}`}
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
          {includeFullText && contextMeta && (
            <span className="hint" style={{ fontSize: 11 }}>
              {contextMeta.mode === 'bm25'
                ? `超长文档 · BM25 检索 ${contextMeta.selected}/${contextMeta.total} 页（约 ${Math.max(1, Math.round(contextMeta.usedChars / 4000))}k tokens）`
                : `全文约 ${Math.max(1, Math.round(contextMeta.usedChars / 4000))}k tokens`}
            </span>
          )}
        </div>
        {messages.length > 0 && (
          <div className="quick-actions">
            {QUICK.slice(0, 4).map((q) => (
              <button key={q.label} className="chip" disabled={streaming !== null} onClick={() => void send(q.prompt, true)}>
                {q.label}
              </button>
            ))}
          </div>
        )}
        <div className="row" style={{ alignItems: 'flex-end' }}>
          <textarea
            ref={inputRef}
            className="textarea"
            placeholder={
              chatMode === 'extended'
                ? '就这篇论文提问，可探讨背景、对比或延展问题…（Enter 发送，Shift+Enter 换行）'
                : '严格按论文原文查证提问…（Enter 发送，Shift+Enter 换行）'
            }
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void send(input);
              }
            }}
          />
          {streaming !== null ? (
            <button className="icon-btn" title="停止" onClick={() => ctrlRef.current?.abort()}>
              <Icon name="stop" />
            </button>
          ) : (
            <button className="icon-btn" title="发送" onClick={() => void send(input)} disabled={!input.trim()}>
              <Icon name="send" />
            </button>
          )}
        </div>
      </div>
    </>
  );
}
