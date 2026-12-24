<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import type { InstallableVersion, MirrorOption, NvmSnapshot } from '../../../shared/contract'
import PageHead from '../components/PageHead.vue'

const info = ref<NvmSnapshot | null>(null)
/** 页面级故障：nvm 未检测到、快照读不到。操作失败只进输出区，不放这里。 */
const error = ref<string | null>(null)
const loading = ref(true)

const available = ref<InstallableVersion[]>([])
const availableLoaded = ref(false)
const availableLoading = ref(false)
/** 列表是否来自镜像 index.json。false 时提示它可能含装不上的版本。 */
const availableFromIndex = ref(true)

const mirrors = ref<MirrorOption[]>([])
const mirrorOpen = ref(false)
const mirrorBusy = ref(false)
const customNode = ref('')
const customNpm = ref('')

const busy = ref<string | null>(null)
const busyLabel = ref('')
const log = ref<string[]>([])
const streamOutput = ref(false)
const notice = ref<string | null>(null)

const installInput = ref('')
const pendingUninstall = ref<string | null>(null)

const notInstalled = computed(() => info.value !== null && !info.value.exePath)
const logText = computed(() => log.value.join('\n'))

/** 左列选中的版本。默认落到当前版本，没装任何版本时为空。 */
const selectedVersion = ref<string | null>(null)

const selectedItem = computed(() =>
  (info.value?.installed ?? []).find((item) => item.version === selectedVersion.value)
)

/**
 * 选中项回落。
 *
 * 切换版本成功后列表会重排，选中的那个可能还在但不再是「当前」；
 * 卸载后则整个消失。两种情况都要让选中项落到一个存在的版本上，
 * 否则右栏会空着，看起来像页面坏了。
 */
function syncSelection(): void {
  const list = info.value?.installed ?? []
  if (list.length === 0) {
    selectedVersion.value = null
    return
  }
  if (selectedVersion.value && list.some((item) => item.version === selectedVersion.value)) return
  selectedVersion.value = info.value?.current ?? list[0]?.version ?? null
}

const installedSet = computed(
  () => new Set((info.value?.installed ?? []).map((item) => item.version))
)
const installable = computed(() =>
  available.value.filter((item) => !installedSet.value.has(item.version))
)

let stopOutput: (() => void) | undefined

/**
 * 只在执行安装/切换/卸载时往输出区里写。刷新快照也会跑 `nvm list`，
 * 那几行没必要占满输出区，所以没在执行动作时直接丢掉。
 */
function push(line: string): void {
  if (!streamOutput.value) return
  log.value.push(line)
  if (log.value.length > 400) log.value.splice(0, log.value.length - 400)
}

function openDownload(): void {
  void window.toolset.openNvmDownload()
}

async function load(): Promise<void> {
  loading.value = true
  const result = await window.toolset.nvmSnapshot()
  if (result.ok) {
    info.value = result.data
    error.value = null
    syncSelection()
  } else {
    info.value = null
    error.value = result.error
  }
  loading.value = false
}

/** 切换和安装都可能弹 UAC，按钮要一直等到 nvm.exe 退出。 */
async function runAction(
  key: string,
  label: string,
  action: () => Promise<{ ok: boolean; error?: string }>
): Promise<void> {
  if (busy.value) return
  busy.value = key
  busyLabel.value = label
  notice.value = label === '切换' ? '如果系统弹出确认框，请在里面允许，nvm 才能改软链接。' : null
  log.value = []
  streamOutput.value = true
  const result = await action()
  streamOutput.value = false
  if (!result.ok) {
    // 操作失败只进输出区，不再往顶部塞一份 —— 成功与失败都在同一个地方看。
    log.value.push(`✗ ${label}失败：${result.error ?? '执行失败'}`)
    notice.value = null
  }
  busy.value = null
  busyLabel.value = ''
  if (result.ok) await load()
}

async function loadAvailable(): Promise<void> {
  if (availableLoading.value) return
  availableLoading.value = true
  log.value = []
  streamOutput.value = true
  const result = await window.toolset.nvmAvailable()
  streamOutput.value = false
  if (result.ok) {
    available.value = result.data
    availableLoaded.value = true
    availableFromIndex.value = result.data.every((item) => item.fromIndex)
    if (!availableFromIndex.value) {
      log.value.push('这份列表来自 nvm 自带的 available，可能包含没有 64 位 Windows 包的版本')
    }
  } else {
    log.value.push(`✗ 取版本列表失败：${result.error}`)
  }
  availableLoading.value = false
}

/* ---------- 镜像 ---------- */

async function openMirrors(): Promise<void> {
  mirrorOpen.value = !mirrorOpen.value
  if (!mirrorOpen.value || mirrors.value.length > 0) return
  const result = await window.toolset.nvmMirrors()
  if (result.ok) mirrors.value = result.data
  else log.value.push(`✗ 读取镜像列表失败：${result.error}`)
}

async function switchMirror(option: MirrorOption): Promise<void> {
  if (mirrorBusy.value) return
  mirrorBusy.value = true
  log.value = []
  streamOutput.value = true
  const result = await window.toolset.nvmSetMirror(option.url, option.npmUrl)
  streamOutput.value = false
  mirrorBusy.value = false
  if (result.ok) {
    info.value = result.data
    mirrors.value = []
    mirrorOpen.value = false
    notice.value = `已切到${option.name}。可安装版本列表已重置，重新取一次即可。`
    available.value = []
    availableLoaded.value = false
    await load()
  } else {
    log.value.push(`✗ 切换镜像失败：${result.error}`)
  }
}

async function applyCustomMirror(): Promise<void> {
  const node = customNode.value.trim()
  const npm = customNpm.value.trim()
  if (!node || !npm) {
    log.value.push('✗ 自定义镜像需要同时填 node 和 npm 两个地址')
    return
  }
  await switchMirror({ name: '自定义镜像', url: node, npmUrl: npm, latest: null, active: false })
}

async function doSwitch(version: string): Promise<void> {
  await runAction(`use:${version}`, '切换', async () => {
    const result = await window.toolset.nvmUse(version)
    if (!result.ok) return { ok: false, error: result.error }

    // nvm use 会先试一次，失败再提权重开。父进程返回时软链接可能还在切换中，
    // 所以要轮询几次，等星号真的落到目标版本上再算完成。
    let current: string | null = null
    for (let attempt = 0; attempt < 12; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 700))
      const snapshot = await window.toolset.nvmSnapshot()
      if (snapshot.ok) {
        info.value = snapshot.data
        current = snapshot.data.current
        if (current === version) break
      }
    }

    if (current === version) {
      notice.value = `已经切到 ${version}。已经打开的终端不会变，新开的终端才是新版本。`
    } else {
      notice.value = `nvm 报告切换完成，但当前版本还是 ${current ?? '未设置'}。如果系统确认框还在，允许之后点「刷新」。`
    }
    return { ok: true }
  })
}

async function doInstall(version: string): Promise<void> {
  const value = version.trim()
  if (!value) return
  await runAction(`install:${value}`, '安装', async () => {
    const result = await window.toolset.nvmInstall(value)
    if (result.ok) {
      notice.value = `${value} 安装完成。要使用它，再点「切换」。`
      installInput.value = ''
      return { ok: true }
    }
    return { ok: false, error: result.error }
  })
}

async function confirmUninstall(): Promise<void> {
  const version = pendingUninstall.value
  if (!version) return
  pendingUninstall.value = null
  await runAction(`uninstall:${version}`, '卸载', async () => {
    const result = await window.toolset.nvmUninstall(version)
    if (result.ok) {
      notice.value = `${version} 已卸载。`
      // 卸载掉的可能正是选中项，让选中回落到还存在的版本
      if (selectedVersion.value === version) selectedVersion.value = null
      return { ok: true }
    }
    return { ok: false, error: result.error }
  })
}

onMounted(() => {
  stopOutput = window.toolset.onNvmOutput(push)
  void load()
})

onUnmounted(() => {
  stopOutput?.()
})
</script>

<template>
  <section class="page node-page">
    <PageHead
      icon="node"
      title="Node 版本"
      sub="切换后，已经打开的终端不会变，新开的终端才是新版本。"
    >
      <template #actions>
        <button class="ghost" type="button" :disabled="loading || Boolean(busy)" @click="load">
          刷新
        </button>
      </template>
    </PageHead>

    <!-- nvm 没装：整页换成引导，不留半截界面 -->
    <div v-if="notInstalled" class="guide">
      <h2>没有检测到 nvm</h2>
      <ol>
        <li>
          下载 nvm-windows
          的安装包（<code>nvm-setup.exe</code>），装的时候版本库和软链接两处路径各自选一下。
        </li>
        <li>
          装完关掉这个窗口再打开，回到这一页点「刷新」。默认位置是 <code>D:\nvm</code>，软链接是
          <code>D:\nvm4w\nodejs</code>。
        </li>
        <li>检测到之后，在右栏填 <code>lts</code> 或具体版本号安装，装好再点「切换」。</li>
      </ol>
      <p class="paths">只找 PATH 里的 nvm.exe 和默认位置，装在别处时把它的目录加进 PATH。</p>
      <div class="toolbar">
        <button class="ghost" type="button" @click="openDownload">打开下载页</button>
        <button class="texty" type="button" :disabled="loading" @click="load">重新检测</button>
      </div>
    </div>

    <template v-else>
      <!-- 状态横条：替代原来四张 facts 卡片 -->
      <div class="node-strip">
        <span class="k">当前</span>
        <b class="v cy">{{ info?.current ?? '—' }}</b>
        <span class="sep" aria-hidden="true" />
        <span class="k">已装</span>
        <b class="v">{{ info?.installed.length ?? 0 }}</b>
        <span class="sep" aria-hidden="true" />
        <span class="k">可安装</span>
        <b class="v">{{ availableLoaded ? installable.length : '—' }}</b>
        <span class="sep" aria-hidden="true" />
        <span class="k">镜像</span>
        <button class="texty node-mirror" type="button" :disabled="mirrorBusy" @click="openMirrors">
          {{ info?.mirror ?? '—' }}
        </button>
        <span class="r">{{ info?.root ?? '' }}</span>
      </div>

      <p v-if="notice" class="notice">{{ notice }}</p>
      <p v-if="error && !info" class="notice danger">{{ error }}</p>

      <!-- 镜像候选：点状态条里的镜像名展开 -->
      <div v-if="mirrorOpen" class="node-mirror-panel">
        <div class="node-mirror-head">
          <b>选择 Node 镜像</b>
          <span class="meta">
            nvm 判断「版本是否已发布」靠镜像的 latest 别名，latest 陈旧时会误报装不了
          </span>
        </div>
        <div class="node-mirror-list">
          <button
            v-for="option in mirrors"
            :key="option.url"
            class="node-mirror-row"
            type="button"
            :disabled="mirrorBusy || option.active"
            @click="switchMirror(option)"
          >
            <span class="nm">{{ option.name }}</span>
            <span v-if="option.active" class="badge">当前</span>
            <span class="lt">latest {{ option.latest ?? '取不到' }}</span>
          </button>
          <p v-if="mirrors.length === 0" class="empty">正在探测各镜像…</p>
        </div>
        <div class="node-mirror-custom">
          <input v-model="customNode" type="text" placeholder="自定义 node 镜像地址" />
          <input v-model="customNpm" type="text" placeholder="自定义 npm 镜像地址" />
          <button class="ghost" type="button" :disabled="mirrorBusy" @click="applyCustomMirror">
            应用
          </button>
          <button class="texty" type="button" @click="mirrorOpen = false">关闭</button>
        </div>
      </div>

      <!-- 主区：左版本列表 + 右操作台 -->
      <div class="node-body">
        <aside class="node-list">
          <div class="node-list-head">
            <b>已安装</b>
            <span class="n">{{ info?.installed.length ?? 0 }} 个</span>
          </div>
          <div class="node-list-scroll">
            <p v-if="!info || info.installed.length === 0" class="empty">没有已安装的版本</p>
            <button
              v-for="item in info?.installed ?? []"
              :key="item.version"
              class="node-item"
              type="button"
              :class="{ on: selectedVersion === item.version }"
              @click="selectedVersion = item.version"
            >
              <span class="vv">{{ item.version }}</span>
              <span v-if="item.current" class="badge">当前</span>
              <span v-if="busy === `use:${item.version}`" class="spinner" aria-hidden="true" />
            </button>
          </div>
        </aside>

        <section class="node-detail">
          <div class="node-dhead">
            <div class="node-dtitle">
              <b>{{ selectedVersion ?? '选一个版本' }}</b>
              <span v-if="selectedItem?.current" class="badge">当前</span>
              <span class="node-dacts">
                <button
                  v-if="selectedVersion && !selectedItem?.current"
                  class="ghost primary"
                  type="button"
                  :disabled="Boolean(busy)"
                  @click="doSwitch(selectedVersion)"
                >
                  {{ busy === `use:${selectedVersion}` ? '切换中' : '切换到此版本' }}
                </button>
                <button
                  v-if="selectedVersion && !selectedItem?.current"
                  class="texty danger"
                  type="button"
                  :disabled="Boolean(busy)"
                  @click="pendingUninstall = selectedVersion"
                >
                  卸载
                </button>
              </span>
            </div>
            <span class="node-dmeta">
              {{ info?.symlink ?? '—' }}
            </span>
          </div>

          <div class="node-dbody">
            <!-- 安装：手输版本号，或点下面的可安装版本 -->
            <div class="node-install">
              <input
                v-model="installInput"
                type="text"
                placeholder="安装新版本，例如 20.19.5 / lts / latest"
              />
              <button
                class="ghost"
                type="button"
                :disabled="Boolean(busy) || !installInput.trim()"
                @click="doInstall(installInput)"
              >
                安装
              </button>
              <button
                class="texty"
                type="button"
                :disabled="availableLoading || Boolean(busy)"
                @click="loadAvailable"
              >
                {{ availableLoading ? '取列表中' : availableLoaded ? '重新取' : '看可安装版本' }}
              </button>
            </div>

            <div v-if="availableLoaded" class="node-avail">
              <p v-if="installable.length === 0" class="empty">可安装的版本都已经装过了</p>
              <button
                v-for="item in installable"
                :key="item.version"
                class="node-chip"
                type="button"
                :disabled="Boolean(busy)"
                :title="item.date ? `发布于 ${item.date}` : ''"
                @click="doInstall(item.version)"
              >
                {{ item.version }}
              </button>
            </div>

            <!-- 输出：吃掉剩余高度，自己滚 -->
            <div class="node-out">
              <div class="node-outbar">
                <b :class="{ idle: !busy && log.length === 0 }">输出</b>
                <span class="node-outstate">
                  <template v-if="busy">{{ busyLabel }}中…</template>
                  <template v-else-if="log.length > 0">完成</template>
                  <template v-else>切换或安装后显示</template>
                </span>
                <button v-if="log.length > 0" class="texty" type="button" @click="log = []">
                  清空
                </button>
              </div>
              <pre v-if="logText" class="log node-log">{{ logText }}</pre>
              <div v-else class="split-empty">
                <p>还没有输出</p>
              </div>
            </div>
          </div>
        </section>
      </div>

      <!-- 卸载确认 -->
      <div v-if="pendingUninstall" class="confirm node-confirm">
        <p>
          卸载 <b>{{ pendingUninstall }}</b>？还有项目依赖这个版本的话，先换到别的版本。
        </p>
        <div class="toolbar">
          <button class="ghost" type="button" @click="confirmUninstall">确认卸载</button>
          <button class="texty" type="button" @click="pendingUninstall = null">取消</button>
        </div>
      </div>
    </template>
  </section>
</template>

<style scoped>
/* ============================================================
   ��ҳ��ҳͷ�̶������������Ե�ʣ��߶�
   ============================================================ */
.node-page {
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
}

:global(.content:has(> .node-page)) {
  overflow: hidden;
}

/* ---------- ״̬���� ---------- */
.node-strip {
  display: flex;
  align-items: center;
  flex: none;
  margin-bottom: 12px;
  padding: 8px 14px;
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
  background: var(--panel);
}

.node-strip .k {
  color: var(--faint);
  font-size: var(--fs-caption);
  font-weight: 700;
  letter-spacing: 0.1em;
  text-transform: uppercase;
}

.node-strip .v {
  margin-left: 7px;
  color: var(--ink);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: var(--fs-body);
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

.node-strip .v.cy {
  color: var(--accent);
  font-size: var(--fs-hero);
}

.node-strip .sep {
  width: 1px;
  height: 15px;
  margin: 0 15px;
  background: var(--line);
}

.node-strip .r {
  margin-left: auto;
  color: var(--dim);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: var(--fs-caption);
}

.node-mirror {
  margin-left: 4px;
  color: var(--muted);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: var(--fs-body);
}

/* ---------- �����ѡ ---------- */
.node-mirror-panel {
  flex: none;
  margin-bottom: 10px;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
  background: var(--panel);
}

.node-mirror-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  margin-bottom: 8px;
}

.node-mirror-head b {
  color: #dbe2ee;
  font-size: var(--fs-meta);
  font-weight: 700;
}

.node-mirror-head .meta {
  color: var(--dim);
  font-size: var(--fs-caption);
}

.node-mirror-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: 160px;
  overflow-y: auto;
}

.node-mirror-row {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  padding: 7px 9px;
  border-radius: 7px;
  color: var(--muted);
  font-size: var(--fs-body);
  text-align: left;
}

.node-mirror-row:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.05);
}

.node-mirror-row .nm {
  flex: 1;
  min-width: 0;
}

.node-mirror-row .lt {
  flex: none;
  color: var(--dim);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: var(--fs-caption);
}

.node-mirror-custom {
  display: flex;
  gap: 6px;
  margin-top: 8px;
}

.node-mirror-custom input {
  flex: 1;
  min-width: 0;
}

/* ---------- ���� ---------- */
.node-body {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: 210px 1fr;
  gap: 12px;
}

.node-list {
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
  background: var(--panel);
}

.node-list-head {
  display: flex;
  align-items: center;
  flex: none;
  padding: 8px 10px;
  border-bottom: 1px solid var(--line);
}

.node-list-head b {
  color: var(--faint);
  font-size: var(--fs-caption);
  font-weight: 700;
  letter-spacing: 0.1em;
  text-transform: uppercase;
}

.node-list-head .n {
  margin-left: auto;
  color: var(--dim);
  font-size: var(--fs-caption);
}

.node-list-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 6px;
}

.node-item {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  padding: 8px 9px;
  margin-bottom: 2px;
  border: 1px solid transparent;
  border-radius: 8px;
  color: var(--muted);
  text-align: left;
  transition:
    background 0.15s,
    border-color 0.15s;
}

.node-item:hover {
  background: rgba(255, 255, 255, 0.04);
}

.node-item.on {
  border-color: rgba(34, 211, 238, 0.34);
  background: linear-gradient(100deg, rgba(34, 211, 238, 0.13), rgba(255, 255, 255, 0.02));
  color: var(--ink);
}

.node-item .vv {
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: var(--fs-body);
  font-weight: 650;
  font-variant-numeric: tabular-nums;
}

/* ---------- ���� ---------- */
.node-detail {
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
  border: 1px solid rgba(34, 211, 238, 0.22);
  border-radius: var(--radius-card);
  background: linear-gradient(165deg, rgba(34, 211, 238, 0.07), rgba(255, 255, 255, 0.015) 42%);
}

.node-dhead {
  flex: none;
  padding: 9px 12px;
  border-bottom: 1px solid var(--line);
}

.node-dtitle {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.node-dtitle > b {
  color: var(--ink);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: var(--fs-title);
  font-weight: 750;
}

.node-dacts {
  margin-left: auto;
  display: flex;
  gap: 5px;
  flex: none;
}

.node-dmeta {
  display: block;
  overflow: hidden;
  margin-top: 3px;
  color: var(--faint);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: var(--fs-caption);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.node-dbody {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 9px;
  padding: 10px 12px 12px;
}

.node-install {
  display: flex;
  gap: 6px;
  flex: none;
}

.node-install input {
  flex: 1;
  min-width: 0;
}

.node-avail {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  flex: none;
}

.node-chip {
  height: 24px;
  padding: 0 9px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: rgba(255, 255, 255, 0.04);
  color: var(--muted);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: var(--fs-ctl);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.node-chip:hover:not(:disabled) {
  border-color: rgba(34, 211, 238, 0.4);
  color: var(--accent);
}

/* ��������Ե�ʣ��߶ȣ��Լ��� */
.node-out {
  flex: 1;
  min-height: 90px;
  display: flex;
  flex-direction: column;
}

.node-outbar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
  margin-bottom: 6px;
}

.node-outbar b {
  color: var(--accent);
  font-size: var(--fs-meta);
  font-weight: 700;
}

.node-outbar b.idle {
  color: var(--faint);
}

.node-outstate {
  color: var(--dim);
  font-size: var(--fs-caption);
}

.node-outbar .texty {
  margin-left: auto;
}

.node-log,
.node-out > .split-empty {
  flex: 1;
  min-height: 0;
  max-height: none;
  margin: 0;
}

.node-confirm {
  flex: none;
  margin-top: 10px;
}
</style>
