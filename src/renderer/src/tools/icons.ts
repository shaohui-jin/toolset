/**
 * 侧栏图标。用数据描述而不是模板里写死 v-if 分支：
 * 加一个工具只需要在这里补一条，不用再动 App.vue。
 *
 * 只支持 path / circle / rect 三种形状 —— 24x24 线性图标够用了，
 * 需要更复杂的形状说明这个图标本身画得不对。
 */
export interface IconShape {
  tag: 'path' | 'circle' | 'rect'
  attrs: Record<string, string | number>
}

const path = (d: string, extra: Record<string, string | number> = {}): IconShape => ({
  tag: 'path',
  attrs: { d, ...extra }
})

const round = (d: string): IconShape => path(d, { 'stroke-linecap': 'round' })

const dot = (cx: number, cy: number, r: number): IconShape => ({
  tag: 'circle',
  attrs: { cx, cy, r, fill: 'currentColor', stroke: 'none' }
})

const circle = (cx: number, cy: number, r: number): IconShape => ({
  tag: 'circle',
  attrs: { cx, cy, r }
})

const rect = (x: number, y: number, width: number, height: number, rx: number): IconShape => ({
  tag: 'rect',
  attrs: { x, y, width, height, rx }
})

export const icons: Record<string, IconShape[]> = {
  clipboard: [
    rect(7, 4, 10, 4, 1.4),
    path(
      'M8.6 6H6.4A2.4 2.4 0 0 0 4 8.4v9.2A2.4 2.4 0 0 0 6.4 20h11.2a2.4 2.4 0 0 0 2.4-2.4V8.4A2.4 2.4 0 0 0 17.6 6h-2.2'
    )
  ],
  search: [circle(10.6, 10.6, 6.4), round('m15.4 15.4 4.4 4.4')],
  archive: [
    path(
      'M4 7.5A2.5 2.5 0 0 1 6.5 5h11A2.5 2.5 0 0 1 20 7.5v9A2.5 2.5 0 0 1 17.5 19h-11A2.5 2.5 0 0 1 4 16.5z'
    ),
    round('M10 5v4M14 5v4M10 13h4')
  ],
  system: [
    rect(3.4, 5, 17.2, 6, 1.8),
    rect(3.4, 13, 17.2, 6, 1.8),
    dot(6.8, 8, 0.8),
    dot(6.8, 16, 0.8)
  ],
  projects: [
    path(
      'M3 7.6A2.6 2.6 0 0 1 5.6 5h3.1a2 2 0 0 1 1.6.8l1 1.4h7.1A2.6 2.6 0 0 1 21 9.8v7.6A2.6 2.6 0 0 1 18.4 20H5.6A2.6 2.6 0 0 1 3 17.4z'
    )
  ],
  jenkins: [
    rect(3.4, 4.2, 17.2, 15.6, 2.6),
    path('M3.4 9.2h17.2'),
    dot(6.6, 6.7, 0.7),
    dot(9.2, 6.7, 0.7),
    round('M7.6 13.4h3.4M7.6 16.4h6.6'),
    round('M16.2 12.6l1.6 1.6-1.6 1.6')
  ],
  ports: [
    circle(12, 12, 2.6),
    round(
      'M12 2.6v3.2M12 18.2v3.2M2.6 12h3.2M18.2 12h3.2M5.4 5.4l2.2 2.2M16.4 16.4l2.2 2.2M18.6 5.4l-2.2 2.2M7.6 16.4l-2.2 2.2'
    )
  ],
  hosts: [
    circle(12, 12, 9),
    path('M3 12h18M12 3c2.5 2.4 4 5.6 4 9s-1.5 6.6-4 9c-2.5-2.4-4-5.6-4-9s1.5-6.6 4-9z')
  ],
  node: [path('M12 3l7.5 4.3v9.4L12 21l-7.5-4.3V7.3z'), circle(12, 12, 2.6)],
  registry: [path('M4 16.5a8 8 0 1 1 16 0'), round('M12 12.5l3.6-3.6'), circle(12, 12.5, 1.2)],
  proxy: [
    round('M5.4 8.6h11.2'),
    round('m13.6 5.6 3 3-3 3'),
    round('M18.6 15.4H7.4'),
    round('m10.4 12.4-3 3 3 3')
  ],
  disk: [rect(3, 6, 18, 12, 2.4), path('M3 12.4h18'), dot(16.8, 15.2, 0.9)],
  image: [
    rect(3.2, 4.6, 17.6, 14.8, 2.4),
    circle(8.6, 9.4, 1.5),
    path('m3.6 16.4 4.2-3.8c.6-.5 1.5-.5 2.1 0l3 2.7 1.6-1.4c.6-.5 1.5-.5 2 .1l2.7 2.6')
  ],
  record: [rect(3.4, 5.4, 17.2, 13.6, 2.4), dot(12, 12.2, 3)],
  desktop: [rect(3.2, 4.6, 17.6, 11.6, 2), path('M9 20h6M12 16.2V20')],
  database: [
    circle(12, 6, 8),
    path('M4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6'),
    path('M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3')
  ],
  text: [path('M5 6.5h14M5 12h10M5 17.5h7')],
  cert: [rect(5, 3.6, 14, 16.8, 2), path('M8.2 8.2h7.6M8.2 12h7.6M8.2 15.8h4.4')],
  health: [rect(3, 4.2, 18, 15.6, 3), path('M5.8 12.2h3l1.8-3.8 2.9 7.4 1.8-3.6h3')],
  network: [
    dot(12, 17.4, 1.5),
    round('M7.8 13.6a6 6 0 0 1 8.4 0'),
    round('M4.8 10.6a10.2 10.2 0 0 1 14.4 0')
  ],
  settings: [
    path(
      'M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z',
      { 'stroke-linejoin': 'round' }
    ),
    circle(12, 12, 3)
  ],
  file: [path('M7 3.5h6l4 4V20a.5.5 0 0 1-.5.5h-9A.5.5 0 0 1 7 20z'), path('M13 3.5v4h4')],
  tunnel: [
    rect(2.6, 5, 12.6, 8.6, 1.8),
    path('M6.4 18h5.4M9 13.6v4.4'),
    rect(15.6, 9.6, 5.8, 9.6, 1.6),
    path('M17.8 17.2h1.4')
  ],
  dataview: [rect(3.4, 4.6, 17.2, 14.8, 2), path('M3.4 9.6h17.2M9.6 9.6v9.8')],
  docker: [
    rect(3.4, 10.2, 4.2, 3.4, 0.6),
    rect(8.2, 10.2, 4.2, 3.4, 0.6),
    rect(13, 10.2, 4.2, 3.4, 0.6),
    rect(8.2, 6.2, 4.2, 3.4, 0.6),
    path('M4 16.4c2.2 2.2 13.8 2.2 16 0')
  ]
}

export function iconOf(id: string): IconShape[] {
  return icons[id] ?? []
}
