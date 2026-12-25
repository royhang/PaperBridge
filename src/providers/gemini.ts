import { ensureOk, parseSSE } from './sse';
import { ProviderError } from './types';
import type { LLMProvider, ProviderConfig, ProviderContext } from './types';

export function createGeminiProvider(cfg: ProviderConfig, ctx: ProviderContext): LLMProvider {
  const base = (cfg.baseUrl ?? 'https://generativelanguage.googleapis.com').replace(/\/+$/, '');
  const model = encodeURIComponent(cfg.model ?? 'gemini-2.5-flash');
  const url = `${base}/v1beta/models/${model}:streamGenerateContent?alt=sse`;

  return {
    type: 'llm',
    async *chat({ messages, signal, temperature, maxTokens }) {
      const system = messages.filter(({ role }) => role === 'system').map(({ content }) => ({ text: content }));
      const contents = messages.filter(({ role }) => role !== 'system').map((m) => {
        const parts: Array<
          | { inlineData: { mimeType: string; data: string } }
          | { text: string }
        > = (m.images ?? []).map((img) => ({
          inlineData: { mimeType: img.mimeType, data: img.data },
        }));
        if (m.content || parts.length === 0) parts.push({ text: m.content });
        return {
          role: m.role === 'assistant' ? 'model' : 'user',
          parts,
        };
      });
      const headers = new Headers({ 'content-type': 'application/json', 'x-goog-api-key': cfg.apiKey });
      new Headers(cfg.extraHeaders).forEach((value, name) => headers.set(name, value));

      const res = await ctx.fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          contents,
          systemInstruction: system.length ? { parts: system } : undefined,
          generationConfig: { temperature: temperature ?? cfg.temperature, maxOutputTokens: maxTokens },
        }),
        signal,
      });
      await ensureOk(res);
      if (!res.body) throw new ProviderError('Gemini returned no response stream', res.status);

      for await (const { event, data } of parseSSE(res.body, signal)) {
        const trimmed = data.trim();
        if (event === 'error') {
          let errMsg = trimmed.slice(0, 2000) || 'Gemini stream error';
          try {
            const parsed = JSON.parse(trimmed) as { error?: { message?: string } };
            if (parsed?.error?.message) errMsg = parsed.error.message;
          } catch {
            /* keep raw event error text */
          }
          throw new ProviderError(errMsg, res.status, trimmed.slice(0, 2000));
        }
        if (!trimmed || /^(?:ping|keep-?alive|heartbeat)$/i.test(trimmed)) continue;
        let chunk: { error?: { message?: string }; candidates?: Array<{ content?: { parts?: Array<{ text?: unknown }> } }> };
        try {
          chunk = JSON.parse(trimmed);
        } catch {
          throw new ProviderError('Gemini returned invalid stream data', res.status, trimmed.slice(0, 2000));
        }
        if (chunk?.error) {
          throw new ProviderError(chunk.error.message ?? 'Gemini stream error', res.status, trimmed.slice(0, 2000));
        }
        for (const part of chunk?.candidates?.[0]?.content?.parts ?? []) {
          if (typeof part.text === 'string' && part.text) {
            yield part.text;
          }
        }
      }
    },
  };
}
