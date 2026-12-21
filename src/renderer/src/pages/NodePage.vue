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
  <section class="page">
    <PageHead
      icon="node"
      title="Node 版本"
      sub="切换后，已经打开的终端不会变，新开的终端才是新版本。"
    />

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
        <li>检测到之后，在「安装」里填 <code>lts</code> 或具体版本号，装好再点「切换」。</li>
      </ol>
      <p class="paths">只找 PATH 里的 nvm.exe 和默认位置，装在别处时把它的目录加进 PATH。</p>
      <div class="toolbar">
        <button class="ghost" type="button" @click="openDownload">打开下载页</button>
        <button class="texty" type="button" :disabled="loading" @click="load">重新检测</button>
      </div>
    </div>

    <template v-else>
      <div class="facts">
        <div class="fact">
          当前版本<b>{{ info?.current ?? '—' }}</b>
        </div>
        <div class="fact">
          nvm<b>{{ info?.exePath ?? '—' }}</b>
        </div>
        <div class="fact">
          版本库<b>{{ info?.root ?? '—' }}</b>
        </div>
        <div class="fact">
          软链接<b>{{ info?.symlink ?? '—' }}</b>
        </div>
        <button class="fact fact-button" type="button" :disabled="mirrorBusy" @click="openMirrors">
          镜像（点击切换）<b>{{ info?.mirror ?? '—' }}</b>
        </button>
      </div>

      <!-- 镜像候选：每项显示它 latest 指向的版本，陈旧的一眼能看出来 -->
      <div v-if="mirrorOpen" class="confirm">
        <p><b>选择 Node 镜像</b></p>
        <p class="meta">
          nvm 判断「版本是否已发布」靠的是镜像的 latest 别名。latest 陈旧时会误报「not yet
          released」，装不了新版本。
        </p>
        <div class="target-list">
          <button
            v-for="option in mirrors"
            :key="option.url"
            class="mirror-row"
            type="button"
            :disabled="mirrorBusy || option.active"
            @click="switchMirror(option)"
          >
            <span class="target-name">{{ option.name }}</span>
            <span v-if="option.active" class="badge">当前</span>
            <span class="target-ports"> latest {{ option.latest ?? '取不到' }} </span>
          </button>
          <p v-if="mirrors.length === 0" class="empty">正在探测各镜像…</p>
        </div>
        <div class="toolbar">
          <input v-model="customNode" type="text" placeholder="自定义 node 镜像地址" />
          <input v-model="customNpm" type="text" placeholder="自定义 npm 镜像地址" />
          <button class="ghost" type="button" :disabled="mirrorBusy" @click="applyCustomMirror">
            应用
          </button>
          <button class="texty" type="button" @click="mirrorOpen = false">关闭</button>
        </div>
      </div>

      <div class="toolbar">
        <button class="ghost" type="button" :disabled="loading || Boolean(busy)" @click="load">
          刷新
        </button>
        <button
          class="ghost"
          type="button"
          :disabled="availableLoading || Boolean(busy)"
          @click="loadAvailable"
        >
          {{
            availableLoading
              ? '正在取版本列表'
              : availableLoaded
                ? '重新取可安装版本'
                : '查看可安装版本'
          }}
        </button>
      </div>

      <p v-if="notice" class="notice">{{ notice }}</p>
      <!-- 页面级故障（快照都读不到）才在这里显示；操作成败统一看下面的输出区 -->
      <p v-if="error && !info" class="notice danger">{{ error }}</p>

      <h2 class="sect">已安装</h2>
      <p v-if="!info || info.installed.length === 0" class="empty">没有已安装的版本</p>
      <div v-for="item in info?.installed ?? []" :key="item.version" class="row">
        <span class="port">{{ item.version }}</span>
        <span v-if="item.current" class="badge">当前</span>
        <span class="grow"></span>
        <template v-if="!item.current">
          <button
            class="texty"
            type="button"
            :disabled="Boolean(busy)"
            @click="doSwitch(item.version)"
          >
            {{ busy === `use:${item.version}` ? '切换中' : '切换' }}
          </button>
          <button
            class="texty danger"
            type="button"
            :disabled="Boolean(busy)"
            @click="pendingUninstall = item.version"
          >
            {{ busy === `uninstall:${item.version}` ? '卸载中' : '卸载' }}
          </button>
        </template>
      </div>

      <h2 class="sect">安装</h2>
      <div class="toolbar">
        <input v-model="installInput" type="text" placeholder="版本号，例如 20.19.5、lts、latest" />
        <button
          class="ghost"
          type="button"
          :disabled="Boolean(busy) || !installInput.trim()"
          @click="doInstall(installInput)"
        >
          安装
        </button>
      </div>
      <p v-if="availableLoaded && installable.length === 0" class="empty">
        可安装的版本都已经装过了
      </p>
      <div v-if="availableLoaded" class="versions">
        <button
          v-for="item in installable"
          :key="item.version"
          class="texty"
          type="button"
          :disabled="Boolean(busy)"
          :title="item.date ? `发布于 ${item.date}` : ''"
          @click="doInstall(item.version)"
        >
          {{ item.version }}
        </button>
      </div>

      <template v-if="busy || log.length > 0">
        <h2 class="sect">
          输出<span v-if="busy" class="meta">{{ busyLabel }}中…</span>
        </h2>
        <pre class="log">{{ logText }}</pre>
      </template>

      <div v-if="pendingUninstall" class="confirm">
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
