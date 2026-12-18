# 工具集

Windows 桌面开发工具集。把日常开发中反复要开的终端命令收进一个窗口：看端口、切 Node 版本、清缓存、跑项目脚本、打包。

所有计算都在本机完成，不上传任何数据，不需要登录。Jenkins 那页会连你自己的服务器，凭据加密留在本机。

Electron + Vue 3 + TypeScript，打包成 NSIS 安装包，内置自动更新。

## 功能

侧栏按用途分四组，共 8 个工具。

### 项目

一屏看各个项目的状态，直接跑 `package.json` 里的脚本。

手动添加目录，扫出的项目追加进清单，重复的不会再加。每个项目显示包管理器、git 分支、未提交改动数、Node 要求、依赖是否已安装。点开卡片列出所有脚本，点一下就运行，输出实时流到页面上。

只读不写：不动项目里的任何文件，脚本名由主进程从磁盘校验，不接受任意命令。

![项目](docs/screenshots/01-projects.png)

### Jenkins

选 job、填参数、点构建，不用开网页。

地址、用户名、API Token 配一次就存在本机，Token 用系统加密（Windows 上是 DPAPI），只留在主进程里，页面永远拿不到明文。job 按文件夹层级浏览，参数表单由 Jenkins 自己给出的定义生成，构建时能看到排队原因、构建进度和实时日志，结束时弹系统通知。

![Jenkins](docs/screenshots/07-jenkins.png)

### 端口

查看本机所有监听端口，以及占用它们的进程。支持按端口、PID、进程名查找并结束。

结束的是整个进程——同一 PID 占了多个端口时会一起释放。系统关键进程受保护，不会误杀。

![端口](docs/screenshots/02-ports.png)

### Node 版本

列出 nvm 已安装的所有版本，一键切换、安装、卸载。

镜像可切换，并能看到各镜像实际的最新版本——npmmirror 的 `latest` 长期停在旧版本，直接用它装新版本会被 nvm 判定成「未发布」。

![Node 版本](docs/screenshots/03-node.png)

### npm 源

测速后一键切换 registry。只改 `~/.npmrc` 里的 `registry` 一行，其他配置原样保留。

切换前自动备份，出问题可以恢复上次配置。

![npm 源](docs/screenshots/04-registry.png)

### 磁盘清理

按规则表点名已知安全可删的位置：npm/pnpm 缓存、构建缓存、IDE 缓存、旧版本残留、临时文件、回收站。

也可以逐层浏览任意目录，看到每项的真实体积后再决定删什么。删除不可恢复，不进回收站，动手前会列清将要删掉什么。

剩余空间实时读取，删完立刻能看到涨了多少。

![磁盘清理](docs/screenshots/05-disk.png)

### 图片压缩

转 webp 或限制宽度，原图不动，输出到同目录的 `.min` 文件。

![图片压缩](docs/screenshots/06-image.png)

### hosts

常用域名映射一键切换。只改自己那一段托管块，其他内容一个字都不动。写入需要管理员权限，会弹系统确认框。

## 技术栈

|        |                               |
| ------ | ----------------------------- |
| 运行时 | Electron 45.7.0               |
| 构建   | electron-vite 6.0.0           |
| 界面   | Vue 3.5.47 + TypeScript 5.9.3 |
| 打包   | electron-builder（NSIS）      |
| 更新   | electron-updater              |

## 本地开发

```bash
npm install
npm run dev        # 开发模式，热更新
npm run verify     # 格式 + lint + 类型 + 钩子单测 + 构建
npm run pack:win   # 打 Windows 安装包，产物在 release/
npm run pack:dir   # 只出免安装目录，验证更快
```

## 发布

改 `package.json` 的 `version`，push 到 master，GitHub Actions 自动打包并把安装包挂到 Release。

tag 在打包成功之后才推，任何一步失败都不会留下 tag，重跑即可，不浪费版本号。

细节见 [docs/发布与更新.md](docs/发布与更新.md)。
