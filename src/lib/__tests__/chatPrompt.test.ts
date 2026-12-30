import { describe, expect, it } from 'vitest';
import { DEFAULT_PROMPTS, LEGACY_CHAT_SYSTEM, normalizeChatSystem } from '../../store/settings';
import { buildChatSystemPrompt, CHAT_MODE_PROMPTS, CHAT_MODE_TEMPERATURE } from '../chatPrompt';

describe('chat prompt & mode helpers', () => {
  it('migrates the legacy strict default chatSystem prompt without touching custom or empty prompts', () => {
    expect(normalizeChatSystem(LEGACY_CHAT_SYSTEM)).toBe(DEFAULT_PROMPTS.chatSystem);
    expect(normalizeChatSystem(`  ${LEGACY_CHAT_SYSTEM}\n`)).toBe(DEFAULT_PROMPTS.chatSystem);
    expect(normalizeChatSystem('Custom prompt for {{title}}')).toBe('Custom prompt for {{title}}');
    expect(normalizeChatSystem('')).toBe('');
  });

  it('builds extended and strict system prompts with variable substitution and paper context', () => {
    const extended = buildChatSystemPrompt({
      template: DEFAULT_PROMPTS.chatSystem,
      to: '简体中文 (zh-CN)',
      title: 'MedAgent-Pro',
      mode: 'extended',
      paperContext: '\n\n<paper>\n[p.1]\nHello\n</paper>',
    });
    expect(extended).toContain('MedAgent-Pro');
    expect(extended).toContain('简体中文 (zh-CN)');
    expect(extended).toContain(CHAT_MODE_PROMPTS.extended);
    expect(extended).not.toContain(CHAT_MODE_PROMPTS.strict);
    expect(extended).toContain('<paper>\n[p.1]\nHello\n</paper>');

    const strict = buildChatSystemPrompt({
      template: DEFAULT_PROMPTS.chatSystem,
      to: '简体中文 (zh-CN)',
      title: 'MedAgent-Pro',
      mode: 'strict',
    });
    expect(strict).toContain(CHAT_MODE_PROMPTS.strict);
    expect(strict).not.toContain(CHAT_MODE_PROMPTS.extended);
  });

  it('falls back to default template when blank and upgrades legacy prompt at runtime', () => {
    const fromBlank = buildChatSystemPrompt({
      template: '   ',
      to: 'English (en)',
      title: 'Attention Is All You Need',
      mode: 'extended',
    });
    expect(fromBlank).toContain('Attention Is All You Need');
    expect(fromBlank).toContain('English (en)');
    expect(fromBlank).toContain(CHAT_MODE_PROMPTS.extended);

    const fromLegacy = buildChatSystemPrompt({
      template: LEGACY_CHAT_SYSTEM,
      to: '简体中文 (zh-CN)',
      title: 'Test Paper',
      mode: 'extended',
    });
    expect(fromLegacy).not.toContain('If the paper does not contain the answer, say so.');
    expect(fromLegacy).toContain(CHAT_MODE_PROMPTS.extended);
    expect(CHAT_MODE_TEMPERATURE.extended).toBeGreaterThan(CHAT_MODE_TEMPERATURE.strict);
  });

  it('keeps the system prompt byte-identical between text-only and image turns for prefix caching', () => {
    const paperContext = '\n\n<paper>\n[p.1]\nStable paper text\n</paper>';
    const withImg = buildChatSystemPrompt({
      template: DEFAULT_PROMPTS.chatSystem,
      to: '简体中文 (zh-CN)',
      title: 'Vision Paper',
      mode: 'extended',
      paperContext,
      hasImages: true,
    });
    const withoutImg = buildChatSystemPrompt({
      template: DEFAULT_PROMPTS.chatSystem,
      to: '简体中文 (zh-CN)',
      title: 'Vision Paper',
      mode: 'extended',
      paperContext,
      hasImages: false,
    });
    expect(withImg).toContain('Visual figure/table analysis rules');
    expect(withImg).toContain('When cropped images');
    expect(withImg).toBe(withoutImg);
    expect(withImg.indexOf('Visual figure/table analysis rules')).toBeLessThan(withImg.indexOf('<paper>'));
  });
});
