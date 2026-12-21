// 移动端 Obsidian 没有 Node 的 Buffer 全局；注入 polyfill 让同步引擎的字节处理可用
import { Buffer as BufferPolyfill } from "buffer/";
if (typeof (globalThis as any).Buffer === "undefined") {
  (globalThis as any).Buffer = BufferPolyfill;
}

import { Plugin, Notice, Modal, Setting, Platform } from "obsidian";
import { LifeOSView, VIEW_TYPE_LIFEOS } from "./view";
import { TimelineView, VIEW_TYPE_TIMELINE } from "./timeline";
import { LifeOSSettingTab } from "./settings";
import { GoogleAuth, GoogleCalendar, GoogleTasks, setGoogleProxyProvider } from "./google";
import type { CalendarEvent } from "./google";
import { GitHubSync, RemoteMovedError } from "./github";
import { ChangeTracker } from "./tracker";
import { SyncPlanner, ConflictItem, SyncDecision, SyncMode } from "./sync-engine";
import { MergeConflictModal } from "./merge-modal";
import { generateReport, reportExists, ReportKind } from "./report";
import { GoogleCache } from "./cache";
import { AiClient } from "./ai";
import { IcsStore, TodoIcsStore } from "./ics";
import { DataStateService } from "./data-state";
import { QuadrantStore, sanitizeQuadrants, QUADRANTS_PATH, QuadrantMap } from "./quadrants";

interface LifeOSSettings {
  // Google
  clientId: string;
  clientSecret: string;
  /** 访问 Google 用的代理（如 http://127.0.0.1:7890），留空走系统代理/环境变量 */
  googleProxy: string;
  calendarIds: string[];
  taskListId: string;
  refreshIntervalMinutes: number;
  /** Google 数据→本地快照→GitHub 的周期（分钟） */
  googleSnapshotIntervalMinutes: number;
  /** 刷新快照后是否自动同步到 GitHub */
  snapshotAutoSync: boolean;
  // GitHub 同步
  ghToken: string;
  ghOwner: string;
  ghRepo: string;
  ghBranch: string;
  /** 定时同步使用的模式：two-way | push-only | pull-only */
  autoSyncMode: SyncMode;
  /** 是否允许自动同步（含写操作） */
  autoSync: boolean;
  syncIntervalMinutes: number;
  deviceName: string;
  lastSyncedCommit: string;  // 上次成功同步的远端 HEAD（基准）
  /** 上次本地同步时间（ISO），用于远端提交时间的保护判断 */
  lastSyncedAt: string;
  /** 任务四象限映射：taskId -> "1" | "2" | "3" | "4" | "inbox" */
  taskQuadrants: Record<string, string>;
  // AI 助手（OpenAI 兼容接口）
  aiBaseUrl: string;
  aiApiKey: string;
  aiModel: string;
}

const DEFAULT_SETTINGS: LifeOSSettings = {
  clientId: "",
  clientSecret: "",
  googleProxy: "",
  calendarIds: ["primary"],
  taskListId: "",
  refreshIntervalMinutes: 15,
  googleSnapshotIntervalMinutes: 60,
  snapshotAutoSync: true,
  ghToken: "",
  ghOwner: "lggyx",
  ghRepo: "life-os",
  ghBranch: "main",
  autoSync: false,
  autoSyncMode: "two-way",
  syncIntervalMinutes: 30,
  deviceName: "Linux",
  lastSyncedCommit: "",
  lastSyncedAt: "",
  taskQuadrants: {},
  aiBaseUrl: "",
  aiApiKey: "",
  aiModel: "",
};

export default class LifeOSPlugin extends Plugin {
  declare settings: LifeOSSettings;
  auth!: GoogleAuth;
  calendar!: GoogleCalendar;
  tasks!: GoogleTasks;
  cache!: GoogleCache;
  ics!: IcsStore;
  todoIcs!: TodoIcsStore;
  ai!: AiClient;
  gh!: GitHubSync;
  tracker!: ChangeTracker;
  planner!: SyncPlanner;
  dataState!: DataStateService;
  /** 四象限归类（随仓库同步，桌面写、移动端只读） */
  quadrants!: QuadrantStore;
  syncing = false;

  private refreshTimer: number | null = null;
  private snapshotTimer: number | null = null;
  private syncTimer: number | null = null;
  /** 本轮待解决的冲突（供“继续解决”按钮使用） */
  pendingConflicts: ConflictItem[] = [];
  /** 最近一次同步的实际结果，供界面如实提示这次到底有没有推上去 */
  lastSyncOutcome: "pushed" | "pulled" | "none" | "cancelled" | "conflicts" | null = null;
  /** 自动同步（归类等本地改动后触发）的合并与排队状态 */
  private autoSyncWanted = false;
  private autoSyncRunning = false;
  private autoSyncDone: Promise<string | null> | null = null;
  /** 触发冲突时正在使用的同步模式，解决后按原模式继续 */
  private pendingSyncMode: SyncMode = "two-way";

  async onload() {
    await this.loadSettings();
    this.quadrants = new QuadrantStore(this.app.vault.adapter);
    await this.loadQuadrants();

    this.cache = new GoogleCache(this);
    await this.cache.init();
    this.ics = new IcsStore(this.app.vault.adapter);
    this.todoIcs = new TodoIcsStore(this.app.vault.adapter);
    await this.loadPendingMutations();

    // 数据文件被同步写入（创建/修改/删除）时，移动端立即重新加载快照与 ICS
    const dataFiles = new Set([
      ".lifeos/google-cache.json",
      ".lifeos/calendar.ics",
      ".lifeos/tasks.ics",
      QUADRANTS_PATH,
    ]);
    const onDataFile = (file: { path: string }) => {
      if (!dataFiles.has(file.path)) return;
      void this.loadQuadrants().then(() =>
        this.cache.reloadMobileSnapshot().then(() => {
          if (this.isReadOnlyDevice()) this.refreshViews();
        }),
      );
    };
    this.registerEvent(this.app.vault.on("create", onDataFile));
    this.registerEvent(this.app.vault.on("modify", onDataFile));
    this.registerEvent(this.app.vault.on("delete", onDataFile));

    this.auth = new GoogleAuth(
      () => this.settings.clientId,
      () => this.settings.clientSecret,
    );
    // Google 请求代理：设置页可手动填（如 Clash 的 http://127.0.0.1:7890）
    setGoogleProxyProvider(() => this.settings.googleProxy || null);
    this.calendar = new GoogleCalendar(this.auth, this.cache, this.ics);
    this.tasks = new GoogleTasks(this.auth, this.cache);
    this.ai = new AiClient(() => ({
      baseUrl: this.settings.aiBaseUrl,
      apiKey: this.settings.aiApiKey,
      model: this.settings.aiModel,
    }));

    this.gh = new GitHubSync({
      token: this.settings.ghToken,
      owner: this.settings.ghOwner,
      repo: this.settings.ghRepo,
      branch: this.settings.ghBranch,
    });

    this.tracker = new ChangeTracker(this.app.vault.adapter, [], this.app.vault.configDir || ".obsidian");
    await this.tracker.loadGitignore();
    this.planner = new SyncPlanner(this.gh, this.tracker);
    this.dataState = new DataStateService(this);

    this.registerView(VIEW_TYPE_LIFEOS, (leaf) => new LifeOSView(leaf, this));
    this.registerView(VIEW_TYPE_TIMELINE, (leaf) => new TimelineView(leaf, this));
    this.addSettingTab(new LifeOSSettingTab(this.app, this));

    this.addRibbonIcon("layout-dashboard", "打开 LifeOS", () => this.activateTimeline());
    this.addCommand({ id: "open-dashboard", name: "打开 LifeOS", callback: () => this.activateTimeline() });
    this.addCommand({
      id: "capture-idea",
      name: "快速记录想法",
      callback: async () => {
        await this.app.workspace.openLinkText("03-记录/想法.md", "", false);
      },
    });
    this.addCommand({
      id: "open-scratchpad",
      name: "打开今日速记",
      callback: () => this.openScratchpadNote(),
    });
    this.addCommand({
      id: "sync-now",
      name: "同步：按设置的同步模式",
      callback: () => this.doSync(),
    });
    this.addCommand({
      id: "sync-push-only",
      name: "同步：只推送本地到 GitHub",
      callback: () => {
        if (this.isReadOnlyDevice()) {
          new Notice("移动端为只读模式，不能推送；已改为拉取远端");
        }
        return this.doSync("push-only");
      },
    });
    this.addCommand({
      id: "sync-pull-only",
      name: "同步：只拉取 GitHub 到本地",
      callback: () => this.doSync("pull-only"),
    });
    // 复盘模块暂时下线（页签已移除）；恢复时重新启用以下命令与定时任务
    // gen-report-week / gen-report-month / gen-report-year

    this.app.workspace.onLayoutReady(() => {
      this.migrateLegacyView();
      // 只读设备（移动端）先把快照加载完再打开面板，否则首屏判定为无数据；
      // 本地没有时直接从 GitHub 拉取缓存（不依赖外部同步工具拉隐藏目录）
      if (this.isReadOnlyDevice()) {
        void (async () => {
          await this.cache.ensureMobileSnapshot();
          if (!this.cache.hasMobileData()) {
            await this.cache.fetchSnapshotFromGithub();
          }
          this.activateTimelineOnce();
          this.refreshViews();
          // 移动端启动后自动拉取一次远端，获取最新笔记与数据
          if (this.settings.ghToken) {
            void this.doSync().catch((e) => console.error("[lifeos] 移动端启动拉取失败", e));
          }
        })();
      } else {
        this.activateTimelineOnce();
      }
      this.restartRefreshTimer();
      this.restartSyncTimer();
      this.startSnapshotTimer();
      this.dataState.start();
      // 桌面端启动后应用移动端修改队列，并刷新只读快照
      window.setTimeout(() => void this.flushPendingMutations().then(() => this.refreshMobileSnapshot()), 5000);
      // this.startReportScheduler(); —— 复盘模块暂停，恢复页签后再启用
    });
  }

  /** 把旧版侧栏视图统一迁移到完整面板（关闭旧视图，保留用户布局的其他部分） */
  private migrateLegacyView() {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_LIFEOS)) {
      leaf.detach();
    }
  }

  /** 启动时如果没有任何 LifeOS 面板就打开一个（保留原先自动打开的体验） */
  private activateTimelineOnce() {
    if (!this.app.workspace.getLeavesOfType(VIEW_TYPE_TIMELINE).length) {
      void this.activateTimeline();
    }
  }

  onunload() {
    this.app.workspace.detachLeavesOfType(VIEW_TYPE_LIFEOS);
    if (this.refreshTimer) window.clearInterval(this.refreshTimer);
    if (this.snapshotTimer) window.clearInterval(this.snapshotTimer);
    if (this.syncTimer) window.clearInterval(this.syncTimer);
    if (this.reportTimer) window.clearTimeout(this.reportTimer);
    if (this.reportTick) window.clearInterval(this.reportTick);
    this.dataState?.stop();
  }

  /** 生成报告（命令与定时共用；已存在则提示） */
  async runReport(kind: ReportKind, silentIfMissing = false): Promise<void> {
    try {
      if (await reportExists(this.app, kind)) {
        if (!silentIfMissing) new Notice("本期报告已存在，如需重做请先删除对应文件");
        return;
      }
      const path = await generateReport(this, kind);
      new Notice(`已生成：${path}`);
    } catch (e: any) {
      if (!silentIfMissing) new Notice(`生成失败：${e.message}`);
      console.error("[lifeos] 报告生成失败", e);
    }
  }

  /**
   * 定时报告：每小时检查一次，周日 21:00 生成周报、每月最后一天 21:00 生成月报、
   * 12 月 31 日 21:00 生成年报。已生成会自动跳过（幂等）。
   */
  private reportTimer: number | null = null;
  private reportTick: number | null = null;

  startReportScheduler() {
    if (this.reportTick) window.clearInterval(this.reportTick);
    const check = () => {
      const now = new Date();
      if (now.getHours() !== 21) return;
      const isSunday = now.getDay() === 0;
      const isMonthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate() === now.getDate();
      const isYearEnd = isMonthEnd && now.getMonth() === 11;
      if (isYearEnd) this.runReport("year", true);
      else if (isMonthEnd) this.runReport("month", true);
      else if (isSunday) this.runReport("week", true);
    };
    this.reportTick = window.setInterval(check, 60 * 60 * 1000);
    check(); // 启动时立即检查一次
  }

  /** 打开时间面板（标签页） */
  /** 打开（不存在则创建）今日速记笔记 */
  async openScratchpadNote(): Promise<void> {
    const today = new Date();
    const path = `03-记录/速记/${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}.md`;
    try {
      if (!(await this.app.vault.adapter.exists(path))) {
        if (!this.app.vault.getAbstractFileByPath("03-记录/速记")) {
          try { await this.app.vault.createFolder("03-记录/速记"); } catch { /* 已存在 */ }
        }
        await this.app.vault.create(path, `# ${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")} 速记\n\n`);
      }
      await this.app.workspace.openLinkText(path, "", false);
    } catch (e: any) {
      new Notice(`打开速记失败：${e.message}`);
    }
  }

  async activateTimeline() {
    const { workspace } = this.app;
    const existing = workspace.getLeavesOfType(VIEW_TYPE_TIMELINE);
    if (existing.length) {
      workspace.revealLeaf(existing[0]);
      return;
    }
    const leaf = workspace.getLeaf(true);
    leaf.setViewState({ type: VIEW_TYPE_TIMELINE, active: true });
    workspace.revealLeaf(leaf);
  }

  /**
   * 是否为只读设备（移动端）：只从远端拉取，不接受任何写操作。
   * 同时看 Platform.isMobileApp 与 app.isMobile，后者在桌面模拟移动端时也为 true，
   * 保证逻辑可被验证；真机上两者一致。
   */
  isReadOnlyDevice(): boolean {
    // App.isMobile 在官方文档中有说明，但 obsidian 的类型声明里没有，这里显式收窄
    const appMobile = Boolean((this.app as unknown as { isMobile?: boolean }).isMobile);
    return Platform.isMobileApp || appMobile;
  }

  /** 是否有可用的 Google 数据：桌面授权，或本地存在同步过来的缓存快照 */
  hasGoogleData(): boolean {
    // 不依赖 Platform 静态值：只要内存里有快照数据就算可用，
    // 桌面端若未授权但有快照，读本地快照也无害。
    return this.auth.isAuthorized() || this.cache.hasMobileData();
  }

  /** Google 写操作是否可用（桌面授权即可写；移动端以队列方式回写） */
  canWriteGoogle(): boolean {
    return Platform.isDesktopApp && this.auth.isAuthorized();
  }

  /** 日历写入是否可用（需要 calendar.events 权限） */
  canWriteCalendar(): boolean {
    return this.canWriteGoogle() && this.auth.hasCalendarWrite();
  }

  /** ===== 待办修改队列：本地先改→持久化→桌面回写 Google ===== */
  private pendingMutations: Array<{
    id: string;
    op: "update" | "complete" | "create" | "create_event";
    listId?: string;
    taskId?: string;
    patch?: { title?: string; notes?: string | null; due?: string | null };
    create?: { title: string; notes?: string; due?: string | null; quadrant?: string };
    event?: { title: string; start: string; end?: string; allDay?: boolean; description?: string; location?: string; uid: string };
    createdAt: string;
  }> = [];

  async loadPendingMutations(): Promise<void> {
    try {
      const p = ".lifeos/google-mutations.json";
      if (await this.app.vault.adapter.exists(p)) {
        const data = JSON.parse(await this.app.vault.adapter.read(p));
        if (Array.isArray(data)) this.pendingMutations = data;
      }
    } catch { /* 无队列文件 */ }
  }

  private async savePendingMutations(): Promise<void> {
    try {
      if (!(await this.app.vault.adapter.exists(".lifeos"))) {
        await this.app.vault.adapter.mkdir(".lifeos");
      }
      await this.app.vault.adapter.write(".lifeos/google-mutations.json", JSON.stringify(this.pendingMutations, null, 2));
    } catch (e) {
      console.error("[lifeos] 修改队列写入失败", e);
    }
  }

  getPendingMutationCount(): number { return this.pendingMutations.length; }

  /** 记录一次任务修改：桌面直接执行并写快照；移动端只读，不接受修改 */
  async queueTaskMutation(
    op: "update" | "complete",
    listId: string,
    taskId: string,
    patch?: { title?: string; notes?: string | null; due?: string | null },
  ): Promise<void> {
    if (this.isReadOnlyDevice()) {
      new Notice("移动端为只读模式，修改请在桌面端进行");
      return;
    }
    if (this.canWriteGoogle()) {
      let wrote = false;
      try {
        if (op === "complete") await this.tasks.completeTask(listId, taskId);
        else if (patch) await this.tasks.updateTask(listId, taskId, patch);
        wrote = true;
        new Notice("已同步到 Google Tasks");
      } catch (e: any) {
        new Notice(`Google 更新失败，已转为本地队列：${e.message}`);
      }
      if (wrote) {
        // 快照刷新单独处理，失败不影响“已直写成功”的判定
        try { await this.refreshMobileSnapshot(); } catch { /* 下轮定时重试 */ }
        return;
      }
    }
    // 入队并持久化（随 GitHub 同步到桌面）
    this.pendingMutations.push({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      op, listId, taskId, patch,
      createdAt: new Date().toISOString(),
    });
    await this.savePendingMutations();
    new Notice("改动已记录，桌面端同步后将回写 Google");
  }

  /** 新建日程：桌面直写 Google；移动端只读，不接受写操作 */
  async createCalendarEvent(data: {
    title: string; start: string; end?: string; allDay?: boolean; description?: string; location?: string;
  }): Promise<string> {
    if (this.isReadOnlyDevice()) {
      new Notice("移动端为只读模式，创建日程请在桌面端进行");
      return "";
    }
    const icsEvent = await this.ics.addLocal(data);
    if (this.canWriteCalendar()) {
      try {
        await this.calendar.insertEvent({ ...data, uid: icsEvent.uid });
        await this.ics.markSynced(icsEvent.uid);
        new Notice("已创建 Google 日程");
        try { await this.refreshMobileSnapshot(); } catch { /* 下轮重试 */ }
        return icsEvent.uid;
      } catch (e: any) {
        new Notice(`Google 创建失败，已保留本地日程并排队：${e.message}`);
      }
    }
    this.ics = this.ics;
    this.pendingMutations.push({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      op: "create_event",
      event: { ...data, uid: icsEvent.uid },
      createdAt: new Date().toISOString(),
    });
    await this.savePendingMutations();
    new Notice("日程已写入本地 ICS，桌面端同步后将回写 Google");
    return icsEvent.uid;
  }

  /** 新建任务：桌面直写 Google；移动端只读，不接受写操作 */
  async queueTaskCreate(
    listId: string,
    data: { title: string; notes?: string; due?: string | null; quadrant?: string },
  ): Promise<void> {
    if (this.isReadOnlyDevice()) {
      new Notice("移动端为只读模式，新建待办请在桌面端进行");
      return;
    }
    if (this.canWriteGoogle()) {
      let createdId = "";
      try {
        createdId = await this.tasks.insertTask(listId, data);
        if (data.quadrant && createdId) {
          this.settings.taskQuadrants[createdId] = data.quadrant;
          await this.saveSettings();
        }
        new Notice("已创建 Google 待办");
        try { await this.refreshMobileSnapshot(); } catch { /* 下轮重试 */ }
        // 带象限的新建会改归类文件；等快照刷新完再同步，推上去的才是完整数据
        if (data.quadrant && createdId) void this.requestAutoSync();
        return;
      } catch (e: any) {
        new Notice(`Google 创建失败，已转为本地队列：${e.message}`);
      }
    }
    this.pendingMutations.push({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      op: "create",
      listId,
      create: data,
      createdAt: new Date().toISOString(),
    });
    await this.savePendingMutations();
    new Notice("待办已记录，桌面端同步后将创建到 Google");
  }

  /** 桌面端应用队列中的修改，成功后清空 */
  async flushPendingMutations(): Promise<number> {
    if (!this.canWriteGoogle() || !this.pendingMutations.length) return 0;
    let ok = 0;
    let quadrantTouched = false;
    for (const item of [...this.pendingMutations]) {
      try {
        if (item.op === "complete" && item.taskId && item.listId) await this.tasks.completeTask(item.taskId, item.listId);
        else if (item.op === "update" && item.taskId && item.listId && item.patch) await this.tasks.updateTask(item.taskId, item.listId, item.patch);
        else if (item.op === "create" && item.create && item.listId) {
          const newId = await this.tasks.insertTask(item.listId, item.create);
          if (newId && item.create.quadrant) {
            this.settings.taskQuadrants[newId] = item.create.quadrant;
            await this.saveSettings();
            quadrantTouched = true;
          }
        } else if (item.op === "create_event" && item.event) {
          if (!this.canWriteCalendar()) throw new Error("缺少 calendar.events 权限");
          await this.calendar.insertEvent(item.event);
          await this.ics.markSynced(item.event.uid);
        }
        this.pendingMutations = this.pendingMutations.filter((m) => m.id !== item.id);
        ok++;
      } catch { /* 失败保留在队列中，下次重试 */ }
    }
    if (ok) {
      await this.savePendingMutations();
      await this.refreshMobileSnapshot();
      new Notice(`已回写 ${ok} 项修改到 Google`);
      if (quadrantTouched) void this.requestAutoSync();
    }
    return ok;
  }

  /**
   * 桌面端：把未来一年日历与待办写入 vault 快照（.lifeos/google-cache.json），
   * 随 GitHub 同步到移动端供只读展示。
   */
  async refreshMobileSnapshot(): Promise<void> {
    if (!Platform.isDesktopApp || !this.auth.isAuthorized()) return;

    // 只同步设置里指定的日历，不再把自动订阅的节假日等日历混入镜像
    const calendarIds = this.settings.calendarIds.length ? this.settings.calendarIds : ["primary"];

    let events: CalendarEvent[] | null = null;
    let eventsComplete = false;
    try {
      const all = await this.calendar.fetchAllEvents(calendarIds);
      events = all.events;
      eventsComplete = all.complete;
    } catch (e) {
      console.error("[lifeos] 全量日程拉取失败，保留现有 ICS", e);
    }

    let taskLists: Array<{ listId: string; title: string; items: any[] }> | null = null;
    try {
      const lists = await this.tasks.fetchAllTasks();
      const todos = [];
      taskLists = [];
      for (const list of lists) {
        const open = list.items.filter((t) => !t.completed);
        taskLists.push({ listId: list.listId, title: list.title, items: open });
        for (const t of list.items) {
          todos.push({
            uid: `lifeos-task-${list.listId}-${t.id}@local`,
            title: t.title,
            notes: t.notes,
            due: t.due,
            completed: t.completed,
            listId: list.listId,
            listTitle: list.title,
          });
        }
      }
      await this.todoIcs.save(todos);
    } catch (e) {
      console.error("[lifeos] 全量任务拉取失败，保留现有任务文件", e);
    }

    try {
      if (events && taskLists) {
        await this.cache.writeMobileSnapshot(events, taskLists);
      }
      if (events) {
        // 只有完整拉取时才替换镜像；失败/截断时只合并，不删除旧事件
        await this.ics.mergeRemote(events, eventsComplete);
      }
    } catch (e) {
      console.error("[lifeos] 移动端快照更新失败", e);
    }
  }

  /** 列出本地存在、远端分支没有的文件（用于清理远程已删除的残留） */
  async findLocalExtras(): Promise<string[]> {
    const [local, remote] = await Promise.all([
      this.tracker.scanWithContents(),
      this.gh.getSnapshot(),
    ]);
    const extras: string[] = [];
    for (const path of local.keys()) {
      if (!remote.files.has(path)) extras.push(path);
    }
    return extras.sort();
  }

  /** 清理本地多余文件：列出清单，用户确认后移入回收站 */
  async cleanupLocalExtras(): Promise<void> {
    if (this.syncing) throw new Error("正在同步中，请稍候");
    const extras = await this.findLocalExtras();
    if (!extras.length) {
      new Notice("本地没有多余文件，与远端一致");
      return;
    }
    const lines = extras.slice(0, 30).map((p) => `· ${p}`).join("\n");
    const more = extras.length > 30 ? `\n… 等共 ${extras.length} 个文件` : "";
    const ok = window.confirm(
      `以下 ${extras.length} 个文件只在本地存在、远端没有：\n\n${lines}${more}\n\n` +
      `它们可能是远程已删除的残留，也可能是还没推送的新文件。确认后全部移入回收站（可从回收站恢复）。\n\n继续？`,
    );
    if (!ok) return;
    let removed = 0;
    for (const path of extras) {
      try {
        await this.trashVaultFile(path);
        removed++;
      } catch { /* 单个失败跳过 */ }
    }
    await this.audit("cleanup", `清理本地多余文件 ${removed} 个`, "", "本地回收站", true);
    new Notice(`已移入回收站 ${removed} 个文件`);
    this.refreshViews();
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

  /**
   * 本地改动后的自动同步（按设置的同步模式执行，与点击同步按钮等价）。
   * 由改动方在相关文件全部写完后显式调用，并拿返回的 Promise 等待结果。
   * 同步进行中时再次触发会合并成一次后续执行；若此时有手动或定时的同步在跑，
   * 先等它结束，避免报“正在同步中”而丢掉这次改动。
   * 只读设备或未配置 GitHub 时返回 null（表示不会同步）。
   */
  requestAutoSync(): Promise<string | null> | null {
    if (this.isReadOnlyDevice() || !this.settings.ghToken) return null;
    this.autoSyncWanted = true;
    if (this.autoSyncRunning && this.autoSyncDone) return this.autoSyncDone;
    this.autoSyncRunning = true;
    const run = (async () => {
      try {
        let last: string | null = null;
        while (this.autoSyncWanted) {
          this.autoSyncWanted = false;
          const waitFrom = Date.now();
          while (this.syncing && Date.now() - waitFrom < 180_000) {
            await new Promise((r) => window.setTimeout(r, 400));
          }
          last = await this.doSync(this.settings.autoSyncMode);
        }
        return last;
      } finally {
        this.autoSyncRunning = false;
        this.autoSyncDone = null;
      }
    })();
    // 没有界面在等待时也要吞掉异常，避免未处理的 Promise 拒绝
    run.catch((e) => console.error("[lifeos] 自动同步失败", e));
    this.autoSyncDone = run;
    return run;
  }

  /**
   * 同步入口。mode:
   * - two-way 双向合并后推送（默认）
   * - push-only 只推本地改动到远端，不拉远端变更
   * - pull-only 只拉远端改动到本地，不推任何东西
   */
  async doSync(mode?: SyncMode): Promise<string | null> {
    const effectiveMode: SyncMode = mode ?? this.settings.autoSyncMode ?? "two-way";
    if (this.syncing) throw new Error("正在同步中，请稍候");
    if (!this.settings.ghToken) throw new Error("未配置 GitHub token");

    // 只读设备（移动端）：始终只拉取，永不推送；有差异一律以远端为准，不弹冲突窗口
    if (this.isReadOnlyDevice()) {
      return this.pullOnlyForMobile();
    }

    // 上轮冲突尚未解决：只重开合并窗口，不重算计划
    if (this.pendingConflicts.length) {
      this.openMergeModal();
      this.lastSyncOutcome = "conflicts";
      return null;
    }

    this.lastSyncOutcome = null;
    this.syncing = true;
    try {
      const plan = await this.planner.plan(this.settings.lastSyncedCommit || null, effectiveMode);

      // 保护：远端提交时间晚于本地上次同步时间，提示可能被其他设备更新
      if (plan.remoteCommittedAt && this.settings.lastSyncedAt) {
        const remoteT = Date.parse(plan.remoteCommittedAt);
        const localT = Date.parse(this.settings.lastSyncedAt);
        if (Number.isFinite(remoteT) && Number.isFinite(localT) && remoteT > localT + 2000) {
          const when = new Date(remoteT).toLocaleString("zh-CN");
          const proceed = window.confirm(
            `远端分支有比本机更新的提交（${when}，${plan.remoteHead.slice(0, 7)}）。\n\n` +
            `这可能来自其他设备。继续会基于最新远端计算；若选择“只推送”，本地仍可能覆盖远端同名文件。\n\n继续？`,
          );
          if (!proceed) {
            this.lastSyncOutcome = "cancelled";
            return null;
          }
        }
      }

      // 首次同步且本地文件少于远端 → 警告，避免误覆盖
      if (plan.firstSync && plan.upload.length > 0 && plan.remoteHead) {
        const proceed = window.confirm(
          `这是首次建立同步基准。\n\n本地将上传 ${plan.upload.length} 个文件，远端当前 commit 为 ${plan.remoteHead.slice(0, 7)}。\n\n` +
            `注意：首次同步以本地为准，远端新增文件将被拉取到本地；同名但内容不同的文件会进入冲突处理。\n\n继续？`,
        );
        if (!proceed) {
          this.lastSyncOutcome = "cancelled";
          return null;
        }
      }

      // 单向模式：只保留该方向的操作。冲突一律交给用户弹窗决定，不再静默选边。
      if (effectiveMode === "push-only") {
        plan.pull = [];
        plan.localRemove = [];
      } else if (effectiveMode === "pull-only") {
        plan.upload = [];
        plan.remoteRemove = [];
      }

      if (plan.conflicts.length > 0) {
        this.pendingConflicts = plan.conflicts;
        this.pendingSyncMode = effectiveMode;
        this.openMergeModal();
        this.lastSyncOutcome = "conflicts";
        return null;
      }
      return await this.pushPlan(plan, effectiveMode === "pull-only");
    } catch (e: any) {
      await this.audit("sync", "同步", "", e.message, false).catch(() => {});
      throw e;
    } finally {
      this.syncing = false;
      this.refreshViews();
    }
  }

  /**
   * 移动端只读同步：只从远端拉取，永不推送。
   * 有差异一律以远端为准（冲突静默采用远端），不弹冲突窗口。
   * 这样移动端本地的任何改动都不会流向远端，从根本上消除跨设备冲突。
   */
  private async pullOnlyForMobile(): Promise<string | null> {
    if (this.syncing) throw new Error("正在同步中，请稍候");
    this.syncing = true;
    try {
      const plan = await this.planner.plan(this.settings.lastSyncedCommit || null, "pull-only");
      // 只保留拉取与“远端已删除→本地移除”；本地改动与本地删除都不流向远端
      plan.upload = [];
      plan.remoteRemove = [];
      this.pendingConflicts = [];

      if (plan.conflicts.length) {
        // 冲突一律以远端为准。远端 sha 从同一份快照取，避免逐个冲突重复请求。
        const remote = await this.gh.getSnapshot(plan.remoteHead);
        const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
        let backedUp = 0;
        for (const c of plan.conflicts) {
          // 本地那份先备份：只读设备上也可能有人在 Obsidian 里直接改过笔记
          if (c.localContent !== null) {
            try {
              const buf = await this.tracker.readLocal(c.path);
              await this.backupLocalFile(buf, `${stamp}/${c.path}`);
              backedUp++;
            } catch { /* 备份失败不阻断拉取 */ }
          }
          const ref = remote.files.get(c.path);
          if (!ref) {
            plan.localRemove.push(c.path);
          } else {
            plan.pull.push({ path: c.path, remoteSha: ref.sha });
          }
        }
        plan.conflicts = [];
        if (backedUp) {
          new Notice(`已以远端为准更新 ${backedUp} 个本地有改动的文件，原内容备份在 .lifeos/backups/${stamp}/`, 8000);
        }
      }
      return await this.pushPlan(plan, true);
    } finally {
      this.syncing = false;
      this.refreshViews();
    }
  }

  /** 把本地文件字节备份到 .lifeos/backups/ 下的指定相对路径（目录不存在则逐级创建） */
  private async backupLocalFile(data: Buffer, relUnderBackups: string): Promise<void> {
    const adapter = this.app.vault.adapter;
    const dest = `.lifeos/backups/${relUnderBackups}`;
    const parent = dest.includes("/") ? dest.slice(0, dest.lastIndexOf("/")) : "";
    let cur = "";
    for (const seg of parent.split("/").filter(Boolean)) {
      cur = cur ? `${cur}/${seg}` : seg;
      if (!(await adapter.exists(cur))) {
        try { await adapter.mkdir(cur); } catch { /* 已存在 */ }
      }
    }
    await adapter.writeBinary(dest, data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer);
  }

  /** 合并窗口回调：用户处理完冲突后，按原同步模式应用决策并继续 */
  private onMergeSave = async (decisions: SyncDecision[]) => {
    const mode = this.pendingSyncMode;
    this.pendingConflicts = [];
    const plan = await this.planner.plan(this.settings.lastSyncedCommit || null, mode);
    // 单向模式只保留该方向的操作
    if (mode === "push-only") {
      plan.pull = [];
      plan.localRemove = [];
    } else if (mode === "pull-only") {
      plan.upload = [];
      plan.remoteRemove = [];
    }
    // 用用户决策覆盖对应文件
    const decisionMap = new Map(decisions.map((d) => [d.path, d.resolved]));
    const upload = plan.upload.filter((u) => !decisionMap.has(u.path));
    const pull = plan.pull.filter((p) => !decisionMap.has(p.path));
    for (const [path, resolved] of decisionMap) {
      if (mode === "pull-only") {
        // 只拉模式：决策写回本地，不推送
        if (resolved === null) {
          plan.localRemove.push(path);
        } else {
          const copyPath = await this.writeResolvedToVault(path, resolved);
          new Notice(`已写入本地：${copyPath}`);
          void copyPath;
        }
        continue;
      }
      if (resolved === null) {
        plan.remoteRemove.push(path);
        if (mode !== "push-only") plan.localRemove.push(path);
      } else {
        upload.push({ path, content: Buffer.from(resolved, "utf-8") });
        if (mode !== "push-only") {
          await this.writeVaultBinary(path, Buffer.from(resolved, "utf-8"));
        }
      }
    }
    plan.upload = upload;
    plan.pull = pull;
    plan.conflicts = [];
    this.syncing = true;
    try {
      const sha = await this.pushPlan(plan, mode === "pull-only");
      new Notice(sha ? `同步成功 ${sha.slice(0, 7)}` : "没有需要同步的改动");
    } catch (e: any) {
      new Notice(`推送失败：${e.message}`);
      throw e;
    } finally {
      this.syncing = false;
      this.refreshViews();
      this.dataState?.refreshSoon();
    }
  };

  /** 把用户决策的冲突结果写入 vault（文本走 vault API，保持索引一致） */
  private async writeResolvedToVault(path: string, text: string): Promise<string> {
    await this.writeVaultBinary(path, Buffer.from(text, "utf-8"));
    return path;
  }

  /** 执行推送：先应用远端改动到本地，然后原子提交本地改动 */
  private async pushPlan(plan: {
    upload: Array<{ path: string; content: Buffer }>;
    pull: Array<{ path: string; remoteSha: string }>;
    localRemove: string[];
    remoteRemove: string[];
    remoteHead: string;
  }, pullOnly = false): Promise<string | null> {
    const { vault, fileManager } = this.app;
    void fileManager;

    // 1. 把远端改动写到本地（走 vault API，保持索引一致）
    for (const { path, remoteSha } of plan.pull) {
      const buf = await this.gh.getBlob(remoteSha);
      await this.writeVaultBinary(path, buf);
    }
    // 归类文件有更新时立即重载，不必等重启
    if (plan.pull.some((p) => p.path === QUADRANTS_PATH)) {
      await this.loadQuadrants();
    }
    // 只读设备拉取后立即重载 Google 快照
    if (this.isReadOnlyDevice()) {
      await this.cache.reloadMobileSnapshot();
    }

    // 2. 远端已删除的文件从本地移除（进回收站）
    for (const path of plan.localRemove) {
      await this.trashVaultFile(path);
    }

    // pull-only 到此为止：本地已同步到远端 HEAD，不向远端写任何内容
    if (pullOnly) {
      this.settings.lastSyncedCommit = plan.remoteHead;
      this.settings.lastSyncedAt = new Date().toISOString();
      await this.saveSettings();
      if (plan.pull.length || plan.localRemove.length) {
        await this.audit(
          "pull",
          `拉取 ${plan.pull.length} 个文件、删除 ${plan.localRemove.length} 个`,
          plan.remoteHead,
          "GitHub API",
          true,
        );
      }
      this.lastSyncOutcome = "pulled";
      this.dataState?.refreshSoon();
      return null;
    }

    // 3. 推送：本地改动上传 + 本地已删除的文件通知远端删除
    const pushFiles = plan.upload;
    const pushDeletes = [...new Set(plan.remoteRemove)];
    if (!pushFiles.length && !pushDeletes.length) {
      this.settings.lastSyncedCommit = plan.remoteHead;
      this.settings.lastSyncedAt = new Date().toISOString();
      await this.saveSettings();
      // 本地没有要推送的内容；若本轮拉取过远端改动则记为 pulled
      this.lastSyncOutcome = (plan.pull.length || plan.localRemove.length) ? "pulled" : "none";
      this.dataState?.refreshSoon();
      return null;
    }

    const now = new Date().toISOString().slice(0, 16).replace("T", " ");
    const summary = [
      ...pushFiles.slice(0, 5).map((f) => f.path),
      ...(pushDeletes.slice(0, 3).map((p) => `删除:${p}`)),
    ].join("、");
    const total = pushFiles.length + pushDeletes.length;
    const more = total > 8 ? ` 等 ${total} 个文件` : "";
    const msg = `sync: ${summary}${more}（${this.settings.deviceName} ${now}）`;

    try {
      const result = await this.gh.pushCommit(pushFiles, pushDeletes, msg, plan.remoteHead);
      this.settings.lastSyncedCommit = result.commitSha;
      this.settings.lastSyncedAt = new Date().toISOString();
      await this.saveSettings();
      await this.audit("sync", `推送 ${pushFiles.length} 个文件、删除 ${pushDeletes.length} 个`, result.commitSha, "GitHub API 返回 commit sha", true);
      this.lastSyncOutcome = "pushed";
      this.dataState?.refreshSoon();
      return result.commitSha;
    } catch (e: any) {
      if (e instanceof RemoteMovedError) {
        new Notice("远端已被其他设备更新，请重新同步以重新计算合并");
      }
      throw e;
    }
  }

  /** 用 vault API 写文件（新建或覆盖），目录不存在时自动创建 */
  private async writeVaultBinary(rel: string, data: Buffer): Promise<void> {
    const { vault } = this.app;
    const arrayBuf = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
    const existing = vault.getAbstractFileByPath(rel);
    try {
      if (existing) {
        await vault.modifyBinary(existing as any, arrayBuf);
      } else {
        // 确保父目录存在
        const parent = rel.includes("/") ? rel.substring(0, rel.lastIndexOf("/")) : "";
        if (parent) {
          let cur = "";
          for (const seg of parent.split("/")) {
            cur = cur ? `${cur}/${seg}` : seg;
            if (!vault.getAbstractFileByPath(cur)) {
              await vault.createFolder(cur);
            }
          }
        }
        await vault.createBinary(rel, arrayBuf);
      }
    } catch {
      // 兜底：直接 adapter 写（极少数 vault API 不覆盖的场景）
      await (vault.adapter as any).writeBinary(rel, arrayBuf);
    }
  }

  /** 删除本地文件进回收站，不行再退回安全改名 */
  private async trashVaultFile(rel: string): Promise<void> {
    const { vault, fileManager } = this.app;
    const file = vault.getAbstractFileByPath(rel);
    if (file) {
      await fileManager.trashFile(file);
      return;
    }
    if (await vault.adapter.exists(rel)) {
      await this.tracker.removeLocal(rel);
    }
  }

  openMergeModal() {
    if (!this.pendingConflicts.length) return;
    new MergeConflictModal(this.app, this, [...this.pendingConflicts], this.onMergeSave).open();
  }

  /** 把本地版本另存为 conflict 副本（完成后才继续后续流程） */
  async saveConflictCopy(originalPath: string, content: string): Promise<string> {
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
    const device = (this.settings.deviceName || "device").replace(/[^A-Za-z0-9._-]/g, "-");
    const dot = originalPath.lastIndexOf(".");
    const stem = dot > 0 ? originalPath.substring(0, dot) : originalPath;
    const ext = dot > 0 ? originalPath.substring(dot) : "";
    const copyPath = `${stem}.conflict-${device}-${stamp}${ext}`;
    // 走 adapter API（桌面/移动通用）
    const parent = copyPath.includes("/") ? copyPath.substring(0, copyPath.lastIndexOf("/")) : "";
    if (parent && !this.app.vault.getAbstractFileByPath(parent)) {
      try { await this.app.vault.createFolder(parent); } catch { /* 已存在 */ }
    }
    await this.app.vault.adapter.write(copyPath, content);
    return copyPath;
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
      this.settings.lastSyncedAt = new Date().toISOString();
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

  /**
   * 强制以远端覆盖本地：拉取远端全部文件写入 vault，删除本地多余文件。
   * 用于移动端冲突太多、想直接以远端为准重建本地的场景。
   * 覆盖前先把本地将被改动/删除的文件备份到 .lifeos/backups/<时间戳>/。
   */
  async forceOverwriteLocalFromRemote(): Promise<void> {
    if (!this.settings.ghToken) throw new Error("未配置 GitHub token");
    if (this.syncing) throw new Error("正在同步中");

    const ok = await this.confirmOverwriteLocal();
    if (!ok) return;

    this.syncing = true;
    try {
      const remote = await this.gh.getSnapshot();
      // 只处理同步范围内的文件，避免把远端残留的 .obsidian 插件/配置文件写回本地
      for (const path of [...remote.files.keys()]) {
        if (this.tracker.isPathIgnored(path)) remote.files.delete(path);
      }
      const localFiles = await this.tracker.scanWithContents();
      const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
      const backupDir = `.lifeos/backups/${stamp}`;
      let backedUp = 0;

      // 1. 备份本地将被覆盖或删除的文件（二进制安全）
      for (const [path, content] of localFiles) {
        const r = remote.files.get(path);
        const localSha = this.tracker.gitBlobSha(content);
        if (r && r.sha === localSha) continue; // 一致，无需备份
        try {
          const dest = `${backupDir}/${path}`;
          const parent = dest.includes("/") ? dest.slice(0, dest.lastIndexOf("/")) : "";
          if (parent && !(await this.app.vault.adapter.exists(parent))) {
            await this.app.vault.adapter.mkdir(parent);
          }
          await this.app.vault.adapter.writeBinary(dest, content.buffer.slice(
            content.byteOffset, content.byteOffset + content.byteLength,
          ) as ArrayBuffer);
          backedUp++;
        } catch { /* 单个备份失败仍继续，但会提示 */ }
      }

      // 2. 用远端文件覆盖/新增本地文件
      let written = 0;
      for (const [path, ref] of remote.files) {
        const buf = await this.gh.getBlob(ref.sha);
        await this.writeVaultBinary(path, buf);
        written++;
      }

      // 3. 删除本地多余文件（远端没有的）
      let removed = 0;
      for (const path of localFiles.keys()) {
        if (!remote.files.has(path)) {
          await this.trashVaultFile(path);
          removed++;
        }
      }

      // 4. 重置冲突与同步基准
      this.pendingConflicts = [];
      this.settings.lastSyncedCommit = remote.commitSha;
      this.settings.lastSyncedAt = new Date().toISOString();
      await this.saveSettings();
      if (this.isReadOnlyDevice()) await this.cache.reloadMobileSnapshot();
      await this.audit(
        "force-pull",
        `以远端覆盖本地：写入 ${written}、删除 ${removed}、备份 ${backedUp} 个文件`,
        remote.commitSha,
        "GitHub API",
        true,
      );
      this.dataState?.refreshSoon();
      this.refreshViews();
      new Notice(
        `已用远端覆盖本地：写入 ${written} 个、删除 ${removed} 个文件。` +
        `本地原文件备份于 ${backupDir}/`,
        8000,
      );
    } catch (e: any) {
      await this.audit("force-pull", "以远端覆盖本地", "", e.message, false).catch(() => {});
      throw e;
    } finally {
      this.syncing = false;
      this.refreshViews();
    }
  }

  private confirmOverwriteLocal(): Promise<boolean> {
    const repo = this.settings.ghRepo;
    const branch = this.settings.ghBranch;
    return new Promise((resolve) => {
      const modal = new (class extends Modal {
        onOpen() {
          this.setTitle("强制以远端覆盖本地");
          this.contentEl.createEl("p", {
            text:
              `此操作会用远端 ${repo}/${branch} 的内容重建本设备的笔记与数据，用于彻底解决大量冲突。\n\n` +
              `1. 只处理同步范围内的文件（笔记目录、.lifeos 下的 ICS/缓存），不会动插件目录或你的配置\n` +
              `2. 本地与远端不同的文件会先备份到 .lifeos/backups/<时间戳>/\n` +
              `3. 用远端内容覆盖本地同名文件\n` +
              `4. 删除本地多余的数据文件（移入回收站）\n` +
              `5. 清除冲突状态并以远端为新的同步基准\n\n` +
              `本地的独立修改会丢失（可从备份找回）。确认继续？`,
          });
          const footer = this.contentEl.createDiv({ cls: "lifeos-merge-footer" });
          footer.createEl("button", { text: "确认覆盖本地", cls: "lifeos-btn mod-warning" }).addEventListener("click", () => {
            resolve(true);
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
    await this.app.vault.adapter.append("AUDIT-LOG.jsonl", JSON.stringify(entry) + "\n");
  }

  refreshViews() {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_TIMELINE)) {
      const view = leaf.view as TimelineView;
      // 用户正在输入时跳过本轮刷新，避免抢焦点
      if (view.isUserEditing?.()) continue;
      // 定时刷新不强制拉取 Google，避免每轮都写 ICS/快照；手动刷新按钮才用 force
      void view.refresh();
    }
  }

  /** 定期把 Google 数据刷新到 vault 快照；桌面可选择随后自动同步到 GitHub */
  startSnapshotTimer() {
    if (this.snapshotTimer) window.clearInterval(this.snapshotTimer);
    if (!Platform.isDesktopApp || !this.auth.isAuthorized()) return;
    this.snapshotTimer = window.setInterval(async () => {
      await this.flushPendingMutations();
      await this.refreshMobileSnapshot();
      if (this.settings.snapshotAutoSync && this.settings.ghToken) {
        try { await this.doSync("push-only"); } catch (e) { console.error("[lifeos] 快照同步失败", e); }
      }
      this.refreshViews();
    }, Math.max(15, this.settings.googleSnapshotIntervalMinutes) * 60 * 1000);
  }

  restartRefreshTimer() {
    if (this.refreshTimer) window.clearInterval(this.refreshTimer);
    this.refreshTimer = window.setInterval(() => this.refreshViews(), this.settings.refreshIntervalMinutes * 60 * 1000);
  }

  restartSyncTimer() {
    if (this.syncTimer) window.clearInterval(this.syncTimer);
    if (!this.settings.autoSync) return;
    this.syncTimer = window.setInterval(() => {
      const mode = this.settings.autoSyncMode;
      this.doSync(mode).catch((e) => {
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
    await this.persistQuadrants();
    this.rebuildGH();
  }

  /**
   * 归类以同步文件为准。data.json 里的映射只是同机缓存，
   * 其中文件没有的条目视为迁移前的旧数据，由桌面端补写进文件。
   */
  async loadQuadrants(): Promise<void> {
    const fromFile = await this.quadrants.load();
    // 文件条目在前（保持文件顺序）
    const merged: QuadrantMap = { ...fromFile };
    if (!this.isReadOnlyDevice()) {
      // 桌面端：本机设置里文件没有的条目视为迁移前的旧数据，补写进文件
      const local = sanitizeQuadrants(this.settings.taskQuadrants);
      for (const id of Object.keys(local)) {
        if (!(id in merged)) merged[id] = local[id];
      }
    }
    // 只读设备只认同步文件，忽略本机设置里残留的旧归类，避免两端分类不一致
    this.settings.taskQuadrants = merged;
    await this.persistQuadrants();
  }

  /** 把当前归类写入同步文件；只读设备不写，内容没变不落盘。返回文件是否真的被改写 */
  private async persistQuadrants(): Promise<boolean> {
    if (this.isReadOnlyDevice()) return false;
    try {
      return await this.quadrants.save(this.settings.taskQuadrants);
    } catch (e) {
      console.error("[lifeos] 四象限归类写入失败", e);
      return false;
    }
  }
}
