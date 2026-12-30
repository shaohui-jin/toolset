import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, resolve } from 'node:path'
import type { DesktopOrganizeConfig } from '../shared/contract.ts'
import { DEFAULT_RULES, normalizeDesktopRules } from '../shared/desktop-organize.ts'

/**
 * 桌面整理配置（整理根目录 + 扩展名规则）的读写。
 * 不引 electron：配置文件路径与桌面目录都由调用方传入，node --test 可直接跑。
 */

export function normalizeConfigTargetDir(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const text = raw.trim()
  if (!text || !isAbsolute(text)) return null
  return resolve(text)
}

function defaultConfig(): DesktopOrganizeConfig {
  return { targetDir: null, rules: normalizeDesktopRules(DEFAULT_RULES) }
}

export async function readConfig(file: string): Promise<DesktopOrganizeConfig> {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as unknown
    if (!parsed || typeof parsed !== 'object') return defaultConfig()
    const raw = parsed as Record<string, unknown>
    return {
      targetDir: normalizeConfigTargetDir(raw.targetDir),
      rules: normalizeDesktopRules(raw.rules)
    }
  } catch {
    return defaultConfig()
  }
}

/** 校验并保存配置；targetDir 必须是绝对路径、不能是桌面本身、已存在时必须是目录。 */
export async function writeConfig(
  file: string,
  input: unknown,
  desktopDir: string
): Promise<DesktopOrganizeConfig> {
  const raw = input && typeof input === 'object' ? (input as Record<string, unknown>) : {}
  let targetDir: string | null = null
  if (typeof raw.targetDir === 'string' && raw.targetDir.trim()) {
    const text = raw.targetDir.trim()
    if (!isAbsolute(text)) throw new Error('整理目录必须是绝对路径')
    targetDir = resolve(text)
    if (targetDir === resolve(desktopDir)) throw new Error('整理目录不能是桌面本身')
    const info = await stat(targetDir).catch(() => null)
    if (info && !info.isDirectory()) throw new Error('整理目录被同名文件占用')
  }
  const config: DesktopOrganizeConfig = {
    targetDir,
    rules: normalizeDesktopRules(raw.rules)
  }
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, JSON.stringify(config, null, 2), 'utf8')
  return config
}
