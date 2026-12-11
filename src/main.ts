import { Plugin, Notice, Modal, Setting } from "obsidian";
import { LifeOSView, VIEW_TYPE_LIFEOS } from "./view";
import { LifeOSSettingTab } from "./settings";
import { GoogleAuth, GoogleCalendar, GoogleTasks } from "./google";
import { GitHubSync, RemoteMovedError } from "./github";
import { ChangeTracker } from "./tracker";
import { SyncPlanner, ConflictItem, SyncDecision } from "./sync-engine";
import { MergeConflictModal } from "./merge-modal";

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
  lastSyncedCommit: string;  // 上次成功同步的远端 HEAD（基准）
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
  lastSyncedCommit: "",
};

export default class LifeOSPlugin extends Plugin {
  declare settings: LifeOSSettings;
  auth!: GoogleAuth;
  calendar!: GoogleCalendar;
  tasks!: GoogleTasks;
  gh!: GitHubSync;
  tracker!: ChangeTracker;
  planner!: SyncPlanner;
  syncing = false;

  private refreshTimer: number | null = null;
  private syncTimer: number | null = null;
  /** 本轮待解决的冲突（供“继续解决”按钮使用） */
  pendingConflicts: ConflictItem[] = [];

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
    this.planner = new SyncPlanner(this.gh, this.tracker);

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
    // 默认放在左侧文件导航同一栏（目录所在侧边栏）
    const leaf = workspace.getLeftLeaf(false)!;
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
    this.planner = new SyncPlanner(this.gh, this.tracker);
  }

  /** 同步入口：先拉计划，有冲突弹合并窗口，无冲突直接推送 */
  async doSync(): Promise<string | null> {
    if (this.syncing) throw new Error("正在同步中，请稍候");
    if (!this.settings.ghToken) throw new Error("未配置 GitHub token");

    this.syncing = true;
    try {
      const plan = await this.planner.plan(this.settings.lastSyncedCommit || null);

      // 首次同步且本地文件少于远端 → 警告，避免误覆盖
      if (plan.firstSync && plan.upload.length > 0 && plan.remoteHead) {
        const proceed = window.confirm(
          `这是首次建立同步基准。\n\n本地将上传 ${plan.upload.length} 个文件，远端当前 commit 为 ${plan.remoteHead.slice(0, 7)}。\n\n` +
          `注意：首次同步以本地为准，远端新增文件将被拉取到本地；同名但内容不同的文件会进入冲突处理。\n\n继续？`,
        );
        if (!proceed) return null;
      }

      if (plan.conflicts.length > 0) {
        this.pendingConflicts = plan.conflicts;
        this.openMergeModal();
        return null;
      }
      return await this.pushPlan(plan);
    } catch (e: any) {
      await this.audit("sync", "同步", "", e.message, false).catch(() => {});
      throw e;
    } finally {
      this.syncing = false;
      this.refreshViews();
    }
  }

  /** 合并窗口回调：用户处理完冲突后，应用决策并推送 */
  private onMergeSave = async (decisions: SyncDecision[]) => {
    this.pendingConflicts = [];
    const plan = await this.planner.plan(this.settings.lastSyncedCommit || null);
    // 用用户决策覆盖对应文件的 upload 内容
    const decisionMap = new Map(decisions.map((d) => [d.path, d.resolved]));
    const upload = plan.upload.filter((u) => !decisionMap.has(u.path));
    for (const [path, resolved] of decisionMap) {
      if (resolved === null) {
        plan.localDelete.push(path);
      } else {
        upload.push({ path, content: Buffer.from(resolved, "utf-8") });
      }
    }
    plan.upload = upload;
    try {
      const sha = await this.pushPlan(plan);
      new Notice(sha ? `同步成功 ${sha.slice(0, 7)}` : "已同步");
    } catch (e: any) {
      new Notice(`推送失败：${e.message}`);
      throw e;
    }
  };

  /** 执行推送：拉取远端改动到本地，然后原子提交 */
  private async pushPlan(plan: {
    upload: Array<{ path: string; content: Buffer }>;
    pull: Array<{ path: string; remoteSha: string }>;
    localDelete: string[];
    remoteHead: string;
  }): Promise<string | null> {
    const { adapter } = this.app.vault;

    // 1. 把远端改动写到本地
    for (const { path, remoteSha } of plan.pull) {
      const buf = await this.gh.getBlob(remoteSha);
      const abs = `${(adapter as any).basePath}/${path}`;
      const fs = await import("fs/promises");
      await fs.mkdir(abs.substring(0, abs.lastIndexOf("/")), { recursive: true });
      await fs.writeFile(abs, buf);
    }

    // 2. 应用本地删除（远端删了 / 用户选择删除）
    const fs = await import("fs/promises");
    for (const path of plan.localDelete) {
      const abs = `${(adapter as any).basePath}/${path}`;
      await fs.rm(abs, { force: true });
    }

    // 3. 上传内容：本地文件 + 用户冲突决策
    if (!plan.upload.length && !plan.localDelete.length) {
      this.settings.lastSyncedCommit = plan.remoteHead;
      await this.saveSettings();
      return null;
    }

    const now = new Date().toISOString().slice(0, 16).replace("T", " ");
    const summary = [
      ...plan.upload.slice(0, 5).map((f) => f.path),
      ...(plan.localDelete.slice(0, 3).map((p) => `删除:${p}`)),
    ].join("、");
    const total = plan.upload.length + plan.localDelete.length;
    const more = total > 8 ? ` 等 ${total} 个文件` : "";
    const msg = `sync: ${summary}${more}（${this.settings.deviceName} ${now}）`;

    try {
      const result = await this.gh.pushCommit(
        plan.upload,
        plan.localDelete,
        msg,
        plan.remoteHead,
      );
      this.settings.lastSyncedCommit = result.commitSha;
      await this.saveSettings();
      await this.audit("sync", `推送 ${plan.upload.length} 个文件、删除 ${plan.localDelete.length} 个`, result.commitSha, "GitHub API 返回 commit sha", true);
      return result.commitSha;
    } catch (e: any) {
      if (e instanceof RemoteMovedError) {
        new Notice("远端已被其他设备更新，请重新同步以重新计算合并");
      }
      throw e;
    }
  }

  private openMergeModal() {
    if (!this.pendingConflicts.length) return;
    new MergeConflictModal(this.app, this, [...this.pendingConflicts], this.onMergeSave).open();
  }

  /** 把本地版本另存为 conflict 副本 */
  async saveConflictCopy(originalPath: string, content: string): Promise<void> {
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
    const device = (this.settings.deviceName || "device").replace(/[^A-Za-z0-9._-]/g, "-");
    const dot = originalPath.lastIndexOf(".");
    const stem = dot > 0 ? originalPath.substring(0, dot) : originalPath;
    const ext = dot > 0 ? originalPath.substring(dot) : "";
    const copyPath = `${stem}.conflict-${device}-${stamp}${ext}`;
    const fs = await import("fs/promises");
    const abs = `${(this.app.vault.adapter as any).basePath}/${copyPath}`;
    await fs.mkdir(abs.substring(0, abs.lastIndexOf("/")), { recursive: true });
    await fs.writeFile(abs, content, "utf-8");
  }

  /** 强制以本地覆盖远端：先建备份分支，再覆盖 */
  async forceOverwrite(): Promise<void> {
    if (!this.settings.ghToken) throw new Error("未配置 GitHub token");
    if (this.syncing) throw new Error("正在同步中");

    // 用文本输入确认（替代 system confirm）
    const ok = await this.confirmOverwrite();
    if (!ok) return;

    this.syncing = true;
    try {
      const remote = await this.gh.getRef();
      const backup = await this.gh.backupToBranch(remote.commitSha, this.settings.deviceName);
      new Notice(`远端原内容已备份到分支：${backup}`);

      const localFiles = await this.tracker.scanWithContents();
      const uploads = [...localFiles].map(([path, content]) => ({ path, content }));
      const now = new Date().toISOString();
      const msg = `chore: 强制以本地覆盖远端\n\n设备：${this.settings.deviceName}\n时间：${now}\n备份分支：${backup}\n说明：用户主动发起的强制覆盖，远端原内容已备份到该分支`;

      // 构建完整树（删除远端所有文件，再上传本地全部）
      const remoteFiles = await this.gh.listFiles();
      const deletions = [...remoteFiles.keys()].filter((p) => !localFiles.has(p));
      const result = await this.gh.pushCommit(uploads, deletions, msg, remote.commitSha);
      // pushCommit 是 fast-forward；这里需要把分支从备份 commit 强推到新 commit
      // 由于新 commit 的 parent 就是 remote.commitSha，本身就是 fast-forward，无需再 force
      // 但用户语义是"覆盖"：新提交树 = 本地完整树，已经达成覆盖目的
      this.settings.lastSyncedCommit = result.commitSha;
      await this.saveSettings();
      await this.audit("force-overwrite", `强制覆盖，备份 ${backup}`, result.commitSha, "GitHub API", true);
      new Notice(`覆盖完成，远端已指向本地内容（备份分支：${backup}）`);
    } catch (e: any) {
      await this.audit("force-overwrite", "强制覆盖", "", e.message, false).catch(() => {});
      throw e;
    } finally {
      this.syncing = false;
      this.refreshViews();
    }
  }

  private confirmOverwrite(): Promise<boolean> {
    const repo = this.settings.ghRepo;
    const branch = this.settings.ghBranch;
    return new Promise((resolve) => {
      const modal = new (class extends Modal {
        private input = "";
        onOpen() {
          this.setTitle("强制以本地覆盖远端");
          this.contentEl.createEl("p", {
            text: `此操作会：\n1. 把远端当前内容备份到固定分支 lifeos-backup/<设备>（已有备份则覆盖备份）\n2. 用本地完整文件集覆盖远端 ${repo} 的 ${branch} 分支\n\n请输入仓库名以确认：`,
          });
          new Setting(this.contentEl).addText((t) => {
            t.setPlaceholder(repo);
            t.onChange((v) => { this.input = v; });
          });
          const footer = this.contentEl.createDiv({ cls: "lifeos-merge-footer" });
          footer.createEl("button", { text: "确认覆盖", cls: "lifeos-btn mod-warning" }).addEventListener("click", () => {
            resolve(this.input.trim() === repo);
            this.close();
          });
          footer.createEl("button", { text: "取消", cls: "lifeos-btn" }).addEventListener("click", () => {
            resolve(false);
            this.close();
          });
        }
      })(this.app);
      modal.open();
    });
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
