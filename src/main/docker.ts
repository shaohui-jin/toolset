import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { DockerContainer, DockerStatus } from '../shared/contract'
import { assertDockerName, dockerArgs } from './docker-cmd'

const execFileAsync = promisify(execFile)

const FALLBACK_EXE = 'C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe'

let followChild: ChildProcess | null = null

export function resolveDocker(): string | null {
  const fromPath = process.env.PATH ?? ''
  for (const dir of fromPath.split(';')) {
    if (!dir) continue
    const candidate = join(dir.trim(), 'docker.exe')
    if (existsSync(candidate)) return candidate
  }
  return existsSync(FALLBACK_EXE) ? FALLBACK_EXE : null
}

async function runDocker(args: string[], timeout = 30000): Promise<string> {
  const exe = resolveDocker()
  if (!exe) throw new Error('没有找到 docker。装好 Docker 并确认 docker 在 PATH 里后再试。')
  try {
    const { stdout, stderr } = await execFileAsync(exe, args, {
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
      encoding: 'utf8',
      timeout
    })
    return (stdout || stderr).trim()
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message?: string }
    const text = (err.stderr || err.stdout || err.message || 'Docker 调用失败').trim()
    throw new Error(text.split(/\r?\n/)[0] ?? text)
  }
}

function parsePsLine(line: string): DockerContainer | null {
  try {
    const row = JSON.parse(line) as Record<string, unknown>
    const name = String(row.Names ?? '')
      .split(',')[0]
      ?.trim()
    if (!name) return null
    return {
      id: String(row.ID ?? ''),
      name,
      image: String(row.Image ?? ''),
      state: String(row.State ?? ''),
      status: String(row.Status ?? ''),
      ports: String(row.Ports ?? '')
    }
  } catch {
    return null
  }
}

export async function dockerStatus(): Promise<DockerStatus> {
  const exe = resolveDocker()
  if (!exe) {
    return { available: false, exePath: null, error: '没有找到 docker。' }
  }
  try {
    await runDocker(['info', '--format', '{{.ServerVersion}}'], 15000)
    return { available: true, exePath: exe, error: null }
  } catch (error) {
    return {
      available: false,
      exePath: exe,
      error: error instanceof Error ? error.message : 'Docker 引擎没有响应'
    }
  }
}

export async function listContainers(): Promise<DockerContainer[]> {
  const raw = await runDocker(dockerArgs('ps'))
  if (!raw) return []
  return raw
    .split(/\r?\n/)
    .map(parsePsLine)
    .filter((item): item is DockerContainer => item !== null)
}

export async function startContainer(name: unknown): Promise<DockerContainer[]> {
  await runDocker(dockerArgs('start', assertDockerName(name)))
  return listContainers()
}

export async function stopContainer(name: unknown): Promise<DockerContainer[]> {
  await runDocker(dockerArgs('stop', assertDockerName(name)), 60000)
  return listContainers()
}

export async function inspectContainer(name: unknown): Promise<string> {
  return runDocker(dockerArgs('inspect', assertDockerName(name)))
}

export async function readLogs(name: unknown): Promise<string> {
  return runDocker(dockerArgs('logs', assertDockerName(name)))
}

export function stopFollow(): void {
  if (!followChild) return
  followChild.kill()
  followChild = null
}

export function followLogs(name: unknown, onChunk: (chunk: string) => void): void {
  stopFollow()
  const exe = resolveDocker()
  if (!exe) throw new Error('没有找到 docker。')
  const container = assertDockerName(name)
  const child = spawn(exe, dockerArgs('logs', container, true), {
    windowsHide: true
  })
  followChild = child
  const push = (buf: Buffer): void => {
    const text = buf.toString('utf8')
    if (text) onChunk(text)
  }
  child.stdout?.on('data', push)
  child.stderr?.on('data', push)
  child.on('close', () => {
    if (followChild === child) followChild = null
  })
}
