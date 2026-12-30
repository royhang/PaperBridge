import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { LangCode, ProviderConfig } from '../providers/types';
import { DEFAULT_LOOK, readLook, type Look, type Mode, type PaperId, type Tune } from '../theme/look';
import type { StyleId } from '../theme/types';

export type Theme = Mode;
export type PdfTheme = PaperId;
export type SelectionAction = 'popup' | 'auto-translate' | 'none';
export type ChatMode = 'extended' | 'strict';
export type ChatContextMode = 'smart' | 'full' | 'none';
export type ChatCompactionMode = 'instant' | 'llm';
export type TagColor = 'red' | 'orange' | 'yellow' | 'green' | 'blue' | 'purple';

export const DEFAULT_CONCURRENCY = 3;
export const MAX_CONCURRENCY = 10;
export const clampConcurrency = (n: number | undefined) => {
  const num = Number(n);
  const val = Number.isFinite(num) && num !== 0 ? Math.round(num) : DEFAULT_CONCURRENCY;
  return Math.max(1, Math.min(MAX_CONCURRENCY, val));
};

export const TAG_COLORS: { id: TagColor; label: string }[] = [
  { id: 'red', label: '红（精读核心）' },
  { id: 'orange', label: '橙（重要参考）' },
  { id: 'yellow', label: '黄（方法借鉴）' },
  { id: 'green', label: '绿（待引用）' },
  { id: 'blue', label: '蓝（组会汇报）' },
  { id: 'purple', label: '紫（灵感方向）' },
];

export interface PromptTemplates {
  /** Used for selection + full-text translation with LLMs. Placeholders: {{from}} {{to}} {{glossary}} {{context}} */
  translateSystem: string;
  /** Explain selected text. Placeholders: {{to}} */
  explainSystem: string;
  /** Q&A about the paper. Placeholders: {{to}} {{title}} */
  chatSystem: string;
}

export const LEGACY_CHAT_SYSTEM = `You are a research assistant helping the user read the paper "{{title}}". Answer in {{to}} using concise Markdown, grounded in the paper text provided. When citing, refer to the page number like (p.3). If the paper does not contain the answer, say so. Use $...$ / $$...$$ for math.`;

export const DEFAULT_PROMPTS: PromptTemplates = {
  translateSystem: `You are a professional academic translator. Translate the user's text from {{from}} into {{to}}.
Rules:
- Keep academic tone, accuracy and terminology; do not add explanations.
- Keep LaTeX/math, citations like [12] or (Smith et al., 2020), URLs, code and variable names unchanged.
- Fix broken words caused by PDF line breaks.
- Output ONLY the translation.{{glossary}}{{context}}`,
  explainSystem: `You are a patient research mentor. The user selected a passage from an academic paper. Explain it in {{to}}: what it means, key terms, and any formulas or notation, using concise Markdown. Use $...$ for inline math.`,
  chatSystem: `You are a research assistant helping the user read the paper "{{title}}". Answer in {{to}} using concise Markdown. When citing facts from the paper, refer to the page number like (p.3). Use $...$ / $$...$$ for math.`,
};

/** Migrate the legacy strict-only default chat prompt without clobbering user customizations. */
export function normalizeChatSystem(tpl: string): string {
  return typeof tpl === 'string' && tpl.trim() === LEGACY_CHAT_SYSTEM ? DEFAULT_PROMPTS.chatSystem : typeof tpl === 'string' ? tpl : DEFAULT_PROMPTS.chatSystem;
}

export interface Settings {
  providers: ProviderConfig[];
  /** Provider used for selection and full-text translation. */
  translateProviderId: string | null;
  /** LLM used for explain / chat / summary. */
  chatProviderId: string | null;
  sourceLang: LangCode;
  targetLang: LangCode;
  proxyUrl: string;
  proxyToken: string;
  selectionAction: SelectionAction;
  theme: Theme;
  /** PDF paper colour; `auto` lets the active style decide. */
  pdfTheme: PdfTheme;
  /** Visual style and its adjustments (src/theme). Stays on this device: an e-ink tablet and a desktop rarely want the same one. */
  look: Look;
  /** Max parallel requests during full-text translation (default 3, capped at 10). */
  concurrency: number;
  /** Paragraphs per LLM request in full-text mode. */
  batchSize: number;
  prompts: PromptTemplates;
  /** Q&A answering mode: extended (paper + domain knowledge, default) or strict (paper text only). */
  chatMode: ChatMode;
  /** Q&A paper context strategy: full (entire PDF with smart fallback, default), smart (BM25 + reading window), or none (quotes only). */
  chatContextMode: ChatContextMode;
  /** Q&A memory compaction strategy: llm (background summarization, default) or instant (zero-LLM local compiler). */
  chatCompactionMode: ChatCompactionMode;
  readerFontSize: number;
  /** extract the paper's key terms into its glossary before a fresh full-text translation */
  autoTerms: boolean;
  /** Zotero-style colored tag assignments (tag name -> color id). */
  tagColors: Record<string, TagColor>;
}

/**
 * Local dev → the standalone proxy on :8787. Deployed (any other host) → the
 * proxy served by the same web server under /proxy (same origin, no CORS).
 */
export function defaultProxyUrl(): string {
  if (import.meta.env.DEV || typeof location === 'undefined') return 'http://127.0.0.1:8787';
  if (location.hostname === 'appassets.androidplatform.net') return '';
  return new URL('.', location.href).href.replace(/\/+$/, '');
}

interface SettingsStore extends Settings {
  set: (patch: Partial<Settings>) => void;
  upsertProvider: (p: ProviderConfig) => void;
  removeProvider: (id: string) => void;
  setTagColor: (tag: string, color: TagColor | null) => void;
  setLook: (patch: Partial<Look>) => void;
  /** Adjust one style's own colours (null: back to its defaults); other styles keep theirs. */
  setTune: (style: StyleId, patch: Tune | null) => void;
}

export const useSettings = create<SettingsStore>()(
  persist(
    (set) => ({
      providers: [],
      translateProviderId: null,
      chatProviderId: null,
      sourceLang: 'auto',
      targetLang: 'zh-CN',
      proxyUrl: defaultProxyUrl(),
      proxyToken: '',
      selectionAction: 'popup',
      theme: 'system',
      pdfTheme: 'auto',
      look: DEFAULT_LOOK,
      concurrency: DEFAULT_CONCURRENCY,
      batchSize: 6,
      prompts: DEFAULT_PROMPTS,
      chatMode: 'extended',
      chatContextMode: 'full',
      chatCompactionMode: 'llm',
      readerFontSize: 15,
      autoTerms: true,
      tagColors: {},
      set: (patch) =>
        set({
          ...patch,
          ...(patch.concurrency !== undefined && { concurrency: clampConcurrency(patch.concurrency) }),
          ...('look' in patch && { look: readLook(patch.look) }),
        }),
      setTagColor: (tag, color) =>
        set((s) => {
          const next = { ...(s.tagColors ?? {}) };
          if (color) next[tag] = color;
          else delete next[tag];
          return { tagColors: next };
        }),
      setLook: (patch) => set((s) => ({ look: { ...s.look, ...patch } })),
      setTune: (style, patch) =>
        set(({ look }) => ({
          look: { ...look, tunes: { ...look.tunes, [style]: patch ? { ...look.tunes[style], ...patch } : undefined } },
        })),
      upsertProvider: (p) =>
        set((s) => {
          const exists = s.providers.some((x) => x.id === p.id);
          const providers = exists ? s.providers.map((x) => (x.id === p.id ? p : x)) : [...s.providers, p];
          return {
            providers,
            translateProviderId: s.translateProviderId ?? p.id,
            chatProviderId:
              s.chatProviderId ?? (['openai', 'anthropic', 'gemini'].includes(p.kind) ? p.id : null),
          };
        }),
      removeProvider: (id) =>
        set((s) => ({
          providers: s.providers.filter((x) => x.id !== id),
          translateProviderId: s.translateProviderId === id ? null : s.translateProviderId,
          chatProviderId: s.chatProviderId === id ? null : s.chatProviderId,
        })),
    }),
    {
      name: 'paperbridge-settings',
      version: 2,
      migrate: (persisted, version) => {
        const p = (persisted ?? {}) as Partial<Settings>;
        if (version < 2) {
          return {
            ...p,
            chatContextMode: p.chatContextMode === 'none' ? 'none' : 'full',
            chatCompactionMode: 'llm',
          };
        }
        return p;
      },
      merge: (persisted, current) => {
        const p = (persisted ?? {}) as Partial<Settings>;
        const mergedPrompts = { ...DEFAULT_PROMPTS, ...(p.prompts ?? {}) };
        mergedPrompts.chatSystem = normalizeChatSystem(mergedPrompts.chatSystem);
        return {
          ...current,
          ...p,
          concurrency: clampConcurrency(p.concurrency ?? current.concurrency),
          pdfTheme: p.pdfTheme ?? current.pdfTheme,
          look: readLook(p.look),
          chatMode: p.chatMode === 'strict' ? 'strict' : 'extended',
          chatContextMode: p.chatContextMode === 'smart' || p.chatContextMode === 'none' ? p.chatContextMode : 'full',
          chatCompactionMode: p.chatCompactionMode === 'instant' ? 'instant' : 'llm',
          prompts: mergedPrompts,
        };
      },
    },
  ),
);

let mirroring = false;
/** 这次变化是不是从同时开着的另一个窗口跟过来的 */
export const isMirroringSettings = () => mirroring;

// 同时开着几个窗口时，别处改了设置这里也跟上。不然这里下次一存，就把那边改的盖回去了
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key !== useSettings.persist.getOptions().name) return;
    mirroring = true;
    void useSettings.persist.rehydrate();
    mirroring = false;
  });
}

export const getSettings = () => useSettings.getState();
