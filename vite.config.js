import { defineConfig } from 'vite';
import { resolve } from 'path';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig({
  root: 'client',

  build: {
    outDir: '../dist',
    emptyOutDir: true,
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'client/index.html'),
        login: resolve(__dirname, 'client/login.html'),
      },
    },
  },

  server: {
    proxy: {
      '/api': {
        target: 'http://localhost:8081',
        changeOrigin: true,
      },
      '/ws': {
        target: 'ws://localhost:8081',
        ws: true,
      },
    },
  },

  plugins: [
    VitePWA({
      strategies: 'injectManifest',
      srcDir: '.',
      filename: 'service-worker.js',
      registerType: 'autoUpdate',
      injectRegister: 'auto',

      injectManifest: {
        rollupFormat: 'iife',

        // Do not precache HTML pages.
        // index.html and login.html are authentication-sensitive
        // entry points and must always come from the server.
        globPatterns: ['**/*.{js,css,ico,png,svg}'],

        // These icons are already declared in the PWA manifest.
        // Exclude them from the glob to prevent duplicate
        // precache entries.
        globIgnores: [
          '**/assets/icons/icon-192.png',
          '**/assets/icons/icon-512.png',
        ],
      },

      manifest: {
        name: 'ZTE C300 Manager',
        short_name: 'C300 Manager',
        description: 'ZTE C300 OLT, ONU and MikroTik network operations',
        theme_color: '#2563EB',
        background_color: '#F5F7FB',
        display: 'standalone',
        orientation: 'any',
        start_url: '/index.html',
        scope: '/',
        icons: [
          {
            src: 'assets/icons/icon-192.png',
            sizes: '192x192',
            type: 'image/png',
            purpose: 'any maskable',
          },
          {
            src: 'assets/icons/icon-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any maskable',
          },
        ],
      },
    }),
  ],
});