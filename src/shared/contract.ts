import type { ShortcutBindings } from './shortcuts'

export type Result<T> = { ok: true; data: T } | { ok: false; error: string }

export interface PortProcess {
  pid: number
  name: string
  exePath: string
  addresses: string[]
  ports: number[]
  /** 本机同名进程总数。chrome 这类软件一个端口背后往往有几十个同名进程。 */
  sameNameCount: number
  /** 父进程 PID。取不到（父进程已退出或权限不够）时为 null。 */
  parentPid: number | null
  /**
   * 启动命令行。已做脱敏：`--token=xxx` 这类参数的值会换成 `***`。
   * 取不到时是空串 —— 权限受限环境下 CIM 可能读不到，不当作错误。
   */
  commandLine: string
  /** 命令行里出现的项目目录（在清单内）。没有命中时为 null。 */
  ownerProject: string | null
}

/**
 * 进程树节点。
 *
 * 树在主进程里由扁平的进程表建出来，不在 PowerShell 里做：
 * 树的逻辑（孤儿、环、端口合并）要能单测，而 PowerShell 脚本测不了。
 */
export interface ProcessTreeNode {
  pid: number
  parentPid: number | null
  name: string
  exePath: string
  commandLine: string
  ports: number[]
  ownerProject: string | null
  /** 是否为监听端口的进程。叶子节点里非监听的只作为链路展示，不占行。 */
  listening: boolean
  children: ProcessTreeNode[]
}

/** 结束范围：只结束这个 PID，或结束所有同名进程。`query` 用于按输入框解析出的目标批量结束。 */
export type KillMode = 'single' | 'all-by-name' | 'query'

/** 结束结果里记录的生效范围。`tree` 是「连整棵子树」那条路，只由 killTree 使用。 */
export type KillOutcomeMode = KillMode | 'tree'

/**
 * 页面能请求的结束范围。
 *
 * 比 KillMode 多一个 tree：它不走 KILL_SCRIPT（那条按 PID 或按名字），
 * 而是在主进程重新取一次进程树、按后代顺序逐个结束。
 * 放进 KillMode 会让 assertKillMode 的白名单失去意义，所以单独一个类型。
 */
export type KillRequestMode = 'single' | 'all-by-name' | 'tree'

export interface KillOutcome {
  name: string
  mode: KillOutcomeMode
  killed: number
  /**
   * 轮到自己之前就已经退出的进程数。按名批量结束时很常见：
   * 主进程被结束后，子进程会跟着一起退出，这时 Stop-Process 会报「找不到进程」，
   * 但那不是失败。单独计数，不混进 failed，也别显示成「没结束」。
   */
  vanished: number
  /** 结束失败的 PID 与系统原文，常见原因是权限不够。 */
  failed: { pid: number; error: string }[]
}

export type KillTargetKind = 'pid' | 'name' | 'port'

export interface KillTargetProcess {
  pid: number
  name: string
  exePath: string
  ports: number[]
  /** 该进程是否在监听端口。按名字结束时，没监听的进程也会被列出来。 */
  listening: boolean
  /** 子树模式下列出会一起被结束的后代进程数（不含自己）。 */
  descendants: number
}

export interface KillTarget {
  /** 解析失败时为 null，此时看 note。 */
  kind: KillTargetKind | null
  /** 给人看的解析结论，例如「按进程名 chrome.exe」。 */
  label: string
  processes: KillTargetProcess[]
  /** 命中了保护名单的原因，此时不允许执行。 */
  blocked: string | null
  /** 没找到目标或查询无效时的说明。 */
  note: string | null
}

/* ---------- npm 源 ---------- */

export interface RegistrySource {
  id: string
  name: string
  url: string
}

export interface RegistrySpeed {
  id: string
  name: string
  url: string
  /** 元数据请求耗时（毫秒），两轮取中位数。超时为 null。 */
  metaMs: number | null
  /** tarball 下载速度 MB/s，两轮取中位数。超时为 null。 */
  mbps: number | null
  /** 失败原因。测通时为 null。 */
  error: string | null
}

export interface RegistryState {
  /** 当前 ~/.npmrc 里的 registry，没有配置时为 null。 */
  current: string | null
  /** ~/.npmrc 的实际路径。 */
  userconfig: string
  sources: RegistrySource[]
  speeds: RegistrySpeed[]
  hasBackup: boolean
}

/* ---------- 磁盘扫描与迁移 ---------- */

export type DiskNodeState =
  /** 可以正常勾选、迁移、删除 */
  | 'normal'
  /** 系统目录或目录根本身，禁止操作 */
  | 'protected'
  /** 已经是 junction，展开会跟随，不重复统计体积 */
  | 'link'
  /** 和当前扫描根同卷，迁移到同卷没有意义 */
  | 'sameVolume'

export interface DiskNode {
  path: string
  name: string
  /** 目录还是文件。文件不参与 junction 迁移。 */
  kind: 'dir' | 'file'
  /**
   * 字节数。文件就是文件大小，目录是递归总和。
   * null 表示后台还在统计 —— 目录体积要递归整棵子树，大目录（比如 C:\Windows）
   * 要几十秒，不能让它挡住列表渲染，所以先出名字、体积后填。
   */
  size: number | null
  /** 文件数。null 同 size，表示还没统计。 */
  files: number | null
  /** 该层内是否还有子项可展开。 */
  expandable: boolean
  state: DiskNodeState
  /** 状态说明或警告，直接给人看。 */
  note: string | null
  /** 体积是否来自缓存（没真正扫盘）。界面据此提示「缓存」并省掉转圈。 */
  fromCache: boolean
}

/** 单个节点的体积统计结果，逐项推给界面填坑。 */
export interface DiskNodeSize {
  /** 属于哪次列表请求，用来丢弃切盘后的过期事件。 */
  root: string
  path: string
  size: number
  files: number
  /** true 表示命中缓存，没真正扫盘。界面可以据此区分「秒出」与「刚算完」。 */
  cached: boolean
}

export interface DiskListing {
  /** 当前列的是哪个目录（盘符根或子目录）。 */
  root: string
  /** 这一层所在卷的盘符，用来判断同卷迁移。 */
  volume: string
  nodes: DiskNode[]
  /** 磁盘总量与剩余，方便界面显示。 */
  totalBytes: number
  freeBytes: number
}

export interface DiskVolumeInfo {
  letter: string
  label: string
  totalBytes: number
  freeBytes: number
}

/* ---------- 推荐清理 ---------- */

/** 风险等级：safe 删了自动重建；careful 需要多看一眼。 */
export type SuggestionRisk = 'safe' | 'careful'

export type SuggestionCategory =
  '包管理' | '构建缓存' | 'IDE' | '浏览器' | '临时' | '旧版本' | '回收站'

export interface Suggestion {
  id: string
  /** 给人看的名字，例如「npm 缓存」。 */
  name: string
  /** 实际要删的路径。一条规则可能命中多个目录时合并成一个，这里给主路径。 */
  path: string
  category: SuggestionCategory
  risk: SuggestionRisk
  size: number
  files: number
  /** false 表示只提示、不由这里删（例如 Docker 的 vhdx）。 */
  deletable: boolean
  /** 删除后会发生什么，直接说清。 */
  impact: string
  /** 命中这条规则的原因，例如「版本 2025.1 低于已安装的 2025.2」。 */
  reason: string
  /** 该规则覆盖到的全部路径（合并多条时用）。删除时按这个列表逐个删。 */
  paths: string[]
}

export interface SuggestionScan {
  scanning: boolean
  done: number
  total: number
  items: Suggestion[]
  /** 本次扫描完成的时刻。 */
  scannedAt: number | null
}

/** 正占用某个文件的进程。用 Windows Restart Manager 查出，比「试删看能不能删掉」有用。 */
export interface FileHolder {
  pid: number
  name: string
  /**
   * 该进程的启动链路，从最上层祖先到它自己，例如 `pnpm → node → esbuild`。
   * 取不到时为空数组。
   *
   * 只给 PID 是不够的：用户看到「node（PID 4212）占着这个文件」，
   * 结束它之后 pnpm 会立刻再拉一个起来。看到整条链路才知道该结束哪个。
   */
  chain: string[]
  /** 子树里的进程数（含自己）。1 表示没有子进程。 */
  subtree: number
}

/**
 * 迁移策略：
 *   - config   有官方配置项，改配置即可（npm 缓存、pnpm 仓库、Electron 缓存）
 *   - junction 没有配置项，搬走 + 原位建 junction，程序按原路径仍能访问
 *   - move     文件直接移走，不留链接（文件不需要按原路径被引用）
 */
export type MigrateStrategy = 'config' | 'junction' | 'move'

export interface MigratePlan {
  source: string
  dest: string
  /** 目标根目录，执行时必须原样回传。不要从 dest 反推：盘符根会被解析成相对路径。 */
  destRoot: string
  strategy: MigrateStrategy
  /** 改配置时提示写到哪里、写什么；junction 时为 null。 */
  configHint: { file: string; key: string; value: string } | null
  /** 阻塞性问题，非空时不允许执行。 */
  blockers: string[]
  /** 提醒，不阻塞。 */
  warnings: string[]
  /** 预计搬运字节数。 */
  bytes: number
}

export interface MigrateResult {
  source: string
  dest: string
  strategy: MigrateStrategy
  movedBytes: number
  /** junction 是否建立成功。config / move 策略为 null。 */
  linked: boolean | null
  durationMs: number
  /**
   * config 策略改动前的配置值。还原时要写回去，
   * 否则配置会继续指向已被删掉的目标目录。
   */
  previousConfig: string | null
  /** config 策略改动的是哪个键、在哪个文件，还原时按它写回。 */
  configHint: { file: string; key: string; value: string } | null
  /** 迁移成功但暂存目录没能删掉时的路径，提醒用户手动清理。 */
  leftover: string | null
}

export interface MigrateLogEntry extends MigrateResult {
  at: number
  /** 是否已还原。 */
  restored: boolean
}

export interface DiskDeleteResult {
  path: string
  freed: number
  /** 删除失败的条目数与第一条原因。文件被占用很常见。 */
  failedCount: number
  firstError: string | null
  /** 删除失败时占用该路径的进程。界面用来提示「先关掉哪个程序」。 */
  holders?: FileHolder[]
}

/* ---------- 图片压缩 ---------- */

export type ImageFormat = 'webp' | 'jpeg' | 'png'

export interface PickedImage {
  path: string
  name: string
  size: number
  /** 原图的 base64（不含 data: 前缀），渲染进程直接喂给 Image / createImageBitmap。 */
  base64: string
  mime: string
}

export interface ImageSaveInput {
  /** 目标文件的完整路径，由主进程在 pick 时给过，这里只回传同一个值。 */
  sourcePath: string
  format: ImageFormat
  /** base64 编码后的图片字节。 */
  base64: string
}

export interface ImageSaveResult {
  path: string
  size: number
}

/* ---------- 屏幕录制 ---------- */

export interface RecordSourceInfo {
  id: string
  name: string
  kind: 'screen' | 'window'
  /** 主进程截的缩略图 data URL；拿不到时为 null。 */
  thumbnail: string | null
}

export interface RecordSaveInput {
  /** base64 编码的 webm 字节。 */
  base64: string
  /** 建议文件名（不含目录）；不传按当前时间生成「录屏-YYYYMMDD-HHmmss.webm」。 */
  name?: string
}

export interface RecordSaveResult {
  saved: boolean
  path: string | null
  /** 写入字节数；取消时为 0。 */
  size: number
}

/* ---------- 桌面整理与悬浮收纳盒 ---------- */

export type DesktopCategory =
  'folder' | 'shortcut' | 'image' | 'document' | 'archive' | 'installer' | 'media' | 'other'

export interface DesktopSkipped {
  name: string
  reason: string
}

export interface DesktopMove {
  from: string
  to: string
  category: DesktopCategory
}

export interface DesktopPlan {
  moves: DesktopMove[]
  skipped: DesktopSkipped[]
}

/** 执行阶段失败的文件（与计划阶段跳过的 reason 区分开）。 */
export interface DesktopFailed {
  name: string
  error: string
}

export interface DesktopApplyResult {
  moved: number
  failed: DesktopFailed[]
}

export interface DesktopUndoResult {
  restored: number
  skipped: DesktopSkipped[]
}

/** 可编辑分类规则的类别（folder / shortcut 固定，other 为兜底）。 */
export type DesktopRuleCategory = 'image' | 'document' | 'archive' | 'installer' | 'media'

/** 各类别的扩展名列表（不含点、小写）。 */
export type DesktopRules = Record<DesktopRuleCategory, string[]>

export interface DesktopOrganizeConfig {
  /** 整理根目录绝对路径；null 表示默认 <桌面>\整理。收纳盒拖入的文件夹/普通文件也放在此目录下按分区名建子目录 */
  targetDir: string | null
  rules: DesktopRules
}

/** 桌面整理设置保存结果：切换整理目录时附带收纳条目的迁移统计。 */
export interface DesktopConfigSaveResult {
  config: DesktopOrganizeConfig
  /** 本次成功迁到新整理目录（分区子目录）的收纳条目数 */
  relocated: number
  /** 未能迁移的收纳条目（仍保留在原位置，记录不变） */
  relocateFailed: { name: string; error: string }[]
}

export interface DesktopRunInfo {
  at: string
  count: number
}

/** 桌面整理工具页总览（不含列表，页面只看数量与整理记录）。 */
export interface DesktopOverview {
  dir: string
  /** 整理根目录（一键整理按类型建子目录、收纳盒按分区名建子目录都在这）：默认 <桌面>\整理，或自定义目录 */
  organizeRoot: string
  total: number
  movable: number
  /** 整理记录，新→旧排列，最多 10 条 */
  runs: DesktopRunInfo[]
}

/** 收纳盒条目记录：加入时快照，打开/重命名/移出都只针对记录本身，与桌面原文件无关。 */
export interface DesktopBoxItem {
  id: string
  /** 添加时的来源路径（.lnk / 文件 / 文件夹）；仅作记录与提示，不作为打开依据。 */
  path: string
  /** 盒内显示名；重命名只改记录。 */
  name: string
  /** 实际打开位置：快捷方式解析后的目标 / .url 地址 / 普通路径自身。 */
  target: string
  /** 打开参数（.lnk 解析得到）；无则省略。 */
  targetArgs?: string
  /** 目标类型；仅网址快捷方式标记为 url。 */
  targetKind?: 'url'
  /** 记录的目标当前是否可用；不可用标灰但可重命名/移出。 */
  exists: boolean
  icon: string | null
}

export interface DesktopBoxOpenResult {
  /** 实际打开的位置。 */
  target: string
  targetArgs?: string
}

export interface DesktopBoxPartitionState {
  id: string
  title: string
  items: DesktopBoxItem[]
}

/** 桌面悬浮收纳盒状态（推给小窗与工具页共用）。 */
export interface DesktopBoxState {
  title: string
  visible: boolean
  collapsed: boolean
  pinned: boolean
  theme: 'light' | 'dark'
  partitions: DesktopBoxPartitionState[]
}

export interface DesktopBoxMoveInput {
  id: string
  toPartitionId: string
  /** 摘除自身后的插入位置（越界按 0..len 收窄） */
  index: number
}

/* ---------- hosts ---------- */

/**
 * hosts 托管块的当前状态。
 *
 * 没有「方案」这一层：hosts 和代理一样，只有一份当前状态 ——
 * 托管块里现在是什么就是什么，改完直接写回，不需要先起名字再应用。
 */
export interface HostsState {
  /** hosts 文件路径。 */
  file: string
  /** 读得到才能写。读不到时界面不允许编辑（否则会覆盖用户原有内容）。 */
  readable: boolean
  /** 当前托管块里的行（不含标记行）。 */
  managed: string[]
  /** 托管块之外用户自己的内容，只读展示。 */
  others: string[]
  /**
   * 托管块前面有几行块外内容。
   *
   * 界面要把托管块插回原位才能画出整份文件；只给 others（块前 + 块后拼接）
   * 是拼不回去的。-1 表示文件里还没有托管块。
   */
  managedAt: number
  /** 备份文件是否存在。 */
  hasBackup: boolean
}

/**
 * 旧「hosts 方案」。
 *
 * 界面已经不用了（hosts 改成和代理一样的单项编辑），保留类型只为兼容
 * 用户机器上存着的 hosts-profiles.json —— 那个文件不再被读取。
 */
export interface HostsProfile {
  id: string
  name: string
  /** 每行形如 `127.0.0.1 api.example.com`，一个 IP 可跟多个域名。 */
  entries: string[]
}

export interface HostsApplyResult {
  /** 提权进程是否成功启动并正常结束。 */
  applied: boolean
  /** 应用后重新读到的托管行。 */
  managed: string[]
}

export interface NvmInstalled {
  version: string
  current: boolean
}

export interface NvmSnapshot {
  exePath: string | null
  root: string | null
  symlink: string | null
  mirror: string | null
  npmMirror: string | null
  current: string | null
  installed: NvmInstalled[]
}

/** 某个 Node 版本下 node_modules 里的全局包。 */
export interface NvmPackage {
  name: string
  version: string
  description: string
  /** 包目录绝对路径 */
  dir: string
  /** package.json 绝对路径 */
  manifest: string
}

/** 可切换的 node 镜像。latest 是该镜像 `latest/SHASUMS256.txt` 报告的版本。 */
export interface MirrorOption {
  name: string
  url: string
  npmUrl: string
  /** 该镜像当前 latest 指向的版本。取不到为 null。 */
  latest: string | null
  /** 是当前正在用的镜像。 */
  active: boolean
}

/** 可安装版本：来自镜像的真实 index.json，且确认有 win-x64 包。 */
export interface InstallableVersion {
  version: string
  date: string
  lts: string | boolean
  /** 这份列表是否来自镜像的 index.json（false 表示回退到 nvm 自带列表）。 */
  fromIndex: boolean
}

/**
 * 更新的阶段。界面按它决定按钮文案：
 * idle 可检查、checking 转圈、available 可下载、downloading 带百分比、
 * downloaded 可重启安装、up-to-date 已最新、unsupported 开发模式、error 可重试。
 */
export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'up-to-date'
  | 'unsupported'
  | 'error'

export interface UpdateState {
  phase: UpdatePhase
  /** 当前运行版本 */
  version: string
  /** 远端最新版本，未查到为 null */
  latest: string | null
  /** 下载进度 0-100，只在 downloading / downloaded 时有值 */
  percent: number | null
  /** 出错原因或提示语 */
  message: string | null
}

/* ---------- 项目 ---------- */

/** 从 lockfile / packageManager 字段判定出来的包管理器，决定用哪条命令跑脚本。 */
export type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun'

/**
 * 一个项目的概况。
 *
 * 全部由主进程读文件得出，不执行项目里的任何脚本：
 * 打开页面不应该有副作用，跑脚本必须是用户明确点的动作。
 */
export interface ProjectInfo {
  /** 项目目录绝对路径，同时用作标识。 */
  path: string
  /** package.json 里的 name，缺失时取目录名。 */
  name: string
  /** 相对扫描根的层级，用于界面上排「浅的先出」。 */
  depth: number
  packageManager: PackageManager
  /** engines.node 原文，没有则为 null。 */
  nodeRange: string | null
  /** .nvmrc / .node-version 里的版本，没有则为 null。 */
  nodePin: string | null
  /** 当前分支，不是 git 仓库或 git 不可用时为 null。 */
  branch: string | null
  /** 工作区未提交的文件数，取不到时为 null。 */
  dirtyCount: number | null
  /** package.json 里声明的脚本名，按文件里的顺序。 */
  scripts: string[]
  /** node_modules 是否已安装。只判断存在，不算体积。 */
  hasDependencies: boolean
  /** 这个项目自身的问题（读不动 package.json 等），不影响其他项目。 */
  problem: string | null
}

/**
 * 项目清单的当前状态。
 *
 * 存的是「用户加进来哪些项目」，不是「扫过哪些目录」——
 * 后者会让每次打开页面都去探用户机器上未必存在的路径。
 */
export interface ProjectScan {
  /** 已加入清单的项目目录（绝对路径，去重）。 */
  projects: string[]
  items: ProjectInfo[]
  /** 这次添加时扫过多少目录；单纯刷新时为 0。 */
  visitedDirs: number
  /** 添加时是否因为到了深度上限而提前停止。 */
  truncated: boolean
  scannedAt: number | null
}

export interface ProjectRunResult {
  /** 退出码。被用户停下时为 null。 */
  code: number | null
  /** 是否被用户结束。 */
  stopped: boolean
  /** 完整输出，用于出错时回看原文。 */
  output: string
}

/** 运行中的项目脚本监听的一个端口。 */
export interface ProjectServicePort {
  port: number
  pid: number
  process: string
}

/** 一个正在跑的脚本及其（进程树内的）监听端口。 */
export interface RunningProjectService {
  path: string
  script: string
  rootPid: number | null
  /** 进程树里属于这个项目的进程数。 */
  processCount: number
  ports: ProjectServicePort[]
}

/* ---------- 仓库就绪检查 ---------- */

/**
 * 单条检查结果。
 *
 * level 只有三档：ok 没问题、warn 能用但要注意、fail 现在跑不起来。
 * fix 只给一句可执行的建议，不自动做 —— 改 .env、装依赖、切版本都该由人决定。
 */
export interface RepoCheckItem {
  id: string
  level: 'ok' | 'warn' | 'fail'
  title: string
  detail: string
  fix: string | null
}

export interface RepoCheck {
  path: string
  items: RepoCheckItem[]
  checkedAt: number
}

/* ---------- 代理 ---------- */

/**
 * 旧「方案」里要写到哪几个地方。
 *
 * 界面现在按单项改（见 ProxyEditInput），这个类型只服务旧的 ProxyProfile ——
 * 用户机器上可能还存着旧方案，读出来应用时按它逐项走。
 */
export interface ProxyTargets {
  system: boolean
  git: boolean
  npm: boolean
}

/**
 * 代理方案。
 *
 * 四项配置打成一个包：系统代理、git 代理、npm 代理、npm 源。
 * 前三项是手动填的地址，第四项 registry 是从已有源里挑的 ——
 * 对用户来说它们是同一类东西，只是填法不同，所以放在同一个方案里。
 */
export interface ProxyProfile {
  id: string
  name: string
  /** 形如 `http://127.0.0.1:7890`。空串表示直连（清掉代理）。 */
  http: string
  https: string
  /** 不走代理的地址列表，逗号分隔，原样写给各处。 */
  noProxy: string
  /**
   * npm 源地址。空串表示这一项不参与，保持现状。
   *
   * 和 http/https 并列而不是独立模块：它写的是同一个 ~/.npmrc，
   * 只是值来自固定候选列表而不是手输。
   */
  registry: string
  targets: ProxyTargets
}

/** 某一处的当前实际值。用于界面展示与差异计算。 */
export interface ProxyActual {
  system: string
  git: string
  npm: string
  /** 当前 npm 源。四项里唯一的「选择型」配置。 */
  registry: string
  /**
   * hosts 托管块的当前内容，多行用 \n 连接。
   *
   * 和上面四项并列而不是单独一页：它同样是「改一处用户环境里的配置」，
   * 同样有备份可还原。区别只有「写盘要提权」和「值是整块文本」。
   */
  hosts: string
}

/**
 * 系统代理的完整原始状态。
 *
 * 只记 `system` 那个 URL 是不够的：Windows 上很常见「ProxyEnable=0 但
 * ProxyServer 里还留着上次的地址」。这种状态下用户看到的是直连，
 * 但地址是有意保留的 —— 还原时把它清掉，等于替用户做了决定。
 */
export interface SystemProxyRaw {
  enable: boolean
  server: string
  override: string
}

/** 代理页的五个可改项。各处独立，一次只改一项。 */
export type ProxyTarget = 'system' | 'git' | 'npm' | 'registry' | 'hosts'

/** 一处将要发生的改动。from 为空串表示原来是空的。 */
export interface ProxyChange {
  /** registry 是第四项：npm 源，写的是 ~/.npmrc 的 registry 行。 */
  target: ProxyTarget
  from: string
  to: string
  /** 写到哪，例如「HKCU\...\Internet Settings」「~/.gitconfig」「~/.npmrc」。 */
  where: string
}

export interface ProxyPlan {
  changes: ProxyChange[]
  /** 阻塞性问题，非空时不允许执行。 */
  blockers: string[]
  /** 提醒，不阻塞。 */
  warnings: string[]
}

export interface ProxyState {
  actual: ProxyActual
  /**
   * 代理配置直接编辑，不再有「方案」这一层。
   *
   * 原来有 profiles + appliedProfileId 两个字段，用户要先建方案、再应用，
   * 多了一步命名和管理。但代理本身只有一份当前状态 —— 改完就是改完，
   * 不需要先给它起名字。所以界面改成「双击就地改，应用即保存」。
   *
   * 这两个字段保留是为了兼容已有配置文件（用户机器上可能还存着旧方案），
   * 新界面不再读写它们。
   */
  profiles: ProxyProfile[]
  appliedProfileId: string | null
  /** 备份是否存在（存在才能还原）。 */
  hasBackup: boolean
  /** 只读展示的环境变量，只给人看，不参与写入。 */
  env: { key: string; value: string }[]
  /**
   * npm 源的候选列表。
   *
   * 第四项配置（npm 源）和前三项唯一的区别就是「值从已有选项里挑」，
   * 所以候选要跟 state 一起给，页面不用再单独请求一次。
   */
  sources: RegistrySource[]
  /** 上次测速结果。没测过时为空数组。 */
  speeds: RegistrySpeed[]
  /**
   * hosts 托管块的当前状态。
   *
   * 和上面四项一起给：页面是一张表，打开时一次拿全，不用为了一行再请求一次。
   */
  hosts: HostsState
}

/**
 * 直接改一项配置的入参。
 *
 * 一次只改一项，而不是「一份含几项的配置」：
 * 系统代理、git 代理、npm 代理、npm 源、hosts 各自独立 ——
 * 改哪一行就只写哪一行，改系统代理不该把 git 的地址一起换掉。
 *
 * 所以没有 targets（写哪几处）这一层：target 本身就是那一处。
 */
export interface ProxyEditInput {
  target: ProxyTarget
  /**
   * 这一项要写成的值。空串表示清空（直连 / 删掉那一行 / 清空托管块），
   * 不需要先打空格。
   *
   * hosts 是多行文本，行之间用 \n 分隔。
   */
  value: string
  /** 不走代理的地址列表，逗号分隔。只有 system / npm 用得上，不传表示不动。 */
  noProxy?: string
}

export interface ProxyApplyResult {
  /** 逐处的执行结果。某处失败不影响其他处继续尝试。 */
  applied: { target: ProxyTarget; ok: boolean; error: string | null }[]
  actual: ProxyActual
}

/* ---------- 数据库 ---------- */

/**
 * 支持哪些库。
 *
 * SQL 系（postgres / mysql / mariadb / mssql / sqlite）共用一套表格 UI；
 * mongodb 是文档库，查询语言与结果形状都不同，单独一套。
 */
export type DbKind = 'postgres' | 'mysql' | 'mariadb' | 'mssql' | 'sqlite' | 'mongodb'

/**
 * 一个已保存的数据库连接。
 *
 * 密码永远不出主进程：这里只有 `hasPassword`，页面拿不到明文。
 * 编辑时 password 传空串表示「沿用已保存的那个」。
 */
export interface DbInstance {
  id: string
  name: string
  kind: DbKind
  /** 主机。sqlite 为空串（走文件）。 */
  host: string
  port: number
  /** 默认数据库名。sqlite 存文件路径。 */
  database: string
  username: string
  hasPassword: boolean
  /** 是否用 SSL 连接。sqlite 忽略。 */
  ssl: boolean
}

export interface DbInstanceInput {
  /** 空串表示新建。 */
  id: string
  name: string
  kind: DbKind
  host: string
  port: number
  database: string
  username: string
  /** 空串表示沿用原密码。 */
  password: string
  ssl: boolean
}

/** 一张表或视图。 */
export interface DbTable {
  /** 表名。可能带 schema 前缀（如 public.users）。 */
  name: string
  /** 显示用的短名。 */
  label: string
  kind: 'table' | 'view'
  /** 归属的 schema / 库。sqlite 为 main。 */
  schema: string
}

export interface DbColumn {
  name: string
  /** 原始类型，例如 varchar(64)。 */
  rawType: string
  /** 归一后的类型，用于界面配色与对齐。 */
  type: string
  nullable: boolean
  /** 是否主键。 */
  primary: boolean
  defaultValue: string | null
}

/**
 * 一列的筛选条件。
 *
 * 只支持这几种操作符，够覆盖日常查数据：
 *   contains  LIKE %值%
 *   eq        = 值
 *   gt / lt   > / <
 *   notnull   非空
 *   null      为空
 *
 * 不提供自由输入操作符 —— 那等于让界面拼任意 SQL 片段，
 * 又回到「解析用户输入」的老问题。
 */
export type DbFilterOp = 'contains' | 'eq' | 'gt' | 'lt' | 'notnull' | 'null'

export interface DbFilter {
  column: string
  op: DbFilterOp
  /** 值。notnull / null 时忽略。 */
  value: string
}

/**
 * 一组筛选条件。
 *
 * 为什么要分组：
 *   `AND` 和 `OR` 混用时 SQL 有优先级（`AND` 高于 `OR`），扁平列表里
 *   加一个 OR 开关会让结果和用户以为的不一样 —— `A AND B OR C` 实际是
 *   `(A AND B) OR C`，多数人读成 `A AND (B OR C)`。
 *
 * 所以结构上就限制成两层，语义无歧义：
 *   - **组内**条件一律 AND
 *   - **组间**一律 OR
 *   生成 `(A AND B) OR (C AND D)`
 *
 * 这覆盖了绝大多数真实需求（「这批 或者 那批」），也不需要用户理解优先级。
 */
export interface DbFilterGroup {
  /** 组唯一键，界面渲染用（重排/删除时不能靠下标）。 */
  id: string
  /** 组内的条件，彼此 AND。 */
  filters: DbFilter[]
}

/** 文档库（MongoDB）的一条记录。 */
export interface DbDocument {
  /** 原始 JSON 文本，界面自己格式化展示。 */
  json: string
}

/** 一次查询的结果。 */
export interface DbQueryResult {
  columns: { name: string; type: string }[]
  rows: unknown[][]
  rowCount: number
  durationMs: number
  /** 实际执行的 SQL / 查询，界面要显示它。 */
  sql: string
  /**
   * 这条语句绑定的参数。
   *
   * `sql` 里是占位符（`?` / `$1` / `@p1`），值在这里。
   * 界面为了让人看懂「真正在跑什么」，会用 inlineParams 把值填回去显示 ——
   * 但执行始终走参数化，不拼字符串。
   */
  params?: unknown[]
  /**
   * 文档库的结果。SQL 系为 undefined。
   *
   * MongoDB 的文档字段不固定、可嵌套，塞进表格会丢结构 ——
   * 所以单独给一份原始 JSON，界面用可折叠的树展示。
   */
  documents?: string[]
}

/** 连接成功后能看到的库与表。 */
export interface DbCatalog {
  /** 有哪些库（sqlite 只有一个）。 */
  databases: string[]
  /** 当前选中的库。 */
  current: string
  tables: DbTable[]
  /**
   * 这个连接是文档库。
   *
   * 界面据此切到另一套 UI：集合列表 + JSON 查询 + 文档树，
   * 而不是表格。不靠 DbKind 判断是为了让页面只关心「是不是文档库」。
   */
  document?: boolean
}

export interface DbTestResult {
  /** 连上了没有。 */
  ok: boolean
  /** 服务端版本，连上时给。 */
  version: string
  /** 表数量，用来确认权限够不够。 */
  tableCount: number
}

/* ---------- 剪贴板 ---------- */

/**
 * 一条剪贴板历史。
 *
 * 图片不存 base64：一条 4MB 的截图会把整个历史文件撑爆。
 * 存的是磁盘上的文件名（thumb），界面按需去取。
 */
export interface ClipItem {
  id: string
  kind: 'text' | 'image'
  /** 文本内容；图片时是尺寸说明（如 1920x1080）。 */
  text: string
  /** 图片的哈希文件名，文本为空串。 */
  thumb: string
  at: number
  /** 置顶项不会被上限裁剪掉。 */
  pinned: boolean
}

/* ---------- 压缩包 ---------- */

export interface ArchiveEntry {
  /** 包内完整路径，用 / 分隔。 */
  path: string
  name: string
  dir: boolean
  /** 解压后大小。tar 拿不到时为 null。 */
  size: number | null
}

export interface ArchiveListing {
  path: string
  name: string
  /** 压缩包本身的字节数。 */
  size: number
  format: 'tar' | '7z'
  entries: ArchiveEntry[]
}

/* ---------- 文件索引 ---------- */

export interface FileHit {
  path: string
  name: string
  size: number
  mtime: number
}

/** 一组内容完全相同的文件（按 SHA-256 判定）。 */
export interface DuplicateGroup {
  /** 内容哈希，界面不直接展示，用作分组键。 */
  hash: string
  /** 单个文件的大小。 */
  size: number
  files: DuplicateFile[]
  /** 只留一份的话能省下的字节数：size × (files - 1)。 */
  wastedBytes: number
}

export interface DuplicateFile {
  path: string
  name: string
  size: number
  mtime: number
}

/** 重复文件扫描结果。只按索引里的文件算，不新扫盘。 */
export interface DuplicateScanResult {
  groups: DuplicateGroup[]
  /** 同体积、值得算哈希的候选文件数。 */
  candidates: number
  /** 实际算了哈希的文件数。 */
  hashed: number
  /** 达到文件数或总字节上限，还有候选没算。 */
  truncated: boolean
  elapsedMs: number
}

/* ---------- 代码内容搜索 ---------- */

/** 按文件内容搜索的选项；不建常驻索引，按需扫描指定目录。 */
export interface ContentSearchOptions {
  /** 要搜索的根目录。 */
  root: string
  keyword: string
  /** keyword 按正则解释。 */
  regex?: boolean
  caseSensitive?: boolean
  /** 只搜这些扩展名，不含点。空数组表示不限。 */
  extensions?: string[]
  limit?: number
}

/** 一条内容命中：文件 + 行号 + 所在行摘要。 */
export interface ContentHit {
  path: string
  name: string
  /** 1 起始的行号。 */
  line: number
  /** 命中行去掉首尾空白后的摘要，过长时围绕命中位置截断。 */
  text: string
  size: number
  mtime: number
}

export interface ContentSearchResult {
  hits: ContentHit[]
  /** 达到命中条数或扫描文件数上限。 */
  truncated: boolean
  /** 用户中途取消。 */
  cancelled: boolean
  scannedFiles: number
  elapsedMs: number
}

/** 把一段文本通过保存对话框写到文件（数据库导出、环境快照共用）。 */
export interface SaveTextInput {
  /** 保存对话框默认文件名，含扩展名。 */
  name: string
  content: string
  filterName?: string
  extensions?: string[]
}

export interface SaveTextResult {
  saved: boolean
  path: string | null
}

/** 把表格写成 .xlsx（第一行作表头）；数据由渲染进程整理好，主进程负责生成与保存。 */
export interface SaveXlsxInput {
  /** 保存对话框默认文件名，含扩展名。 */
  name: string
  rows: (string | number | null)[][]
  sheetName?: string
}

export interface SaveXlsxResult extends SaveTextResult {
  /** 超出 Excel 行上限被丢弃的行数。 */
  droppedRows: number
  /** 超出列上限被丢弃的单元格数。 */
  droppedCols: number
  /** 超过 32767 字符被截断的单元格数。 */
  truncatedCells: number
}

export interface IndexStatus {
  /** 索引里的文件数。 */
  entries: number
  /** 建立时间。null 表示还没建过。 */
  builtAt: number | null
  scanning: boolean
  /** 正在按文件变化做增量刷新。 */
  refreshing: boolean
  /** 是否在监听文件变化；false 时索引只在手动重建时更新。 */
  watching: boolean
  /** 已扫到的条数，扫描过程中增长。 */
  scannedCount: number
  /** 正在扫哪个根目录。 */
  currentRoot: string
  error: string | null
}

/** 环境体检里单项的结论等级。 */
export type HealthLevel = 'ok' | 'warn' | 'error' | 'unknown'

/** 环境体检里的一项检查。 */
export interface HealthItem {
  id: string
  title: string
  level: HealthLevel
  /** 一句话结论，例如「当前 Node 24.9.0」。 */
  summary: string
  /** 补充说明，可多行；没有时为空串。 */
  detail: string
  /** 对应工具注册表的 id，界面据此跳转处理；没有为 null。 */
  toolId: string | null
  /** 跳转时带给目标页面的参数，例如证书存储与筛选；没有为 null。 */
  toolParams: Record<string, string> | null
  /** 可直接复制执行的修复命令；没有为 null。 */
  command: string | null
}

export interface HealthReport {
  checkedAt: number
  items: HealthItem[]
  counts: Record<HealthLevel, number>
}

/* ---------- 环境体检快照：落盘 + 前后对比 ---------- */

export interface HealthSnapshotCounts {
  ok: number
  warn: number
  error: number
  unknown: number
}

export interface HealthSnapshotSummary {
  id: string
  at: number
  counts: HealthSnapshotCounts | null
  nodeCurrent: string | null
  gitVersion: string | null
  registry: string | null
  packages: number
  pathEntries: number | null
}

export type HealthDiffDirection = 'better' | 'worse' | 'neutral'

export interface HealthDiffEntry {
  kind: 'added' | 'removed' | 'changed'
  /** 所属板块：系统 / 运行时 / 代理与 npm 源 / PATH / 全局 npm 包 / 体检项。 */
  section: string
  label: string
  before: string
  after: string
  direction: HealthDiffDirection
}

export interface HealthSnapshotDiff {
  baseline: HealthSnapshotSummary
  /** 对比对象是另一份已保存快照时给出；与当前实时状态对比时为 null。 */
  current: HealthSnapshotSummary | null
  currentAt: number
  entries: HealthDiffEntry[]
  summary: { better: number; worse: number; neutral: number }
}

/* ---------- 网络诊断 ---------- */

export interface NetAddress {
  address: string
  family: 'IPv4' | 'IPv6'
}

/** 远端 TLS 证书信息。字段都是给人看的形式。 */
export interface NetTlsCert {
  subject: string
  issuer: string
  validFrom: string
  validTo: string
  daysLeft: number
  status: 'ok' | 'soon' | 'expired'
  serial: string
  san: string[]
}

export interface NetTlsInfo {
  protocol: string | null
  cipher: string | null
  cert: NetTlsCert | null
  /** 证书链，不含叶子证书。 */
  chain: NetTlsCert[]
}

export interface NetHttpHeader {
  name: string
  value: string
}

/** 一次重定向：从哪个 URL 得到什么状态码，被指向哪里。 */
export interface NetHttpRedirect {
  url: string
  status: number
  location: string
}

/** HTTP 探测结果：状态码、重定向链、耗时与关键响应头。 */
export interface NetHttpInfo {
  /** 第一次请求的 URL。 */
  url: string
  /** 跟随重定向后的最终 URL。 */
  finalUrl: string
  status: number | null
  statusText: string
  /** 2xx / 3xx 视为正常。 */
  ok: boolean
  ms: number
  redirects: NetHttpRedirect[]
  /** 响应头，已过滤掉 set-cookie 并截断到前 24 条。 */
  headers: NetHttpHeader[]
  error: string | null
}

/**
 * 诊断时顺带读到的本机上下文，用来解释「浏览器能开、这里不通」。
 *
 * 本应用发出的探测是直连，不走系统代理；浏览器默认走系统代理。
 * 两边不一致时，差的就是这里列出来的东西。全部只读，不写任何配置。
 */
export interface NetLocalContext {
  /** hosts 文件里命中该主机的行（已去掉注释），没有命中为空数组。 */
  hostsHits: string[]
  /** 系统代理原始状态。 */
  systemProxy: { enable: boolean; server: string; override: string }
  /** 目标是否落在系统代理的忽略列表里（命中时浏览器也直连）。 */
  bypassed: boolean
}

/** 到某个 host:port 的诊断结果。某一项失败不影响其他项。 */
export interface NetDiagnosis {
  host: string
  port: number
  /** 系统解析结果（含 hosts 文件）。 */
  addresses: NetAddress[]
  dnsError: string | null
  /** CNAME 记录，查不到时为空数组。 */
  cname: string[]
  tcp: { ok: boolean; ms: number | null; error: string | null }
  tls: NetTlsInfo | null
  tlsError: string | null
  /** HTTP 探测；目标看起来不像 HTTP 服务、或 TCP 不通时为 null。 */
  http: NetHttpInfo | null
  /** 本机上下文；读取失败时为 null。 */
  localContext: NetLocalContext | null
  checkedAt: number
}

/* ---------- JSON / CSV 文件查看 ---------- */

export interface DataFileContent {
  path: string
  name: string
  size: number
  /** 已按 BOM / UTF-8 / GBK 解码后的文本。 */
  content: string
  /** 识别出的编码名称，界面展示用。 */
  encoding: string
  /** 大 CSV 走分页读取：content 为空，需再用 dataCsvOpen / dataCsvPage 取数。 */
  paged?: boolean
}

/** 大 CSV 分页打开后的信息（只含索引与表头，不含数据行）。 */
export interface CsvPagedInfo {
  path: string
  name: string
  size: number
  encoding: string
  delimiter: string
  /** 已索引的数据行数（不含表头）；truncated 为 true 时只是前 totalRows 行。 */
  totalRows: number
  headers: string[]
  /** 记录数超过索引上限，只索引了前 totalRows 行。 */
  truncated: boolean
}

export interface CsvPageInput {
  path: string
  /** 0 起始的页号。 */
  page: number
  pageSize: number
}

export interface CsvPageResult {
  /** 实际返回的页号（入参越界时收窄后的值）。 */
  page: number
  totalRows: number
  rows: string[][]
}

/** 日志跟随轮询的结果：文件没变时 changed 为 false、file 为 null。 */
export interface DataTailResult {
  changed: boolean
  file: DataFileContent | null
}

/* ---------- SSH 隧道预览 ---------- */

/** 隧道服务商：免注册的 localhost.run / Pinggy，或自己的 SSH 服务器。 */
export type TunnelProvider = 'localhost.run' | 'pinggy' | 'custom'

export interface TunnelStartInput {
  /** 要暴露的本机端口；和 staticDir 二选一（都提供时优先 staticDir）。 */
  targetPort?: number
  /** 要共享给公网的只读目录；填了它就不再转发某个本机端口。 */
  staticDir?: string
  /** 默认 pinggy：免费档通常比 localhost.run 快；也支持 localhost.run 与 custom。 */
  provider?: TunnelProvider
  /** custom 时的 SSH 目标，如 user@example.com 或 user@example.com:2222。 */
  customTarget?: string
  /** custom 时服务端用来接收流量的远端端口，默认 80；非 root 账号可填高位端口。 */
  customRemotePort?: number
  /** custom 时直接填写的公网地址（可选）；不填则从 ssh 输出里解析。 */
  customUrl?: string
}

export interface TunnelSession {
  /** 被转发的本机端口；共享目录模式为 null。 */
  targetPort: number | null
  /** 共享目录的绝对路径（目录模式）。 */
  staticDir?: string
  /** 共享目录的文件夹名，界面展示用。 */
  staticName?: string
  /** 本机临时反向代理端口，只监听 127.0.0.1。 */
  proxyPort: number
  provider: TunnelProvider
  /** 公网访问地址（https://...）。 */
  url: string
  startedAt: number
}

/* ---------- 文件哈希 ---------- */

export interface FileHashResult {
  path: string
  size: number
  sha256: string
  md5: string
}

/* ---------- 设置与复制提示 ---------- */

/** 复制后光标旁提示的样式：卡片带预览，胶囊最简。 */
export type CopyHintStyle = 'card' | 'pill'

/** 复制提示支持的内容类型，与 clipboard-detect 识别出的 kind 一一对应。 */
export type CopyHintKind =
  'json' | 'xml' | 'jwt' | 'url' | 'target' | 'path' | 'timestamp' | 'base64' | 'color'

/** 界面主题：亮色（默认）或暗色。 */
export type ThemeMode = 'light' | 'dark'

/** 用户偏好，存在 userData/settings.json，只在本机。 */
export interface Settings {
  /** 界面与复制提示小窗的主题，默认亮色。 */
  theme: ThemeMode
  /** 复制后在光标旁显示快捷提示。 */
  copyHint: boolean
  copyHintStyle: CopyHintStyle
  /** 哪些内容类型弹出复制提示；默认四项全部勾选开启，新加类型缺省也按开启处理。 */
  copyHintKinds: Record<CopyHintKind, boolean>
  /**
   * 被关掉的功能 id。
   *
   * 默认空数组，即所有功能默认开启；以后新增的工具因为不在这个列表里，默认也是开启的。
   */
  disabledTools: string[]
  /** 快捷键绑定；空串表示该动作被禁用。缺字段时按默认绑定处理。 */
  shortcuts: ShortcutBindings
}

/** 一条全局热键的注册结果（供设置页显示是否被系统或其他程序占用）。 */
export interface ShortcutStatus {
  id: string
  /** 规范化后的绑定；未设置时为空串。 */
  accelerator: string
  registered: boolean
  error: string | null
}

/** 推给提示小窗的内容。动作只给文案，点击时按序号回传，由主进程校验后执行。 */
export interface CopyHintPayload {
  kind: CopyHintKind
  title: string
  preview: string
  /** 动作文案，第 0 个为主操作。 */
  actions: string[]
  style: CopyHintStyle
  /** 跟随主界面的亮 / 暗主题。 */
  theme: ThemeMode
  timeoutMs: number
}

/** 主进程通知主窗口切页：对应 App.vue 的 openTool(id, params)。 */
export interface OpenToolRequest {
  id: string
  params?: Record<string, string>
}

/* ---------- 系统视图 ---------- */

export interface ServiceItem {
  name: string
  display: string
  /** Running / Stopped / Paused 等。 */
  state: string
  /** Auto / Manual / Disabled。 */
  startMode: string
  path: string
  pid: number
  /** 可执行文件已不存在 —— 卸载残留。 */
  missing: boolean
}

export interface StartupItem {
  name: string
  command: string
  /** 来自哪个注册表位置，已转成人话。 */
  source: string
  /** 指向的文件已不存在 —— 卸载残留。 */
  missing: boolean
}

export interface ScheduledTask {
  name: string
  path: string
  state: string
  author: string
  lastRun: string
  /** 上次运行结果码。0 是成功。 */
  lastResult: number
  nextRun: string
}

export interface InstalledApp {
  /** 卸载注册表路径。卸载时主进程按它重读 UninstallString。 */
  id: string
  name: string
  version: string
  publisher: string
  installDate: string
  location: string
  /** 安装目录已不存在 —— 卸载残留。 */
  missing: boolean
  /** 注册表里有仍能拉起的官方卸载程序。 */
  canUninstall: boolean
}

/**
 * 端口与服务的 PID 映射。
 *
 * 走 IPC 时 Map 不能直接序列化，所以用 `[键, 值][]` 的形式。
 * 页面收到后自己转回 Map，或者直接当数组查。
 *
 * 一个 PID 可能对应多个服务（svchost 里托管多个是常态），
 * 所以 servicesByPid 的值是数组。
 */
export interface CertStore {
  id: string
  name: string
  scope: string
}

export interface CertItem {
  store: string
  thumbprint: string
  subject: string
  issuer: string
  friendlyName: string
  notBefore: string
  notAfter: string
  hasPrivateKey: boolean
  daysLeft: number
  status: 'ok' | 'soon' | 'expired'
}

export interface DockerStatus {
  available: boolean
  exePath: string | null
  error: string | null
}

export interface DockerContainer {
  id: string
  name: string
  image: string
  state: string
  status: string
  ports: string
}

export interface DockerLogEvent {
  name: string
  chunk: string
}

export interface PidMapData {
  portsByPid: [number, number[]][]
  servicesByPid: [number, { name: string; display: string }[]][]
}

/**
 * 备份内容。
 *
 * system 存完整原始状态而不是一个 URL：要区分「从来没配过」与
 * 「关着但留了地址」，否则还原会把用户有意保留的地址清掉。
 */
export interface ProxyBackup {
  system: SystemProxyRaw
  git: string
  npm: string
  /**
   * npm 源的原值。
   *
   * 和 npm 代理同属 ~/.npmrc，所以一起备份、一起还原 ——
   * 用户点「还原」时预期是整份配置回到动手之前，而不是只退代理那一行。
   */
  registry: string
}

/* ---------- Jenkins ---------- */

/**
 * 一个已保存的 Jenkins 实例。
 *
 * Token 永远不出主进程：这里只有 `hasToken`，页面拿不到明文。
 * 编辑实例时 token 传空串表示「沿用已保存的那个」，不然每次改个名字都要重填。
 */
export interface JenkinsInstance {
  id: string
  name: string
  url: string
  username: string
  hasToken: boolean
  /** 用户确认过内网自签证书。只在主机名与该实例一致时放行。 */
  allowInsecureTls: boolean
}

export interface JenkinsInstanceInput {
  /** 空串表示新建。 */
  id: string
  name: string
  url: string
  username: string
  /** 空串表示沿用原 Token。 */
  token: string
  allowInsecureTls: boolean
}

/** 参数类型。认不出的类型统一降级成 string，界面不会因此报错。 */
export type JenkinsParamKind = 'string' | 'text' | 'boolean' | 'choice' | 'password'

export interface JenkinsParam {
  name: string
  kind: JenkinsParamKind
  /** Jenkins 原样给的类型名，只用于悬停提示。 */
  type: string
  description: string
  /** 统一转成字符串，布尔是 'true' / 'false'。 */
  defaultValue: string
  choices: string[]
}

export interface JenkinsJob {
  name: string
  url: string
  /** 文件夹 / 多分支项目，点开展下一层。 */
  folder: boolean
  /** Jenkins 的 color：blue / red / aborted / notbuilt / disabled 等，界面据此给个状态点。 */
  color: string
  /**
   * 最近一次构建是否正在进行。
   *
   * 这是「别人在构建」的唯一可靠来源：color 里的 `_anime` 后缀在部分版本/插件下
   * 不出现，直接问 lastBuild.building 更准。列表里据此标出「构建中」。
   */
  building: boolean
  /** 最近一次构建的号，没有构建过为 null。 */
  lastNumber: number | null
  /** 最近一次构建的结果，未结束或没构建过为 null。 */
  lastResult: string | null
}

/** 跨层级搜索结果。path 是从根开始的完整路径，用来区分同名 job。 */
export interface JenkinsJobHit extends JenkinsJob {
  /** 例如 `tasks/tasks_nhai_sonarqube/nhai-diy-web/auto_build_push`。 */
  path: string
}

export interface JenkinsSearchResult {
  items: JenkinsJobHit[]
  /** 到了遍历上限还没找完，结果可能不全。 */
  truncated: boolean
  /** 实际扫过多少个文件夹。 */
  visitedFolders: number
}

export type JenkinsPhase = 'idle' | 'queue' | 'running' | 'done' | 'failed'

export interface JenkinsBuildState {
  phase: JenkinsPhase
  /** 排队时 Jenkins 给的原因，例如「等待可用执行器」。 */
  queueWhy: string | null
  /** 排队项 id。排队阶段靠它查进度，也方便人回网页上看。 */
  queueId: number | null
  number: number | null
  /** SUCCESS / FAILURE / ABORTED / UNSTABLE，未结束为 null。 */
  result: string | null
  durationMs: number | null
  estimatedMs: number | null
  /** 失败或中断时的中文说明。 */
  error: string | null
}

export interface JenkinsLogChunk {
  /** 本次新增的日志。 */
  chunk: string
  /** true 表示新一次构建，界面要先清空已有日志。 */
  reset: boolean
}

/**
 * 构建事件的推送载荷。
 *
 * 带上 instanceId 与 jobUrl 是必须的：事件走广播通道，用户在构建中途切到
 * 别的 job 时，旧构建的进度不能落到新页面上。
 */
export interface JenkinsBuildEvent {
  instanceId: string
  jobUrl: string
  state: JenkinsBuildState
}

export interface JenkinsLogEvent extends JenkinsLogChunk {
  instanceId: string
  jobUrl: string
}

/** 切回某个 job 时要恢复的东西。 */
export interface JenkinsRestore {
  state: JenkinsBuildState
  /** 已经收到的全部日志。 */
  log: string
  /** 主进程里这条跟进循环是否还在跑。false 表示只是留了一份记录。 */
  live: boolean
}

/**
 * 一次历史构建。
 *
 * 只放列表要显示的字段：构建号、结果、耗时、开始时间。
 * 日志不在这里 —— 点开某一次时用 jenkinsWatch 从那个构建号跟起，
 * 复用同一条读日志的路径，不另开一套。
 */
export interface JenkinsBuild {
  number: number
  /** SUCCESS / FAILURE / ABORTED / UNSTABLE，未结束为 null。 */
  result: string | null
  /** 这一构建还在跑（Jenkins 上正在执行）。 */
  building: boolean
  /** 开始时间戳，毫秒。 */
  timestamp: number
  /** 耗时毫秒。未结束时 Jenkins 给 0。 */
  durationMs: number
}

export interface JenkinsBuildsResult {
  /** 按构建号倒序，最近的在前。 */
  builds: JenkinsBuild[]
  /** Jenkins 保留的构建总数，用来提示「只显示了最近 N 次」。 */
  total: number
}

/**
 * 读一次历史构建的结果。
 *
 * 和跟进循环无关：只读，不注册轮询，不会打断正在跑的实时跟进。
 * 这是刻意的 —— 用户在构建进行中去翻旧构建，不该把当前那次弄丢。
 */
export interface JenkinsBuildLog {
  state: JenkinsBuildState
  /** 完整日志。building 为 true 时为空。 */
  log: string
  /** 这次构建其实还在跑。页面据此提示「切到当前看实时」。 */
  building: boolean
}

export interface ToolsetApi {
  listPorts: () => Promise<Result<PortProcess[]>>
  killProcess: (pid: number, mode: KillRequestMode) => Promise<Result<KillOutcome>>
  resolveKill: (query: string) => Promise<Result<KillTarget>>
  /** pids 是预览里确认过的进程；不传时按查询重新解析。 */
  killByQuery: (query: string, pids?: number[]) => Promise<Result<KillOutcome>>
  nvmSnapshot: () => Promise<Result<NvmSnapshot>>
  nvmAvailable: () => Promise<Result<InstallableVersion[]>>
  nvmMirrors: () => Promise<Result<MirrorOption[]>>
  nvmSetMirror: (nodeUrl: string, npmUrl: string) => Promise<Result<NvmSnapshot>>
  nvmUse: (version: string) => Promise<Result<string>>
  nvmInstall: (version: string) => Promise<Result<string>>
  nvmUninstall: (version: string) => Promise<Result<string>>
  /** 列出某版本 node_modules 里的全局包。 */
  nvmPackages: (version: string) => Promise<Result<NvmPackage[]>>
  /** 用该版本自带的 npm 卸载一个全局包（npm / corepack 不允许卸载）。 */
  nvmUninstallPackage: (version: string, name: string) => Promise<Result<null>>
  onNvmOutput: (listener: (line: string) => void) => () => void
  openNvmDownload: () => Promise<void>
  updateState: () => Promise<Result<UpdateState>>
  updateCheck: () => Promise<Result<UpdateState>>
  updateDownload: () => Promise<Result<UpdateState>>
  updateInstall: () => Promise<Result<null>>
  onUpdateState: (listener: (state: UpdateState) => void) => () => void

  /* 图片压缩 */
  imagePick: () => Promise<Result<PickedImage[]>>
  /** 直接读取指定路径的图片（压缩包提取后的临时文件等），不弹选择框。 */
  imagePickPaths: (paths: string[]) => Promise<Result<PickedImage[]>>
  imageSave: (input: ImageSaveInput) => Promise<Result<ImageSaveResult>>

  /* 屏幕录制 */
  recordSources: () => Promise<Result<RecordSourceInfo[]>>
  recordSave: (input: RecordSaveInput) => Promise<Result<RecordSaveResult>>

  /* 桌面整理：悬浮收纳盒（多分区）+ 一键归类 */
  desktopOverview: () => Promise<Result<DesktopOverview>>
  desktopPlan: () => Promise<Result<DesktopPlan>>
  desktopApply: () => Promise<Result<DesktopApplyResult>>
  desktopUndo: () => Promise<Result<DesktopUndoResult>>
  desktopConfigGet: () => Promise<Result<DesktopOrganizeConfig>>
  desktopConfigSet: (config: DesktopOrganizeConfig) => Promise<Result<DesktopConfigSaveResult>>
  desktopPickOrganizeDir: () => Promise<Result<string | null>>
  desktopBoxState: () => Promise<Result<DesktopBoxState>>
  desktopBoxShow: (visible: boolean) => Promise<Result<DesktopBoxState>>
  desktopBoxRename: (title: string) => Promise<Result<DesktopBoxState>>
  desktopBoxAdd: (paths: string[], partitionId: string) => Promise<Result<DesktopBoxState>>
  desktopBoxRemove: (id: string) => Promise<Result<DesktopBoxState>>
  desktopBoxRenameItem: (id: string, name: string) => Promise<Result<DesktopBoxState>>
  desktopBoxMoveItem: (input: DesktopBoxMoveInput) => Promise<Result<DesktopBoxState>>
  desktopBoxAddPartition: () => Promise<Result<DesktopBoxState>>
  desktopBoxRenamePartition: (id: string, title: string) => Promise<Result<DesktopBoxState>>
  desktopBoxRemovePartition: (id: string) => Promise<Result<DesktopBoxState>>
  desktopBoxCollapsed: (collapsed: boolean) => Promise<Result<DesktopBoxState>>
  desktopBoxPinned: (pinned: boolean) => Promise<Result<DesktopBoxState>>
  desktopBoxOpen: (id: string) => Promise<Result<DesktopBoxOpenResult>>
  desktopOpenOrganize: () => Promise<Result<null>>
  /** 拖放的 File 取真实路径（preload 里的 webUtils.getPathForFile），不走 IPC、同步返回。 */
  desktopPathForFile: (file: unknown) => string
  onDesktopBoxState: (listener: (state: DesktopBoxState) => void) => () => void

  /* npm 源 */
  registryState: () => Promise<Result<RegistryState>>
  registryTest: () => Promise<Result<RegistrySpeed[]>>
  registrySet: (url: string) => Promise<Result<RegistryState>>
  registryRestore: () => Promise<Result<RegistryState>>
  onRegistryProgress: (listener: (tested: number, total: number) => void) => () => void

  /* 磁盘 */
  /** refresh 为 true 时重新探测盘符（插拔 U 盘后）。剩余空间始终实时读取。 */
  diskVolumes: (refresh?: boolean) => Promise<Result<DiskVolumeInfo[]>>
  diskList: (dir: string, showHidden?: boolean) => Promise<Result<DiskListing>>
  diskPickDir: () => Promise<Result<string | null>>
  diskDelete: (paths: string[]) => Promise<Result<DiskDeleteResult[]>>
  /** 只删一项，供界面逐行异步处理（每行独立转圈，不阻塞其他操作）。 */
  diskRemoveOne: (path: string) => Promise<Result<DiskDeleteResult>>
  diskPlanMigrate: (source: string, destRoot: string) => Promise<Result<MigratePlan>>
  diskPickDest: () => Promise<Result<string | null>>
  diskMigrate: (source: string, destRoot: string) => Promise<Result<MigrateResult>>
  diskMigrateLog: () => Promise<Result<MigrateLogEntry[]>>
  diskRestore: (source: string) => Promise<Result<MigrateResult>>
  /** 查某个文件或目录正被哪些进程占用。 */
  diskHolders: (path: string) => Promise<Result<FileHolder[]>>
  onDiskProgress: (listener: (path: string, done: number, total: number) => void) => () => void
  /** 逐个节点体积统计完成时推送，界面用它填「统计中」的坑。 */
  onDiskNodeSize: (listener: (item: DiskNodeSize) => void) => () => void
  /** 开始统计某一项时推送，界面用它显示「正在算 X」。 */
  onDiskMeasureStart: (listener: (item: { root: string; path: string }) => void) => () => void
  /** 清空体积缓存，下次进入目录重新统计。返回清空后的条目数。 */
  diskClearCache: () => Promise<Result<{ entries: number }>>

  /* 推荐清理 */
  /** 扫描已知安全位置，返回可回收清单。 */
  diskSuggestions: () => Promise<Result<SuggestionScan>>
  /** 推荐扫描进度。 */
  onSuggestionProgress: (listener: (done: number, total: number) => void) => () => void
  /** 每算出一条推荐就推送，界面边扫边显示。 */
  onSuggestionFound: (listener: (item: Suggestion) => void) => () => void

  /* hosts：已并入代理页，这里只留还原入口（页头单独一个按钮） */
  /** 还原 hosts 到首次改动之前的备份。会弹 UAC。 */
  hostsRestore: () => Promise<Result<HostsApplyResult>>

  /* 数据库 */
  dbInstances: () => Promise<Result<DbInstance[]>>
  dbSaveInstance: (input: DbInstanceInput) => Promise<Result<DbInstance[]>>
  dbRemoveInstance: (id: string) => Promise<Result<DbInstance[]>>
  /** 只测连通性，不改任何东西。 */
  dbTest: (id: string) => Promise<Result<DbTestResult>>
  /** 连上并读出库与表。 */
  dbCatalog: (id: string, database?: string) => Promise<Result<DbCatalog>>
  /** 读某张表的列定义。schema 与表名分开传，表名里的点号不会被误拆。 */
  dbColumns: (id: string, schema: string, table: string) => Promise<Result<DbColumn[]>>
  /**
   * 执行查询。
   *
   * SQL 系收 SQL 文本；文档库（MongoDB）收 JSON 过滤器，
   * 并通过 database / collection 指定目标集合。
   * params 用于筛选条件的占位符，不拼进 SQL。
   */
  dbQuery: (
    id: string,
    sql: string,
    options?: {
      limit?: number
      offset?: number
      database?: string
      collection?: string
      params?: unknown[]
    }
  ) => Promise<Result<DbQueryResult>>
  /** 断开连接，释放连接池。 */
  dbDisconnect: (id: string) => Promise<Result<null>>
  /** 选一个 SQLite 文件。 */
  dbPickFile: () => Promise<Result<string | null>>

  /* 项目 */
  /** 读清单并读出每个项目的当前状态。打开页面用，不改扫描时间。 */
  projectsScan: (roots?: string[]) => Promise<Result<ProjectScan>>
  /** 重新读清单里各项目的状态并记录这次刷新时间。点「重新扫描」用。 */
  projectsRefresh: () => Promise<Result<ProjectScan>>
  /** 选一个父目录，把下面发现的项目追加进清单（去重）。 */
  projectsAddRoot: () => Promise<Result<ProjectScan>>
  /** 从清单里移除一个项目。只动清单，不删磁盘文件。 */
  projectsRemoveProject: (path: string) => Promise<Result<ProjectScan>>
  /** 跑 package.json 里的脚本。脚本名由主进程从磁盘校验。 */
  projectsRun: (path: string, script: string) => Promise<Result<ProjectRunResult>>
  /** 结束正在跑的脚本。 */
  projectsStop: (path: string) => Promise<Result<null>>
  /** 按 id 推送脚本输出，界面据此把不同项目的输出分开显示。 */
  onProjectOutput: (listener: (item: { path: string; line: string }) => void) => () => void
  /** 扫到一个项目就推送，界面边扫边显示。 */
  onProjectFound: (listener: (item: ProjectInfo) => void) => () => void
  /** 扫描进度：已走过多少目录。扫大根目录时让界面有东西动。 */
  onProjectProgress: (listener: (visitedDirs: number) => void) => () => void
  /** 按需检查单个仓库的就绪情况。只读，不改项目里的任何文件。 */
  projectsCheck: (path: string) => Promise<Result<RepoCheck>>
  /** 只读清单里的项目路径（不读 package.json / git），启动器用来做快速搜索。 */
  projectsPaths: () => Promise<Result<string[]>>
  /** 正在运行的项目脚本及其进程树里监听的端口。 */
  projectsPorts: () => Promise<Result<RunningProjectService[]>>

  /* 端口进程树 */
  /** 本机进程树。只保留与监听端口相关的链路。 */
  portTree: () => Promise<Result<ProcessTreeNode[]>>

  /* 代理 */
  proxyState: () => Promise<Result<ProxyState>>
  /**
   * 预览：只算差异不写盘。界面据此标出哪几行会变。
   *
   * 传的是「想要的值」而不是方案 id —— 代理只有一份，不需要先存成方案。
   */
  proxyPreview: (input: ProxyEditInput) => Promise<Result<ProxyPlan>>
  /** 直接应用一份配置。写入前自动备份，写哪些由 targets 决定。 */
  proxyApplyEdit: (input: ProxyEditInput) => Promise<Result<ProxyApplyResult>>
  proxyRestore: () => Promise<Result<ProxyApplyResult>>
  /* 下面三个是旧「方案」接口，界面已不用，保留是为了兼容旧配置文件。 */
  proxyPlan: (profileId: string) => Promise<Result<ProxyPlan>>
  proxyApply: (profileId: string) => Promise<Result<ProxyApplyResult>>
  proxySaveProfile: (profile: ProxyProfile) => Promise<Result<ProxyState>>
  proxyDeleteProfile: (id: string) => Promise<Result<ProxyState>>

  /* 剪贴板 */
  clipList: () => Promise<Result<ClipItem[]>>
  clipCopy: (id: string) => Promise<Result<null>>
  clipRemove: (id: string) => Promise<Result<ClipItem[]>>
  clipTogglePin: (id: string) => Promise<Result<ClipItem[]>>
  clipClear: () => Promise<Result<ClipItem[]>>
  /** 暂停/继续记录。返回暂停后的状态。 */
  clipTogglePause: () => Promise<Result<boolean>>
  clipPaused: () => Promise<Result<boolean>>
  /** 取图片的 data URL，界面直接喂给 img。 */
  clipImage: (thumb: string) => Promise<Result<string>>
  /** 读当前剪贴板文本，用于首页「识别剪贴板」的快捷动作；不落盘。 */
  clipReadText: () => Promise<Result<string>>
  /** 读取当前剪贴板的完整文本（最多 30 MB），给数据查看粘贴用。 */
  clipReadFull: () => Promise<Result<string>>
  onClipChanged: (listener: (items: ClipItem[]) => void) => () => void

  /* 压缩包 */
  archiveList: (path: string) => Promise<Result<ArchiveListing>>
  archivePick: () => Promise<Result<string | null>>
  /** 提取单个文件到临时目录，返回该文件的绝对路径。 */
  archiveExtractOne: (path: string, inner: string) => Promise<Result<string>>
  archiveExtractAll: (path: string) => Promise<Result<string>>

  /* 文件索引与搜索 */
  indexStatus: () => Promise<Result<IndexStatus>>
  indexBuild: () => Promise<Result<IndexStatus>>
  indexSearch: (options: {
    keyword: string
    extensions?: string[]
    minSize?: number
    limit?: number
  }) => Promise<Result<FileHit[]>>
  /** 按文件内容搜索目录；不建索引、按需扫描，结果有上限。 */
  contentSearch: (options: ContentSearchOptions) => Promise<Result<ContentSearchResult>>
  /** 取消正在进行的按内容搜索。 */
  contentSearchCancel: () => Promise<Result<null>>
  /** 在索引里找重复文件：按体积分桶后算 SHA-256，只读。 */
  duplicatesScan: () => Promise<Result<DuplicateScanResult>>
  onIndexProgress: (listener: (status: IndexStatus) => void) => () => void

  /* 文件动作：打开、定位、复制路径 */
  /** 用系统默认程序打开文件。 */
  fileOpen: (path: string) => Promise<Result<null>>
  /** 在资源管理器中打开所在目录并选中该文件。 */
  fileReveal: (path: string) => Promise<Result<null>>
  /** 在资源管理器中显示文件或文件夹（路径需存在）。 */
  revealPath: (path: string) => Promise<Result<null>>
  /** 把完整路径写入系统剪贴板。 */
  fileCopyPath: (path: string) => Promise<Result<null>>
  /** 计算文件的 SHA-256 与 MD5（一次读盘同时算两个）。 */
  fileHash: (path: string) => Promise<Result<FileHashResult>>
  /** 把任意文本写入系统剪贴板。 */
  copyText: (text: string) => Promise<Result<null>>
  /** 弹保存对话框把文本写到文件。 */
  saveTextFile: (input: SaveTextInput) => Promise<Result<SaveTextResult>>
  /** 弹保存对话框把表格写成 .xlsx（第一行作表头）。 */
  saveXlsxFile: (input: SaveXlsxInput) => Promise<Result<SaveXlsxResult>>
  /** 弹出文件选择框并读取 JSON / CSV / XML 文本（超过上限会报错）。 */
  dataPickFile: () => Promise<Result<DataFileContent | null>>
  /** 直接按路径读取数据文件（压缩包提取后的临时文件等），不弹选择框。 */
  dataReadFile: (path: string) => Promise<Result<DataFileContent>>
  /** 弹出文件选择框读取 XSD 文件，用于校验当前 XML。 */
  dataPickXsd: () => Promise<Result<DataFileContent | null>>
  /** 弹出文件选择框读取 JSON Schema 文件，用于校验当前 JSON。 */
  dataPickSchema: () => Promise<Result<DataFileContent | null>>
  /** 日志「跟随文件」轮询：文件变了才返回新内容。 */
  dataTailFile: (path: string) => Promise<Result<DataTailResult>>
  /** 分页打开大 CSV：扫描记录边界并返回表头与总行数，不把整份文件读进内存。 */
  dataCsvOpen: (path: string) => Promise<Result<CsvPagedInfo>>
  /** 按页读取大 CSV 的数据行。 */
  dataCsvPage: (input: CsvPageInput) => Promise<Result<CsvPageResult>>

  /* 环境体检：只读汇总，不修任何东西 */
  healthCheck: () => Promise<Result<HealthReport>>
  /** 生成开发环境快照 Markdown（运行时、PATH、代理、全局包等）。 */
  healthSnapshot: () => Promise<Result<string>>
  /** 已保存的环境快照列表（新的在前）。 */
  healthSnapshots: () => Promise<Result<HealthSnapshotSummary[]>>
  /** 保存当前环境快照（保留最近 20 份），返回最新列表。 */
  healthSnapshotSave: () => Promise<Result<HealthSnapshotSummary[]>>
  /** 以 beforeId 为基准对比：不传 afterId 时与当前实时环境对比。 */
  healthSnapshotDiff: (beforeId: string, afterId?: string) => Promise<Result<HealthSnapshotDiff>>
  /** 删除一份已保存的快照，返回最新列表。 */
  healthSnapshotRemove: (id: string) => Promise<Result<HealthSnapshotSummary[]>>

  /* 网络诊断：DNS、TCP 连通、远端 TLS 证书 */
  netDiag: (target: string) => Promise<Result<NetDiagnosis>>

  /* SSH 隧道：用系统自带 ssh 把本机端口转发到公网 */
  tunnelStart: (input: TunnelStartInput) => Promise<Result<TunnelSession>>
  tunnelStop: () => Promise<Result<null>>
  tunnelStatus: () => Promise<Result<TunnelSession | null>>
  /** 弹出文件夹选择框，返回选中的目录路径（取消返回 null）。 */
  tunnelPickDir: () => Promise<Result<string | null>>

  /* 设置与复制提示 */
  settingsGet: () => Promise<Result<Settings>>
  /** 只传要改的字段，返回合并后的完整设置。 */
  settingsSet: (patch: Partial<Settings>) => Promise<Result<Settings>>
  /** 全局热键的注册结果：哪一枚注册失败、被谁占用。 */
  shortcutsStatus: () => Promise<Result<ShortcutStatus[]>>
  /** 提示小窗用：收到主进程推来的内容后渲染。 */
  onHintShow: (listener: (payload: CopyHintPayload) => void) => () => void
  /** 提示小窗渲染完成后上报自身尺寸，主进程据此定位并显示。 */
  hintLayout: (size: { width: number; height: number }) => Promise<void>
  /** 鼠标悬停暂停 / 恢复自动消失计时。 */
  hintHover: (hovered: boolean) => Promise<void>
  /** 点击第 index 个动作。 */
  hintAction: (index: number) => Promise<void>
  hintDismiss: () => Promise<void>
  /** 主窗口用：提示小窗点了动作，主进程唤起面板并通知切页。 */
  onOpenTool: (listener: (request: OpenToolRequest) => void) => () => void

  /* 系统视图 */
  sysServices: () => Promise<Result<ServiceItem[]>>
  sysStartup: () => Promise<Result<StartupItem[]>>
  sysTasks: () => Promise<Result<ScheduledTask[]>>
  sysApps: () => Promise<Result<InstalledApp[]>>
  /** 按注册表 id 启动该软件自己的卸载程序。 */
  sysAppsUninstall: (id: string) => Promise<Result<null>>
  /** 端口 ↔ 服务的 PID 映射。服务行与端口行共用这一份。 */
  sysPidMap: () => Promise<Result<PidMapData>>

  /* 证书：只读，按存储加载 */
  certStores: () => Promise<Result<CertStore[]>>
  certList: (store: string) => Promise<Result<CertItem[]>>

  /* Docker：容器列表、启停、日志。当前环境可能没有引擎。 */
  dockerStatus: () => Promise<Result<DockerStatus>>
  dockerList: () => Promise<Result<DockerContainer[]>>
  dockerStart: (name: string) => Promise<Result<DockerContainer[]>>
  dockerStop: (name: string) => Promise<Result<DockerContainer[]>>
  dockerInspect: (name: string) => Promise<Result<string>>
  dockerLogs: (name: string) => Promise<Result<string>>
  dockerFollow: (name: string) => Promise<Result<null>>
  dockerUnfollow: () => Promise<Result<null>>
  onDockerLog: (listener: (event: DockerLogEvent) => void) => () => void

  /* Jenkins */
  jenkinsInstances: () => Promise<Result<JenkinsInstance[]>>
  jenkinsSaveInstance: (input: JenkinsInstanceInput) => Promise<Result<JenkinsInstance[]>>
  jenkinsRemoveInstance: (id: string) => Promise<Result<JenkinsInstance[]>>
  /** 校验账号并列出 job。folderUrl 传空串时列实例根目录。 */
  jenkinsJobs: (id: string, folderUrl?: string) => Promise<Result<JenkinsJob[]>>
  /** 只校验地址、账号、Token 能不能用，顺带报出根目录可见的 job 数。 */
  jenkinsTest: (id: string) => Promise<Result<{ jobCount: number }>>
  /**
   * 跨层级搜索 job。
   *
   * 逐层浏览适合「我知道它在哪」，搜索适合「我只记得名字」。后者要把
   * 整棵树的文件夹走一遍，所以有并发与上限，并在结果里说明是否被截断。
   */
  jenkinsSearch: (id: string, keyword: string) => Promise<Result<JenkinsSearchResult>>
  jenkinsParams: (id: string, jobUrl: string) => Promise<Result<JenkinsParam[]>>
  jenkinsBuild: (
    id: string,
    jobUrl: string,
    params: Record<string, string>
  ) => Promise<Result<JenkinsBuildState>>
  /** 开始跟进。number 为空时从排队阶段跟起。 */
  jenkinsWatch: (id: string, jobUrl: string, number?: number) => Promise<Result<null>>
  /** 只停本地轮询，不动 Jenkins 上的构建。 */
  jenkinsStopWatch: (id: string, jobUrl: string) => Promise<Result<null>>
  /**
   * 恢复某个 job 的现场：当前跟进状态 + 已有日志。
   *
   * 切走再切回来时日志不该消失，构建也不该因为界面换了就断掉轮询。
   * 没跟过这个 job 时返回 null。
   */
  jenkinsRestore: (id: string, jobUrl: string) => Promise<Result<JenkinsRestore | null>>
  /** 列某个 job 的最近构建记录，最近的在前。 */
  jenkinsBuilds: (
    id: string,
    jobUrl: string,
    limit?: number
  ) => Promise<Result<JenkinsBuildsResult>>
  /**
   * 读某一次构建的完整日志。
   *
   * 只读，不启动跟进循环 —— 构建进行中去翻旧构建不会打断当前那次。
   */
  jenkinsBuildLog: (id: string, jobUrl: string, number: number) => Promise<Result<JenkinsBuildLog>>
  jenkinsAbort: (id: string, jobUrl: string, number: number) => Promise<Result<null>>
  onJenkinsBuild: (listener: (event: JenkinsBuildEvent) => void) => () => void
  onJenkinsLog: (listener: (event: JenkinsLogEvent) => void) => () => void

  windowMinimize: () => Promise<void>
  windowToggleMaximize: () => Promise<void>
  windowClose: () => Promise<void>
  onWindowMaximized: (listener: (maximized: boolean) => void) => () => void
}

export const IPC = {
  portsList: 'ports:list',
  portsKill: 'ports:kill',
  portsResolve: 'ports:resolve',
  portsKillQuery: 'ports:kill-query',
  portsTree: 'ports:tree',
  nvmSnapshot: 'nvm:snapshot',
  nvmAvailable: 'nvm:available',
  nvmMirrors: 'nvm:mirrors',
  nvmSetMirror: 'nvm:set-mirror',
  nvmUse: 'nvm:use',
  nvmInstall: 'nvm:install',
  nvmUninstall: 'nvm:uninstall',
  nvmPackages: 'nvm:packages',
  nvmUninstallPackage: 'nvm:uninstall-package',
  nvmOutput: 'nvm:output',
  nvmDownload: 'nvm:download',
  updateState: 'update:state',
  updateCheck: 'update:check',
  updateDownload: 'update:download',
  updateInstall: 'update:install',
  updateChanged: 'update:changed',
  imagePick: 'image:pick',
  imagePickPaths: 'image:pick-paths',
  imageSave: 'image:save',
  recordSources: 'record:sources',
  recordSave: 'record:save',
  desktopOverview: 'desktop:overview',
  desktopPlan: 'desktop:plan',
  desktopApply: 'desktop:apply',
  desktopUndo: 'desktop:undo',
  desktopConfigGet: 'desktop:config-get',
  desktopConfigSet: 'desktop:config-set',
  desktopPickOrganizeDir: 'desktop:pick-organize-dir',
  desktopBoxState: 'desktop-box:state',
  desktopBoxShow: 'desktop-box:show',
  desktopBoxRename: 'desktop-box:rename',
  desktopBoxAdd: 'desktop-box:add',
  desktopBoxRemove: 'desktop-box:remove',
  desktopBoxRenameItem: 'desktop-box:rename-item',
  desktopBoxMoveItem: 'desktop-box:move-item',
  desktopBoxAddPartition: 'desktop-box:add-partition',
  desktopBoxRenamePartition: 'desktop-box:rename-partition',
  desktopBoxRemovePartition: 'desktop-box:remove-partition',
  desktopBoxCollapsed: 'desktop-box:collapsed',
  desktopBoxPinned: 'desktop-box:pinned',
  desktopBoxOpen: 'desktop-box:open',
  desktopOpenOrganize: 'desktop:open-organize',
  desktopBoxChanged: 'desktop-box:changed',
  hostsRestore: 'hosts:restore',
  dbInstances: 'db:instances',
  dbSaveInstance: 'db:save-instance',
  dbRemoveInstance: 'db:remove-instance',
  dbTest: 'db:test',
  dbCatalog: 'db:catalog',
  dbColumns: 'db:columns',
  dbQuery: 'db:query',
  dbDisconnect: 'db:disconnect',
  dbPickFile: 'db:pick-file',
  registryState: 'registry:state',
  registryTest: 'registry:test',
  registrySet: 'registry:set',
  registryRestore: 'registry:restore',
  registryProgress: 'registry:progress',
  diskVolumes: 'disk:volumes',
  diskList: 'disk:list',
  diskNodeSize: 'disk:node-size',
  diskMeasureStart: 'disk:measure-start',
  diskClearCache: 'disk:clear-cache',
  diskSuggestions: 'disk:suggestions',
  diskSuggestionProgress: 'disk:suggestion-progress',
  diskSuggestionFound: 'disk:suggestion-found',
  diskPickDir: 'disk:pick-dir',
  diskDelete: 'disk:delete',
  diskRemoveOne: 'disk:remove-one',
  diskPlanMigrate: 'disk:plan-migrate',
  diskPickDest: 'disk:pick-dest',
  diskMigrate: 'disk:migrate',
  diskMigrateLog: 'disk:migrate-log',
  diskRestore: 'disk:restore',
  diskHolders: 'disk:holders',
  diskProgress: 'disk:progress',
  projectsScan: 'projects:scan',
  projectsRefresh: 'projects:refresh',
  projectsAddRoot: 'projects:add-root',
  projectsRemoveProject: 'projects:remove-project',
  projectsRun: 'projects:run',
  projectsStop: 'projects:stop',
  projectsOutput: 'projects:output',
  projectsFound: 'projects:found',
  projectsProgress: 'projects:progress',
  projectsCheck: 'projects:check',
  projectsPaths: 'projects:paths',
  projectsPorts: 'projects:ports',
  proxyState: 'proxy:state',
  proxyPreview: 'proxy:preview',
  proxyApplyEdit: 'proxy:apply-edit',
  proxyPlan: 'proxy:plan',
  proxyApply: 'proxy:apply',
  proxyRestore: 'proxy:restore',
  proxySaveProfile: 'proxy:save-profile',
  proxyDeleteProfile: 'proxy:delete-profile',
  clipList: 'clip:list',
  clipCopy: 'clip:copy',
  clipRemove: 'clip:remove',
  clipTogglePin: 'clip:toggle-pin',
  clipClear: 'clip:clear',
  clipTogglePause: 'clip:toggle-pause',
  clipPaused: 'clip:paused',
  clipImage: 'clip:image',
  clipReadText: 'clip:read',
  clipReadFull: 'clip:read-full',
  clipChanged: 'clip:changed',
  archiveList: 'archive:list',
  archivePick: 'archive:pick',
  archiveExtractOne: 'archive:extract-one',
  archiveExtractAll: 'archive:extract-all',
  indexStatus: 'index:status',
  indexBuild: 'index:build',
  indexSearch: 'index:search',
  indexContentSearch: 'index:content-search',
  indexContentCancel: 'index:content-cancel',
  indexDuplicates: 'index:duplicates',
  indexProgress: 'index:progress',
  fileOpen: 'file:open',
  fileReveal: 'file:reveal',
  pathReveal: 'path:reveal',
  fileCopyPath: 'file:copy-path',
  fileHash: 'file:hash',
  copyText: 'clip:write',
  fileSaveText: 'file:save-text',
  fileSaveXlsx: 'file:save-xlsx',
  dataPickFile: 'data:pick-file',
  dataReadFile: 'data:read-file',
  dataPickXsd: 'data:pick-xsd',
  dataPickSchema: 'data:pick-schema',
  dataTailFile: 'data:tail-file',
  dataCsvOpen: 'data:csv-open',
  dataCsvPage: 'data:csv-page',
  healthCheck: 'health:check',
  healthSnapshot: 'health:snapshot',
  healthSnapshots: 'health:snapshots',
  healthSnapshotSave: 'health:snapshot-save',
  healthSnapshotDiff: 'health:snapshot-diff',
  healthSnapshotRemove: 'health:snapshot-remove',
  netDiag: 'net:diag',
  tunnelStart: 'tunnel:start',
  tunnelStop: 'tunnel:stop',
  tunnelStatus: 'tunnel:status',
  tunnelPickDir: 'tunnel:pick-dir',
  settingsGet: 'settings:get',
  settingsSet: 'settings:set',
  shortcutsStatus: 'shortcuts:status',
  hintShow: 'hint:show',
  hintLayout: 'hint:layout',
  hintHover: 'hint:hover',
  hintAction: 'hint:action',
  hintDismiss: 'hint:dismiss',
  panelOpenTool: 'panel:open-tool',
  sysServices: 'sys:services',
  sysStartup: 'sys:startup',
  sysTasks: 'sys:tasks',
  sysApps: 'sys:apps',
  sysAppsUninstall: 'sys:apps-uninstall',
  sysPidMap: 'sys:pid-map',
  certStores: 'cert:stores',
  certList: 'cert:list',
  dockerStatus: 'docker:status',
  dockerList: 'docker:list',
  dockerStart: 'docker:start',
  dockerStop: 'docker:stop',
  dockerInspect: 'docker:inspect',
  dockerLogs: 'docker:logs',
  dockerFollow: 'docker:follow',
  dockerUnfollow: 'docker:unfollow',
  dockerLog: 'docker:log',
  jenkinsInstances: 'jenkins:instances',
  jenkinsSaveInstance: 'jenkins:save-instance',
  jenkinsRemoveInstance: 'jenkins:remove-instance',
  jenkinsJobs: 'jenkins:jobs',
  jenkinsTest: 'jenkins:test',
  jenkinsSearch: 'jenkins:search',
  jenkinsParams: 'jenkins:params',
  jenkinsBuild: 'jenkins:build',
  jenkinsWatch: 'jenkins:watch',
  jenkinsStopWatch: 'jenkins:stop-watch',
  jenkinsRestore: 'jenkins:restore',
  jenkinsBuilds: 'jenkins:builds',
  jenkinsBuildLog: 'jenkins:build-log',
  jenkinsAbort: 'jenkins:abort',
  jenkinsBuildChanged: 'jenkins:build-changed',
  jenkinsLog: 'jenkins:log',
  windowMinimize: 'window:minimize',
  windowToggleMaximize: 'window:toggle-maximize',
  windowClose: 'window:close',
  windowMaximized: 'window:maximized'
} as const
