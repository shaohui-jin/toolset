import { access, mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'
import type {
  DesktopApplyResult,
  DesktopCategory,
  DesktopFailed,
  DesktopMove,
  DesktopOrganizeConfig,
  DesktopOverview,
  DesktopPlan,
  DesktopRunInfo,
  DesktopSkipped,
  DesktopUndoResult
} from '../shared/contract.ts'
import {
  CATEGORY_LABELS,
  CATEGORY_ORDER,
  DEFAULT_ORGANIZE_CONFIG,
  DEFAULT_RULES,
  MOVABLE_CATEGORIES,
  ORGANIZE_FOLDER,
  categoryOf,
  extensionOf,
  isIgnoredDesktopName,
  isShortcutExtension,
  planDesktopMoves,
  uniqueTargetName
} from '../shared/desktop-organize.ts'

/**
 * 桌面自动归类的主进程逻辑：扫描、计划、移动、撤销。
 *
 * 不引 electron：桌面目录与日志文件都由调用方传进来，node --test 可直接跑。
 * 只移动桌面根目录的普通散落文件到 <桌面>/整理/<类别>/；
 * 文件夹、快捷方式、隐藏/系统文件不动；永不覆盖同名；不删除任何文件。
 */

const MAX_RUNS = 10

export interface DesktopScanItem {
  name: string
  path: string
  isDir: boolean
  isShortcut: boolean
  ext: string
  size: number
  mtimeMs: number
  category: DesktopCategory
  movable: boolean
}

interface OrganizeRun {
  at: string
  moves: { from: string; to: string }[]
}

async function assertDesktopDir(dir: string): Promise<string> {
  if (typeof dir !== 'string' || !dir.trim()) throw new Error('缺少桌面路径')
  const root = resolve(dir.trim())
  const info = await stat(root).catch(() => null)
  if (!info) throw new Error('桌面目录不存在或无法访问')
  if (!info.isDirectory()) throw new Error('桌面路径不是文件夹')
  return root
}

function isInside(root: string, target: string): boolean {
  const base = resolve(root)
  const resolved = resolve(target)
  const prefix = base.endsWith(sep) ? base : `${base}${sep}`
  return resolved === base || resolved.startsWith(prefix)
}

export function resolveOrganizeRoot(
  dir: string,
  config: DesktopOrganizeConfig = DEFAULT_ORGANIZE_CONFIG
): string {
  const root = resolve(dir)
  return config.targetDir ? resolve(config.targetDir) : join(root, ORGANIZE_FOLDER)
}

export async function scanDesktop(dir: string, rules = DEFAULT_RULES): Promise<DesktopScanItem[]> {
  const root = await assertDesktopDir(dir)
  const entries = await readdir(root, { withFileTypes: true })
  const items: DesktopScanItem[] = []
  for (const entry of entries) {
    if (isIgnoredDesktopName(entry.name)) continue
    if (!entry.isFile() && !entry.isDirectory() && !entry.isSymbolicLink()) continue
    const full = join(root, entry.name)
    const info = await stat(full).catch(() => null)
    if (!info) continue
    const isDir = info.isDirectory()
    const ext = isDir ? '' : extensionOf(entry.name)
    const isShortcut = !isDir && isShortcutExtension(ext)
    const classify = { name: entry.name, isDir, ext }
    items.push({
      name: entry.name,
      path: full,
      isDir,
      isShortcut,
      ext,
      size: isDir ? 0 : info.size,
      mtimeMs: info.mtimeMs,
      category: categoryOf(classify, rules),
      movable: !isDir && !isShortcut && !isIgnoredDesktopName(entry.name)
    })
  }
  return items.sort((a, b) => {
    const order = CATEGORY_ORDER.indexOf(a.category) - CATEGORY_ORDER.indexOf(b.category)
    return order !== 0 ? order : a.name.localeCompare(b.name, 'zh-CN')
  })
}

/** 读取整理目录里各分类文件夹当前已有的文件名（不存在或不是目录时当空）。 */
async function existingNames(
  organizeRoot: string
): Promise<Partial<Record<DesktopCategory, string[]>>> {
  const existing: Partial<Record<DesktopCategory, string[]>> = {}
  for (const category of MOVABLE_CATEGORIES) {
    const folder = join(organizeRoot, CATEGORY_LABELS[category])
    const info = await stat(folder).catch(() => null)
    if (!info || !info.isDirectory()) continue
    existing[category] = await readdir(folder).catch(() => [])
  }
  return existing
}

function toInputs(scan: DesktopScanItem[]): { name: string; isDir: boolean; ext: string }[] {
  return scan.map((item) => ({ name: item.name, isDir: item.isDir, ext: item.ext }))
}

/** 生成移动计划；只读，不建目录、不移动。 */
export async function planDesktop(
  dir: string,
  config: DesktopOrganizeConfig = DEFAULT_ORGANIZE_CONFIG
): Promise<DesktopPlan> {
  const root = await assertDesktopDir(dir)
  const organizeRoot = resolveOrganizeRoot(root, config)
  const scan = await scanDesktop(root, config.rules)
  const existing = await existingNames(organizeRoot)
  const planned = planDesktopMoves(toInputs(scan), existing, config.rules)
  const moves: DesktopMove[] = planned.moves.map((move) => ({
    from: join(root, move.name),
    to: join(organizeRoot, CATEGORY_LABELS[move.category], move.targetName),
    category: move.category
  }))
  return { moves, skipped: planned.skipped }
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false
  )
}

/** 按当前桌面内容重新规划并移动；单个文件失败不影响其它文件。 */
export async function applyDesktop(
  dir: string,
  logFile: string,
  config: DesktopOrganizeConfig = DEFAULT_ORGANIZE_CONFIG
): Promise<DesktopApplyResult> {
  const root = await assertDesktopDir(dir)
  const organizeRoot = resolveOrganizeRoot(root, config)
  const rootInfo = await stat(organizeRoot).catch(() => null)
  if (rootInfo && !rootInfo.isDirectory()) {
    throw new Error(`整理目录被同名文件占用：${organizeRoot}`)
  }
  const scan = await scanDesktop(root, config.rules)
  const existing = await existingNames(organizeRoot)
  const planned = planDesktopMoves(toInputs(scan), existing, config.rules)
  const taken: Partial<Record<DesktopCategory, Set<string>>> = {}
  for (const category of MOVABLE_CATEGORIES) {
    taken[category] = new Set((existing[category] ?? []).map((name) => name.toLowerCase()))
  }
  const failed: DesktopFailed[] = []
  const moved: { from: string; to: string }[] = []

  for (const move of planned.moves) {
    const from = join(root, move.name)
    const label = CATEGORY_LABELS[move.category]
    const folder = join(organizeRoot, label)
    try {
      const folderInfo = await stat(folder).catch(() => null)
      if (folderInfo && !folderInfo.isDirectory()) {
        throw new Error(`同名文件占用了目录「${label}」`)
      }
      await mkdir(folder, { recursive: true })
      const bucket = taken[move.category] ?? new Set<string>()
      taken[move.category] = bucket
      let targetName = move.targetName
      // 规划到执行之间可能又出现同名文件：再取一次唯一名，绝不覆盖
      if (await exists(join(folder, targetName))) {
        const names = await readdir(folder).catch(() => [])
        targetName = uniqueTargetName(move.name, new Set([...names, ...bucket]))
      }
      const to = join(folder, targetName)
      await rename(from, to)
      bucket.add(targetName.toLowerCase())
      moved.push({ from, to })
    } catch (error) {
      failed.push({
        name: move.name,
        error: error instanceof Error ? error.message : '移动失败'
      })
    }
  }

  if (moved.length > 0) {
    const runs = await readRuns(logFile)
    runs.push({ at: new Date().toISOString(), moves: moved })
    await writeRuns(logFile, runs.slice(-MAX_RUNS))
  }

  return { moved: moved.length, failed }
}

/** 把最近一次整理移回原位；原位被占用或文件不在整理目录的会跳过。 */
export async function undoDesktop(dir: string, logFile: string): Promise<DesktopUndoResult> {
  const root = await assertDesktopDir(dir)
  const runs = await readRuns(logFile)
  const last = runs[runs.length - 1]
  if (!last || last.moves.length === 0) throw new Error('没有可撤销的整理记录')

  let restored = 0
  const skipped: DesktopSkipped[] = []
  for (const move of [...last.moves].reverse()) {
    const name = basename(move.from)
    if (!isInside(root, move.from)) {
      skipped.push({ name, reason: '路径不在桌面目录内' })
      continue
    }
    if (await exists(move.from)) {
      skipped.push({ name, reason: '原位已被占用' })
      continue
    }
    if (!(await exists(move.to))) {
      skipped.push({ name, reason: '文件已不在整理目录' })
      continue
    }
    try {
      await mkdir(dirname(move.from), { recursive: true })
      await rename(move.to, move.from)
      restored += 1
    } catch (error) {
      skipped.push({ name, reason: error instanceof Error ? error.message : '移回失败' })
    }
  }

  runs.pop()
  await writeRuns(logFile, runs)
  return { restored, skipped }
}

export async function desktopOverview(
  dir: string,
  logFile: string,
  config: DesktopOrganizeConfig = DEFAULT_ORGANIZE_CONFIG
): Promise<DesktopOverview> {
  const root = await assertDesktopDir(dir)
  const scan = await scanDesktop(root, config.rules)
  const runs = await readRuns(logFile)
  const history: DesktopRunInfo[] = [...runs]
    .reverse()
    .map((run) => ({ at: run.at, count: run.moves.length }))
  return {
    dir: root,
    organizeRoot: resolveOrganizeRoot(root, config),
    total: scan.length,
    movable: scan.filter((item) => item.movable).length,
    runs: history
  }
}

async function readRuns(logFile: string): Promise<OrganizeRun[]> {
  try {
    const text = await readFile(logFile, 'utf8')
    const parsed = JSON.parse(text) as unknown
    if (!parsed || typeof parsed !== 'object') return []
    const rawRuns = (parsed as { runs?: unknown }).runs
    if (!Array.isArray(rawRuns)) return []
    const runs: OrganizeRun[] = []
    for (const raw of rawRuns) {
      if (!raw || typeof raw !== 'object') continue
      const value = raw as { at?: unknown; moves?: unknown }
      const at = typeof value.at === 'string' ? value.at : ''
      if (!at || !Array.isArray(value.moves)) continue
      const moves: { from: string; to: string }[] = []
      for (const item of value.moves) {
        if (!item || typeof item !== 'object') continue
        const entry = item as { from?: unknown; to?: unknown }
        if (typeof entry.from === 'string' && typeof entry.to === 'string') {
          moves.push({ from: entry.from, to: entry.to })
        }
      }
      if (moves.length > 0) runs.push({ at, moves })
    }
    return runs
  } catch {
    return []
  }
}

async function writeRuns(logFile: string, runs: OrganizeRun[]): Promise<void> {
  await mkdir(dirname(logFile), { recursive: true })
  await writeFile(logFile, JSON.stringify({ runs }, null, 2), 'utf8')
}
