import { ensureOk, parseSSE } from './sse';
import { ProviderError } from './types';
import type { LLMProvider, ProviderConfig, ProviderContext } from './types';

export function createOpenAIProvider(cfg: ProviderConfig, ctx: ProviderContext): LLMProvider {
  const base = (cfg.baseUrl ?? 'https://api.openai.com/v1').replace(/\/+$/, '');
  const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;

  return {
    type: 'llm',
    async *chat({ messages, signal, temperature, maxTokens }) {
      const headers = new Headers({ 'content-type': 'application/json' });
      if (cfg.apiKey) headers.set('Authorization', `Bearer ${cfg.apiKey}`);
      new Headers(cfg.extraHeaders).forEach((value, name) => headers.set(name, value));

      const wireMessages = messages.map((m) => {
        if (!m.images?.length) return { role: m.role, content: m.content };
        const parts: Array<
          | { type: 'text'; text: string }
          | { type: 'image_url'; image_url: { url: string } }
        > = [];
        if (m.content) parts.push({ type: 'text', text: m.content });
        for (const img of m.images) {
          parts.push({ type: 'image_url', image_url: { url: `data:${img.mimeType};base64,${img.data}` } });
        }
        return { role: m.role, content: parts };
      });

      const res = await ctx.fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: cfg.model ?? 'gpt-4o-mini',
          messages: wireMessages,
          temperature: temperature ?? cfg.temperature,
          max_tokens: maxTokens,
          stream: true,
        }),
        signal,
      });
      await ensureOk(res);
      if (!res.body) throw new ProviderError('OpenAI returned no response stream', res.status);

      for await (const { data } of parseSSE(res.body, signal)) {
        if (data.trim() === '[DONE]') return;
        const chunk = JSON.parse(data);
        if (chunk.error) {
          throw new ProviderError(chunk.error.message ?? 'OpenAI stream error', res.status, data.slice(0, 2000));
        }
        const content = chunk.choices?.[0]?.delta?.content;
        if (typeof content === 'string' && content) yield content;
      }
    },
  };
}
