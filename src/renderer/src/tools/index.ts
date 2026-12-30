import { defineAsyncComponent, type Component } from 'vue'

/**
 * 工具注册表。
 *
 * 以前加一页要改四处：catalog 手工表、App.vue 的 import、App.vue 的 v-if 链、
 * 还有模板里一段手写 SVG。现在只有这里一处，App.vue 只管渲染。
 *
 * 页面用动态 import：首屏只加载当前这一页，其余按需拉取。
 * 端口页是默认页，会立刻加载；Jenkins 那种 40KB 的页面不进初始包。
 */

export interface ToolDef {
  id: string
  name: string
  hint: string
  /** 侧栏分组。项多起来之后需要分段，否则一眼看不出哪些是查本机的。 */
  group: string
  /** 图标 id，对应 tools/icons.ts 里的键。 */
  icon: string
  /** 页面组件，动态 import。 */
  load: () => Promise<{ default: Component }>
  /** 侧栏短标签。Docker 这类当前环境测不了的页用来标明测试。 */
  badge?: string
}

/**
 * 声明顺序就是侧栏顺序，不按字母排：
 * 分组内按「每天点得最多的排前面」来。
 */
export const tools: ToolDef[] = [
  {
    id: 'clipboard',
    name: '剪贴板',
    hint: '历史记录，关掉窗口也在记',
    group: '随手',
    icon: 'clipboard',
    load: () => import('../pages/ClipboardPage.vue')
  },
  {
    id: 'filesearch',
    name: '文件搜索',
    hint: '按文件名或内容搜本机文件',
    group: '随手',
    icon: 'search',
    load: () => import('../pages/FileSearchPage.vue')
  },
  {
    id: 'archive',
    name: '压缩包',
    hint: '不解压就能看内部、挑单个文件',
    group: '随手',
    icon: 'archive',
    load: () => import('../pages/ArchivePage.vue')
  },
  {
    id: 'text',
    name: '文本实验台',
    hint: 'JSON、编解码、时间戳，打开就能用',
    group: '随手',
    icon: 'text',
    load: () => import('../pages/TextPage.vue')
  },
  {
    id: 'dataview',
    name: '数据查看',
    hint: '大 JSON 折叠搜索、CSV 表格筛选',
    group: '随手',
    icon: 'dataview',
    load: () => import('../pages/DataViewPage.vue')
  },
  {
    id: 'network',
    name: '网络诊断',
    hint: 'DNS 解析、端口连通、远端 HTTPS 证书',
    group: '随手',
    icon: 'network',
    load: () => import('../pages/NetworkPage.vue')
  },
  {
    id: 'projects',
    name: '项目',
    hint: '一屏看各项目状态，直接跑脚本',
    group: '工作',
    icon: 'projects',
    load: () => import('../pages/ProjectsPage.vue')
  },
  {
    id: 'tunnel',
    name: 'SSH 隧道',
    hint: '本机端口转发到公网，手机扫码访问',
    group: '工作',
    icon: 'tunnel',
    load: () => import('../pages/TunnelPage.vue')
  },
  {
    id: 'jenkins',
    name: 'Jenkins',
    hint: '选 job 填参数直接打包，不用开网页',
    group: '工作',
    icon: 'jenkins',
    load: () => import('../pages/JenkinsPage.vue')
  },
  {
    id: 'database',
    name: '数据库',
    hint: '连 PostgreSQL / MySQL / SQLite，浏览表、跑 SQL',
    group: '工作',
    icon: 'database',
    load: () => import('../pages/DbPage.vue')
  },
  {
    id: 'health',
    name: '环境体检',
    hint: '一页看这台机器能不能直接干活',
    group: '本机',
    icon: 'health',
    load: () => import('../pages/HealthPage.vue')
  },
  {
    id: 'local',
    name: '端口与服务',
    hint: '端口、服务、启动项、计划任务、已装软件',
    group: '本机',
    icon: 'system',
    load: () => import('../pages/LocalPage.vue')
  },
  {
    id: 'node',
    name: 'Node 版本',
    hint: '列出、切换、安装、卸载',
    group: '本机',
    icon: 'node',
    load: () => import('../pages/NodePage.vue')
  },
  {
    id: 'cert',
    name: '证书查看',
    hint: '本机证书与到期时间，只读',
    group: '本机',
    icon: 'cert',
    load: () => import('../pages/CertPage.vue')
  },
  {
    id: 'docker',
    name: 'Docker',
    hint: '容器列表、启停、看日志',
    group: '本机',
    icon: 'docker',
    badge: '测试',
    load: () => import('../pages/DockerPage.vue')
  },
  {
    id: 'env',
    name: '代理',
    hint: '系统 / git / npm 代理、npm 源、hosts，五项各自独立',
    group: '环境',
    icon: 'proxy',
    load: () => import('../pages/EnvPage.vue')
  },
  {
    id: 'disk',
    name: '磁盘清理',
    hint: '缓存与大目录的体积扫描',
    group: '环境',
    icon: 'disk',
    load: () => import('../pages/DiskPage.vue')
  },
  {
    id: 'image',
    name: '图片压缩',
    hint: '转 webp / 限尺寸',
    group: '资源',
    icon: 'image',
    load: () => import('../pages/ImagePage.vue')
  },
  {
    id: 'record',
    name: '屏幕录制',
    hint: '选屏幕或窗口，录成 webm',
    group: '资源',
    icon: 'record',
    load: () => import('../pages/RecorderPage.vue')
  }
]

/** 首页泳道左侧的分组色：只做 3px 竖条，不铺大面积。 */
const GROUP_COLORS: Record<string, string> = {
  随手: '#0a66c2',
  工作: '#0e7c74',
  本机: '#9a6700',
  环境: '#6b4ea8',
  资源: '#b0447a'
}

export function groupColor(name: string): string {
  return GROUP_COLORS[name] ?? 'var(--line-2)'
}

export const DEFAULT_TOOL = 'clipboard'

export interface ToolEntry extends ToolDef {
  /** 包好的异步组件，App.vue 直接喂给 <component :is>。 */
  component: Component
}

/**
 * 把声明表包成可渲染的条目。
 *
 * 缓存 component：每次重新 defineAsyncComponent 会让切回来的页面重新挂载，
 * 滚动位置和已经加载的数据都会丢。
 */
const cache = new Map<string, Component>()

export function entries(): ToolEntry[] {
  return tools.map((tool) => {
    let component = cache.get(tool.id)
    if (!component) {
      component = defineAsyncComponent(tool.load)
      cache.set(tool.id, component)
    }
    return { ...tool, component }
  })
}

/** 按 group 分组，保持声明顺序。 */
export function groupTools<T extends ToolDef>(items: T[]): { name: string; items: T[] }[] {
  const order: string[] = []
  const map = new Map<string, T[]>()
  for (const item of items) {
    if (!map.has(item.group)) {
      map.set(item.group, [])
      order.push(item.group)
    }
    map.get(item.group)?.push(item)
  }
  return order.map((name) => ({ name, items: map.get(name) ?? [] }))
}
