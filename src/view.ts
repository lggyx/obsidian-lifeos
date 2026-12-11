import { ItemView, WorkspaceLeaf } from "obsidian";
import type LifeOSPlugin from "./main";
import type { CalendarEvent, TaskItem } from "./google";
import { computeFileChanges, ChangesModal } from "./changes";

export const VIEW_TYPE_LIFEOS = "lifeos-view";

export class LifeOSView extends ItemView {
  constructor(leaf: WorkspaceLeaf, private plugin: LifeOSPlugin) {
    super(leaf);
  }

  getViewType(): string {
    return VIEW_TYPE_LIFEOS;
  }

  getDisplayText(): string {
    return "LifeOS";
  }

  getIcon(): string {
    return "layout-dashboard";
  }

  async onOpen() {
    this.render();
  }

  /** 全量重绘（定时刷新 / 手动刷新时调用） */
  async refresh() {
    this.render();
  }

  private async render() {
    const root = this.contentEl;
    root.empty();
    root.addClass("lifeos-dashboard");

    // ===== 头部 =====
    const header = root.createDiv({ cls: "lifeos-header" });
    header.createEl("h2", { text: "🏠 LifeOS" });
    const dateEl = header.createEl("div", { cls: "lifeos-date" });
    const now = new Date();
    const week = ["日", "一", "二", "三", "四", "五", "六"];
    dateEl.setText(`${now.getMonth() + 1}月${now.getDate()}日 周${week[now.getDay()]}`);

    // ===== 今日聚焦 =====
    const focus = root.createDiv({ cls: "lifeos-section" });
    focus.createEl("h3", { text: "✅ 今日聚焦" });
    const focusList = focus.createDiv({ cls: "lifeos-focus" });
    for (let i = 0; i < 3; i++) {
      const item = focusList.createDiv({ cls: "lifeos-focus-item" });
      item.createEl("input", { type: "text", placeholder: "要做什么？" });
    }

    // ===== Google 日程 =====
    const cal = root.createDiv({ cls: "lifeos-section" });
    const calHeader = cal.createDiv({ cls: "lifeos-section-header" });
    calHeader.createEl("h3", { text: "📅 今日日程" });
    const refreshBtn = calHeader.createEl("span", { cls: "lifeos-action", text: "⟳" });
    refreshBtn.addEventListener("click", () => this.render());
    const calBody = cal.createDiv({ cls: "lifeos-body" });
    this.renderCalendar(calBody);

    // ===== Google 待办 =====
    const tasks = root.createDiv({ cls: "lifeos-section" });
    tasks.createEl("h3", { text: "☑️ 待办" });
    const taskBody = tasks.createDiv({ cls: "lifeos-body" });
    this.renderTasks(taskBody);

    // ===== 快速入口 =====
    const links = root.createDiv({ cls: "lifeos-section" });
    links.createEl("h3", { text: "🔗 快速入口" });
    const grid = links.createDiv({ cls: "lifeos-grid" });
    const entries = [
      { label: "想法速记", icon: "💡", path: "03-记录/想法.md" },
      { label: "项目索引", icon: "📋", path: "01-项目/_索引.md" },
      { label: "组织索引", icon: "🏢", path: "02-组织/_索引.md" },
      { label: "个人档案", icon: "👤", path: "04-档案/身份.md" },
      { label: "项目库", icon: "📊", path: "01-项目/项目.base" },
      { label: "时间线", icon: "📅", path: "08-画板/项目时间线.canvas" },
    ];
    for (const e of entries) {
      const btn = grid.createDiv({ cls: "lifeos-entry" });
      btn.createEl("span", { cls: "lifeos-entry-icon", text: e.icon });
      btn.createEl("span", { cls: "lifeos-entry-label", text: e.label });
      btn.addEventListener("click", async () => {
        await this.app.workspace.openLinkText(e.path, "", false);
      });
    }
    // 时间面板入口
    const tlBtn = grid.createDiv({ cls: "lifeos-entry lifeos-entry-tl" });
    tlBtn.createEl("span", { cls: "lifeos-entry-icon", text: "🗓️" });
    tlBtn.createEl("span", { cls: "lifeos-entry-label", text: "时间面板" });
    tlBtn.addEventListener("click", () => this.plugin.activateTimeline());

    // ===== 收集箱 =====
    const inbox = root.createDiv({ cls: "lifeos-section" });
    inbox.createEl("h3", { text: "📥 收集箱" });
    const inboxBody = inbox.createDiv({ cls: "lifeos-body" });
    try {
      const folder = this.app.vault.getAbstractFileByPath("07-收集箱/待整理");
      if (folder && "children" in folder) {
        const files = (folder as any).children.filter((f: any) => f.name !== ".gitkeep");
        inboxBody.createEl("span", { cls: "lifeos-inbox-count", text: `${files.length} 个待整理` });
      } else {
        inboxBody.createEl("span", { cls: "lifeos-inbox-count", text: "0 个待整理" });
      }
    } catch {
      inboxBody.setText("—");
    }

    // ===== Git 同步 =====
    const sync = root.createDiv({ cls: "lifeos-section" });
    const syncHeader = sync.createDiv({ cls: "lifeos-section-header" });
    syncHeader.createEl("h3", { text: "🔄 同步" });
    const syncBody = sync.createDiv({ cls: "lifeos-body" });
    this.renderGit(syncBody);
  }

  private async renderGit(container: HTMLElement) {
    if (!this.plugin.settings.ghToken) {
      container.createEl("div", { cls: "lifeos-placeholder", text: "未配置 GitHub token，请到设置页填写" });
      return;
    }
    container.setText("检查中…");
    try {
      const remote = await this.plugin.gh.check();
      if (!remote.reachable) {
        container.empty();
        container.createEl("div", { cls: "lifeos-git-dirty", text: `远端不可达：${remote.message}` });
        return;
      }

      // 直接对比本地与远端树（与同步计划、变更详情同一口径）
      const localFiles = await this.plugin.tracker.scanWithContents();
      const remoteSnap = await this.plugin.gh.getSnapshot();
      let changed = 0;
      const allPaths = new Set<string>([...localFiles.keys(), ...remoteSnap.files.keys()]);
      for (const p of allPaths) {
        const l = localFiles.get(p);
        const r = remoteSnap.files.get(p);
        const lSha = l ? this.plugin.tracker.gitBlobSha(l) : null;
        if (lSha !== (r?.sha ?? null)) changed++;
      }

      container.empty();
      const status = container.createDiv({ cls: "lifeos-git-status" });
      status.createEl("span", {
        cls: changed ? "lifeos-git-dirty" : "lifeos-git-clean",
        text: changed ? `${changed} 个文件待同步` : "本地与远端一致 ✓",
      });
      if (remote.branchSha) {
        status.createEl("span", { cls: "lifeos-git-ahead", text: `远端 ${remote.branchSha.slice(0, 7)}` });
      }

      const actions = container.createDiv({ cls: "lifeos-git-actions" });
      const syncBtn = actions.createEl("button", { text: "同步到 GitHub", cls: "lifeos-btn" });
      syncBtn.disabled = this.plugin.syncing;
      syncBtn.addEventListener("click", async () => {
        syncBtn.disabled = true;
        syncBtn.textContent = "同步中…";
        try {
          const sha = await this.plugin.doSync();
          new (require("obsidian").Notice)(sha ? `同步成功 ${sha.slice(0, 7)}` : "已同步");
        } catch (e: any) {
          new (require("obsidian").Notice)(`同步失败：${e.message}`);
        }
        this.refresh();
      });
      if (this.plugin.pendingConflicts.length) {
        const resolveBtn = actions.createEl("button", { text: `解决冲突（${this.plugin.pendingConflicts.length}）`, cls: "lifeos-btn mod-warning" });
        resolveBtn.addEventListener("click", () => {
          (this.plugin as any).openMergeModal?.();
        });
      }

      // 变更详情：对比本地与远端，逐文件显示差异
      const detailBtn = actions.createEl("button", { text: "查看变更详情", cls: "lifeos-btn" });
      detailBtn.disabled = this.plugin.syncing;
      detailBtn.addEventListener("click", async () => {
        detailBtn.disabled = true;
        detailBtn.textContent = "对比中…";
        try {
          const fileChanges = await computeFileChanges(
            this.plugin.gh,
            this.plugin.tracker,
            this.plugin.settings.lastSyncedCommit || null,
          );
          detailBtn.disabled = false;
          detailBtn.textContent = "查看变更详情";
          new ChangesModal(this.app, fileChanges).open();
        } catch (e: any) {
          detailBtn.disabled = false;
          detailBtn.textContent = "查看变更详情";
          new (require("obsidian").Notice)(`获取变更失败：${e.message}`);
        }
      });
    } catch (e: any) {
      container.setText(`同步状态失败：${e.message}`);
    }
  }

  private async renderCalendar(container: HTMLElement) {
    if (!this.plugin.auth.isAuthorized()) {
      container.createEl("div", {
        cls: "lifeos-placeholder",
        text: "未授权 Google，请到设置页完成授权",
      });
      return;
    }
    container.setText("加载中…");
    try {
      const events = await this.plugin.calendar.todayEvents(this.plugin.settings.calendarIds);
      container.empty();
      if (!events.length) {
        container.createEl("div", { cls: "lifeos-placeholder", text: "今天没有日程 🎉" });
        return;
      }
      for (const ev of events) {
        container.appendChild(this.eventRow(ev));
      }
    } catch (e: any) {
      container.setText(`加载失败：${e.message}`);
    }
  }

  private eventRow(ev: CalendarEvent): HTMLElement {
    const row = document.createElement("div");
    row.className = "lifeos-event";
    const time = ev.allDay
      ? "全天"
      : `${ev.start.getHours().toString().padStart(2, "0")}:${ev.start.getMinutes().toString().padStart(2, "0")}`;
    const timeEl = document.createElement("span");
    timeEl.className = "lifeos-event-time";
    timeEl.textContent = time;
    const titleEl = document.createElement("span");
    titleEl.className = "lifeos-event-title";
    titleEl.textContent = ev.title;
    if (ev.htmlLink) {
      titleEl.addEventListener("click", () => {
        const { shell } = require("electron");
        shell.openExternal(ev.htmlLink);
      });
      titleEl.style.cursor = "pointer";
    }
    row.appendChild(timeEl);
    row.appendChild(titleEl);
    if (ev.location) {
      const loc = document.createElement("div");
      loc.className = "lifeos-event-loc";
      loc.textContent = `📍 ${ev.location}`;
      row.appendChild(loc);
    }
    return row;
  }

  private async renderTasks(container: HTMLElement) {
    if (!this.plugin.auth.isAuthorized()) {
      container.createEl("div", { cls: "lifeos-placeholder", text: "未授权 Google" });
      return;
    }
    container.setText("加载中…");
    try {
      const listId = this.plugin.settings.taskListId || (await this.plugin.tasks.listTaskLists())[0]?.id;
      if (!listId) {
        container.setText("（无任务列表）");
        return;
      }
      const tasks = await this.plugin.tasks.openTasks(listId);
      container.empty();
      if (!tasks.length) {
        container.createEl("div", { cls: "lifeos-placeholder", text: "没有待办 ✨" });
        return;
      }
      for (const t of tasks) {
        container.appendChild(this.taskRow(listId, t));
      }
    } catch (e: any) {
      container.setText(`加载失败：${e.message}`);
    }
  }

  private taskRow(listId: string, t: TaskItem): HTMLElement {
    const row = document.createElement("div");
    row.className = "lifeos-task";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = t.completed;
    cb.addEventListener("change", async () => {
      row.style.opacity = "0.5";
      try {
        await this.plugin.tasks.completeTask(listId, t.id);
        row.remove();
      } catch {
        cb.checked = false;
        row.style.opacity = "1";
      }
    });
    const label = document.createElement("span");
    label.className = "lifeos-task-title";
    label.textContent = t.title;
    row.appendChild(cb);
    row.appendChild(label);
    if (t.due) {
      const due = document.createElement("span");
      due.className = "lifeos-task-due";
      due.textContent = t.due.slice(0, 10);
      row.appendChild(due);
    }
    return row;
  }

  async onClose() {}
}
