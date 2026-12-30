import js from '@eslint/js'
import prettier from 'eslint-config-prettier'
import pluginVue from 'eslint-plugin-vue'
import globals from 'globals'
import tseslint from 'typescript-eslint'
import vueParser from 'vue-eslint-parser'

/**
 * 扁平配置。分三类源：
 *   - 主进程 / preload 走 Node 环境（node: 内置模块、process 可用）
 *   - 渲染进程走浏览器环境（window、DOM）
 *   - .vue 用 vue-eslint-parser，script 块再交给 typescript-eslint
 *
 * 全局变量一律用 `globals` 包给的完整环境，不手写白名单：
 * 手写必然漏（OffscreenCanvas、createImageBitmap 这类新 API 尤其容易漏），
 * 漏了就会把正确的代码报成 no-undef。
 *
 * 只做「能自动发现的问题」：语法、明显错误用法、Vue 模板规则。
 * 格式类规则全部交给 Prettier，避免两套工具互相打架。
 */
export default tseslint.config(
  {
    ignores: ['out/**', 'dist/**', 'release/**', 'node_modules/**', 'design/**', '*.tsbuildinfo']
  },

  js.configs.recommended,
  ...tseslint.configs.recommended,

  {
    // 主进程、preload 与单测都跑在 Node 环境（单测在 tests/ 下，由 node --test 执行）。
    files: ['src/main/**/*.ts', 'src/preload/**/*.ts', 'tests/**/*.ts', 'electron.vite.config.ts'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.node }
    }
  },

  {
    // shared 里的类型与常量主进程和渲染进程都会引用，两边环境都放开。
    files: ['src/shared/**/*.ts'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.node, ...globals.browser }
    }
  },

  ...pluginVue.configs['flat/recommended'],

  {
    files: ['**/*.vue'],
    languageOptions: {
      parser: vueParser,
      parserOptions: {
        parser: tseslint.parser,
        ecmaVersion: 2022,
        sourceType: 'module',
        extraFileExtensions: ['.vue']
      },
      globals: { ...globals.browser }
    },
    rules: {
      // 单文件组件就是单根，多个根节点在无样式包裹时反而更容易出层叠问题。
      'vue/multi-word-component-names': 'off'
    }
  },

  {
    // 渲染进程的 .ts 也要浏览器环境，否则 app 入口这类文件会被误报。
    files: ['src/renderer/**/*.ts'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.browser }
    }
  },

  {
    files: ['scripts/**/*.mjs'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.node, URL: 'readonly' }
    }
  },

  {
    rules: {
      // 未使用变量报错，但允许下划线前缀占位（比如 IPC 回调里用不到的参数）。
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }
      ],
      'no-console': 'off'
    }
  },

  prettier
)
