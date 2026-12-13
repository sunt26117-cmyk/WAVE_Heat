import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig} from 'vite';

export default defineConfig(() => {
  return {
    plugins: [react(), tailwindcss()],
    // Offline HTML inlines every chunk. Avoid waiting for preload events from removed links.
    build: { modulePreload: false, cssCodeSplit: false },
    resolve: {
      alias: {
        '@': path.resolve(import.meta.dirname, '.'),
      },
    },
    optimizeDeps: {
      // Only crawl the real app entry; avoid scanning multi-MB generated standalone HTML bundles on startup.
      entries: ['index.html'],
    },
    server: {
      host: '0.0.0.0',
      port: 3000,
      allowedHosts: true as const,
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch:
        process.env.DISABLE_HMR === 'true'
          ? null
          : {
              ignored: [
                '**/waveform-viewer-pro.html',
                '**/public/**',
                '**/dist/**',
                '**/src-tauri/**',
                '**/release-windows-portable/**',
              ],
            },
    },
  };
});
