import { contextBridge, ipcRenderer, webUtils } from 'electron'
import {
  IPC,
  type ArchiveListing,
  type CertItem,
  type CertStore,
  type ClipItem,
  type DataFileContent,
  type DataTailResult,
  type CsvPageInput,
  type CsvPageResult,
  type CsvPagedInfo,
  type DesktopApplyResult,
  type DesktopConfigSaveResult,
  type DesktopBoxMoveInput,
  type DesktopBoxOpenResult,
  type DesktopBoxState,
  type DesktopOrganizeConfig,
  type DesktopOverview,
  type DesktopPlan,
  type DesktopUndoResult,
  type ContentSearchOptions,
  type ContentSearchResult,
  type CopyHintPayload,
  type DockerContainer,
  type DockerLogEvent,
  type DockerStatus,
  type DuplicateScanResult,
  type DiskDeleteResult,
  type DiskListing,
  type DiskNodeSize,
  type DiskVolumeInfo,
  type FileHit,
  type FileHashResult,
  type HealthReport,
  type HealthSnapshotDiff,
  type HealthSnapshotSummary,
  type IndexStatus,
  type NetDiagnosis,
  type TunnelSession,
  type TunnelStartInput,
  type OpenToolRequest,
  type Settings,
  type InstalledApp,
  type ScheduledTask,
  type ServiceItem,
  type StartupItem,
  type SuggestionScan,
  type Suggestion,
  type FileHolder,
  type HostsApplyResult,
  type ImageSaveInput,
  type ImageSaveResult,
  type DbCatalog,
  type DbColumn,
  type DbInstance,
  type DbInstanceInput,
  type DbQueryResult,
  type DbTestResult,
  type JenkinsBuildEvent,
  type JenkinsBuildState,
  type JenkinsInstance,
  type JenkinsInstanceInput,
  type JenkinsJob,
  type JenkinsLogEvent,
  type JenkinsParam,
  type JenkinsRestore,
  type JenkinsSearchResult,
  type JenkinsBuildsResult,
  type JenkinsBuildLog,
  type KillOutcome,
  type KillRequestMode,
  type KillTarget,
  type MigrateLogEntry,
  type MigratePlan,
  type MigrateResult,
  type NvmSnapshot,
  type NvmPackage,
  type InstallableVersion,
  type MirrorOption,
  type PickedImage,
  type PidMapData,
  type PortProcess,
  type ProcessTreeNode,
  type ProjectInfo,
  type ProjectRunResult,
  type ProjectScan,
  type RunningProjectService,
  type ShortcutStatus,
  type ProxyApplyResult,
  type ProxyPlan,
  type ProxyProfile,
  type ProxyEditInput,
  type ProxyState,
  type RecordSaveInput,
  type RecordSaveResult,
  type RecordSourceInfo,
  type RegistrySpeed,
  type RegistryState,
  type RepoCheck,
  type Result,
  type SaveTextInput,
  type SaveTextResult,
  type SaveXlsxInput,
  type SaveXlsxResult,
  type ToolsetApi,
  type UpdateState
} from '../shared/contract'

const toolset: ToolsetApi = {
  listPorts: (): Promise<Result<PortProcess[]>> => ipcRenderer.invoke(IPC.portsList),
  killProcess: (pid: number, mode: KillRequestMode): Promise<Result<KillOutcome>> =>
    ipcRenderer.invoke(IPC.portsKill, { pid, mode }),
  resolveKill: (query: string): Promise<Result<KillTarget>> =>
    ipcRenderer.invoke(IPC.portsResolve, query),
  killByQuery: (query: string, pids?: number[]): Promise<Result<KillOutcome>> =>
    ipcRenderer.invoke(IPC.portsKillQuery, { query, pids }),
  portTree: (): Promise<Result<ProcessTreeNode[]>> => ipcRenderer.invoke(IPC.portsTree),
  nvmSnapshot: (): Promise<Result<NvmSnapshot>> => ipcRenderer.invoke(IPC.nvmSnapshot),
  nvmAvailable: (): Promise<Result<InstallableVersion[]>> => ipcRenderer.invoke(IPC.nvmAvailable),
  nvmMirrors: (): Promise<Result<MirrorOption[]>> => ipcRenderer.invoke(IPC.nvmMirrors),
  nvmSetMirror: (nodeUrl: string, npmUrl: string): Promise<Result<NvmSnapshot>> =>
    ipcRenderer.invoke(IPC.nvmSetMirror, { nodeUrl, npmUrl }),
  nvmUse: (version: string): Promise<Result<string>> => ipcRenderer.invoke(IPC.nvmUse, version),
  nvmInstall: (version: string): Promise<Result<string>> =>
    ipcRenderer.invoke(IPC.nvmInstall, version),
  nvmUninstall: (version: string): Promise<Result<string>> =>
    ipcRenderer.invoke(IPC.nvmUninstall, version),
  nvmPackages: (version: string): Promise<Result<NvmPackage[]>> =>
    ipcRenderer.invoke(IPC.nvmPackages, version),
  nvmUninstallPackage: (version: string, name: string): Promise<Result<null>> =>
    ipcRenderer.invoke(IPC.nvmUninstallPackage, { version, name }),
  onNvmOutput: (listener: (line: string) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, line: string): void => listener(line)
    ipcRenderer.on(IPC.nvmOutput, handler)
    return () => ipcRenderer.removeListener(IPC.nvmOutput, handler)
  },
  openNvmDownload: (): Promise<void> => ipcRenderer.invoke(IPC.nvmDownload),
  updateState: (): Promise<Result<UpdateState>> => ipcRenderer.invoke(IPC.updateState),
  updateCheck: (): Promise<Result<UpdateState>> => ipcRenderer.invoke(IPC.updateCheck),
  updateDownload: (): Promise<Result<UpdateState>> => ipcRenderer.invoke(IPC.updateDownload),
  updateInstall: (): Promise<Result<null>> => ipcRenderer.invoke(IPC.updateInstall),
  onUpdateState: (listener: (state: UpdateState) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: UpdateState): void => listener(state)
    ipcRenderer.on(IPC.updateChanged, handler)
    return () => ipcRenderer.removeListener(IPC.updateChanged, handler)
  },
  /* 图片压缩 */
  imagePick: (): Promise<Result<PickedImage[]>> => ipcRenderer.invoke(IPC.imagePick),
  imagePickPaths: (paths: string[]): Promise<Result<PickedImage[]>> =>
    ipcRenderer.invoke(IPC.imagePickPaths, paths),
  imageSave: (input: ImageSaveInput): Promise<Result<ImageSaveResult>> =>
    ipcRenderer.invoke(IPC.imageSave, input),

  /* 屏幕录制 */
  recordSources: (): Promise<Result<RecordSourceInfo[]>> => ipcRenderer.invoke(IPC.recordSources),
  recordSave: (input: RecordSaveInput): Promise<Result<RecordSaveResult>> =>
    ipcRenderer.invoke(IPC.recordSave, input),

  /* 桌面整理：悬浮收纳盒（多分区）+ 一键归类 */
  desktopOverview: (): Promise<Result<DesktopOverview>> => ipcRenderer.invoke(IPC.desktopOverview),
  desktopPlan: (): Promise<Result<DesktopPlan>> => ipcRenderer.invoke(IPC.desktopPlan),
  desktopApply: (): Promise<Result<DesktopApplyResult>> => ipcRenderer.invoke(IPC.desktopApply),
  desktopUndo: (): Promise<Result<DesktopUndoResult>> => ipcRenderer.invoke(IPC.desktopUndo),
  desktopConfigGet: (): Promise<Result<DesktopOrganizeConfig>> =>
    ipcRenderer.invoke(IPC.desktopConfigGet),
  desktopConfigSet: (config: DesktopOrganizeConfig): Promise<Result<DesktopConfigSaveResult>> =>
    ipcRenderer.invoke(IPC.desktopConfigSet, config),
  desktopPickOrganizeDir: (): Promise<Result<string | null>> =>
    ipcRenderer.invoke(IPC.desktopPickOrganizeDir),
  desktopBoxState: (): Promise<Result<DesktopBoxState>> => ipcRenderer.invoke(IPC.desktopBoxState),
  desktopBoxShow: (visible: boolean): Promise<Result<DesktopBoxState>> =>
    ipcRenderer.invoke(IPC.desktopBoxShow, visible),
  desktopBoxRename: (title: string): Promise<Result<DesktopBoxState>> =>
    ipcRenderer.invoke(IPC.desktopBoxRename, title),
  desktopBoxAdd: (paths: string[], partitionId: string): Promise<Result<DesktopBoxState>> =>
    ipcRenderer.invoke(IPC.desktopBoxAdd, { paths, partitionId }),
  desktopBoxRemove: (id: string): Promise<Result<DesktopBoxState>> =>
    ipcRenderer.invoke(IPC.desktopBoxRemove, id),
  desktopBoxRenameItem: (id: string, name: string): Promise<Result<DesktopBoxState>> =>
    ipcRenderer.invoke(IPC.desktopBoxRenameItem, { id, name }),
  desktopBoxMoveItem: (input: DesktopBoxMoveInput): Promise<Result<DesktopBoxState>> =>
    ipcRenderer.invoke(IPC.desktopBoxMoveItem, input),
  desktopBoxAddPartition: (): Promise<Result<DesktopBoxState>> =>
    ipcRenderer.invoke(IPC.desktopBoxAddPartition),
  desktopBoxRenamePartition: (id: string, title: string): Promise<Result<DesktopBoxState>> =>
    ipcRenderer.invoke(IPC.desktopBoxRenamePartition, { id, title }),
  desktopBoxRemovePartition: (id: string): Promise<Result<DesktopBoxState>> =>
    ipcRenderer.invoke(IPC.desktopBoxRemovePartition, id),
  desktopBoxCollapsed: (collapsed: boolean): Promise<Result<DesktopBoxState>> =>
    ipcRenderer.invoke(IPC.desktopBoxCollapsed, collapsed),
  desktopBoxPinned: (pinned: boolean): Promise<Result<DesktopBoxState>> =>
    ipcRenderer.invoke(IPC.desktopBoxPinned, pinned),
  desktopBoxOpen: (id: string): Promise<Result<DesktopBoxOpenResult>> =>
    ipcRenderer.invoke(IPC.desktopBoxOpen, id),
  desktopOpenOrganize: (): Promise<Result<null>> => ipcRenderer.invoke(IPC.desktopOpenOrganize),
  desktopPathForFile: (file: unknown): string => {
    try {
      return webUtils.getPathForFile(file as Parameters<typeof webUtils.getPathForFile>[0])
    } catch {
      return ''
    }
  },
  onDesktopBoxState: (listener: (state: DesktopBoxState) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: DesktopBoxState): void =>
      listener(state)
    ipcRenderer.on(IPC.desktopBoxChanged, handler)
    return () => ipcRenderer.removeListener(IPC.desktopBoxChanged, handler)
  },

  /* hosts：已并入代理页，只剩还原入口 */
  hostsRestore: (): Promise<Result<HostsApplyResult>> => ipcRenderer.invoke(IPC.hostsRestore),

  /* 数据库 */
  dbInstances: (): Promise<Result<DbInstance[]>> => ipcRenderer.invoke(IPC.dbInstances),
  dbSaveInstance: (input: DbInstanceInput): Promise<Result<DbInstance[]>> =>
    ipcRenderer.invoke(IPC.dbSaveInstance, input),
  dbRemoveInstance: (id: string): Promise<Result<DbInstance[]>> =>
    ipcRenderer.invoke(IPC.dbRemoveInstance, id),
  dbTest: (id: string): Promise<Result<DbTestResult>> => ipcRenderer.invoke(IPC.dbTest, id),
  dbCatalog: (id: string, database?: string): Promise<Result<DbCatalog>> =>
    ipcRenderer.invoke(IPC.dbCatalog, { id, database }),
  dbColumns: (id: string, schema: string, table: string): Promise<Result<DbColumn[]>> =>
    ipcRenderer.invoke(IPC.dbColumns, { id, schema, table }),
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
  ): Promise<Result<DbQueryResult>> =>
    ipcRenderer.invoke(IPC.dbQuery, { id, sql, ...(options ?? {}) }),
  dbDisconnect: (id: string): Promise<Result<null>> => ipcRenderer.invoke(IPC.dbDisconnect, id),
  dbPickFile: (): Promise<Result<string | null>> => ipcRenderer.invoke(IPC.dbPickFile),

  /* npm 源 */
  registryState: (): Promise<Result<RegistryState>> => ipcRenderer.invoke(IPC.registryState),
  registryTest: (): Promise<Result<RegistrySpeed[]>> => ipcRenderer.invoke(IPC.registryTest),
  registrySet: (url: string): Promise<Result<RegistryState>> =>
    ipcRenderer.invoke(IPC.registrySet, url),
  registryRestore: (): Promise<Result<RegistryState>> => ipcRenderer.invoke(IPC.registryRestore),
  onRegistryProgress: (listener: (tested: number, total: number) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, tested: number, total: number): void =>
      listener(tested, total)
    ipcRenderer.on(IPC.registryProgress, handler)
    return () => ipcRenderer.removeListener(IPC.registryProgress, handler)
  },

  /* 磁盘 */
  diskVolumes: (refresh?: boolean): Promise<Result<DiskVolumeInfo[]>> =>
    ipcRenderer.invoke(IPC.diskVolumes, Boolean(refresh)),
  diskList: (dir: string, showHidden?: boolean): Promise<Result<DiskListing>> =>
    ipcRenderer.invoke(IPC.diskList, { dir, showHidden: Boolean(showHidden) }),
  diskPickDir: (): Promise<Result<string | null>> => ipcRenderer.invoke(IPC.diskPickDir),
  diskPickDest: (): Promise<Result<string | null>> => ipcRenderer.invoke(IPC.diskPickDest),
  diskDelete: (paths: string[]): Promise<Result<DiskDeleteResult[]>> =>
    ipcRenderer.invoke(IPC.diskDelete, paths),
  diskRemoveOne: (path: string): Promise<Result<DiskDeleteResult>> =>
    ipcRenderer.invoke(IPC.diskRemoveOne, path),
  diskPlanMigrate: (source: string, destRoot: string): Promise<Result<MigratePlan>> =>
    ipcRenderer.invoke(IPC.diskPlanMigrate, { source, destRoot }),
  diskMigrate: (source: string, destRoot: string): Promise<Result<MigrateResult>> =>
    ipcRenderer.invoke(IPC.diskMigrate, { source, destRoot }),
  diskMigrateLog: (): Promise<Result<MigrateLogEntry[]>> => ipcRenderer.invoke(IPC.diskMigrateLog),
  diskRestore: (source: string): Promise<Result<MigrateResult>> =>
    ipcRenderer.invoke(IPC.diskRestore, source),
  diskHolders: (path: string): Promise<Result<FileHolder[]>> =>
    ipcRenderer.invoke(IPC.diskHolders, path),
  onDiskProgress: (listener: (path: string, done: number, total: number) => void): (() => void) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      path: string,
      done: number,
      total: number
    ): void => listener(path, done, total)
    ipcRenderer.on(IPC.diskProgress, handler)
    return () => ipcRenderer.removeListener(IPC.diskProgress, handler)
  },
  onDiskNodeSize: (listener: (item: DiskNodeSize) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, item: DiskNodeSize): void => listener(item)
    ipcRenderer.on(IPC.diskNodeSize, handler)
    return () => ipcRenderer.removeListener(IPC.diskNodeSize, handler)
  },
  diskClearCache: (): Promise<Result<{ entries: number }>> =>
    ipcRenderer.invoke(IPC.diskClearCache),
  /* 推荐清理 */
  diskSuggestions: (): Promise<Result<SuggestionScan>> => ipcRenderer.invoke(IPC.diskSuggestions),
  onSuggestionProgress: (listener: (done: number, total: number) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, done: number, total: number): void =>
      listener(done, total)
    ipcRenderer.on(IPC.diskSuggestionProgress, handler)
    return () => ipcRenderer.removeListener(IPC.diskSuggestionProgress, handler)
  },
  onSuggestionFound: (listener: (item: Suggestion) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, item: Suggestion): void => listener(item)
    ipcRenderer.on(IPC.diskSuggestionFound, handler)
    return () => ipcRenderer.removeListener(IPC.diskSuggestionFound, handler)
  },
  onDiskMeasureStart: (listener: (item: { root: string; path: string }) => void): (() => void) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      item: { root: string; path: string }
    ): void => listener(item)
    ipcRenderer.on(IPC.diskMeasureStart, handler)
    return () => ipcRenderer.removeListener(IPC.diskMeasureStart, handler)
  },

  /* 项目 */
  projectsScan: (roots?: string[]): Promise<Result<ProjectScan>> =>
    ipcRenderer.invoke(IPC.projectsScan, roots),
  projectsRefresh: (): Promise<Result<ProjectScan>> => ipcRenderer.invoke(IPC.projectsRefresh),
  projectsAddRoot: (): Promise<Result<ProjectScan>> => ipcRenderer.invoke(IPC.projectsAddRoot),
  projectsRemoveProject: (path: string): Promise<Result<ProjectScan>> =>
    ipcRenderer.invoke(IPC.projectsRemoveProject, path),
  projectsRun: (path: string, script: string): Promise<Result<ProjectRunResult>> =>
    ipcRenderer.invoke(IPC.projectsRun, { path, script }),
  projectsStop: (path: string): Promise<Result<null>> => ipcRenderer.invoke(IPC.projectsStop, path),
  onProjectOutput: (listener: (item: { path: string; line: string }) => void): (() => void) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      item: { path: string; line: string }
    ): void => listener(item)
    ipcRenderer.on(IPC.projectsOutput, handler)
    return () => ipcRenderer.removeListener(IPC.projectsOutput, handler)
  },
  onProjectFound: (listener: (item: ProjectInfo) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, item: ProjectInfo): void => listener(item)
    ipcRenderer.on(IPC.projectsFound, handler)
    return () => ipcRenderer.removeListener(IPC.projectsFound, handler)
  },
  onProjectProgress: (listener: (visitedDirs: number) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, item: { visitedDirs: number }): void =>
      listener(item.visitedDirs)
    ipcRenderer.on(IPC.projectsProgress, handler)
    return () => ipcRenderer.removeListener(IPC.projectsProgress, handler)
  },
  projectsCheck: (path: string): Promise<Result<RepoCheck>> =>
    ipcRenderer.invoke(IPC.projectsCheck, path),
  projectsPaths: (): Promise<Result<string[]>> => ipcRenderer.invoke(IPC.projectsPaths),
  projectsPorts: (): Promise<Result<RunningProjectService[]>> =>
    ipcRenderer.invoke(IPC.projectsPorts),

  /* 代理 */
  proxyState: (): Promise<Result<ProxyState>> => ipcRenderer.invoke(IPC.proxyState),
  proxyPreview: (input: ProxyEditInput): Promise<Result<ProxyPlan>> =>
    ipcRenderer.invoke(IPC.proxyPreview, input),
  proxyApplyEdit: (input: ProxyEditInput): Promise<Result<ProxyApplyResult>> =>
    ipcRenderer.invoke(IPC.proxyApplyEdit, input),
  proxyPlan: (profileId: string): Promise<Result<ProxyPlan>> =>
    ipcRenderer.invoke(IPC.proxyPlan, profileId),
  proxyApply: (profileId: string): Promise<Result<ProxyApplyResult>> =>
    ipcRenderer.invoke(IPC.proxyApply, profileId),
  proxyRestore: (): Promise<Result<ProxyApplyResult>> => ipcRenderer.invoke(IPC.proxyRestore),
  proxySaveProfile: (profile: ProxyProfile): Promise<Result<ProxyState>> =>
    ipcRenderer.invoke(IPC.proxySaveProfile, profile),
  proxyDeleteProfile: (id: string): Promise<Result<ProxyState>> =>
    ipcRenderer.invoke(IPC.proxyDeleteProfile, id),

  /* 剪贴板 */
  clipList: (): Promise<Result<ClipItem[]>> => ipcRenderer.invoke(IPC.clipList),
  clipCopy: (id: string): Promise<Result<null>> => ipcRenderer.invoke(IPC.clipCopy, id),
  clipRemove: (id: string): Promise<Result<ClipItem[]>> => ipcRenderer.invoke(IPC.clipRemove, id),
  clipTogglePin: (id: string): Promise<Result<ClipItem[]>> =>
    ipcRenderer.invoke(IPC.clipTogglePin, id),
  clipClear: (): Promise<Result<ClipItem[]>> => ipcRenderer.invoke(IPC.clipClear),
  clipTogglePause: (): Promise<Result<boolean>> => ipcRenderer.invoke(IPC.clipTogglePause),
  clipPaused: (): Promise<Result<boolean>> => ipcRenderer.invoke(IPC.clipPaused),
  clipImage: (thumb: string): Promise<Result<string>> => ipcRenderer.invoke(IPC.clipImage, thumb),
  clipReadText: (): Promise<Result<string>> => ipcRenderer.invoke(IPC.clipReadText),
  clipReadFull: (): Promise<Result<string>> => ipcRenderer.invoke(IPC.clipReadFull),
  onClipChanged: (listener: (items: ClipItem[]) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, items: ClipItem[]): void => listener(items)
    ipcRenderer.on(IPC.clipChanged, handler)
    return () => ipcRenderer.removeListener(IPC.clipChanged, handler)
  },

  /* 压缩包 */
  archiveList: (path: string): Promise<Result<ArchiveListing>> =>
    ipcRenderer.invoke(IPC.archiveList, path),
  archivePick: (): Promise<Result<string | null>> => ipcRenderer.invoke(IPC.archivePick),
  archiveExtractOne: (path: string, inner: string): Promise<Result<string>> =>
    ipcRenderer.invoke(IPC.archiveExtractOne, { path, inner }),
  archiveExtractAll: (path: string): Promise<Result<string>> =>
    ipcRenderer.invoke(IPC.archiveExtractAll, path),

  /* 文件索引与搜索 */
  indexStatus: (): Promise<Result<IndexStatus>> => ipcRenderer.invoke(IPC.indexStatus),
  indexBuild: (): Promise<Result<IndexStatus>> => ipcRenderer.invoke(IPC.indexBuild),
  indexSearch: (options: {
    keyword: string
    extensions?: string[]
    minSize?: number
    limit?: number
  }): Promise<Result<FileHit[]>> => ipcRenderer.invoke(IPC.indexSearch, options),
  contentSearch: (options: ContentSearchOptions): Promise<Result<ContentSearchResult>> =>
    ipcRenderer.invoke(IPC.indexContentSearch, options),
  contentSearchCancel: (): Promise<Result<null>> => ipcRenderer.invoke(IPC.indexContentCancel),
  duplicatesScan: (): Promise<Result<DuplicateScanResult>> =>
    ipcRenderer.invoke(IPC.indexDuplicates),
  onIndexProgress: (listener: (status: IndexStatus) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, status: IndexStatus): void =>
      listener(status)
    ipcRenderer.on(IPC.indexProgress, handler)
    return () => ipcRenderer.removeListener(IPC.indexProgress, handler)
  },

  /* 文件动作：打开、定位、复制路径 */
  fileOpen: (path: string): Promise<Result<null>> => ipcRenderer.invoke(IPC.fileOpen, path),
  fileReveal: (path: string): Promise<Result<null>> => ipcRenderer.invoke(IPC.fileReveal, path),
  revealPath: (path: string): Promise<Result<null>> => ipcRenderer.invoke(IPC.pathReveal, path),
  fileCopyPath: (path: string): Promise<Result<null>> => ipcRenderer.invoke(IPC.fileCopyPath, path),
  fileHash: (path: string): Promise<Result<FileHashResult>> =>
    ipcRenderer.invoke(IPC.fileHash, path),
  copyText: (text: string): Promise<Result<null>> => ipcRenderer.invoke(IPC.copyText, text),
  saveTextFile: (input: SaveTextInput): Promise<Result<SaveTextResult>> =>
    ipcRenderer.invoke(IPC.fileSaveText, input),
  saveXlsxFile: (input: SaveXlsxInput): Promise<Result<SaveXlsxResult>> =>
    ipcRenderer.invoke(IPC.fileSaveXlsx, input),
  dataPickFile: (): Promise<Result<DataFileContent | null>> => ipcRenderer.invoke(IPC.dataPickFile),
  dataReadFile: (path: string): Promise<Result<DataFileContent>> =>
    ipcRenderer.invoke(IPC.dataReadFile, path),
  dataPickXsd: (): Promise<Result<DataFileContent | null>> => ipcRenderer.invoke(IPC.dataPickXsd),
  dataPickSchema: (): Promise<Result<DataFileContent | null>> =>
    ipcRenderer.invoke(IPC.dataPickSchema),
  dataTailFile: (path: string): Promise<Result<DataTailResult>> =>
    ipcRenderer.invoke(IPC.dataTailFile, path),
  dataCsvOpen: (path: string): Promise<Result<CsvPagedInfo>> =>
    ipcRenderer.invoke(IPC.dataCsvOpen, path),
  dataCsvPage: (input: CsvPageInput): Promise<Result<CsvPageResult>> =>
    ipcRenderer.invoke(IPC.dataCsvPage, input),
  healthCheck: (): Promise<Result<HealthReport>> => ipcRenderer.invoke(IPC.healthCheck),
  healthSnapshot: (): Promise<Result<string>> => ipcRenderer.invoke(IPC.healthSnapshot),
  healthSnapshots: (): Promise<Result<HealthSnapshotSummary[]>> =>
    ipcRenderer.invoke(IPC.healthSnapshots),
  healthSnapshotSave: (): Promise<Result<HealthSnapshotSummary[]>> =>
    ipcRenderer.invoke(IPC.healthSnapshotSave),
  healthSnapshotDiff: (beforeId: string, afterId?: string): Promise<Result<HealthSnapshotDiff>> =>
    ipcRenderer.invoke(IPC.healthSnapshotDiff, { beforeId, afterId }),
  healthSnapshotRemove: (id: string): Promise<Result<HealthSnapshotSummary[]>> =>
    ipcRenderer.invoke(IPC.healthSnapshotRemove, id),
  netDiag: (target: string): Promise<Result<NetDiagnosis>> =>
    ipcRenderer.invoke(IPC.netDiag, target),
  tunnelStart: (input: TunnelStartInput): Promise<Result<TunnelSession>> =>
    ipcRenderer.invoke(IPC.tunnelStart, input),
  tunnelStop: (): Promise<Result<null>> => ipcRenderer.invoke(IPC.tunnelStop),
  tunnelStatus: (): Promise<Result<TunnelSession | null>> => ipcRenderer.invoke(IPC.tunnelStatus),
  tunnelPickDir: (): Promise<Result<string | null>> => ipcRenderer.invoke(IPC.tunnelPickDir),

  /* 设置与复制提示 */
  settingsGet: (): Promise<Result<Settings>> => ipcRenderer.invoke(IPC.settingsGet),
  settingsSet: (patch: Partial<Settings>): Promise<Result<Settings>> =>
    ipcRenderer.invoke(IPC.settingsSet, patch),
  shortcutsStatus: (): Promise<Result<ShortcutStatus[]>> => ipcRenderer.invoke(IPC.shortcutsStatus),
  onHintShow: (listener: (payload: CopyHintPayload) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: CopyHintPayload): void =>
      listener(payload)
    ipcRenderer.on(IPC.hintShow, handler)
    return () => ipcRenderer.removeListener(IPC.hintShow, handler)
  },
  hintLayout: (size: { width: number; height: number }): Promise<void> =>
    ipcRenderer.invoke(IPC.hintLayout, size),
  hintHover: (hovered: boolean): Promise<void> => ipcRenderer.invoke(IPC.hintHover, hovered),
  hintAction: (index: number): Promise<void> => ipcRenderer.invoke(IPC.hintAction, index),
  hintDismiss: (): Promise<void> => ipcRenderer.invoke(IPC.hintDismiss),
  onOpenTool: (listener: (request: OpenToolRequest) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, request: OpenToolRequest): void =>
      listener(request)
    ipcRenderer.on(IPC.panelOpenTool, handler)
    return () => ipcRenderer.removeListener(IPC.panelOpenTool, handler)
  },

  /* 系统视图 */
  sysServices: (): Promise<Result<ServiceItem[]>> => ipcRenderer.invoke(IPC.sysServices),
  sysStartup: (): Promise<Result<StartupItem[]>> => ipcRenderer.invoke(IPC.sysStartup),
  sysTasks: (): Promise<Result<ScheduledTask[]>> => ipcRenderer.invoke(IPC.sysTasks),
  sysApps: (): Promise<Result<InstalledApp[]>> => ipcRenderer.invoke(IPC.sysApps),
  sysAppsUninstall: (id: string): Promise<Result<null>> =>
    ipcRenderer.invoke(IPC.sysAppsUninstall, id),
  sysPidMap: (): Promise<Result<PidMapData>> => ipcRenderer.invoke(IPC.sysPidMap),

  certStores: (): Promise<Result<CertStore[]>> => ipcRenderer.invoke(IPC.certStores),
  certList: (store: string): Promise<Result<CertItem[]>> => ipcRenderer.invoke(IPC.certList, store),

  dockerStatus: (): Promise<Result<DockerStatus>> => ipcRenderer.invoke(IPC.dockerStatus),
  dockerList: (): Promise<Result<DockerContainer[]>> => ipcRenderer.invoke(IPC.dockerList),
  dockerStart: (name: string): Promise<Result<DockerContainer[]>> =>
    ipcRenderer.invoke(IPC.dockerStart, name),
  dockerStop: (name: string): Promise<Result<DockerContainer[]>> =>
    ipcRenderer.invoke(IPC.dockerStop, name),
  dockerInspect: (name: string): Promise<Result<string>> =>
    ipcRenderer.invoke(IPC.dockerInspect, name),
  dockerLogs: (name: string): Promise<Result<string>> => ipcRenderer.invoke(IPC.dockerLogs, name),
  dockerFollow: (name: string): Promise<Result<null>> => ipcRenderer.invoke(IPC.dockerFollow, name),
  dockerUnfollow: (): Promise<Result<null>> => ipcRenderer.invoke(IPC.dockerUnfollow),
  onDockerLog: (listener: (event: DockerLogEvent) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, event: DockerLogEvent): void =>
      listener(event)
    ipcRenderer.on(IPC.dockerLog, handler)
    return () => ipcRenderer.removeListener(IPC.dockerLog, handler)
  },

  /* Jenkins */
  jenkinsInstances: (): Promise<Result<JenkinsInstance[]>> =>
    ipcRenderer.invoke(IPC.jenkinsInstances),
  jenkinsSaveInstance: (input: JenkinsInstanceInput): Promise<Result<JenkinsInstance[]>> =>
    ipcRenderer.invoke(IPC.jenkinsSaveInstance, input),
  jenkinsRemoveInstance: (id: string): Promise<Result<JenkinsInstance[]>> =>
    ipcRenderer.invoke(IPC.jenkinsRemoveInstance, id),
  jenkinsJobs: (id: string, folderUrl?: string): Promise<Result<JenkinsJob[]>> =>
    ipcRenderer.invoke(IPC.jenkinsJobs, { id, folderUrl }),
  jenkinsTest: (id: string): Promise<Result<{ jobCount: number }>> =>
    ipcRenderer.invoke(IPC.jenkinsTest, id),
  jenkinsSearch: (id: string, keyword: string): Promise<Result<JenkinsSearchResult>> =>
    ipcRenderer.invoke(IPC.jenkinsSearch, { id, keyword }),
  jenkinsParams: (id: string, jobUrl: string): Promise<Result<JenkinsParam[]>> =>
    ipcRenderer.invoke(IPC.jenkinsParams, { id, jobUrl }),
  jenkinsBuild: (
    id: string,
    jobUrl: string,
    params: Record<string, string>
  ): Promise<Result<JenkinsBuildState>> =>
    ipcRenderer.invoke(IPC.jenkinsBuild, { id, jobUrl, params }),
  jenkinsWatch: (id: string, jobUrl: string, number?: number): Promise<Result<null>> =>
    ipcRenderer.invoke(IPC.jenkinsWatch, { id, jobUrl, number }),
  jenkinsStopWatch: (id: string, jobUrl: string): Promise<Result<null>> =>
    ipcRenderer.invoke(IPC.jenkinsStopWatch, { id, jobUrl }),
  jenkinsRestore: (id: string, jobUrl: string): Promise<Result<JenkinsRestore | null>> =>
    ipcRenderer.invoke(IPC.jenkinsRestore, { id, jobUrl }),
  jenkinsBuilds: (
    id: string,
    jobUrl: string,
    limit?: number
  ): Promise<Result<JenkinsBuildsResult>> =>
    ipcRenderer.invoke(IPC.jenkinsBuilds, { id, jobUrl, limit }),
  jenkinsBuildLog: (id: string, jobUrl: string, number: number): Promise<Result<JenkinsBuildLog>> =>
    ipcRenderer.invoke(IPC.jenkinsBuildLog, { id, jobUrl, number }),
  jenkinsAbort: (id: string, jobUrl: string, number: number): Promise<Result<null>> =>
    ipcRenderer.invoke(IPC.jenkinsAbort, { id, jobUrl, number }),
  onJenkinsBuild: (listener: (event: JenkinsBuildEvent) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, event: JenkinsBuildEvent): void =>
      listener(event)
    ipcRenderer.on(IPC.jenkinsBuildChanged, handler)
    return () => ipcRenderer.removeListener(IPC.jenkinsBuildChanged, handler)
  },
  onJenkinsLog: (listener: (event: JenkinsLogEvent) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, event: JenkinsLogEvent): void =>
      listener(event)
    ipcRenderer.on(IPC.jenkinsLog, handler)
    return () => ipcRenderer.removeListener(IPC.jenkinsLog, handler)
  },

  windowMinimize: (): Promise<void> => ipcRenderer.invoke(IPC.windowMinimize),
  windowToggleMaximize: (): Promise<void> => ipcRenderer.invoke(IPC.windowToggleMaximize),
  windowClose: (): Promise<void> => ipcRenderer.invoke(IPC.windowClose),
  onWindowMaximized: (listener: (maximized: boolean) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, maximized: boolean): void =>
      listener(maximized)
    ipcRenderer.on(IPC.windowMaximized, handler)
    return () => ipcRenderer.removeListener(IPC.windowMaximized, handler)
  }
}

contextBridge.exposeInMainWorld('toolset', toolset)
