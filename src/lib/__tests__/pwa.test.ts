import { describe, expect, it } from 'vitest';
import { extractIndexBundle } from '../pwa';

describe('extractIndexBundle', () => {
  it('extracts Vite entry bundle from built HTML or relative script src', () => {
    const builtHtml = '<!doctype html><html><head><script type="module" crossorigin src="./assets/index-DymbvjG1.js"></script></head></html>';
    expect(extractIndexBundle(builtHtml)).toBe('assets/index-DymbvjG1.js');

    const subpathHtml = '<script type="module" src="/PaperBridge/assets/index-XyZ999.js"></script>';
    expect(extractIndexBundle(subpathHtml)).toBe('assets/index-XyZ999.js');

    expect(extractIndexBundle('./assets/index-AbC123.js')).toBe('assets/index-AbC123.js');
  });

  it('returns null for dev HTML without built index bundle', () => {
    const devHtml = '<script type="module" src="/src/main.tsx"></script>';
    expect(extractIndexBundle(devHtml)).toBeNull();
  });
});
