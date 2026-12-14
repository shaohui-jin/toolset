/// <reference types="vite/client" />

import type { ToolsetApi } from '../../shared/contract'

declare global {
  interface Window {
    toolset: ToolsetApi
  }
}

export {}
