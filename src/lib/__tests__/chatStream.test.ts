import { describe, expect, it } from 'vitest';
import { splitStreamingMarkdown } from '../chatStream';

describe('splitStreamingMarkdown', () => {
  it('keeps short streams intact without splitting', () => {
    const text = 'Short reply.\n\nSecond paragraph.';
    const res = splitStreamingMarkdown(text, 320);
    expect(res).toEqual({ stable: '', tail: text });
    expect(res.stable + res.tail).toBe(text);
  });

  it('splits multi-paragraph prose losslessly at quantized safe boundaries', () => {
    const p1 = 'Paragraph one. '.repeat(25).trim();
    const p2 = 'Paragraph two. '.repeat(25).trim();
    const p3 = 'Paragraph three streaming';
    const text = `${p1}\n\n${p2}\n\n${p3}`;
    const res = splitStreamingMarkdown(text, 320);
    expect(res.stable.length).toBeGreaterThan(0);
    expect(res.stable).toContain('Paragraph one.');
    expect(res.tail).toContain('Paragraph three streaming');
    expect(res.stable + res.tail).toBe(text);
  });

  it('does not split inside unclosed fenced code blocks', () => {
    const intro = 'Intro paragraph before code. '.repeat(14).trim();
    const code = '```python\ndef foo():\n\n    return 1\n\n# still inside fence\n' + 'x = 1\n'.repeat(30);
    const text = `${intro}\n\n${code}`;
    const res = splitStreamingMarkdown(text, 200);
    expect(res.stable + res.tail).toBe(text);
    // Must not cut inside the unclosed code fence.
    expect(res.stable).not.toContain('def foo()');
    expect(res.tail).toContain('```python');
  });

  it('does not split inside unclosed $$ or \\[ display math blocks', () => {
    const intro = 'Overview text. '.repeat(16).trim();
    const dollarMath = '$$\na = 1\n\nb = 2\n' + 'c = 3\n'.repeat(40);
    const resDollar = splitStreamingMarkdown(`${intro}\n\n${dollarMath}`, 150);
    expect(resDollar.stable + resDollar.tail).toBe(`${intro}\n\n${dollarMath}`);
    expect(resDollar.stable).not.toContain('a = 1');

    const bracketMath = '\\[\nx = 1\n\ny = 2\n' + 'z = 3\n'.repeat(40);
    const resBracket = splitStreamingMarkdown(`${intro}\n\n${bracketMath}`, 150);
    expect(resBracket.stable + resBracket.tail).toBe(`${intro}\n\n${bracketMath}`);
    expect(resBracket.stable).not.toContain('x = 1');
  });

  it('does not split between Markdown table rows or list continuations', () => {
    const intro = 'Heading summary. '.repeat(15).trim();
    const table = '| A | B |\n| --- | --- |\n| 1 | 2 |\n\n| 3 | 4 |\n' + '| 5 | 6 |\n'.repeat(30);
    const resTable = splitStreamingMarkdown(`${intro}\n\n${table}`, 180);
    expect(resTable.stable + resTable.tail).toBe(`${intro}\n\n${table}`);
    expect(resTable.stable).not.toContain('| 1 | 2 |');

    const list = '- item 1\n\n- item 2\n\n  nested detail\n\n- item 3 ' + 'word '.repeat(50);
    const resList = splitStreamingMarkdown(`${intro}\n\n${list}`, 180);
    expect(resList.stable + resList.tail).toBe(`${intro}\n\n${list}`);
    expect(resList.stable).not.toContain('- item 1');
  });

  it('advances stable prefix cleanly once closed code/math blocks end', () => {
    const block = '```ts\nconst x = 1;\n```\n\n' + 'After block. '.repeat(35).trim();
    const res = splitStreamingMarkdown(block, 200);
    expect(res.stable + res.tail).toBe(block);
    expect(res.stable).toContain('```ts');
    expect(res.stable).toContain('```');
  });
});
