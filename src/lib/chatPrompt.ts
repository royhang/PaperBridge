import type { ChatMode } from '../store/settings';
import { DEFAULT_PROMPTS, normalizeChatSystem } from '../store/settings';

export const CHAT_MODE_TEMPERATURE: Record<ChatMode, number> = {
  extended: 0.5,
  strict: 0.2,
};

export const CHAT_MODE_PROMPTS: Record<ChatMode, string> = {
  extended: `Answer mode — Paper + Domain Knowledge:
- Ground your answer in the provided paper/quoted text first and cite page numbers like (p.3).
- When the paper does not explicitly answer the question, or when the user asks about motivations, design trade-offs, background concepts, comparisons with other methods, or critical evaluation, do NOT stop at "the paper does not say". Briefly state what the paper does or does not cover, then add a clearly labeled section (e.g., "结合领域知识的补充分析" / "Domain Analysis") using your broader academic and technical knowledge to provide insightful explanations, plausible reasons, or comparisons.
- Always distinguish clearly between verified facts from the paper and your own domain knowledge or reasoned inference. Never fabricate claims as if the paper stated them.`,
  strict: `Answer mode — Strict Paper-Only:
- Rely strictly on the provided paper/quoted text and cite page numbers like (p.3) for every claim.
- Do NOT extrapolate or add outside background assumptions. If the text does not contain the answer, explicitly say so and briefly note the closest related facts it does mention (if any).`,
};

const IMAGE_GROUNDING_NOTE = `Visual figure/table analysis rules:
- When cropped images (figures, architecture diagrams, plots, formulas, or tables) from the paper are attached, inspect the visual details carefully alongside the paper text.
- Cite exact visible module names, arrows, axes, legends, metrics, and table numbers when relevant.
- If any small text or number in the crop is blurry or illegible, state that clearly rather than guessing.`;

/**
 * Assemble the Q&A system prompt for the selected mode and attach optional paper context.
 * Visual rules are always included in the static header so text-only and screenshot turns keep
 * a byte-identical system prefix for prompt caching across all providers.
 */
export function buildChatSystemPrompt(opts: {
  template?: string;
  to: string;
  title: string;
  mode: ChatMode;
  paperContext?: string;
  hasImages?: boolean;
}): string {
  const raw = opts.template?.trim() ? normalizeChatSystem(opts.template) : DEFAULT_PROMPTS.chatSystem;
  const vars: Record<string, string> = { to: opts.to, title: opts.title };
  const base = raw.replace(/\{\{(\w+)\}\}/g, (_, k: string) => vars[k] ?? '');
  return `${base}\n\n${CHAT_MODE_PROMPTS[opts.mode]}\n\n${IMAGE_GROUNDING_NOTE}${opts.paperContext ?? ''}`;
}
