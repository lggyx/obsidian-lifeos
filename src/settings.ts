import { App, PluginSettingTab, Setting, Notice } from "obsidian";
import type LifeOSPlugin from "./main";

export class LifeOSSettingTab extends PluginSettingTab {
  constructor(app: App, private plugin: LifeOSPlugin) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl("h2", { text: "LifeOS" });

    containerEl.createEl("p", {
      cls: "setting-item-description",
      text:
        "在 Google Cloud Console 创建 OAuth 客户端（类型：桌面应用），启用 Google Calendar API 和 Google Tasks API。" +
        "凭据只保存在本机 localStorage，不会写入 vault，也不会进入 git。",
    });

    new Setting(containerEl)
      .setName("Google Client ID")
      .addText((text) =>
        text
          .setPlaceholder("xxxx.apps.googleusercontent.com")
          .setValue(this.plugin.settings.clientId)
          .onChange(async (v) => {
            this.plugin.settings.clientId = v.trim();
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Google Client Secret")
      .addText((text) =>
        text
          .setValue(this.plugin.settings.clientSecret)
          .onChange(async (v) => {
            this.plugin.settings.clientSecret = v.trim();
            await this.plugin.saveSettings();
          }),
      );

    const status = this.plugin.auth.isAuthorized() ? "已授权" : "未授权";
    new Setting(containerEl)
      .setName("Google 授权状态")
      .setDesc(status)
      .addButton((btn) =>
        btn.setButtonText("授权 / 重新授权").onClick(async () => {
          try {
            await this.plugin.auth.authorize();
            this.display();
          } catch (e: any) {
            console.error(e);
          }
        }),
      )
      .addButton((btn) =>
        btn.setButtonText("清除授权").onClick(async () => {
          this.plugin.auth.clear();
          this.display();
        }),
      );

    new Setting(containerEl)
      .setName("日历 ID（每行一个）")
      .setDesc("留空则使用 primary（主日历）。可在授权后点下方按钮列出所有日历。")
      .addTextArea((text) =>
        text
          .setPlaceholder("primary")
          .setValue(this.plugin.settings.calendarIds.join("\n"))
          .onChange(async (v) => {
            this.plugin.settings.calendarIds = v
              .split("\n")
              .map((s) => s.trim())
              .filter(Boolean);
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl).setName("列出我的日历").addButton((btn) =>
      btn.setButtonText("获取日历列表").onClick(async () => {
        try {
          const cals = await this.plugin.calendar.listCalendars();
          const list = cals.map((c) => `${c.summary} → ${c.id}`).join("\n");
          containerEl.createEl("pre", { text: list || "（无日历）" });
        } catch (e: any) {
          containerEl.createEl("pre", { text: `失败: ${e.message}` });
        }
      }),
    );

    new Setting(containerEl)
      .setName("任务列表 ID")
      .setDesc("留空则使用默认任务列表")
      .addText((text) =>
        text
          .setValue(this.plugin.settings.taskListId)
          .onChange(async (v) => {
            this.plugin.settings.taskListId = v.trim();
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl).setName("列出我的任务列表").addButton((btn) =>
      btn.setButtonText("获取任务列表").onClick(async () => {
        try {
          const lists = await this.plugin.tasks.listTaskLists();
          const out = lists.map((l) => `${l.title} → ${l.id}`).join("\n");
          containerEl.createEl("pre", { text: out || "（无任务列表）" });
        } catch (e: any) {
          containerEl.createEl("pre", { text: `失败: ${e.message}` });
        }
      }),
    );

    containerEl.createEl("h2", { text: "GitHub 同步" });

    containerEl.createEl("p", {
      cls: "setting-item-description",
      text: "使用 fine-grained Personal Access Token，需要目标仓库的 Contents 读写权限。token 只保存在本机，不会进入仓库。",
    });

    new Setting(containerEl)
      .setName("GitHub Token")
      .addText((text) =>
        text
          .setPlaceholder("github_pat_...")
          .setValue(this.plugin.settings.ghToken)
          .onChange(async (v) => {
            this.plugin.settings.ghToken = v.trim();
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl).setName("仓库所有者").addText((text) =>
      text.setValue(this.plugin.settings.ghOwner).onChange(async (v) => {
        this.plugin.settings.ghOwner = v.trim();
        await this.plugin.saveSettings();
      }),
    );

    new Setting(containerEl).setName("仓库名").addText((text) =>
      text.setValue(this.plugin.settings.ghRepo).onChange(async (v) => {
        this.plugin.settings.ghRepo = v.trim();
        await this.plugin.saveSettings();
      }),
    );

    new Setting(containerEl).setName("分支").addText((text) =>
      text.setValue(this.plugin.settings.ghBranch).onChange(async (v) => {
        this.plugin.settings.ghBranch = v.trim() || "main";
        await this.plugin.saveSettings();
      }),
    );

    new Setting(containerEl).setName("测试连接").addButton((btn) =>
      btn.setButtonText("检查远端").onClick(async () => {
        try {
          const r = await this.plugin.gh.check();
          containerEl.createEl("pre", {
            text: r.reachable ? `✓ 连接成功，远端 HEAD: ${r.branchSha}` : `✗ ${r.message}`,
          });
        } catch (e: any) {
          containerEl.createEl("pre", { text: `✗ ${e.message}` });
        }
      }),
    );

    new Setting(containerEl)
      .setName("自动同步")
      .setDesc("开启后定时把本地改动推送到 GitHub（含远端写操作，谨慎开启）")
      .addToggle((t) =>
        t.setValue(this.plugin.settings.autoSync).onChange(async (v) => {
          this.plugin.settings.autoSync = v;
          await this.plugin.saveSettings();
          this.plugin.restartSyncTimer();
        }),
      );

    new Setting(containerEl)
      .setName("自动同步间隔（分钟）")
      .addSlider((s) =>
        s
          .setLimits(5, 120, 5)
          .setValue(this.plugin.settings.syncIntervalMinutes)
          .setDynamicTooltip()
          .onChange(async (v) => {
            this.plugin.settings.syncIntervalMinutes = v;
            await this.plugin.saveSettings();
            this.plugin.restartSyncTimer();
          }),
      );

    new Setting(containerEl)
      .setName("设备名（写入 commit message）")
      .addText((text) =>
        text.setValue(this.plugin.settings.deviceName).onChange(async (v) => {
          this.plugin.settings.deviceName = v.trim() || "Linux";
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName("同步基准 commit")
      .setDesc("上次成功同步的远端 commit，用于三方合并；一般无需手动修改。清空后下次同步将重建基准。")
      .addText((text) =>
        text
          .setPlaceholder("（空 = 从未同步）")
          .setValue(this.plugin.settings.lastSyncedCommit)
          .onChange(async (v) => {
            this.plugin.settings.lastSyncedCommit = v.trim();
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("刷新间隔（分钟）")
      .addSlider((s) =>
        s
          .setLimits(1, 60, 1)
          .setValue(this.plugin.settings.refreshIntervalMinutes)
          .setDynamicTooltip()
          .onChange(async (v) => {
            this.plugin.settings.refreshIntervalMinutes = v;
            await this.plugin.saveSettings();
            this.plugin.restartRefreshTimer();
          }),
      );

    containerEl.createEl("h3", { text: "危险操作" });

    containerEl.createEl("p", {
      cls: "setting-item-description",
      text: "强制覆盖会用本地全部文件替换远端分支内容。覆盖前会自动创建备份分支（lifeos-backup/<设备>/<时间>）保存远端原内容。自动同步永远不会触发此操作。",
    });

    new Setting(containerEl)
      .setName("强制以本地覆盖远端")
      .setClass("lifeos-danger")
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
}
