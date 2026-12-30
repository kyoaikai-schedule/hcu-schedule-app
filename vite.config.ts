import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react()],
  publicDir: 'public',
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  // 氏名などが混じるデバッグ表示を、公開版から取り除く
  esbuild: { pure: ['console.log'] },
  build: {
    outDir: 'dist',
    copyPublicDir: true,
  },
})
