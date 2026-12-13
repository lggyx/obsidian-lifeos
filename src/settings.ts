import { App, PluginSettingTab, Setting, Notice, setIcon, Platform } from "obsidian";
import type LifeOSPlugin from "./main";

const DOCS_BASE = "https://github.com/lggyx/obsidian-lifeos/blob/main/docs";
const REPO_URL = "https://github.com/lggyx/obsidian-lifeos";

export class LifeOSSettingTab extends PluginSettingTab {
  /** 移动端首次打开设置时尝试加载一次快照，避免显示过期的“未同步”状态 */
  private mobileCacheChecked = false;

  constructor(app: App, private plugin: LifeOSPlugin) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.addClass("lifeos-settings");

    if (Platform.isMobileApp && !this.mobileCacheChecked) {
      this.mobileCacheChecked = true;
      void this.plugin.cache.ensureMobileSnapshot().then(() => this.display());
    }

    this.renderHeader(containerEl);
    this.renderGoogle(containerEl);
    this.renderGithub(containerEl);
    this.renderAi(containerEl);
    this.renderDanger(containerEl);
    this.renderFooter(containerEl);
  }

  private renderHeader(container: HTMLElement) {
    const header = container.createDiv({ cls: "lifeos-settings-header" });
    const left = header.createDiv();
    left.createEl("h2", { text: "LifeOS", cls: "lifeos-settings-title" });
    left.createEl("p", {
      cls: "lifeos-settings-subtitle",
      text: "个人操作系统 · 日程、待办与笔记同步",
    });
    const version = this.plugin.manifest.version;
    left.createEl("p", {
      cls: "lifeos-settings-version",
      text: `当前版本：v${version}`,
    });
    const links = header.createDiv({ cls: "lifeos-settings-header-links" });
    const releaseLink = links.createEl("a", { href: "https://github.com/lggyx/obsidian-lifeos/releases", cls: "lifeos-doc-link" });
    releaseLink.createSpan({ text: "查看更新" });
    setIcon(releaseLink.createSpan(), "external-link");
    const docLink = links.createEl("a", { href: `${DOCS_BASE}/google-setup.md`, cls: "lifeos-doc-link" });
    docLink.createSpan({ text: "配置教程" });
    setIcon(docLink.createSpan(), "external-link");
  }

  private renderGoogle(container: HTMLElement) {
    const section = this.section(container, "google", "Google 集成", "日历与待办");

    const isDesktop = Platform.isDesktopApp;
    const isAuthed = isDesktop ? this.plugin.auth.isAuthorized() : this.plugin.hasGoogleData();
    const hasCalendarWrite = isDesktop && this.plugin.auth.hasCalendarWrite();
    const badge = section.createDiv({ cls: "lifeos-status-row" });
    const dot = badge.createSpan({ cls: `lifeos-status-dot ${isAuthed ? (isDesktop && !hasCalendarWrite ? "is-off" : "is-ok") : "is-off"}` });
    badge.createSpan({
      text: isDesktop
        ? (isAuthed
            ? (hasCalendarWrite ? "已授权（日历可读写）" : "已授权（日历只读）")
            : "未授权")
        : (isAuthed ? "移动端缓存模式（只读）" : "未同步缓存"),
      cls: "lifeos-status-text",
    });
    if (isDesktop && isAuthed && !hasCalendarWrite) {
      section.createEl("p", {
        cls: "lifeos-placeholder",
        text: "当前授权只包含 calendar.readonly，只能读取日历。要使用 AI 创建日程或回写日历，请点击下方按钮重新授权；重新授权会追加 calendar.events 权限。",
      });
    }
    if (!isDesktop) {
      section.createEl("p", {
        cls: "lifeos-placeholder",
        text: "移动端不支持 Google 授权。请在桌面端完成授权，插件会把日历与待办快照写入 vault（.lifeos/google-cache.json），随 GitHub 同步后手机即可只读查看。",
      });
      const cacheRow = section.createDiv({ cls: "lifeos-settings-actions" });
      const checkBtn = cacheRow.createEl("button", { text: "检查本地缓存", cls: "lifeos-btn mod-cta" });
      checkBtn.addEventListener("click", async () => {
        checkBtn.disabled = true;
        checkBtn.textContent = "检查中…";
        try {
          await this.plugin.cache.reloadMobileSnapshot();
          const info = this.plugin.cache.getMobileSnapshotInfo();
          if (info.events || info.tasks) {
            new Notice(
              `缓存已加载：${info.events} 个日程、${info.tasks} 条待办` +
              (info.updatedAt ? `（更新于 ${new Date(info.updatedAt).toLocaleString("zh-CN")}）` : ""),
              6000,
            );
          } else {
            new Notice("未找到可用的 Google 缓存。请确认桌面端已授权并同步过 vault，且 .lifeos/google-cache.json 已推送。", 8000);
          }
        } catch (e: any) {
          new Notice(`检查失败：${e.message}`);
        } finally {
          checkBtn.disabled = false;
          checkBtn.textContent = "检查本地缓存";
          this.display();
        }
      });
      return;
    }

    // 操作按钮
    const actions = section.createDiv({ cls: "lifeos-settings-actions" });
    const authBtn = actions.createEl("button", {
      text: isAuthed
        ? (hasCalendarWrite ? "重新授权" : "重新授权（启用日历写入）")
        : "授权 Google 账号",
      cls: "lifeos-btn mod-cta",
    });
    authBtn.addEventListener("click", async () => {
      try {
        await this.plugin.auth.authorize();
        new Notice("Google 授权成功");
        void this.plugin.refreshMobileSnapshot();
        this.display();
      } catch (e: any) {
        new Notice(`授权失败：${e.message}`);
      }
    });
    if (isAuthed) {
      const clearBtn = actions.createEl("button", { text: "清除授权", cls: "lifeos-btn" });
      clearBtn.addEventListener("click", () => {
        this.plugin.auth.clear();
        new Notice("已清除 Google 授权");
        this.display();
      });
    }
    const guideLink = actions.createEl("a", { text: "Google 配置教程 ↗", href: `${DOCS_BASE}/google-setup.md`, cls: "lifeos-inline-link" });

    // 凭据
    const credSection = this.subsection(section, "凭据", "在 Google Cloud Console 创建桌面应用类型的 OAuth 客户端后填入");
    new Setting(credSection)
      .setName("Client ID")
      .setClass("lifeos-setting-nowrap")
      .addText((text) =>
        text
          .setPlaceholder("xxxx.apps.googleusercontent.com")
          .setValue(this.plugin.settings.clientId)
          .onChange(async (v) => {
            this.plugin.settings.clientId = v.trim();
            await this.plugin.saveSettings();
          }),
      );
    new Setting(credSection)
      .setName("Client Secret")
      .setClass("lifeos-setting-nowrap")
      .addText((text) => {
        text.inputEl.type = "password";
        text
          .setValue(this.plugin.settings.clientSecret)
          .onChange(async (v) => {
            this.plugin.settings.clientSecret = v.trim();
            await this.plugin.saveSettings();
          });
      });

    // 数据源
    const dataSection = this.subsection(section, "数据源");
    new Setting(dataSection)
      .setName("日历 ID")
      .setDesc("每行一个，留空使用主日历 primary")
      .addTextArea((text) =>
        text
          .setPlaceholder("primary")
          .setValue(this.plugin.settings.calendarIds.join("\n"))
          .onChange(async (v) => {
            this.plugin.settings.calendarIds = v.split("\n").map((s) => s.trim()).filter(Boolean);
            await this.plugin.saveSettings();
          }),
      );
    new Setting(dataSection)
      .setName("")
      .setDesc("")
      .addButton((btn) =>
        btn.setButtonText("列出我的日历").onClick(async () => {
          try {
            const cals = await this.plugin.calendar.listCalendars();
            const text = cals.map((c) => `${c.summary} → ${c.id}`).join("\n");
            this.showResult(dataSection, text || "（无日历）");
          } catch (e: any) {
            this.showResult(dataSection, `失败: ${e.message}`);
          }
        }),
      );

    new Setting(dataSection)
      .setName("任务列表 ID")
      .setDesc("留空使用默认任务列表")
      .addText((text) =>
        text
          .setValue(this.plugin.settings.taskListId)
          .onChange(async (v) => {
            this.plugin.settings.taskListId = v.trim();
            await this.plugin.saveSettings();
          }),
      );
    new Setting(dataSection)
      .setName("")
      .setDesc("")
      .addButton((btn) =>
        btn.setButtonText("列出我的任务列表").onClick(async () => {
          try {
            const lists = await this.plugin.tasks.listTaskLists();
            const text = lists.map((l) => `${l.title} → ${l.id}`).join("\n");
            this.showResult(dataSection, text || "（无任务列表）");
          } catch (e: any) {
            this.showResult(dataSection, `失败: ${e.message}`);
          }
        }),
      );
  }

  private renderGithub(container: HTMLElement) {
    const section = this.section(container, "github", "GitHub 同步", "笔记与配置的双向同步");

    // 连接状态
    const statusRow = section.createDiv({ cls: "lifeos-status-row" });
    statusRow.createSpan({ text: "点击检查远端以验证连接", cls: "lifeos-status-text is-muted" });
    const checkBtn = statusRow.createEl("button", { text: "检查远端", cls: "lifeos-btn" });
    checkBtn.addEventListener("click", async () => {
      checkBtn.disabled = true;
      checkBtn.textContent = "检查中…";
      try {
        const r = await this.plugin.gh.check();
        statusRow.empty();
        const dot = statusRow.createSpan({ cls: `lifeos-status-dot ${r.reachable ? "is-ok" : "is-err"}` });
        statusRow.createSpan({
          text: r.reachable
            ? `连接正常 · ${this.plugin.settings.ghRepo}@${this.plugin.settings.ghBranch}`
            : `连接失败：${r.message}`,
          cls: "lifeos-status-text",
        });
      } catch (e: any) {
        statusRow.empty();
        statusRow.createSpan({ cls: "lifeos-status-dot is-err" });
        statusRow.createSpan({ text: e.message, cls: "lifeos-status-text" });
      }
    });

    const guideLink = section.createEl("a", { text: "GitHub 配置教程 ↗", href: `${DOCS_BASE}/github-setup.md`, cls: "lifeos-inline-link" });

    // 仓库配置
    const repoSection = this.subsection(section, "仓库");
    new Setting(repoSection)
      .setName("Personal Access Token")
      .setClass("lifeos-setting-nowrap")
      .addText((text) => {
        text.inputEl.type = "password";
        text
          .setPlaceholder("github_pat_...")
          .setValue(this.plugin.settings.ghToken)
          .onChange(async (v) => {
            this.plugin.settings.ghToken = v.trim();
            await this.plugin.saveSettings();
          });
      });
    new Setting(repoSection)
      .setName("所有者")
      .setClass("lifeos-setting-nowrap")
      .addText((text) =>
        text.setValue(this.plugin.settings.ghOwner).onChange(async (v) => {
          this.plugin.settings.ghOwner = v.trim();
          await this.plugin.saveSettings();
        }),
      );
    new Setting(repoSection)
      .setName("仓库名")
      .setClass("lifeos-setting-nowrap")
      .addText((text) =>
        text.setValue(this.plugin.settings.ghRepo).onChange(async (v) => {
          this.plugin.settings.ghRepo = v.trim();
          await this.plugin.saveSettings();
        }),
      );
    new Setting(repoSection)
      .setName("分支")
      .setClass("lifeos-setting-nowrap")
      .addText((text) =>
        text.setValue(this.plugin.settings.ghBranch).onChange(async (v) => {
          this.plugin.settings.ghBranch = v.trim() || "main";
          await this.plugin.saveSettings();
        }),
      );

    // 同步策略
    const syncSection = this.subsection(section, "同步策略");
    new Setting(syncSection)
      .setName("设备名")
      .setDesc("写入 commit message，区分多台设备")
      .addText((text) =>
        text.setValue(this.plugin.settings.deviceName).onChange(async (v) => {
          this.plugin.settings.deviceName = v.trim() || "Linux";
          await this.plugin.saveSettings();
        }),
      );
    new Setting(syncSection)
      .setName("同步模式")
      .setDesc("决定数据流向：双向合并最灵活；只推送以本地为准；只拉取以远端为准。命令面板的“按设置的同步模式”和定时同步都遵循此选择；概览页三个按钮可临时覆盖。")
      .addDropdown((d) =>
        d
          .addOption("two-way", "双向合并")
          .addOption("push-only", "只推送")
          .addOption("pull-only", "只拉取")
          .setValue(this.plugin.settings.autoSyncMode)
          .onChange(async (v) => {
            this.plugin.settings.autoSyncMode = v as "two-way" | "push-only" | "pull-only";
            await this.plugin.saveSettings();
          }),
      );
    new Setting(syncSection)
      .setName("定时同步")
      .setDesc("按下面的间隔和模式自动同步。开启前请确认同步模式符合你的数据流向预期。")
      .addToggle((t) =>
        t.setValue(this.plugin.settings.autoSync).onChange(async (v) => {
          this.plugin.settings.autoSync = v;
          await this.plugin.saveSettings();
          this.plugin.restartSyncTimer();
        }),
      );
    new Setting(syncSection)
      .setName("定时同步间隔")
      .setDesc(`${this.plugin.settings.syncIntervalMinutes} 分钟`)
      .addSlider((s) =>
        s
          .setLimits(5, 120, 5)
          .setValue(this.plugin.settings.syncIntervalMinutes)
          .setDynamicTooltip()
          .onChange(async (v) => {
            this.plugin.settings.syncIntervalMinutes = v;
            await this.plugin.saveSettings();
            this.plugin.restartSyncTimer();
            const desc = syncSection.querySelector(".setting-item:last-child .setting-item-description");
            if (desc) desc.textContent = `${v} 分钟`;
          }),
      );

    // 高级
    const advSection = this.subsection(section, "高级", "一般无需修改");
    new Setting(advSection)
      .setName("同步基准 commit")
      .setDesc("上次成功同步的远端 commit，用于三方合并。清空后下次同步重建基准。")
      .addText((text) =>
        text
          .setPlaceholder("（空 = 从未同步）")
          .setValue(this.plugin.settings.lastSyncedCommit)
          .onChange(async (v) => {
            this.plugin.settings.lastSyncedCommit = v.trim();
            await this.plugin.saveSettings();
          }),
      );
    new Setting(advSection)
      .setName("界面刷新间隔")
      .setDesc(`${this.plugin.settings.refreshIntervalMinutes} 分钟`)
      .addSlider((s) =>
        s
          .setLimits(1, 60, 1)
          .setValue(this.plugin.settings.refreshIntervalMinutes)
          .setDynamicTooltip()
          .onChange(async (v) => {
            this.plugin.settings.refreshIntervalMinutes = v;
            await this.plugin.saveSettings();
            this.plugin.restartRefreshTimer();
            const desc = advSection.querySelector(".setting-item:last-child .setting-item-description");
            if (desc) desc.textContent = `${v} 分钟`;
          }),
      );

    // Google 数据快照（GitHub 持久化 → 移动端只读）
    const snapshotSection = this.subsection(section, "数据快照", "Google 数据写入 vault，随 GitHub 同步给移动端");
    new Setting(snapshotSection)
      .setName("快照刷新间隔")
      .setDesc(`${this.plugin.settings.googleSnapshotIntervalMinutes} 分钟；桌面端从 Google 拉取并写入 .lifeos/google-cache.json`)
      .addSlider((s) =>
        s
          .setLimits(15, 240, 15)
          .setValue(this.plugin.settings.googleSnapshotIntervalMinutes)
          .setDynamicTooltip()
          .onChange(async (v) => {
            this.plugin.settings.googleSnapshotIntervalMinutes = v;
            await this.plugin.saveSettings();
            this.plugin.startSnapshotTimer();
          }),
      );
    new Setting(snapshotSection)
      .setName("快照后自动同步 GitHub")
      .setDesc("刷新快照后自动只推送本地到 GitHub，把最新数据同步给移动端")
      .addToggle((t) =>
        t.setValue(this.plugin.settings.snapshotAutoSync).onChange(async (v) => {
          this.plugin.settings.snapshotAutoSync = v;
          await this.plugin.saveSettings();
        }),
      );
    new Setting(snapshotSection)
      .setName("待修改队列")
      .setDesc(`待回写 Google 的修改 ${this.plugin.getPendingMutationCount()} 项，随 GitHub 同步；桌面端启动或刷新快照时自动应用`)
      .addButton((btn) =>
        btn.setButtonText("立即应用").onClick(async () => {
          try {
            const n = await this.plugin.flushPendingMutations();
            new Notice(n ? `已回写 ${n} 项修改到 Google` : "队列为空或桌面未授权");
            this.display();
          } catch (e: any) {
            new Notice(`应用失败：${e.message}`);
          }
        }),
      );
    new Setting(snapshotSection)
      .setName("清理本地多余文件")
      .setDesc("列出本地有、远端没有的文件（远程已删除的残留或尚未推送的新文件），确认后移入回收站")
      .addButton((btn) =>
        btn
          .setButtonText("检查并清理…")
          .setWarning()
          .onClick(async () => {
            try {
              await this.plugin.cleanupLocalExtras();
            } catch (e: any) {
              new Notice(`清理失败：${e.message}`);
            }
          }),
      );
  }

  private renderAi(container: HTMLElement) {
    const section = this.section(container, "ai", "AI 助手", "自然语言记录笔记与待办");

    section.createEl("p", {
      cls: "lifeos-placeholder",
      text: "调用 OpenAI 兼容的 Chat Completions 接口（OpenAI / DeepSeek / OpenRouter / 本地代理均可）。API Key 只保存在本机配置中，不入库、不同步。",
    });

    const cred = this.subsection(section, "接口配置");
    new Setting(cred)
      .setName("接口地址")
      .setDesc("例如 https://api.deepseek.com/v1 或 https://api.openai.com/v1")
      .addText((text) =>
        text
          .setPlaceholder("https://api.deepseek.com/v1")
          .setValue(this.plugin.settings.aiBaseUrl)
          .onChange(async (v) => {
            this.plugin.settings.aiBaseUrl = v.trim();
            await this.plugin.saveSettings();
          }),
      );
    new Setting(cred)
      .setName("API Key")
      .addText((text) => {
        text.inputEl.type = "password";
        text
          .setPlaceholder("sk-...")
          .setValue(this.plugin.settings.aiApiKey)
          .onChange(async (v) => {
            this.plugin.settings.aiApiKey = v.trim();
            await this.plugin.saveSettings();
          });
      });
    new Setting(cred)
      .setName("模型")
      .setDesc("例如 deepseek-chat、gpt-4o-mini")
      .addText((text) =>
        text
          .setPlaceholder("deepseek-chat")
          .setValue(this.plugin.settings.aiModel)
          .onChange(async (v) => {
            this.plugin.settings.aiModel = v.trim();
            await this.plugin.saveSettings();
          }),
      );
    new Setting(cred)
      .setName("测试连接")
      .setDesc("发送一条极短消息验证接口与密钥")
      .addButton((btn) =>
        btn.setButtonText("测试").onClick(async () => {
          btn.setDisabled(true);
          try {
            const reply = await this.plugin.ai.chat([{ role: "user", content: "请只回复：ok" }]);
            new Notice(`连接成功：${reply.slice(0, 40)}`);
          } catch (e: any) {
            new Notice(`连接失败：${e.message}`);
          } finally {
            btn.setDisabled(false);
          }
        }),
      );
  }

  private renderDanger(container: HTMLElement) {
    const section = this.section(container, "danger", "危险操作", "不可逆的远端写操作");
    section.addClass("lifeos-section-danger");

    container.createEl("p", {
      cls: "lifeos-danger-desc",
      text: "强制覆盖会用本地全部文件替换远端分支内容。覆盖前会把远端原内容备份到固定分支 lifeos-backup/<设备>（已有备份则覆盖备份）。自动同步永远不会触发此操作。",
    });

    new Setting(section)
      .setName("强制以本地覆盖远端")
      .addButton((btn) =>
        btn
          .setButtonText("强制覆盖…")
          .setWarning()
          .onClick(async () => {
            try {
              await this.plugin.forceOverwrite();
            } catch (e: any) {
              new Notice(`强制覆盖失败：${e.message}`);
            }
          }),
      );
  }

  private renderFooter(container: HTMLElement) {
    const footer = container.createDiv({ cls: "lifeos-settings-footer" });
    footer.createEl("a", {
      text: "obsidian-lifeos",
      href: REPO_URL,
      cls: "lifeos-inline-link",
    });
    footer.createSpan({ text: " · ", cls: "lifeos-settings-footer-dot" });
    footer.createEl("a", { text: "问题反馈", href: `${REPO_URL}/issues`, cls: "lifeos-inline-link" });
  }

  /** 创建一个带标题和描述的分区 */
  private section(container: HTMLElement, id: string, title: string, subtitle: string): HTMLElement {
    const section = container.createDiv({ cls: `lifeos-settings-section lifeos-section-${id}` });
    const header = section.createDiv({ cls: "lifeos-section-header" });
    header.createEl("h3", { text: title, cls: "lifeos-section-title" });
    if (subtitle) {
      header.createEl("span", { text: subtitle, cls: "lifeos-section-subtitle" });
    }
    return section;
  }

  /** 创建子分区（可折叠） */
  private subsection(parent: HTMLElement, title: string, desc?: string): HTMLElement {
    const sub = parent.createDiv({ cls: "lifeos-subsection" });
    const header = sub.createEl("details", { cls: "lifeos-subsection-details" });
    header.setAttribute("open", "");
    const summary = header.createEl("summary", { cls: "lifeos-subsection-summary" });
    summary.createSpan({ text: title });
    if (desc) summary.createSpan({ text: desc, cls: "lifeos-subsection-desc" });
    const body = header.createDiv({ cls: "lifeos-subsection-body" });
    return body;
  }

  /** 在某个容器里显示结果文本（如日历列表） */
  private showResult(container: HTMLElement, text: string) {
    // 移除旧结果
    const old = container.querySelector(".lifeos-settings-result");
    if (old) old.remove();
    container.createEl("pre", { text, cls: "lifeos-settings-result" });
  }
}
