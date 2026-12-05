import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const outDir = path.resolve(__dirname, 'dist/webview');

/**
 * Pre-creates `dist/webview/assets` before Rollup writes chunks concurrently.
 * Prevents ENOENT `mkdir` races on virtual filesystems such as Google DriveFS.
 */
function ensureOutDirPlugin(): Plugin {
  return {
    name: 'ensure-webview-outdir',
    buildStart() {
      fs.mkdirSync(path.join(outDir, 'assets'), { recursive: true });
    },
    generateBundle() {
      fs.mkdirSync(path.join(outDir, 'assets'), { recursive: true });
    },
  };
}

export default defineConfig({
  root: path.resolve(__dirname, 'webview'),
  base: './',
  plugins: [react(), ensureOutDirPlugin()],
  resolve: {
    alias: {
      '@shared': path.resolve(__dirname, 'src/shared'),
    },
  },
  server: {
    port: 5173,
    strictPort: false,
    fs: {
      allow: [__dirname],
    },
  },
  build: {
    outDir,
    emptyOutDir: false,
    sourcemap: true,
    assetsDir: 'assets',
    rollupOptions: {
      input: path.resolve(__dirname, 'webview/index.html'),
      output: {
        entryFileNames: 'assets/index.js',
        chunkFileNames: 'assets/[name].js',
        assetFileNames: (assetInfo) => {
          if (assetInfo.name && assetInfo.name.endsWith('.css')) {
            return 'assets/index.css';
          }
          return 'assets/[name][extname]';
        },
      },
    },
  },
});
