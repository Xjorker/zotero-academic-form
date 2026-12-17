import { defineConfig } from 'vite'
import { fileURLToPath } from 'node:url'

/**
 * content script 单独打包成 dist/content.js（IIFE）。
 * 不在 manifest 里声明 content_scripts，由 Side Panel 用 chrome.scripting 动态注入，
 * 这样只需要「按站点授权」，不必申请全站常驻权限。
 */
export default defineConfig({
  build: {
    outDir: 'dist',
    emptyOutDir: false,
    sourcemap: false,
    lib: {
      entry: fileURLToPath(new URL('./src/content/index.ts', import.meta.url)),
      formats: ['iife'],
      name: 'ResumeFillerContent',
      fileName: () => 'content.js',
    },
  },
})
