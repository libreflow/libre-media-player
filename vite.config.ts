import react from '@vitejs/plugin-react'

import { defineConfig } from 'vite'

// https://vite.dev/config/

// Mirrors the official Tauri Vite template (adjusted for this app).
export default defineConfig({
  plugins: [react()],
  // Tauri expects a fixed dev port (tauri.conf.json devUrl points at 1420);
  // without strictPort Vite would silently fall back to 5173 and
  // `tauri dev` would wait forever for the dev server.
  clearScreen: false,
  envPrefix: ['VITE_', 'TAURI_ENV_*'],
  server: {
    port: 1420,
    strictPort: true,
    watch: {
      // Rust sources are not part of the frontend bundle; don't let cargo's
      // target/ churn trigger frontend reloads.
      ignored: ['**/src-tauri/**'],
    },
  },
  build: {
    // WebView2 (Windows) is Chromium-based but can lag Vite 8's default
    // baseline -- target an older, known-good baseline so the bundle never
    // uses syntax the embedded webview can't parse.
    target: process.env.TAURI_ENV_PLATFORM === 'windows' ? 'chrome105' : 'safari13',
    // Vite 8 minifies with its built-in (oxc) minifier -- do NOT set
    // 'esbuild', it now requires a separate (deprecated) package.
    minify: !process.env.TAURI_ENV_DEBUG,
    sourcemap: !!process.env.TAURI_ENV_DEBUG,
  },
  // La config des tests vit dans vitest.config.ts (prioritaire sur ce fichier).
})
