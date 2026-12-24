/**
 * Docker 命令白名单。
 *
 * 页面只传容器名和动作，主进程再拼固定参数。
 * 容器名只允许字母数字和 . _ -，避免把命令片段传下去。
 */

const NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/

export const DOCKER_ACTIONS = ['ps', 'start', 'stop', 'logs', 'inspect'] as const
export type DockerAction = (typeof DOCKER_ACTIONS)[number]

export function assertDockerName(name: unknown): string {
  if (typeof name !== 'string') throw new Error('容器名无效')
  const value = name.trim()
  if (!NAME.test(value)) throw new Error('容器名无效')
  return value
}

export function assertDockerAction(action: unknown): DockerAction {
  if (typeof action !== 'string' || !DOCKER_ACTIONS.includes(action as DockerAction)) {
    throw new Error('不支持的 Docker 动作')
  }
  return action as DockerAction
}

export function dockerArgs(action: DockerAction, name?: string, follow = false): string[] {
  if (action === 'ps') return ['ps', '-a', '--format', '{{json .}}']
  const container = assertDockerName(name)
  if (action === 'start') return ['start', container]
  if (action === 'stop') return ['stop', container]
  if (action === 'inspect') return ['inspect', container]
  if (follow) return ['logs', '-f', '--tail', '200', container]
  return ['logs', '--tail', '400', container]
}
