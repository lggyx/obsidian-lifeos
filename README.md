# obsidian-lifeos

按个人使用习惯定制的 Obsidian LifeOS 插件，提供侧栏仪表盘、Google 日历与待办、仓库笔记快捷入口、收集箱统计和 GitHub 同步。

> 当前版本为 0.1.0，功能与同步逻辑仍在完善中，暂不适合直接作为通用插件分发。

## 功能

- 侧栏 LifeOS 仪表盘：显示日期、今日日程、待办、快速入口和收集箱数量。
- Google Calendar：通过 OAuth 授权，读取所选日历的今日日程。
- Google Tasks：读取待办并在 Obsidian 中标记完成；该操作会修改 Google Tasks 中的任务。
- GitHub 同步：通过 GitHub Git Data API 将 vault 变更和删除推送到指定分支，可选择定时自动同步。
- 快捷入口：打开想法速记、项目索引、组织索引、个人档案、项目库和时间线。

## 环境要求

- Obsidian 1.5.0 或更高版本。
- Node.js 和 npm，用于安装依赖与构建。
- Google 功能需要桌面环境中的 OAuth 授权流程；目前有 Electron 和 Node.js 运行时依赖，移动端尚未适配，虽然 `manifest.json` 暂未标记为仅桌面端。
- GitHub 同步需要 fine-grained Personal Access Token，授予目标仓库 **Contents: Read and write** 权限。

## 本地安装

克隆仓库并构建插件：

```bash
git clone https://github.com/lggyx/obsidian-lifeos.git
cd obsidian-lifeos
npm ci
npm run build
```

将以下三个文件复制到目标 vault 的 `.obsidian/plugins/lifeos/` 目录：

- `main.js`
- `manifest.json`
- `styles.css`

在 Obsidian 的“设置 → 第三方插件”中启用 LifeOS。首次加载会打开右侧 LifeOS 面板，也可以通过功能区图标或“打开 LifeOS”命令打开。

仓库的 `npm run deploy` 是作者机器上的快捷部署命令，会构建并复制到固定的本地 vault，然后调用本机 Obsidian CLI 重载插件。其他环境请修改 `package.json` 中的 vault 路径后再使用。

## Google 配置

1. 在 Google Cloud Console 创建项目，启用 **Google Calendar API** 和 **Google Tasks API**。
2. 配置 OAuth 同意屏幕，并将当前 Google 账号添加为测试用户（如适用）。
3. 创建类型为“桌面应用”的 OAuth 客户端。
4. 在 LifeOS 设置中填写 Client ID 和 Client Secret。
5. 点击“授权 / 重新授权”，在浏览器中完成授权。插件通过随机本地端口接收 OAuth 回调，目前超时为 120 秒。
6. 日历 ID 每行一个，留空使用主日历 `primary`；授权后可获取日历 ID 列表。任务列表 ID 可留空，此时读取列表中的第一个任务列表。

日历刷新和待办列表读取使用 Google API。Google 授权 token 使用 `localStorage` 保存；插件配置中的 Client ID、Client Secret 和 GitHub token 通过 Obsidian 的插件数据机制保存在本地 `.obsidian/plugins/lifeos/data.json`，不会由本仓库提交，也不会被插件同步到 GitHub。

## GitHub 同步配置

1. 准备目标 GitHub 仓库及可写 token，在插件设置中填写仓库所有者、仓库名和分支，默认目标为 `lggyx/life-os` 的 `main` 分支。
2. 点击“检查远端”验证仓库及分支。已存在的分支才可使用，插件不会自动创建目标仓库或分支。
3. 在仪表盘中点击“推送到 GitHub”，确认弹窗中显示的新增/修改和删除数量后再执行。
4. 如需定时同步，显式开启“自动同步”。自动同步不会在每次推送前再次确认，请谨慎开启。

同步采用文件快照对比，并非调用本地 Git。首次同步会把扫描范围内的全部文件视为新增文件，因此请先确认远端内容、同步范围和删除列表，必要时先备份 vault。

插件内置忽略 `.git/`、`node_modules/`、收集箱、部分 Obsidian 工作区文件、同步快照以及所有插件的 `data.json`。大于 10 MB 的文件会跳过。插件还简化支持 vault 根目录 `.gitignore` 中的精确路径、目录前缀、`*.ext` 等规则，不兼容完整 Git 语义，也不支持否定规则。默认不会同步收集箱 `07-收集箱/`。

**这是单向、非交互式推送，不是完整的 Git 客户端：不会自动拉取或合并远端修改，也无法解决多设备冲突。不要将多台设备同时对同一分支的自动同步视为可靠协作方案。**

同步记录会追加到 vault 根目录的 `AUDIT-LOG.jsonl`，其中包含设备名、目标仓库、操作结果与错误信息。

## 笔记路径约定

内置快捷入口目前使用以下 vault 路径，对应文件不存在时请自行创建：

```text
03-记录/想法.md
01-项目/_索引.md
02-组织/_索引.md
04-档案/身份.md
01-项目/项目.base
08-画板/项目时间线.canvas
07-收集箱/待整理/
```

“今日聚焦”的输入框目前仅用于临时展示，输入内容不会保存到笔记。

## 开发

```bash
npm run dev       # 开发构建，包含内联 sourcemap
npm run build     # 生产构建
npm run typecheck # TypeScript 检查
```

核心代码在 `src/`：

```text
src/main.ts       插件生命周期、设置和同步流程
src/view.ts       仪表盘、日程及待办交互
src/google.ts     Google OAuth、Calendar 和 Tasks API
src/github.ts     GitHub Git Data API 同步
src/tracker.ts    文件扫描、忽略规则和同步快照
src/settings.ts   设置界面
```

`main.js` 是 esbuild 生成的构建产物，与 `node_modules` 一样不会提交到仓库。

## 隐私与安全

- 不要将真实 token、Client Secret、插件 `data.json` 或本地授权缓存提交到仓库。
- GitHub 同步会覆盖远端对应路径的当前内容；勾选删除的本地文件也会从远端移除。
- 审计日志不包含文件内容，但包含仓库名称、设备名、操作时间与错误信息。
