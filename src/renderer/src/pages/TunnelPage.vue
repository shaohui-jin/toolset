<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import qrcode from 'qrcode-generator'
import type { PortProcess, TunnelProvider, TunnelSession } from '../../../shared/contract'
import PageHead from '../components/PageHead.vue'

/**
 * SSH 隧道。
 *
 * 用系统自带 ssh 的反向转发把本机某个端口暴露到公网，手机用流量也能扫码打开；
 * 不需要改项目的 --host，也不要求手机和电脑在同一网络。停止或退出即关闭。
 */

const DEV_PROCESS_NAMES = new Set([
  'node.exe',
  'java.exe',
  'javaw.exe',
  'python.exe',
  'python3.exe',
  'pythonw.exe',
  'deno.exe',
  'bun.exe',
  'ruby.exe',
  'php.exe',
  'dotnet.exe',
  'nginx.exe',
  'caddy.exe',
  'go.exe'
])

const PROVIDER_OPTIONS: { id: TunnelProvider; label: string; detail: string }[] = [
  {
    id: 'pinggy',
    label: 'Pinggy（443 端口）',
    detail: '免注册 · 通常更快 · 60 分钟有效期'
  },
  {
    id: 'localhost.run',
    label: 'localhost.run',
    detail: '免注册 · 自动 HTTPS · 不限时但免费档可能限速'
  },
  {
    id: 'custom',
    label: '自定义 SSH',
    detail: '自己的服务器 / VPS（国内主机最快）'
  }
]

function savedProvider(): TunnelProvider {
  try {
    const saved = localStorage.getItem('toolset.tunnel.provider')
    if (saved === 'localhost.run' || saved === 'pinggy' || saved === 'custom') return saved
  } catch {
    /* localStorage 不可用时用默认值 */
  }
  return 'pinggy'
}

const PROVIDER_LABEL: Record<TunnelProvider, string> = {
  'localhost.run': 'localhost.run',
  pinggy: 'Pinggy',
  custom: '自定义 SSH'
}

interface Candidate {
  port: number
  name: string
  owner: string
}

const targetPort = ref('')
const mode = ref<'port' | 'dir'>('port')
const staticDir = ref('')
const pickingDir = ref(false)
const provider = ref<TunnelProvider>(savedProvider())
const customTarget = ref('')
const customRemotePort = ref('')
const customUrl = ref('')
const candidates = ref<Candidate[]>([])
const session = ref<TunnelSession | null>(null)
const starting = ref(false)
const stopping = ref(false)
const loadingPorts = ref(false)
const error = ref<string | null>(null)
const notice = ref<string | null>(null)

function baseName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path
}

function clearMessages(): void {
  error.value = null
  notice.value = null
}

function chooseProvider(id: TunnelProvider): void {
  provider.value = id
  try {
    localStorage.setItem('toolset.tunnel.provider', id)
  } catch {
    /* 存不下就只在本次生效 */
  }
}

function extractCandidates(rows: PortProcess[]): Candidate[] {
  const seen = new Set<number>()
  const out: Candidate[] = []
  for (const row of rows) {
    const lower = row.name.toLowerCase()
    if (!DEV_PROCESS_NAMES.has(lower) && !row.ownerProject) continue
    const owner = row.ownerProject ? baseName(row.ownerProject) : ''
    for (const port of row.ports) {
      if (seen.has(port)) continue
      seen.add(port)
      out.push({ port, name: row.name, owner })
    }
  }
  return out.sort((a, b) => a.port - b.port)
}

async function loadPorts(): Promise<void> {
  loadingPorts.value = true
  const result = await window.toolset.listPorts()
  loadingPorts.value = false
  if (!result.ok) {
    error.value = result.error
    return
  }
  candidates.value = extractCandidates(result.data)
}

async function refreshPorts(): Promise<void> {
  clearMessages()
  await loadPorts()
}

let pollTimer: number | null = null

function endPolling(): void {
  if (pollTimer !== null) {
    window.clearInterval(pollTimer)
    pollTimer = null
  }
}

function beginPolling(): void {
  endPolling()
  pollTimer = window.setInterval(async () => {
    if (!session.value) return
    const result = await window.toolset.tunnelStatus()
    if (!result.ok) return
    if (!result.data) {
      session.value = null
      endPolling()
      notice.value = '隧道已断开（免费隧道有有效期或网络中断），重新开启会分配新地址'
    }
  }, 3000)
}

async function pickDir(): Promise<void> {
  if (pickingDir.value) return
  clearMessages()
  pickingDir.value = true
  const result = await window.toolset.tunnelPickDir()
  pickingDir.value = false
  if (!result.ok) {
    error.value = result.error
    return
  }
  if (result.data) staticDir.value = result.data
}

async function start(): Promise<void> {
  if (starting.value) return
  clearMessages()
  const isDir = mode.value === 'dir'
  let port = 0
  if (isDir) {
    if (!staticDir.value) {
      error.value = '请选择要共享的文件夹'
      return
    }
  } else {
    const raw = targetPort.value.trim()
    port = Number(raw)
    if (!raw || !Number.isInteger(port) || port < 1 || port > 65535) {
      error.value = '请输入 1–65535 之间的端口号'
      return
    }
  }
  if (provider.value === 'custom' && !customTarget.value.trim()) {
    error.value = '请填写自定义 SSH 目标，例如 user@example.com'
    return
  }
  starting.value = true
  const remotePortText = customRemotePort.value.trim()
  const result = await window.toolset.tunnelStart({
    ...(isDir ? { staticDir: staticDir.value } : { targetPort: port }),
    provider: provider.value,
    customTarget: customTarget.value,
    customRemotePort: remotePortText ? Number(remotePortText) : undefined,
    customUrl: customUrl.value
  })
  starting.value = false
  if (!result.ok) {
    error.value = result.error
    return
  }
  session.value = result.data
  if (result.data.targetPort !== null) targetPort.value = String(result.data.targetPort)
  beginPolling()
}

async function stop(): Promise<void> {
  if (stopping.value) return
  clearMessages()
  stopping.value = true
  const result = await window.toolset.tunnelStop()
  stopping.value = false
  if (!result.ok) {
    error.value = result.error
    return
  }
  endPolling()
  if (session.value) {
    if (session.value.targetPort !== null) targetPort.value = String(session.value.targetPort)
    if (session.value.staticDir) {
      mode.value = 'dir'
      staticDir.value = session.value.staticDir
    }
  }
  session.value = null
  notice.value = '已停止隧道'
  void loadPorts()
}

async function copy(text: string, label: string): Promise<void> {
  clearMessages()
  const result = await window.toolset.copyText(text)
  if (!result.ok) {
    error.value = result.error
    return
  }
  notice.value = `已复制${label}`
}

/** 二维码在本地生成，不请求任何在线服务。 */
const qrDataUrl = computed(() => {
  const url = session.value?.url
  if (!url) return ''
  try {
    const code = qrcode(0, 'M')
    code.addData(url)
    code.make()
    const svg = code.createSvgTag(5, 6)
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
  } catch {
    return ''
  }
})

onMounted(async () => {
  const status = await window.toolset.tunnelStatus()
  if (status.ok && status.data) {
    session.value = status.data
    provider.value = status.data.provider
    if (status.data.targetPort !== null) targetPort.value = String(status.data.targetPort)
    if (status.data.staticDir) {
      mode.value = 'dir'
      staticDir.value = status.data.staticDir
    }
    beginPolling()
  }
  await loadPorts()
})

onBeforeUnmount(endPolling)
</script>

<template>
  <section class="page tunnel-page">
    <PageHead
      icon="tunnel"
      title="SSH 隧道"
      sub="把本机端口或一个文件夹通过 SSH 反向隧道暴露到公网，手机用流量也能扫码打开；不用改项目配置，停止即关闭。"
    >
      <template #actions>
        <button
          v-if="mode === 'port'"
          class="ghost"
          type="button"
          :disabled="loadingPorts"
          @click="refreshPorts"
        >
          {{ loadingPorts ? '刷新中' : '刷新端口' }}
        </button>
      </template>
    </PageHead>

    <p v-if="error" class="notice danger">{{ error }}</p>
    <p v-if="notice" class="notice">{{ notice }}</p>

    <div v-if="session" class="tunnel-card">
      <div class="tunnel-head">
        <span class="badge tunnel-on">运行中</span>
        <b v-if="session.staticDir">目录 {{ session.staticName || session.staticDir }}</b>
        <b v-else>本机 {{ session.targetPort }}</b>
        <span class="tunnel-arrow">→</span>
        <span>公网（{{ PROVIDER_LABEL[session.provider] }}）</span>
        <span class="tunnel-grow" />
        <button class="ghost danger" type="button" :disabled="stopping" @click="stop">
          {{ stopping ? '停止中' : '停止隧道' }}
        </button>
      </div>

      <div class="tunnel-main">
        <div class="tunnel-qr">
          <img v-if="qrDataUrl" :src="qrDataUrl" alt="手机扫码打开公网地址" />
        </div>
        <div class="tunnel-info">
          <span class="tunnel-label">手机扫码或复制链接打开（手机流量也能访问）</span>
          <code class="tunnel-url">{{ session.url }}</code>
          <div class="tunnel-actions">
            <button class="ghost primary" type="button" @click="copy(session.url, '链接')">
              复制链接
            </button>
            <span class="meta">临时地址 · 停止后立即失效</span>
          </div>
          <p class="meta">
            {{
              session.staticDir
                ? '只读共享这一个目录；链接对公网可见，其他人拿到链接也能打开，用完记得停止。'
                : '链接对公网可见，只转发这一个本机端口；其他人拿到链接也能打开，演示完记得停止。'
            }}
          </p>
        </div>
      </div>
    </div>

    <div v-else class="tunnel-card tunnel-setup">
      <div class="seg tunnel-mode" role="group" aria-label="共享内容">
        <button type="button" :aria-pressed="mode === 'port'" @click="mode = 'port'">
          本机端口
        </button>
        <button type="button" :aria-pressed="mode === 'dir'" @click="mode = 'dir'">共享目录</button>
      </div>

      <div v-if="mode === 'port'" class="tunnel-form">
        <label class="tunnel-label" for="tunnel-target-port">要暴露的本机端口</label>
        <input
          id="tunnel-target-port"
          v-model="targetPort"
          class="tunnel-port"
          type="text"
          inputmode="numeric"
          placeholder="例如 5173"
          spellcheck="false"
          @keydown.enter="start"
        />
        <button class="ghost primary" type="button" :disabled="starting" @click="start">
          {{ starting ? '正在建立隧道…' : '开启隧道' }}
        </button>
      </div>
      <div v-else class="tunnel-dir">
        <button class="ghost" type="button" :disabled="pickingDir" @click="pickDir">
          {{ pickingDir ? '选择中…' : '选择文件夹' }}
        </button>
        <code class="tunnel-dir-path" :title="staticDir">{{ staticDir || '未选择文件夹' }}</code>
        <button
          class="ghost primary"
          type="button"
          :disabled="starting || !staticDir"
          @click="start"
        >
          {{ starting ? '正在建立隧道…' : '开启隧道' }}
        </button>
      </div>
      <p class="hint">
        用系统自带 ssh
        建隧道，无需装客户端；首次连接自动接受主机指纹。免费中继在境外，首屏会慢一些；共享目录会临时起一个只读静态服务（目录浏览、常见文件类型、Range），停止后立即关闭。
      </p>

      <div class="tunnel-providers">
        <button
          v-for="item in PROVIDER_OPTIONS"
          :key="item.id"
          class="tunnel-provider"
          :class="{ on: provider === item.id }"
          type="button"
          @click="chooseProvider(item.id)"
        >
          <b>{{ item.label }}</b>
          <span>{{ item.detail }}</span>
        </button>
      </div>

      <div v-if="provider === 'custom'" class="tunnel-custom">
        <input
          v-model="customTarget"
          class="tunnel-input"
          type="text"
          placeholder="SSH 目标：user@example.com 或 user@example.com:2222"
          spellcheck="false"
          @keydown.enter="start"
        />
        <input
          v-model="customRemotePort"
          class="tunnel-input"
          type="text"
          inputmode="numeric"
          placeholder="远端端口（默认 80）"
          spellcheck="false"
          @keydown.enter="start"
        />
        <input
          v-model="customUrl"
          class="tunnel-input"
          type="text"
          placeholder="公网地址（可选）：https://dev.example.com"
          spellcheck="false"
          @keydown.enter="start"
        />
        <p class="meta">
          服务器需允许反向转发；80 端口要管理员权限，普通账号可填高位远端端口（如 8080），公网地址写
          http://主机:8080。
        </p>
      </div>

      <div v-if="mode === 'port'" class="tunnel-cands">
        <div class="tunnel-cands-head">
          <b>正在监听的开发端口</b>
          <span class="meta">{{ candidates.length }} 个</span>
        </div>
        <p v-if="candidates.length === 0" class="meta">
          没有检测到 node / java
          等开发进程占用的端口。先启动项目，再点右上角「刷新端口」；也可以直接手动输入端口号。
        </p>
        <div v-else class="tunnel-cand-list">
          <button
            v-for="item in candidates"
            :key="item.port"
            class="tunnel-cand"
            :class="{ on: targetPort === String(item.port) }"
            type="button"
            :title="`选择端口 ${item.port}`"
            @click="targetPort = String(item.port)"
          >
            <b>{{ item.port }}</b>
            <span
              >{{ item.name }}<template v-if="item.owner"> · {{ item.owner }}</template></span
            >
          </button>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.tunnel-card {
  padding: 14px;
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
  background: var(--panel);
}

.tunnel-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  font-size: var(--fs-meta);
}

.tunnel-head b {
  color: var(--ink);
  font-variant-numeric: tabular-nums;
}

.tunnel-on {
  background: var(--ok-soft);
  color: var(--ok);
}

.tunnel-arrow {
  color: var(--faint);
}

.tunnel-grow {
  flex: 1;
}

.tunnel-main {
  display: flex;
  gap: 18px;
  align-items: center;
  margin-top: 14px;
  padding-top: 14px;
  border-top: 1px solid var(--line-1);
}

.tunnel-qr {
  flex: none;
  padding: 8px;
  border: 1px solid var(--line-1);
  border-radius: 8px;
  background: #ffffff;
}

.tunnel-qr img {
  display: block;
  width: 176px;
  height: 176px;
}

.tunnel-info {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.tunnel-label {
  color: var(--muted);
  font-size: var(--fs-meta);
}

.tunnel-url {
  padding: 8px 10px;
  border: 1px solid var(--line-1);
  border-radius: 6px;
  background: var(--bg-1);
  color: var(--ink);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: var(--fs-ctl);
  line-height: 20px;
  word-break: break-all;
  user-select: text;
}

.tunnel-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}

.tunnel-form {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.tunnel-form .tunnel-label {
  flex: none;
}

.tunnel-port {
  width: 140px;
  height: var(--ctl-h);
  padding: 0 10px;
  border: 1px solid var(--line-2);
  border-radius: var(--radius-ctl);
  background: var(--bg-2);
  color: var(--ink);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: var(--fs-ctl);
  outline: none;
}

.tunnel-port:focus {
  border-color: var(--accent);
}

.tunnel-setup .hint {
  margin: 8px 0 0;
}

.tunnel-mode {
  margin-bottom: 12px;
}

.tunnel-dir {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.tunnel-dir-path {
  flex: 1;
  min-width: 180px;
  padding: 6px 10px;
  overflow: hidden;
  border: 1px dashed var(--line-2);
  border-radius: 6px;
  background: var(--bg-1);
  color: var(--muted);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: var(--fs-meta);
  line-height: 20px;
  text-overflow: ellipsis;
  white-space: nowrap;
  user-select: text;
}

.tunnel-providers {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
  margin-top: 12px;
}

.tunnel-provider {
  display: flex;
  flex-direction: column;
  gap: 2px;
  align-items: flex-start;
  padding: 8px 10px;
  border: 1px solid var(--line-1);
  border-radius: 8px;
  background: var(--bg-1);
  color: var(--muted);
  text-align: left;
  transition:
    border-color 0.1s,
    background 0.1s,
    color 0.1s;
}

.tunnel-provider b {
  color: var(--ink);
  font-size: var(--fs-meta);
  font-weight: 600;
}

.tunnel-provider span {
  color: var(--faint);
  font-size: var(--fs-caption);
  line-height: 1.45;
}

.tunnel-provider:hover {
  border-color: var(--accent-line);
  background: var(--accent-soft);
}

.tunnel-provider.on {
  border-color: var(--accent);
  background: var(--accent-soft);
}

.tunnel-custom {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 10px;
}

.tunnel-input {
  height: var(--ctl-h);
  padding: 0 10px;
  border: 1px solid var(--line-2);
  border-radius: var(--radius-ctl);
  background: var(--bg-2);
  color: var(--ink);
  font-size: var(--fs-ctl);
  outline: none;
}

.tunnel-input:focus {
  border-color: var(--accent);
}

.tunnel-custom .meta {
  margin: 0;
}

.tunnel-cands {
  margin-top: 14px;
  padding-top: 12px;
  border-top: 1px solid var(--line-1);
}

.tunnel-cands-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  margin-bottom: 8px;
}

.tunnel-cands-head b {
  color: var(--ink);
  font-size: var(--fs-ctl);
}

.tunnel-cands-head .meta {
  color: var(--faint);
  font-size: var(--fs-caption);
}

.tunnel-cand-list {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.tunnel-cand {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 260px;
  height: 28px;
  padding: 0 10px;
  border: 1px solid var(--line-1);
  border-radius: 6px;
  background: var(--bg-1);
  color: var(--muted);
  font-size: var(--fs-meta);
  transition:
    border-color 0.1s,
    background 0.1s,
    color 0.1s;
}

.tunnel-cand b {
  color: var(--accent);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.tunnel-cand span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tunnel-cand:hover {
  border-color: var(--accent-line);
  background: var(--accent-soft);
  color: var(--ink);
}

.tunnel-cand.on {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--ink);
}
</style>
