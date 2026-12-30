import { resolve } from 'node:path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import vue from '@vitejs/plugin-vue'

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()]
  },
  preload: {
    plugins: [externalizeDepsPlugin()]
  },
  renderer: {
    resolve: {
      alias: {
        '@renderer': resolve('src/renderer/src')
      }
    },
    plugins: [vue()],
    build: {
      rollupOptions: {
        input: {
          // 主面板 + 复制提示小窗 + 桌面收纳盒三个独立入口，小窗不加载整个应用 bundle。
          index: resolve('src/renderer/index.html'),
          hint: resolve('src/renderer/hint.html'),
          desktop: resolve('src/renderer/desktop.html')
        }
      }
    }
  }
})
