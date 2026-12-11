import { Plugin, Notice } from "obsidian";
import { LifeOSView, VIEW_TYPE_LIFEOS } from "./view";
import { LifeOSSettingTab } from "./settings";
import { GoogleAuth, GoogleCalendar, GoogleTasks } from "./google";
import { GitHubSync } from "./github";
import { ChangeTracker } from "./tracker";

interface LifeOSSettings {
  // Google
  clientId: string;
  clientSecret: string;
  calendarIds: string[];
  taskListId: string;
  refreshIntervalMinutes: number;
  // GitHub 同步
  ghToken: string;
  ghOwner: string;
  ghRepo: string;
  ghBranch: string;
  autoSync: boolean;
  syncIntervalMinutes: number;
  deviceName: string;
}

const DEFAULT_SETTINGS: LifeOSSettings = {
  clientId: "",
  clientSecret: "",
  calendarIds: ["primary"],
  taskListId: "",
  refreshIntervalMinutes: 15,
  ghToken: "",
  ghOwner: "lggyx",
  ghRepo: "life-os",
  ghBranch: "main",
  autoSync: false,
  syncIntervalMinutes: 30,
  deviceName: "Linux",
};

export default class LifeOSPlugin extends Plugin {
  declare settings: LifeOSSettings;
  auth!: GoogleAuth;
  calendar!: GoogleCalendar;
  tasks!: GoogleTasks;
  gh!: GitHubSync;
  tracker!: ChangeTracker;
  syncing = false;

  private refreshTimer: number | null = null;
  private syncTimer: number | null = null;

  async onload() {
    await this.loadSettings();

    this.auth = new GoogleAuth(
      () => this.settings.clientId,
      () => this.settings.clientSecret,
    );
    this.calendar = new GoogleCalendar(this.auth);
    this.tasks = new GoogleTasks(this.auth);

    this.gh = new GitHubSync({
      token: this.settings.ghToken,
      owner: this.settings.ghOwner,
      repo: this.settings.ghRepo,
      branch: this.settings.ghBranch,
    });

    const vaultPath = (this.app.vault.adapter as any).basePath as string;
    const pluginDir = `${vaultPath}/.obsidian/plugins/lifeos`;
    this.tracker = new ChangeTracker(vaultPath, pluginDir);
    await this.tracker.loadGitignore();

    this.registerView(VIEW_TYPE_LIFEOS, (leaf) => new LifeOSView(leaf, this));
    this.addSettingTab(new LifeOSSettingTab(this.app, this));

    this.addRibbonIcon("layout-dashboard", "打开 LifeOS", () => this.activateView());
    this.addCommand({ id: "open-dashboard", name: "打开 LifeOS", callback: () => this.activateView() });
    this.addCommand({
      id: "capture-idea",
      name: "快速记录想法",
      callback: async () => {
        await this.app.workspace.openLinkText("03-记录/想法.md", "", false);
      },
    });
    this.addCommand({
      id: "sync-now",
      name: "同步：立即推送到 GitHub",
      callback: () => this.doSync(),
    });

    this.app.workspace.onLayoutReady(() => {
      this.activateView();
      this.restartRefreshTimer();
      this.restartSyncTimer();
    });
  }

  onunload() {
    this.app.workspace.detachLeavesOfType(VIEW_TYPE_LIFEOS);
    if (this.refreshTimer) window.clearInterval(this.refreshTimer);
    if (this.syncTimer) window.clearInterval(this.syncTimer);
  }

  async activateView() {
    const { workspace } = this.app;
    const existing = workspace.getLeavesOfType(VIEW_TYPE_LIFEOS);
    if (existing.length) {
      workspace.revealLeaf(existing[0]);
      return;
    }
    const leaf = workspace.getRightLeaf(false)!;
    leaf.setViewState({ type: VIEW_TYPE_LIFEOS, active: true });
    workspace.revealLeaf(leaf);
  }

  /** 重建 GitHubSync（token/repo 变更后调用） */
  rebuildGH() {
    this.gh = new GitHubSync({
      token: this.settings.ghToken,
      owner: this.settings.ghOwner,
      repo: this.settings.ghRepo,
      branch: this.settings.ghBranch,
    });
  }

  /** 推送本地改动到 GitHub（调用方负责确认提示） */
  async doSync(): Promise<string | null> {
    if (this.syncing) throw new Error("正在同步中，请稍候");
    if (!this.settings.ghToken) throw new Error("未配置 GitHub token");

    this.syncing = true;
    try {
      const changes = await this.tracker.diff();
      if (!changes.modified.length && !changes.deleted.length) {
        return null; // 无改动
      }

      const files = await Promise.all(
        changes.modified.map(async (p) => ({
          path: p,
          content: await this.tracker.readLocal(p),
        })),
      );

      const now = new Date().toISOString().slice(0, 16).replace("T", " ");
      const summary = [
        ...changes.modified.slice(0, 5),
        ...(changes.deleted.slice(0, 3).map((p) => `删除:${p}`)),
      ].join("、");
      const more =
        changes.modified.length + changes.deleted.length > 8
          ? ` 等 ${changes.modified.length + changes.deleted.length} 个文件`
          : "";
      const msg = `sync: ${summary}${more}（${this.settings.deviceName} ${now}）`;

      const sha = await this.gh.pushCommit(files, changes.deleted, msg);
      await this.tracker.markSynced();
      await this.audit("push", `推送 ${files.length} 个文件、删除 ${changes.deleted.length} 个`, sha, "GitHub API 返回 commit sha", true);
      return sha;
    } catch (e: any) {
      await this.audit("push", "推送改动到 GitHub", "", e.message, false).catch(() => {});
      throw e;
    } finally {
      this.syncing = false;
      this.refreshViews();
    }
  }

  private async audit(op: string, claim: string, evidence: string, verifiedBy: string, ok: boolean) {
    const entry = {
      ts: new Date().toISOString(),
      actor: `lifeos@${this.settings.deviceName}`,
      target: `github.com/${this.settings.ghOwner}/${this.settings.ghRepo}`,
      op,
      claim,
      evidence,
      verified_by: verifiedBy,
      ok,
    };
    const fs = await import("fs/promises");
    const vaultPath = (this.app.vault.adapter as any).basePath as string;
    await fs.appendFile(`${vaultPath}/AUDIT-LOG.jsonl`, JSON.stringify(entry) + "\n", "utf-8");
  }

  refreshViews() {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_LIFEOS)) {
      (leaf.view as LifeOSView).refresh();
    }
  }

  restartRefreshTimer() {
    if (this.refreshTimer) window.clearInterval(this.refreshTimer);
    this.refreshTimer = window.setInterval(() => this.refreshViews(), this.settings.refreshIntervalMinutes * 60 * 1000);
  }

  restartSyncTimer() {
    if (this.syncTimer) window.clearInterval(this.syncTimer);
    if (!this.settings.autoSync) return;
    this.syncTimer = window.setInterval(() => {
      // 自动同步只推本地改动，不弹确认（用户已在设置里显式开启）
      this.doSync().catch((e) => {
        console.error("[lifeos] 自动同步失败", e);
        new Notice(`自动同步失败：${e.message}`);
      });
    }, this.settings.syncIntervalMinutes * 60 * 1000);
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
    this.rebuildGH();
  }
}
