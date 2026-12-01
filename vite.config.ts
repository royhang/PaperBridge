import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string }

/** Stamp dist/sw.js with the current app version so old hashed asset caches are pruned automatically on upgrade. */
function stampServiceWorkerVersion(version: string): Plugin {
  let outDir = 'dist'
  return {
    name: 'paperbridge-stamp-sw',
    apply: 'build',
    configResolved(cfg) {
      outDir = cfg.build.outDir
    },
    closeBundle() {
      const swPath = resolve(outDir, 'sw.js')
      if (!existsSync(swPath)) return
      const src = readFileSync(swPath, 'utf8')
      const stamped = src.replace(/paperbridge-assets-v\d+/, `paperbridge-assets-${version}`)
      if (stamped !== src) writeFileSync(swPath, stamped, 'utf8')
    },
  }
}

// base: './' so the build works from any sub-path (e.g. GitHub Pages /<repo>/)
export default defineConfig({
  base: './',
  plugins: [react(), stampServiceWorkerVersion(pkg.version)],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'vendor-react',
              test: /[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/,
              priority: 30,
            },
            {
              name: 'vendor-dexie',
              test: /[\\/]node_modules[\\/](dexie|dexie-react-hooks|zustand)[\\/]/,
              priority: 25,
            },
            {
              name: 'vendor-pdfjs',
              test: /[\\/]node_modules[\\/]pdfjs-dist[\\/]/,
              priority: 25,
            },
            {
              name: 'vendor-markdown',
              test: /[\\/]node_modules[\\/](react-markdown|remark-|rehype-|katex|mdast-|hast-|micromark|unist-|vfile|property-information|comma-separated-tokens|space-separated-tokens|decode-named-character-reference|character-entities|devlop|unified|trough|bail|is-plain-obj|html-url-attributes|trim-lines|longest-streak|ccount|escape-string-regexp|markdown-table)[\\/]/,
              priority: 20,
            },
            {
              name: 'vendor-pdfout',
              test: /[\\/]node_modules[\\/](pdf-lib|@pdf-lib|pako|harfbuzzjs)[\\/]/,
              priority: 20,
            },
          ],
        },
      },
    },
  },
})
