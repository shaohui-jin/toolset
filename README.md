# 工具集

Windows 桌面开发工具集。托盘常驻，`Alt+Space` 随时呼出。把日常要反复开网页、开终端才能做的事收进一个面板。

所有计算都在本机完成，不上传任何数据，不需要登录。Jenkins 与数据库那两页会连你自己的服务器，凭据加密留在本机。

Electron + Vue 3 + TypeScript，打包成 NSIS 安装包，内置自动更新。

## 功能

侧栏按用途分五组，共 11 个工具。前两组是「随手就用」的横切能力，不涉及任何具体项目；后面是开发环境相关的。

### 剪贴板

关掉窗口也在记录。密码、私钥、Token 不会被记下。

主进程每 500ms 轮询一次剪贴板，连续相同的内容不重复记。支持搜索、置顶、一键回填。文本存 JSON，图片单独存文件并去重。敏感内容按真实凭据格式判定（PEM 私钥头、`ghp_` / `xoxb-` / `sk-` / `AKIA` 前缀、JWT、`password=xxx` 这类键值对），命中就跳过不记。

![剪贴板](docs/screenshots/01-clipboard.png)

### 文件搜索

索引在后台建好，搜的是文件名。26 万条索引下，一次查询 10ms 出结果。

启动后异步扫用户目录与各盘根，跳过 `node_modules`、`.git`、`Windows` 这些目录。索引只存路径与元信息，不存内容。支持按扩展名筛选、最小体积筛选。

![文件搜索](docs/screenshots/02-filesearch.png)

### 压缩包

不解压就能看内部结构，挑一个文件单独提取。也可以直接把包拖进窗口。

用 Windows 自带的 `tar.exe`（能读 zip），不额外引依赖。7z 需要外部程序，检测不到会明说而不是报错。

![压缩包](docs/screenshots/03-archive.png)

### 项目

一屏看各个项目的状态，直接跑 `package.json` 里的脚本。

手动添加目录，扫出的项目追加进清单，重复的不会再加。每个项目显示包管理器、git 分支、未提交改动数、Node 要求、依赖是否已安装。点开卡片列出所有脚本，点一下就运行，输出实时流到页面上。

展开项目可以点「就绪检查」，回答的是「这个仓库现在能不能直接干活」：Node 版本是否满足 `.nvmrc` / `engines.node`、包管理器与 lockfile 是否一致、依赖是否比 lockfile 旧、`.env.example` 里哪些键在 `.env` 里缺、有多少提交没推送。只给建议，不自动装依赖也不改 `.env`。

只读不写：不动项目里的任何文件，脚本名由主进程从磁盘校验，不接受任意命令。

![项目](docs/screenshots/04-projects.png)

### Jenkins

选 job、填参数、点构建，不用开网页。

地址、用户名、API Token 配一次就存在本机，Token 用系统加密（Windows 上是 DPAPI），只留在主进程里，页面永远拿不到明文。job 按文件夹层级浏览，参数表单由 Jenkins 自己给出的定义生成，构建时能看到排队原因、构建进度和实时日志，结束时弹系统通知。

构建历史可以翻最近若干次，点开任意一次看当时的完整日志 —— 走只读接口，不会打断正在跟进的那次构建。

![Jenkins](docs/screenshots/05-jenkins.png)

### 数据库

连 PostgreSQL / MySQL / MariaDB / SQL Server / SQLite / MongoDB，浏览库表、跑 SQL、可视化筛选。

一条硬原则：**不解析用户写的 SQL**，原样透传给数据库。数据库最懂自己的方言，自己写解析器对各家支持不全，遇到复杂语句反而会拦住执行。可视化只负责生成语句并显示出来 —— 看得见才能信，生成的 SQL 始终摆在下面，能改、能复制、能继续手写。

筛选条件按**组内 AND、组间 OR** 组织。扁平列表加 OR 开关会被 SQL 优先级咬（`A AND B OR C` 实际是 `(A AND B) OR C`），结构上限制成两层就没歧义，生成的 SQL 也总是显式加括号，和界面上的分组一一对应。

值一律走参数化占位符，不拼进 SQL 字符串。数字列用「包含」时先把列 CAST 成文本再 LIKE —— 不转的话 Postgres 报 `operator does not exist: bigint ~~ unknown`，MySQL 则会把 `912` 当成含「1」命中。底部「执行的 SQL」显示内联值后的完整语句，并标注参数是绑定传的。

表名必须 schema 与 name 分开传，不拼成 `schema.table` 再 split —— `flyway_release_history_v2.2.0` 这类含点号的表名会被拆错。

![数据库](docs/screenshots/06-database.png)

### 端口与服务

端口、服务、启动项、计划任务、已装软件，合成一页。

**端口**与**服务**通过 PID 关联：端口行上标出这个进程对应哪个服务（`svchost · RpcSs、RpcEptMapper`），服务行上标出这个服务占着哪些端口（`CDPSvc · 5040`）。两页以前各持有半个答案，要回答「3306 是谁占的」得来回切。

端口部分支持列表与进程树两个视图。树按父子关系展示 `pnpm → node → esbuild` 这条链路，用来回答「这个 3000 到底是谁拉起来的」。树的父子关系与启动命令行来自 `Win32_Process`，命令行里的 `--token=` 之类会被打码；命令行里出现项目清单中的目录时，行上会标出属于哪个仓库。

树默认勾选「只看开发进程」，隐藏 `C:\Windows` 下的系统进程 —— 它们的端口号小、排得靠前，会盖住要找的 node / java。

结束的是整个进程 —— 同一 PID 占了多个端口时会一起释放。系统关键进程受保护，不会误杀。还能选「结束整棵子树」，按「深的先、浅的后」的顺序结束，避免先杀父进程后子进程变成孤儿继续占着端口。

服务、启动项、计划任务、已装软件四块里，**最有价值的输出是残留**：启动项指向的文件已不存在、软件安装目录已被删、服务可执行文件没了。这些在 Windows 设置里看不到，但会让机器越用越慢。残留项排在最前面并标红。

![端口与服务](docs/screenshots/07-local.png)

### Node 版本

列出 nvm 已安装的所有版本，一键切换、安装、卸载。

镜像可切换，并能看到各镜像实际的最新版本 —— npmmirror 的 `latest` 长期停在旧版本，直接用它装新版本会被 nvm 判定成「未发布」。

![Node 版本](docs/screenshots/08-node.png)

### 代理

系统代理、git 代理、npm 代理、npm 源、hosts 五项一起管，各自独立。双击某一行只改那一行，不动的保持原样。

应用前先看「当前值 → 目标值」的逐行差异，确认后才写入。全部在用户配置里（注册表 HKCU、`~/.gitconfig`、`~/.npmrc`），不需要管理员权限，也不弹 UAC —— 只有写 hosts 需要提权，会单独弹确认。

第一次写入前自动记下三处原值，之后可以「恢复备份」回到动手之前。系统代理存的是完整原始状态，所以「关着但留了地址」这种配置也能原样还原。npm 源可以测速后一键切换，只改 `~/.npmrc` 里的 `registry` 一行。环境变量只展示不写 —— 它只影响新开的进程，改了容易让人误判「为什么没生效」。

![代理](docs/screenshots/09-env.png)

### 磁盘清理

左边是推荐清理，右边是磁盘浏览，两边并行，不用来回切。

推荐清理按规则表点名已知安全可删的位置：npm/pnpm 缓存、构建缓存、IDE 缓存、旧版本残留、临时文件、回收站。每条都标出体积、文件数、风险等级和「删了会怎样」。

磁盘浏览可以逐层看任意目录，看到每项的真实体积后再决定删什么。删除不可恢复，不进回收站，动手前会列清将要删掉什么。同卷还可以把大目录迁移到别的盘，用 junction 接回来。

剩余空间实时读取，删完立刻能看到涨了多少。

![磁盘清理](docs/screenshots/10-disk.png)

### 图片压缩

转 webp 或限制宽度，原图不动，输出到同目录的 `.min` 文件。支持批量投放、点图预览。

![图片压缩](docs/screenshots/11-image.png)

## 技术栈

|        |                               |
| ------ | ----------------------------- |
| 运行时 | Electron 45.7.0               |
| 构建   | electron-vite 6.0.0           |
| 界面   | Vue 3.5.47 + TypeScript 5.9.3 |
| 打包   | electron-builder（NSIS）      |
| 更新   | electron-updater              |

零运行时依赖的原则只对界面成立：数据库驱动（`pg` / `mysql2` / `tedious` / `mongodb`）是必须的，其余全部用 Node 与 Windows 自带能力实现。

## 形态

应用不是「打开—用完—关掉」的窗口，而是常驻托盘的面板：

- 关窗口只是隐藏，剪贴板监听与文件索引继续工作
- `Alt+Space` 从任何程序呼出，按 `Esc` 或再按一次隐藏
- 只有托盘菜单里的「退出」才真正结束进程
- 呼出时按鼠标所在屏幕居中，多显示器下不会跑到另一块屏

`Alt+Space` 被输入法或其它程序占用时会自动退回 `Ctrl+Alt+Space`，再失败就只留托盘入口，不让应用起不来。

默认面板 1160×760，小屏上按工作区收一下留 40px 边距。

## 本地开发

```bash
npm install
npm run dev        # 开发模式，热更新
npm run verify     # 格式 + lint + 类型 + 钩子单测 + 纯函数单测 + 构建
npm run pack:win   # 打 Windows 安装包，产物在 release/
npm run pack:dir   # 只出免安装目录，验证更快
```

## 加一个工具页

页面不再靠 `App.vue` 里的 `v-if` 链，而是注册表驱动。加一页只改两处：

1. 写页面组件 `src/renderer/src/pages/FooPage.vue`
2. 在 [src/renderer/src/tools/index.ts](src/renderer/src/tools/index.ts) 的 `tools` 数组里加一条

```ts
{
  id: 'foo',
  name: 'Foo',
  hint: '一句话说明这页干什么',
  group: '环境',
  icon: 'foo',                                  // 到 tools/icons.ts 里补形状
  load: () => import('../pages/FooPage.vue')    // 动态 import，不进首屏
}
```

侧栏、面包屑、懒加载都会自动生效。图标用数据描述（`path` / `circle` / `rect`），不再往模板里堆 `v-else-if`。

## 几处值得一提的设计

**SQL 生成只有一份。** 放在 `src/shared/db-sql.ts`，主进程与渲染进程共用。之前两边各写一份已经漂移过：渲染进程漏了通配符转义，Postgres 的 `::text` 转换只在主进程那份里有，而实际执行走的是渲染进程拼的语句。

**浮层一律 Teleport 到 body。** 下拉与补全面板都挂在 body 下用 `position: fixed`。页面外层 `.content` 带 `backdrop-filter`，它会让后代 `position: fixed` 的包含块变成自己而不是视口 —— 坐标基准一错，面板就整体偏到容器外面去了。祖先的 `overflow: hidden` 也会把绝对定位的子元素裁掉。

**输入用真实 input，不接管 keydown。** 可搜索下拉把输入框透明盖在触发器上，靠 `v-model` 收字符。纯 `keydown` 拼字符串拿不到输入法的 composition 事件，中文过滤会失效，而表名、连接名都是中文。

**测试覆盖纯函数，不测 UI。** 方言拼装、危险语句检测、环境检查这些「算错了没人看得出来」的部分有单测；界面靠实机验证。

## 发布

改 `package.json` 的 `version`，push 到 master，GitHub Actions 自动打包并把安装包挂到 Release。

tag 在打包成功之后才推，任何一步失败都不会留下 tag，重跑即可，不浪费版本号。

细节见 [docs/发布与更新.md](docs/发布与更新.md)。
