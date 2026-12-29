<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import type {
  InstallableVersion,
  MirrorOption,
  NvmPackage,
  NvmSnapshot
} from '../../../shared/contract'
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

/** 右栏标签：默认看依赖，安装/切换/卸载 Node 或全局包时切到输出。 */
const rightTab = ref<'deps' | 'ops'>('deps')

const packages = ref<NvmPackage[]>([])
const pkgLoading = ref(false)
const pkgError = ref<string | null>(null)
const pkgFilter = ref('')
const pendingPkgRemove = ref<NvmPackage | null>(null)
/** 当前依赖列表属于哪个版本，用来在切版本时重置筛选与确认框。 */
const pkgVersion = ref<string | null>(null)
let pkgSeq = 0

/** 选中版本的安装目录，例如 D:\nvm\v24.9.0。 */
const selectedDir = computed(() => {
  const root = info.value?.root
  const version = selectedVersion.value
  if (!root || !version) return ''
  return `${root.replace(/[\\/]+$/, '')}\\v${version}`
})

const npmVersion = computed(() => packages.value.find((item) => item.name === 'npm')?.version ?? '')

const filteredPackages = computed(() => {
  const keyword = pkgFilter.value.trim().toLowerCase()
  if (!keyword) return packages.value
  return packages.value.filter(
    (item) =>
      item.name.toLowerCase().includes(keyword) || item.description.toLowerCase().includes(keyword)
  )
})

const depsLabel = computed(() =>
  pkgLoading.value || !selectedVersion.value ? '全局依赖' : `全局依赖 (${packages.value.length})`
)

function isBuiltin(name: string): boolean {
  return name === 'npm' || name === 'corepack'
}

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

function selectVersion(version: string): void {
  if (selectedVersion.value === version) return
  selectedVersion.value = version
  pendingUninstall.value = null
  void loadPackages()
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

/**
 * 读选中版本的全局依赖。请求带序号：快速切换版本时，先发出去的响应
 * 可能后回来，不能让它覆盖当前版本的结果。
 */
async function loadPackages(): Promise<void> {
  const version = selectedVersion.value
  const seq = ++pkgSeq
  if (pkgVersion.value !== version) {
    pkgVersion.value = version
    pkgFilter.value = ''
    pendingPkgRemove.value = null
  }
  if (!version) {
    packages.value = []
    pkgError.value = null
    pkgLoading.value = false
    return
  }
  pkgLoading.value = true
  pkgError.value = null
  const result = await window.toolset.nvmPackages(version)
  if (seq !== pkgSeq) return
  pkgLoading.value = false
  if (result.ok) {
    packages.value = result.data
  } else {
    packages.value = []
    pkgError.value = result.error
  }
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
    selectedVersion.value = null
  }
  loading.value = false
  await loadPackages()
}

/** 切换和安装都可能弹 UAC，按钮要一直等到 nvm.exe 退出。 */
async function runAction(
  key: string,
  label: string,
  action: () => Promise<{ ok: boolean; error?: string }>
): Promise<boolean> {
  if (busy.value) return false
  busy.value = key
  busyLabel.value = label
  rightTab.value = 'ops'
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
  return result.ok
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

/* ---------- 全局包 ---------- */

async function openPkg(pkg: NvmPackage): Promise<void> {
  pkgError.value = null
  const result = await window.toolset.fileOpen(pkg.manifest)
  if (!result.ok) pkgError.value = result.error
}

async function revealPkg(pkg: NvmPackage): Promise<void> {
  pkgError.value = null
  const result = await window.toolset.fileReveal(pkg.manifest)
  if (!result.ok) pkgError.value = result.error
}

async function confirmRemovePkg(): Promise<void> {
  const pkg = pendingPkgRemove.value
  const version = selectedVersion.value
  if (!pkg || !version) return
  pendingPkgRemove.value = null
  const ok = await runAction(`pkg:${version}:${pkg.name}`, '卸载全局包', async () => {
    const result = await window.toolset.nvmUninstallPackage(version, pkg.name)
    if (!result.ok) return { ok: false, error: result.error }
    notice.value = `已从 ${version} 卸载全局包 ${pkg.name}。`
    return { ok: true }
  })
  // 卸载成功后回到依赖列表看结果；失败时留在输出标签看错误
  if (ok) rightTab.value = 'deps'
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
              @click="selectVersion(item.version)"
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
            <span class="node-dmeta" :title="selectedDir">
              {{ selectedDir || info?.symlink || '—' }}
            </span>
          </div>

          <div class="node-tabs">
            <div class="seg" role="group" aria-label="视图">
              <button type="button" :aria-pressed="rightTab === 'deps'" @click="rightTab = 'deps'">
                {{ depsLabel }}
              </button>
              <button type="button" :aria-pressed="rightTab === 'ops'" @click="rightTab = 'ops'">
                安装与输出
              </button>
            </div>
          </div>

          <!-- 全局依赖：看选中版本 node_modules 里装了什么 -->
          <div v-if="rightTab === 'deps'" class="node-deps">
            <div class="node-deps-bar">
              <input
                v-model="pkgFilter"
                type="text"
                placeholder="按包名或描述筛选"
                :disabled="!selectedVersion"
              />
              <span class="node-deps-meta">
                {{ filteredPackages.length }} / {{ packages.length }} 个
                <template v-if="npmVersion"> · npm {{ npmVersion }}</template>
              </span>
              <button
                class="ghost"
                type="button"
                :disabled="!selectedVersion || pkgLoading || Boolean(busy)"
                @click="loadPackages"
              >
                刷新
              </button>
            </div>

            <p v-if="pkgError" class="notice danger node-pkg-error">{{ pkgError }}</p>

            <div class="node-pkg-list">
              <p v-if="!selectedVersion" class="empty">先在左边选一个版本</p>
              <p v-else-if="pkgLoading && packages.length === 0" class="empty">正在读取全局依赖…</p>
              <p v-else-if="packages.length === 0" class="empty">这个版本没有全局依赖</p>
              <p v-else-if="filteredPackages.length === 0" class="empty">
                没有匹配「{{ pkgFilter }}」的包
              </p>
              <div v-for="pkg in filteredPackages" :key="pkg.name" class="node-pkg">
                <div class="node-pkg-main">
                  <div class="node-pkg-title">
                    <b class="node-pkg-name" :title="pkg.name">{{ pkg.name }}</b>
                    <span class="node-pkg-ver">{{ pkg.version || '—' }}</span>
                    <span v-if="isBuiltin(pkg.name)" class="badge">内置</span>
                  </div>
                  <span class="node-pkg-desc" :title="pkg.description">
                    {{ pkg.description || '无描述' }}
                  </span>
                </div>
                <div class="node-pkg-acts">
                  <button
                    class="node-pkg-act"
                    type="button"
                    title="用默认程序打开 package.json"
                    @click="openPkg(pkg)"
                  >
                    打开
                  </button>
                  <button
                    class="node-pkg-act"
                    type="button"
                    title="在资源管理器中定位 package.json"
                    @click="revealPkg(pkg)"
                  >
                    定位
                  </button>
                  <button
                    v-if="!isBuiltin(pkg.name)"
                    class="node-pkg-act danger"
                    type="button"
                    :disabled="Boolean(busy)"
                    @click="pendingPkgRemove = pkg"
                  >
                    卸载
                  </button>
                </div>
              </div>
            </div>

            <!-- 卸载全局包确认 -->
            <div v-if="pendingPkgRemove" class="confirm node-pkg-confirm">
              <p>
                从 <b>v{{ selectedVersion }}</b> 卸载全局包
                <b>{{ pendingPkgRemove.name }}</b>？该包提供的全局命令会一起消失。
              </p>
              <div class="toolbar">
                <button
                  class="ghost"
                  type="button"
                  :disabled="Boolean(busy)"
                  @click="confirmRemovePkg"
                >
                  确认卸载
                </button>
                <button class="texty" type="button" @click="pendingPkgRemove = null">取消</button>
              </div>
            </div>
          </div>

          <!-- 安装与输出 -->
          <div v-else class="node-dbody">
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

      <!-- 卸载 Node 版本确认 -->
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
   Node 版本页：页头固定，主体吃满剩余高度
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

/* ---------- 状态横条 ---------- */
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

/* ---------- 镜像选择 ---------- */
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
  color: var(--ink);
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
  background: rgba(0, 0, 0, 0.04);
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

/* ---------- 主体 ---------- */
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
  background: rgba(0, 0, 0, 0.035);
}

.node-item.on {
  border-color: var(--accent-line);
  background: var(--accent-soft);
  color: var(--ink);
}

.node-item .vv {
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: var(--fs-body);
  font-weight: 650;
  font-variant-numeric: tabular-nums;
}

/* ---------- 右栏 ---------- */
.node-detail {
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
  background: var(--panel);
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

.node-tabs {
  flex: none;
  padding: 8px 12px 0;
}

.node-tabs .seg button {
  height: 22px;
}

/* ---------- 全局依赖 ---------- */
.node-deps {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px 12px;
}

.node-deps-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
}

.node-deps-bar input {
  flex: 1;
  min-width: 0;
}

.node-deps-meta {
  flex: none;
  color: var(--faint);
  font-size: var(--fs-caption);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.node-pkg-error {
  flex: none;
  margin: 0;
}

.node-pkg-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--bg-2);
}

.node-pkg {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  border-bottom: 1px solid var(--line-1);
  transition: background 0.12s;
}

.node-pkg:last-child {
  border-bottom: 0;
}

.node-pkg:hover {
  background: var(--bg-hover);
}

.node-pkg-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.node-pkg-title {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.node-pkg-name {
  overflow: hidden;
  color: var(--ink);
  font-size: var(--fs-body);
  font-weight: 650;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.node-pkg-ver {
  flex: none;
  color: var(--faint);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: var(--fs-caption);
  font-variant-numeric: tabular-nums;
}

.node-pkg-desc {
  overflow: hidden;
  color: var(--faint);
  font-size: var(--fs-caption);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.node-pkg-acts {
  display: flex;
  flex: none;
  align-items: center;
  gap: 4px;
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.12s;
}

.node-pkg:hover .node-pkg-acts,
.node-pkg:focus-within .node-pkg-acts {
  opacity: 1;
  pointer-events: auto;
}

.node-pkg-act {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 8px;
  border: 1px solid var(--ctl-line);
  border-radius: 4px;
  background: var(--bg-2);
  color: var(--ink);
  font-size: var(--fs-meta);
  line-height: 1;
  white-space: nowrap;
  transition:
    background 0.1s,
    border-color 0.1s,
    color 0.1s;
}

.node-pkg-act:hover:not(:disabled) {
  background: var(--bg-hover);
}

.node-pkg-act:active:not(:disabled) {
  background: var(--bg-active);
}

.node-pkg-act.danger {
  color: var(--danger);
}

.node-pkg-act.danger:hover:not(:disabled) {
  border-color: #e0a8a3;
  background: var(--danger-soft);
}

.node-pkg-confirm {
  flex: none;
  margin: 0;
}

/* ---------- 安装与输出 ---------- */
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
  background: rgba(0, 0, 0, 0.035);
  color: var(--muted);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: var(--fs-ctl);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.node-chip:hover:not(:disabled) {
  border-color: rgba(0, 95, 184, 0.4);
  color: var(--accent);
}

/* 输出吃掉剩余高度，自己滚 */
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
