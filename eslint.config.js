import js from '@eslint/js'
import prettier from 'eslint-config-prettier'
import pluginVue from 'eslint-plugin-vue'
import tseslint from 'typescript-eslint'
import vueParser from 'vue-eslint-parser'

/**
 * 扁平配置。分三类源：
 *   - 主进程 / preload 走 Node 环境（node: 内置模块、process 可用）
 *   - 渲染进程走浏览器环境（window、DOM）
 *   - .vue 用 vue-eslint-parser，script 块再交给 typescript-eslint
 *
 * 只做「能自动发现的问题」：语法、类型无关的错误用法、Vue 模板规则。
 * 格式类规则全部交给 Prettier，避免两套工具互相打架（末尾的 prettier 配置负责关掉它们）。
 */
export default tseslint.config(
  {
    ignores: ['out/**', 'dist/**', 'release/**', 'node_modules/**', 'design/**', '*.tsbuildinfo']
  },

  js.configs.recommended,
  ...tseslint.configs.recommended,

  {
    files: [
      'src/main/**/*.ts',
      'src/preload/**/*.ts',
      'src/shared/**/*.ts',
      'electron.vite.config.ts'
    ],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        process: 'readonly',
        console: 'readonly',
        Buffer: 'readonly',
        __dirname: 'readonly'
      }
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
      globals: {
        window: 'readonly',
        document: 'readonly',
        console: 'readonly',
        setTimeout: 'readonly'
      }
    },
    rules: {
      // 单文件组件就是单根，多个根节点在无样式包裹时反而更容易出层叠问题。
      'vue/multi-word-component-names': 'off'
    }
  },

  {
    files: ['scripts/**/*.mjs'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        process: 'readonly',
        console: 'readonly',
        URL: 'readonly'
      }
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
