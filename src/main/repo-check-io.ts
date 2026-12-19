import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { RepoCheck } from '../shared/contract'
import { checkRepo, gitGap, type RepoContext } from './repo-check'

const execFileAsync = promisify(execFile)

/**
 * 仓库就绪检查的 IO 层。
 *
 * repo-check.ts 只管判断逻辑（纯函数、可单测），这里负责去外面问事实：
 * 当前 node 版本、包管理器版本、git 差距。分开是为了让那份逻辑不依赖 nvm / 进程状态。
 */

/** 跑一条命令，失败返回 null。超时短一点：检查页不该因为某个工具卡住而转圈。 */
async function run(command: string, args: string[], cwd?: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(command, args, {
      cwd,
      windowsHide: true,
      timeout: 5000,
      maxBuffer: 4 * 1024 * 1024,
      encoding: 'utf8',
      // Windows 上 npm / pnpm 是 .cmd，必须走 shell 才能找到。
      shell: process.platform === 'win32'
    })
    return stdout
  } catch {
    return null
  }
}

/**
 * 当前生效的 node 版本。
 *
 * 不能读 process.versions.node —— 那是 Electron 内置的 node，和用户
 * 在终端里 `node -v` 得到的完全可能是两个版本。
 */
async function nodeVersion(): Promise<string | null> {
  const out = await run('node', ['--version'])
  return out ? out.trim().replace(/^v/i, '') : null
}

/** 各包管理器的实际版本。只问真的装了的那几个，没装的留 null。 */
async function managerVersions(): Promise<Record<string, string | null>> {
  const names = ['npm', 'pnpm', 'yarn', 'bun']
  const out: Record<string, string | null> = {}
  await Promise.all(
    names.map(async (name) => {
      const text = await run(name, ['--version'])
      out[name] = text ? text.trim().split(/\r?\n/)[0]!.trim() : null
    })
  )
  return out
}

/** 检查一个仓库。所有外部事实并发取，一次问全。 */
export async function check(dir: string): Promise<RepoCheck> {
  const [node, managers] = await Promise.all([nodeVersion(), managerVersions()])

  // git 差距只在是仓库时才有意义，省掉一次必然失败的命令。
  let gap: { ahead: number | null; stash: number | null } = { ahead: null, stash: null }
  const hasGit = await run('git', ['rev-parse', '--is-inside-work-tree'], dir)
  if (hasGit?.trim() === 'true') {
    gap = await gitGap(dir, (args) => run('git', args, dir))
  }

  const ctx: RepoContext = {
    nodeVersion: node,
    managerVersions: managers,
    aheadCount: gap.ahead,
    stashCount: gap.stash
  }

  return {
    path: dir,
    items: await checkRepo(dir, ctx),
    checkedAt: Date.now()
  }
}
