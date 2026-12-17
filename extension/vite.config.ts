import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { crx } from '@crxjs/vite-plugin'
import manifest from './manifest.config.ts'

const require = createRequire(import.meta.url)

/** pdf.js worker 文件名（扩展内通过 chrome.runtime.getURL 引用） */
export const PDF_WORKER_FILE = 'pdf.worker.min.mjs'

/**
 * 把 pdf.js 的 worker 原样打进扩展包。
 * MV3 不允许加载远程脚本，worker 必须来自扩展自身；不打包则只能走 CDN（违规且不可离线）。
 */
function pdfWorkerPlugin(): Plugin {
  const workerPath = require.resolve('pdfjs-dist/build/pdf.worker.min.mjs')
  return {
    name: 'pdf-worker-asset',
    configureServer(server) {
      server.middlewares.use(`/${PDF_WORKER_FILE}`, (_req, res) => {
        res.setHeader('Content-Type', 'text/javascript')
        res.end(readFileSync(workerPath))
      })
    },
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: PDF_WORKER_FILE,
        source: readFileSync(workerPath),
      })
    },
  }
}

export default defineConfig({
  plugins: [react(), crx({ manifest }), pdfWorkerPlugin()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    // 内置 Key 会随包内联（浏览器扩展无法避免），务必保证 dist 不进版本库
    sourcemap: false,
  },
})
