/**
 * 启动外部程序前剥离 Electron 开发期环境变量。
 *
 * electron-vite dev 会往本进程注入 ELECTRON_RENDERER_URL 等变量。子进程默认原样继承，
 * 若被启动的恰好也是 Electron 应用，它会误以为自己处于 dev 模式，转而去加载我们的
 * dev server 地址——窗口里显示的就成了本应用的页面。
 * 打包版没有这些变量，净化后行为不变。
 */
export function sanitizeLaunchEnv(
  env: Record<string, string | undefined>
): Record<string, string | undefined> {
  const clean: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase().startsWith('ELECTRON_')) continue
    clean[key] = value
  }
  return clean
}
