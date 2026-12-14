export interface ToolItem {
  id: string
  name: string
  hint: string
}

export const tools: ToolItem[] = [
  { id: 'ports', name: '端口', hint: '查看并结束占用端口的进程' },
  { id: 'node', name: 'Node 版本', hint: '列出、切换、安装、卸载' }
]
