# obsidian-lifeos

按个人使用习惯定制的 Obsidian LifeOS 插件，提供统一可视化面板、Google 日历与待办、GitHub 同步和 AI 记录助手。

> 当前版本为 0.3.15。插件仓库公开用于分发源码与 Release；个人 vault 仓库保持私有。

## 配置教程

- [Google 配置教程](docs/google-setup.md)：Google Cloud 项目、OAuth 客户端、授权流程
- [GitHub 配置教程](docs/github-setup.md)：Token 创建、仓库配置、同步行为说明

## 功能

- 统一 LifeOS 面板：概览、待办四象限、日/周/月/年时间视图、项目甘特图、画板预览、AI 录入。
- 概览数据面板：近 7 天时间轴（会议蓝色、待办橙色、其他活动绿色）、按象限分组的具体待办（勾选完成或点击标题跳转）、本月月历、仓库近况与同步状态。
- Google 日历与待办：桌面 OAuth 授权读取；待办截止时间会进入时间轴；支持本地缓存与离线修改队列；可配置代理地址、手动导入 refresh token、一键验证授权可用性（见 [Google 配置教程](docs/google-setup.md)）。
- GitHub 同步：三方合并、只推送、只拉取、变更详情与远端更新时间保护；支持定时同步与模式配置。同步范围是笔记目录与 `.lifeos` 数据，`.obsidian` 配置目录（插件代码、BRAT、界面状态）不参与同步，插件代码只通过 BRAT / Release 更新。
- 项目与组织：甘特图只展示有明确日期的项目；未设截止日期的项目归入“时间待定 / 进行中”卡片，可标注 `timing: undated` 或 `timing: estimated`。组织按 `type` 分组，显示关联项目与进行中数量。
- 移动端：只读设备，只从 GitHub 拉取数据（日程、待办、笔记），不推送任何改动；桌面/移动均使用 Obsidian 官方 API。

## 环境要求

- Obsidian 1.5.0 或更高版本。
- Node.js 和 npm，仅用于在电脑上构建插件；通过 BRAT 安装无需本地构建。
- Google 功能需要桌面环境中的 OAuth 授权流程（移动端不支持授权，见下方移动端说明）。
- GitHub 同步需要 fine-grained Personal Access Token，授予目标仓库 **Contents: Read and write** 权限。

### Google 数据与离线修改

- 桌面端授权 Google 后，日历与待办会定期（默认 60 分钟，可在设置中调整）写入 vault 的 `.lifeos/google-cache.json`，并随 GitHub 同步到移动端；手机端只读展示。
- 移动端是只读设备：不提供完成任务、新建日程/待办、AI 录入，也不会把本地改动推送到 GitHub。这些操作请在桌面端完成，桌面同步后在手机上「拉取远端」即可看到。拉取时本地与远端不一致一律以远端为准，本地版本先备份到 `.lifeos/backups/<时间戳>/`。
- 带截止时间的 Google Tasks 会作为全天事件进入时间视图与概览时间轴；不设时间的任务仍只在待办里显示。
- 四象限归类保存在 vault 的 `.lifeos/task-quadrants.json`（任务 ID 到象限的映射），随 GitHub 同步，桌面端写入、移动端只读。归类不写回 Google。
- 桌面端拖拽或用快捷键归类后，卡片立即移到新象限，并自动按设置的同步模式同步一次，待办页就地显示结果（同步中 / 已同步到远端 / 已保存在本地但未推送及原因）。完成任务、带象限新建待办同样会触发。连续操作时会排队合并，不会与正在进行的同步冲突。手动刷新按钮仍然保留。
- 四象限卡片点击简介即可编辑，桌面端直写 Google；所有修改先本地记录，网络不可用时排队，恢复后自动补写。

### 本地优先的 ICS 日历

- 日程镜像保存在 vault 的 `.lifeos/calendar.ics`（iCalendar 标准格式），任务保存在 `.lifeos/tasks.ics`（VTODO），两者都随 GitHub 同步到其他设备。
- 桌面端全量同步所有选定日历的历史日程（分页拉取）和所有任务（含已完成），不限于前后一年。
- 读取日程时优先读本地 ICS，通常是毫秒级；只有手动刷新或后台同步才访问 Google，代理延迟不会影响界面操作。
- 桌面端刷新时把 Google 日程合并进 ICS；AI 创建的日程先写入 ICS，再尝试回写 Google，失败则进入修改队列，等桌面端处理。
- 手机端直接读 ICS 展示日程；手机上不新增日程。
- 计时事件统一以 UTC（`DTSTART:...Z`）写入 ICS，全天事件使用 `VALUE=DATE`，跨设备不会因时区不同而漂移；写入 Google 时统一转换为 RFC3339 并带本地时区。
- 合并保护：只有 Google 拉取完整、未回退、未达到结果上限时才用远端结果替换镜像；代理断开或结果截断时只合并不删除，避免旧事件被误删。
- 操作前可备份 `.lifeos/backups/<时间戳>/`（包含 ICS、Google 缓存与修改队列）；backups 目录只在本地保留，不进入 GitHub。
- 当前版本只做单次日程的双向同步，重复事件（RRULE）与删除操作仍以 Google/外部客户端为准，避免有损往返。

### AI 助手

插件内置 AI 录入，调用 OpenAI 兼容的 Chat Completions 接口（OpenAI / DeepSeek / OpenRouter / 本地代理等）。概览页提供 AI 录入卡片；在设置页填写接口地址、API Key 和模型后，可以用自然语言记录笔记或创建待办：

- 模型只负责把话整理成动作，执行前会在面板中列出待执行操作，需要你点“执行”确认。
- 支持随消息附加图片、PDF、视频、文本等文件，也支持直接把剪贴板图片粘贴到输入框；模型会读取内容再整理，是否支持某种文件取决于你配置的模型。
- 用户明确说“日程/会议/安排到日历”时，AI 会生成创建日程动作；需要 Google 日历写权限（当前授权范围是只读，实际创建会被 Google 拒绝）。不重新授权的情况下，会退化为带时间的待办提醒，同样会显示在时间轴。
- 支持追加笔记（默认 `03-记录/想法.md`）、新建笔记、创建 Google 待办（含截止日期与象限）。
- 桌面端直接写 Google Tasks；移动端为只读，不提供 AI 录入。
- 注意：你输入的文本会发送到你配置的 AI 服务商，API Key 只存在本机插件配置中。

### 通过 BRAT 安装（手机/桌面均可）

1. 在 Obsidian 的社区插件市场安装并启用 **BRAT**（Beta Reviewers Auto-update Tool）。
2. 打开 BRAT 设置，点击 **Add Beta plugin**，输入 `lggyx/obsidian-lifeos`，确认添加。
3. 在第三方插件列表中启用 **LifeOS**。之后插件有新版本时 BRAT 会自动更新。

### 移动端

插件已改为使用 Obsidian 官方 API（Vault Adapter + requestUrl），桌面与移动端都可以加载。移动端目前的能力边界：

- 只读查看：从 GitHub 拉取的日程、待办、笔记，以及项目组织甘特图、画板预览、四象限待办界面。写操作（完成任务、新建日程/待办、AI 录入）只在桌面端提供。
- Google 日历/待办：移动端不支持 OAuth 授权，只读展示。桌面端把全部历史日程与任务写入 `.lifeos/` 下的 ICS 与快照，手机从 GitHub 拉取后展示；拉取时本地与远端不一致以远端为准（本地版本先备份到 `.lifeos/backups/`）。桌面端启动约 5 秒后会自动刷新快照。
- 手机端有独立布局：紧凑顶栏与图标刷新按钮、双列统计卡、单列全宽的时间轴与月历、全宽待办象限与仓库卡片；待办页的月/周/年视图统一为“紧凑月历 + 点选日期查看当天日程”，日程名称完整显示。只读模式下不渲染 AI 录入、快速新增、勾选框、拖拽提示与危险操作，底部留出系统悬浮工具栏的空间。
- 安装方式：把 `main.js`、`manifest.json`、`styles.css` 复制到手机 vault 的 `.obsidian/plugins/lifeos/` 目录（Android 可用文件管理器，iOS 通过「文件」App 拷入 Obsidian 文件夹），然后在 Obsidian 移动端「设置 → 第三方插件」中启用。注意从 GitHub 下载 Release 附件或自行构建，手机上没有构建环境。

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

首次加载会打开统一 LifeOS 面板，默认停在概览页；可通过功能区图标或“打开 LifeOS”命令调出，之后可自由拖动到任意位置。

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
3. 在仪表盘中点击“同步到 GitHub”。插件会自动拉取远端改动、合并本地改动后一起提交。
4. 点击“查看变更详情”可以逐文件查看本地与远端的差异：每个文件标注变更类型（本地新增/修改/删除、远端新增/修改/删除），文本文件可展开逐行 diff（新增行绿色、删除行红色、统计行数），二进制文件标注不可对比。
5. 如需定时同步，显式开启“自动同步”。自动同步不会在每次推送前再次确认，请谨慎开启。

### 三方合并与冲突处理

同步基于“上次同步基准 commit”做三方合并，而不是简单覆盖：

- 只有一侧改过的文件，自动采用改动一侧（本地改动上传、远端改动拉取到本地）。
- 双方改了同一文件的不同段落时，行级自动合并两侧改动。
- 双方把同一段改成不同内容、双方各自新增同名文件、一方删除另一方修改、二进制文件双方都改——这些情况会进入冲突处理。
- 冲突会在 Obsidian 内弹出合并窗口，逐文件显示共同基准、本地版本、远端版本和可编辑的合并结果；可以选择“用本地版本”“用远端版本”“双方各存一份”（本地版本另存为 `.conflict-<设备>-<时间>` 副本），或直接编辑合并结果。删除/修改冲突提供“恢复文件”“确认删除”两个动作。
- 全部冲突处理完并确认后才会推送；未处理完成不会产生任何远端写入。
- 推送使用 GitHub Git Data API 的 fast-forward 更新：如果推送瞬间远端又被其他设备推进，本次推送会被拒绝并提示重新同步，不会覆盖对方提交。
- 首次建立基准时会明确提示“以本地为准”，需要确认后才继续。

同步基准 commit 保存在插件设置中（`lastSyncedCommit`），清空它可以在下次同步时重建基准。

### 强制覆盖（危险操作）

设置页底部的“强制以本地覆盖远端”会用本地完整文件集替换远端分支内容：

1. 覆盖前先把远端当前内容备份到固定分支 `lifeos-backup/<设备>`。该分支已存在时直接覆盖其指向的内容，不按时间累积新分支，仓库里始终只有 `main` 加每设备一个备份分支。
2. 需要在弹窗中输入仓库名确认，每次操作都要确认，没有“记住选择”。
3. 该操作只能手动触发，自动同步永远不会调用它。
4. 若远端分支设置了保护规则，服务端会拒绝覆盖，插件如实提示错误，不做绕过。

### 同步范围与限制

插件内置忽略 `.git/`、`node_modules/`、收集箱、Obsidian 工作区文件（`workspace.json` / `workspace-mobile.json`）、缓存、同步快照以及所有插件的 `data.json`。大于 10 MB 的文件会跳过。插件支持 vault 根目录 `.gitignore` 中与 git 语义一致的规则：精确路径、目录规则（`dir/`）、`dir/*` 目录直配、`*.ext` 文件名通配（匹配任意目录下的同名后缀）、`dir/*.ext` 限定目录的通配。不支持否定规则（`!`）和 `**` 双星通配。默认不会同步收集箱 `07-收集箱/`。

行级三方合并仅支持纯文本文件（`.md`、`.txt`、`.canvas`、`.base`、`.json` 等）；二进制文件冲突时只能整体选择一侧。

**这仍不是完整的 Git 客户端：不会维护本地分支历史，也无法像 git 那样交互式 rebase。多设备同时高频修改同一文件时，仍会产生需要人工处理的冲突。**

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
src/main.ts         插件生命周期、同步流程、强制覆盖入口
src/view.ts         仪表盘、日程及待办交互
src/google.ts       Google OAuth、Calendar 和 Tasks API
src/github.ts       GitHub Git Data API（快照、原子推送、备份分支）
src/tracker.ts      文件扫描、忽略规则、git blob sha
src/sync-engine.ts  三方合并计划计算（拉取/上传/冲突）
src/merge.ts        行级三方文本合并（基于 node-diff3）
src/merge-modal.ts  Obsidian 内的冲突合并窗口
src/changes.ts      变更详情计算与逐文件 diff 弹窗
src/settings.ts     设置界面（含基准 commit 和强制覆盖入口）
```

`main.js` 是 esbuild 生成的构建产物，与 `node_modules` 一样不会提交到仓库。

## 隐私与安全

- 不要将真实 token、Client Secret、插件 `data.json` 或本地授权缓存提交到仓库。
- GitHub 同步会覆盖远端对应路径的当前内容；勾选删除的本地文件也会从远端移除。
- 审计日志不包含文件内容，但包含仓库名称、设备名、操作时间与错误信息。
