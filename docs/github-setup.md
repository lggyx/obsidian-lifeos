# GitHub 配置教程

本教程指导你创建 GitHub Personal Access Token 并配置 LifeOS 的同步功能。

## 前置条件

- 一个 GitHub 账号
- 一个用于存放 vault 内容的私有仓库（推荐）

## 第一步：创建目标仓库

如果你还没有用于同步的仓库：

1. 打开 [GitHub](https://github.com/new)
2. 输入仓库名，例如 `life-os` 或 `my-vault`
3. 选择 **Private**（强烈推荐私有，因为 vault 内容可能包含个人信息）
4. 勾选「Add a README file」初始化仓库
5. 点击「Create repository」

> 如果已有仓库，直接跳过这一步。插件不会自动创建仓库。

## 第二步：创建 Personal Access Token

LifeOS 使用 GitHub REST API 进行同步，需要一个具有仓库内容读写权限的 token。

### 创建 Fine-grained Token（推荐）

1. 打开 [GitHub Settings → Developer settings → Personal access tokens → Fine-grained tokens](https://github.com/settings/personal-access-tokens)
2. 点击「Generate new token」
3. 填写 Token 名称，例如 `lifeos-sync`
4. 设置过期时间（建议 90 天，到期后重新生成）
5. 在「Repository access」中选择 **Only select repositories**，然后选择你的目标仓库
6. 在「Permissions」→「Repository permissions」中找到 **Contents**，选择 **Read and write**
7. 点击「Generate token」
8. **立即复制 token**（格式为 `github_pat_xxxxx`），关闭页面后将无法再次查看

> **不要**使用 Classic Token。Fine-grained Token 权限更细粒度，只授予目标仓库的 Contents 读写权限，安全性更好。

## 第三步：在 LifeOS 中配置

1. 打开 Obsidian 设置 → LifeOS → GitHub 同步
2. 填写以下信息：

| 字段 | 说明 | 示例 |
|------|------|------|
| Personal Access Token | 刚生成的 token | `github_pat_...` |
| 所有者 | 仓库所属的 GitHub 用户名 | `your-username` |
| 仓库名 | 目标仓库名称 | `life-os` |
| 分支 | 同步的目标分支 | `main` |

3. 点击「检查远端」按钮，确认连接正常
4. 如果显示绿色「连接正常」，说明配置成功

## 第四步：首次同步

1. 在 LifeOS 仪表盘底部找到「同步」区域
2. 点击「同步到 GitHub」
3. 首次同步会弹出确认对话框，说明将以本地为准建立基准
4. 确认后插件会：
   - 扫描本地 vault 中的所有文件
   - 与远端对比，计算新增/修改/删除
   - 上传本地文件到远端仓库
   - 保存基准 commit SHA

## 同步行为说明

### 自动合并

- 只有本地改了的文件：上传到远端
- 只有远端改了的文件：拉取到本地
- 双方都改了同一文件的不同段落：自动行级合并
- 双方都改成一样：自动视为同版本

### 冲突处理

以下情况会弹出合并窗口，需要你手动选择：

- 同一文件的同一段落被双方改成不同内容
- 双方各自新增了同名但内容不同的文件
- 一方删除了文件，另一方修改了该文件
- 二进制文件双方都有改动

### 推送保护

插件使用 fast-forward 更新远端分支：如果在推送瞬间远端又被其他设备推进，本次推送会被拒绝并提示重新同步，不会覆盖对方的提交。

## 多设备同步

如果有多台设备（如 Linux 桌面 + Android 手机），每台设备都需要：

1. 安装并配置 LifeOS 插件
2. 填入相同的 token、仓库名和分支
3. 设置不同的设备名（用于区分 commit 来源）

数据流向是固定的：**桌面端负责写入，移动端只读**。手机上的每次同步都只是从 GitHub 拉取，不推送任何本地改动；手机与远端不一致时以远端为准，本地版本先备份到 `.lifeos/backups/<时间戳>/`。完成任务、新建日程/待办、AI 录入这些操作请在桌面端进行。

同步范围只包含笔记目录和 `.lifeos` 下的数据（ICS、快照）。`.obsidian` 配置目录不参与同步——里面的插件代码（`main.js`、`manifest.json`、`styles.css`）、BRAT 文件和界面状态在各设备上本来就不同，纳入同步只会在每次更新插件时制造冲突。插件代码请统一用 BRAT 更新。

**注意**：自动同步间隔建议不要太短（默认 30 分钟），避免多台设备频繁互相覆盖。

## 强制覆盖

远端内容混乱、想以本地为准重新开始：

1. 进入设置页底部「危险操作」区
2. 点击「强制覆盖…」
3. 输入仓库名确认
4. 插件会先备份远端内容到 `lifeos-backup/<设备>` 分支，然后用本地文件集覆盖远端

本地内容混乱、想以远端为准重建（移动端常用）：

1. 进入「危险操作」区，点击「覆盖本地…」
2. 确认后插件把本地与远端不同的文件备份到 `.lifeos/backups/<时间戳>/`，再用远端内容覆盖本地、清除冲突

两个方向都只处理同步范围内的文件，不会动 `.obsidian` 配置目录。

## 常见问题

**检查远端提示「Not Found」**

确认仓库名和所有者拼写正确，token 有该仓库的访问权限。

**检查远端提示「Bad credentials」**

Token 已过期或被撤销，重新生成一个。

**同步提示「远端已被其他设备更新」**

这说明在你准备推送期间，另一台设备先推送了。再次点击同步按钮即可，插件会重新计算合并。

**首次同步后远端多了很多文件**

这是正常的——首次同步会把本地 vault 的所有未忽略文件都上传到远端。后续同步只处理增量变更。

## 隐私与安全

- Token 保存在 Obsidian 插件配置文件中，不会进入 Git 仓库
- 建议使用私有仓库存放 vault 内容
- 定期轮换 token（建议 90 天）
- 如果 token 泄露，立即到 GitHub Settings 中撤销
- 插件的 `data.json`（含 token）永远不会被同步到远端
