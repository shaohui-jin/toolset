<script setup lang="ts">
import { computed, inject, onMounted, ref, watch } from 'vue'
import type { NetDiagnosis, NetTlsCert } from '../../../shared/contract'
import { buildCurlCommand, formatDiagnosisSummary } from '../../../shared/net-report'
import PageHead from '../components/PageHead.vue'
import { ToolPayloadKey, type ToolPayload } from '../tools/nav'

/**
 * 网络诊断。
 *
 * 证书页看「本机装了哪些证书」，这页看「到目标的路上通不通、证书是谁发的」：
 * DNS 解析 → TCP 握手耗时 → TLS 证书与到期时间。全部只探测不改配置。
 *
 * 首页剪贴板识别 / 体检页可以带 target 参数跳进来，直接开始诊断。
 */

const RECENT_KEY = 'toolset.net.targets'
const RECENT_MAX = 6

const payload = inject(ToolPayloadKey, null)

const target = ref('')
const loading = ref(false)
const error = ref<string | null>(null)
const result = ref<NetDiagnosis | null>(null)
const notice = ref<string | null>(null)
const recent = ref<string[]>([])

function loadRecent(): void {
  try {
    const raw = localStorage.getItem(RECENT_KEY)
    const parsed = raw ? (JSON.parse(raw) as unknown) : null
    recent.value = Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string').slice(0, RECENT_MAX)
      : []
  } catch {
    recent.value = []
  }
}

function remember(value: string): void {
  const next = [value, ...recent.value.filter((item) => item !== value)].slice(0, RECENT_MAX)
  recent.value = next
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(next))
  } catch {
    /* 存不了不影响本次使用 */
  }
}

async function diagnose(preset?: string): Promise<void> {
  const input = (preset ?? target.value).trim()
  if (!input) {
    error.value = '请输入域名或 host:port'
    return
  }
  if (loading.value) return
  target.value = input
  loading.value = true
  error.value = null
  notice.value = null
  result.value = null
  const response = await window.toolset.netDiag(input)
  loading.value = false
  if (!response.ok) {
    error.value = response.error
    return
  }
  result.value = response.data
  remember(input)
}

async function copyText(text: string, label: string): Promise<void> {
  error.value = null
  notice.value = null
  const copied = await window.toolset.copyText(text)
  if (!copied.ok) {
    error.value = copied.error
    return
  }
  notice.value = `已复制${label}`
}

function dateText(iso: string): string {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '—'
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function certState(cert: NetTlsCert): string {
  if (cert.status === 'expired') return '已过期'
  if (cert.status === 'soon') return `${cert.daysLeft} 天后到期`
  return `剩余 ${cert.daysLeft} 天`
}

const tlsSummary = computed(() => {
  const current = result.value
  if (!current) return '—'
  if (current.tls?.cert) return certState(current.tls.cert)
  if (current.tlsError) return '握手失败'
  if (!current.tcp.ok) return '未检测'
  return '—'
})

const tlsLevel = computed(() => {
  const cert = result.value?.tls?.cert
  if (!cert) return result.value?.tlsError ? 'danger' : ''
  return cert.status === 'ok' ? 'ok' : cert.status === 'soon' ? 'warn' : 'danger'
})

const httpSummary = computed(() => {
  const http = result.value?.http
  if (!http) return '未探测'
  if (http.status !== null) return `${http.status}${http.statusText ? ' ' + http.statusText : ''}`
  return http.error ? '失败' : '—'
})

const httpLevel = computed(() => {
  const http = result.value?.http
  if (!http || http.status === null) return http?.error ? 'danger' : ''
  if (http.ok) return 'ok'
  return http.status >= 500 ? 'danger' : 'warn'
})

function applyPayload(value: ToolPayload): void {
  const next = typeof value.target === 'string' ? value.target.trim() : ''
  if (!next) return
  target.value = next
  void diagnose(next)
}

onMounted(() => {
  loadRecent()
  const value = payload?.value
  if (value) applyPayload(value)
})

watch(
  () => payload?.value,
  (value) => {
    if (value) applyPayload(value)
  }
)
</script>

<template>
  <section class="page net-page">
    <PageHead
      icon="network"
      title="网络诊断"
      sub="域名解析、端口连通耗时、远端 HTTPS 证书链。只发起探测，不改任何配置。"
    />

    <div class="toolbar net-bar">
      <input
        v-model="target"
        class="net-input"
        type="text"
        placeholder="域名或 host:port，例如 example.com、localhost:3000、https://example.com"
        spellcheck="false"
        @keydown.enter="diagnose()"
      />
      <button class="ghost primary" type="button" :disabled="loading" @click="diagnose()">
        {{ loading ? '诊断中' : '开始诊断' }}
      </button>
    </div>

    <div v-if="recent.length" class="net-recent">
      <span class="meta">最近</span>
      <button
        v-for="item in recent"
        :key="item"
        class="net-chip"
        type="button"
        :disabled="loading"
        @click="diagnose(item)"
      >
        {{ item }}
      </button>
    </div>

    <p v-if="error" class="notice danger">{{ error }}</p>
    <p v-if="notice" class="notice">{{ notice }}</p>

    <p v-if="loading" class="empty loading-line net-loading">
      <span class="spinner" aria-hidden="true" />
      正在诊断 {{ target }}…
    </p>

    <template v-else-if="result">
      <div class="facts">
        <div class="fact">
          目标<b class="wrap">{{ result.host }}:{{ result.port }}</b>
        </div>
        <div class="fact">
          DNS<b>{{ result.addresses.length ? `${result.addresses.length} 个地址` : '失败' }}</b>
        </div>
        <div class="fact">
          TCP<b :class="result.tcp.ok ? 'ok' : 'danger'">{{
            result.tcp.ok ? `${result.tcp.ms} ms` : '不可达'
          }}</b>
        </div>
        <div class="fact">
          TLS<b :class="tlsLevel">{{ tlsSummary }}</b>
        </div>
        <div class="fact">
          HTTP<b :class="httpLevel">{{ httpSummary }}</b>
        </div>
      </div>

      <div class="toolbar net-actions">
        <button
          class="ghost"
          type="button"
          @click="copyText(formatDiagnosisSummary(result), '诊断摘要')"
        >
          复制诊断摘要
        </button>
        <button
          class="ghost"
          type="button"
          title="复制一条可在终端复现本次探测的 curl 命令"
          @click="copyText(buildCurlCommand(result), ' curl 命令')"
        >
          复制 curl 命令
        </button>
      </div>

      <div class="net-grid">
        <!-- 本机上下文：hosts 与系统代理 -->
        <section v-if="result.localContext" class="net-card net-card-wide">
          <div class="net-card-head">
            <b>本机上下文</b>
            <span class="meta">本次诊断是直连，浏览器默认走系统代理</span>
          </div>
          <div class="net-ctx">
            <div class="net-ctx-row">
              <span class="badge muted">hosts</span>
              <template v-if="result.localContext.hostsHits.length">
                <code
                  v-for="(line, index) in result.localContext.hostsHits"
                  :key="index"
                  class="net-code"
                >
                  {{ line }}
                </code>
              </template>
              <span v-else class="meta">未命中 hosts，按系统 DNS 解析</span>
            </div>
            <div class="net-ctx-row">
              <span class="badge muted">系统代理</span>
              <template v-if="result.localContext.systemProxy.enable">
                <code class="net-code">
                  {{ result.localContext.systemProxy.server || '（地址为空）' }}
                </code>
                <span class="meta">
                  {{
                    result.localContext.bypassed
                      ? '目标在忽略列表，浏览器也直连'
                      : '浏览器走它，本次诊断直连'
                  }}
                </span>
              </template>
              <span v-else class="meta">未启用</span>
            </div>
          </div>
        </section>

        <!-- DNS -->
        <section class="net-card">
          <div class="net-card-head">
            <b>DNS 解析</b>
            <span class="meta">系统解析，包含 hosts 文件</span>
          </div>
          <p v-if="result.dnsError" class="notice danger">{{ result.dnsError }}</p>
          <template v-else>
            <p v-if="result.addresses.length === 0" class="empty">没有解析到地址</p>
            <div v-else class="net-rows">
              <div
                v-for="entry in result.addresses"
                :key="`${entry.family}-${entry.address}`"
                class="net-row"
              >
                <span class="badge muted">{{ entry.family }}</span>
                <code class="net-code">{{ entry.address }}</code>
              </div>
            </div>
            <div v-if="result.cname.length" class="net-row">
              <span class="badge muted">CNAME</span>
              <code class="net-code">{{ result.cname.join(' → ') }}</code>
            </div>
          </template>
        </section>

        <!-- TCP -->
        <section class="net-card">
          <div class="net-card-head">
            <b>TCP 连通</b>
            <span class="meta">端口 {{ result.port }}</span>
          </div>
          <p v-if="result.tcp.ok" class="net-verdict ok">
            端口可达，三次握手耗时 <b>{{ result.tcp.ms }} ms</b>
          </p>
          <p v-else class="net-verdict bad">{{ result.tcp.error ?? '无法连接' }}</p>
        </section>

        <!-- HTTP 探测：仅在目标看起来是 HTTP 服务时出现 -->
        <section v-if="result.http" class="net-card net-card-wide">
          <div class="net-card-head">
            <b>HTTP 探测</b>
            <span class="meta net-http-final" :title="result.http.finalUrl">{{
              result.http.finalUrl
            }}</span>
          </div>
          <div v-if="result.http.status !== null" class="net-http-line">
            <span class="net-http-status" :class="httpLevel">
              {{ result.http.status }} {{ result.http.statusText }}
            </span>
            <span class="meta">{{ result.http.ms }} ms</span>
            <span v-if="result.http.redirects.length" class="meta">
              经过 {{ result.http.redirects.length }} 次重定向
            </span>
          </div>
          <p v-if="result.http.error" class="net-verdict bad">
            HTTP 探测未完成：{{ result.http.error }}
          </p>
          <div v-if="result.http.redirects.length" class="net-http-redirects">
            <div
              v-for="(hop, index) in result.http.redirects"
              :key="index"
              class="net-http-redirect"
            >
              <span class="badge muted">{{ hop.status }}</span>
              <span class="net-http-url">{{ hop.url }}</span>
              <span class="meta">→</span>
              <span class="net-http-url">{{ hop.location }}</span>
            </div>
          </div>
          <div v-if="result.http.headers.length" class="net-http-headers">
            <template v-for="header in result.http.headers" :key="header.name">
              <span class="net-http-hname">{{ header.name }}</span>
              <span class="net-http-hvalue">{{ header.value }}</span>
            </template>
          </div>
        </section>

        <!-- TLS -->
        <section class="net-card net-card-wide">
          <div class="net-card-head">
            <b>TLS 证书</b>
            <span v-if="result.tls" class="meta">
              {{ result.tls.protocol ?? '—' }} · {{ result.tls.cipher ?? '—' }}
            </span>
          </div>

          <template v-if="result.tls && result.tls.cert">
            <div class="net-cert" :class="result.tls.cert.status">
              <div class="net-cert-head">
                <span class="net-cert-state">{{ certState(result.tls.cert) }}</span>
                <b class="net-cert-subject">{{ result.tls.cert.subject }}</b>
              </div>
              <dl class="net-dl">
                <dt>颁发者</dt>
                <dd>{{ result.tls.cert.issuer }}</dd>
                <dt>有效期</dt>
                <dd>
                  {{ dateText(result.tls.cert.validFrom) }} →
                  {{ dateText(result.tls.cert.validTo) }}
                </dd>
                <template v-if="result.tls.cert.san.length">
                  <dt>域名（SAN）</dt>
                  <dd>
                    {{ result.tls.cert.san.slice(0, 12).join('、')
                    }}{{
                      result.tls.cert.san.length > 12 ? ` 等 ${result.tls.cert.san.length} 个` : ''
                    }}
                  </dd>
                </template>
                <template v-if="result.tls.cert.serial">
                  <dt>序列号</dt>
                  <dd class="net-mono">{{ result.tls.cert.serial }}</dd>
                </template>
              </dl>
            </div>

            <div v-if="result.tls.chain.length" class="net-chain">
              <div class="meta">证书链（{{ result.tls.chain.length }} 张）</div>
              <div
                v-for="(cert, index) in result.tls.chain"
                :key="`${index}-${cert.serial}`"
                class="net-chain-item"
              >
                <span class="net-chain-dot" :class="cert.status" aria-hidden="true" />
                <span class="net-chain-subject">{{ cert.subject }}</span>
                <span class="meta">
                  签发：{{ cert.issuer }} · 至 {{ dateText(cert.validTo) }}
                </span>
              </div>
            </div>
          </template>
          <p v-else-if="result.tlsError" class="notice danger">
            TLS 握手失败：{{ result.tlsError }}
          </p>
          <p v-else-if="!result.tcp.ok" class="empty">端口不通，未做 TLS 握手</p>
          <p v-else class="empty">该端口没有返回证书（可能不是 HTTPS 端口）</p>
        </section>
      </div>
    </template>

    <div v-else class="net-guide">
      <p>输入域名或 <code>host:port</code> 开始诊断。</p>
      <p class="meta">
        会依次做四件事：按系统 DNS（含 hosts）解析地址；对目标端口发起 TCP 连接并计时；能连上时做
        TLS 握手，读出远端证书的颁发者、有效期与剩余天数；目标是 http(s) 地址或常用端口时再发一次
        HTTP 请求，看状态码、重定向链与响应头。
      </p>
    </div>
  </section>
</template>

<style scoped>
.net-bar {
  gap: 8px;
}

.net-input {
  flex: 1;
  min-width: 0;
}

.net-recent {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  margin: 2px 0 4px;
}

.net-chip {
  max-width: 220px;
  height: 22px;
  padding: 0 8px;
  overflow: hidden;
  border: 1px solid var(--line-1);
  border-radius: 11px;
  background: var(--bg-2);
  color: var(--muted);
  font-size: var(--fs-meta);
  line-height: 20px;
  text-overflow: ellipsis;
  white-space: nowrap;
  transition:
    background 0.1s,
    color 0.1s;
}

.net-chip:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--ink);
}

.net-loading {
  justify-content: center;
  margin-top: 20px;
}

.fact b.ok {
  color: var(--ok);
}

.fact b.warn {
  color: var(--warn);
}

.fact b.danger {
  color: var(--danger);
}

.net-actions {
  margin: 2px 0 0;
}

.net-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
  margin-top: 4px;
}

.net-card {
  min-width: 0;
  padding: 10px 12px;
  border: 1px solid var(--line-1);
  border-radius: 8px;
  background: var(--bg-2);
}

.net-card-wide {
  grid-column: 1 / -1;
}

.net-card-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  margin-bottom: 6px;
}

.net-card-head b {
  color: var(--ink);
  font-size: var(--fs-ctl);
  font-weight: 600;
}

.net-rows {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.net-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.net-code {
  overflow: hidden;
  color: var(--ink);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: var(--fs-ctl);
  text-overflow: ellipsis;
  white-space: nowrap;
  user-select: text;
}

.net-verdict {
  margin: 0;
  color: var(--muted);
  font-size: var(--fs-body);
  line-height: 20px;
}

.net-verdict.ok b {
  color: var(--ok);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.net-verdict.bad {
  color: var(--danger);
}

.net-cert {
  padding: 8px 10px;
  border: 1px solid var(--line-1);
  border-left-width: 2px;
  border-radius: 6px;
  background: var(--bg-1);
}

.net-cert.ok {
  border-left-color: var(--ok);
}

.net-cert.soon {
  border-left-color: var(--warn);
}

.net-cert.expired {
  border-left-color: var(--danger);
}

.net-cert-head {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 6px;
}

.net-cert-state {
  flex: none;
  padding: 1px 6px;
  border-radius: 4px;
  font-size: var(--fs-meta);
  white-space: nowrap;
}

.net-cert.ok .net-cert-state {
  background: var(--ok-soft);
  color: var(--ok);
}

.net-cert.soon .net-cert-state {
  background: var(--warn-soft);
  color: var(--warn);
}

.net-cert.expired .net-cert-state {
  background: var(--danger-soft);
  color: var(--danger);
}

.net-cert-subject {
  color: var(--ink);
  font-size: var(--fs-body);
  font-weight: 600;
  word-break: break-all;
}

.net-dl {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 3px 10px;
  margin: 0;
  font-size: var(--fs-meta);
  line-height: 18px;
}

.net-dl dt {
  color: var(--faint);
  white-space: nowrap;
}

.net-dl dd {
  margin: 0;
  color: var(--muted);
  word-break: break-all;
  user-select: text;
}

.net-mono {
  font-family: 'Cascadia Mono', Consolas, monospace;
}

.net-chain {
  margin-top: 8px;
}

.net-chain-item {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 2px 6px;
  padding: 4px 0;
  border-top: 1px dashed var(--line-1);
  font-size: var(--fs-meta);
}

.net-chain-dot {
  flex: none;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--ok);
}

.net-chain-dot.soon {
  background: var(--warn);
}

.net-chain-dot.expired {
  background: var(--danger);
}

.net-chain-subject {
  color: var(--ink);
  word-break: break-all;
}

.net-chain-item .meta {
  display: inline;
  margin-top: 0;
  word-break: break-all;
}

.net-http-final {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.net-http-line {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 6px;
}

.net-http-status {
  display: inline-flex;
  align-items: center;
  height: 20px;
  padding: 0 7px;
  border-radius: 4px;
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: var(--fs-meta);
  font-weight: 600;
  white-space: nowrap;
}

.net-http-status.ok {
  background: var(--ok-soft);
  color: var(--ok);
}

.net-http-status.warn {
  background: var(--warn-soft);
  color: var(--warn);
}

.net-http-status.danger {
  background: var(--danger-soft);
  color: var(--danger);
}

.net-http-redirects {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 6px 0;
}

.net-http-redirect {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 4px 6px;
  font-size: var(--fs-meta);
  line-height: 17px;
}

.net-http-url {
  color: var(--muted);
  font-family: 'Cascadia Mono', Consolas, monospace;
  word-break: break-all;
  user-select: text;
}

.net-http-headers {
  display: grid;
  grid-template-columns: minmax(96px, max-content) minmax(0, 1fr);
  gap: 3px 10px;
  max-height: 168px;
  margin-top: 6px;
  padding-top: 6px;
  overflow-y: auto;
  border-top: 1px dashed var(--line-1);
  font-size: var(--fs-meta);
  line-height: 17px;
}

.net-http-hname {
  color: var(--faint);
  font-family: 'Cascadia Mono', Consolas, monospace;
}

.net-http-hvalue {
  color: var(--muted);
  word-break: break-all;
  user-select: text;
}

.net-guide {
  margin-top: 8px;
  padding: 12px;
  border: 1px dashed var(--line-2);
  border-radius: 8px;
  color: var(--muted);
  font-size: var(--fs-body);
}

.net-guide p {
  margin: 0 0 4px;
}

.net-guide code {
  padding: 1px 4px;
  border-radius: 3px;
  background: var(--bg-hover);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: var(--fs-meta);
}
</style>
