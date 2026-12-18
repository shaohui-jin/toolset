export interface ToolItem {
  id: string
  name: string
  hint: string
  /** 侧栏分组。项多起来之后需要分段，否则一眼看不出哪些是查本机的。 */
  group: string
}

export const tools: ToolItem[] = [
  { id: 'projects', name: '项目', hint: '一屏看各项目状态，直接跑脚本', group: '工作' },
  { id: 'jenkins', name: 'Jenkins', hint: '选 job 填参数直接打包，不用开网页', group: '工作' },
  { id: 'ports', name: '端口', hint: '查看并结束占用端口的进程', group: '本机' },
  { id: 'hosts', name: 'hosts', hint: '常用域名映射一键切换', group: '本机' },
  { id: 'node', name: 'Node 版本', hint: '列出、切换、安装、卸载', group: '本机' },
  { id: 'registry', name: 'npm 源', hint: '测速并切换，只改 registry 一行', group: '环境' },
  { id: 'disk', name: '磁盘清理', hint: '缓存与大目录的体积扫描', group: '环境' },
  { id: 'image', name: '图片压缩', hint: '转 webp / 限尺寸', group: '资源' }
]

/** 按 group 分组，保持 tools 里的声明顺序，不按字母排。 */
export function groupTools(items: ToolItem[]): { name: string; items: ToolItem[] }[] {
  const order: string[] = []
  const map = new Map<string, ToolItem[]>()
  for (const item of items) {
    if (!map.has(item.group)) {
      map.set(item.group, [])
      order.push(item.group)
    }
    map.get(item.group)?.push(item)
  }
  return order.map((name) => ({ name, items: map.get(name) ?? [] }))
}
