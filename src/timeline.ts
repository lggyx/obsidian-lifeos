// 时间面板：全屏可视化视图（日/周/月/年 + 项目组织 + 会议 + 复盘知识库）
// 数据来源：Google 日历 + vault frontmatter，全部只读聚合（生成报告除外）

import { ItemView, WorkspaceLeaf, Notice, Platform } from "obsidian";
import type LifeOSPlugin from "./main";
import type { CalendarEvent, TaskItem } from "./google";
import { eventOverlapsDay, eventOverlapsRange } from "./google";
import {
  loadProjects, loadOrgs, loadCanvases,
  ProjectInfo, CanvasPreview, parseLooseDate,
} from "./vault-data";
import { computeFileChanges, ChangesModal } from "./changes";
import type { AiAttachment } from "./ai";
import { DataStateModal } from "./data-state";
import type { DataState } from "./data-state";

export const VIEW_TYPE_TIMELINE = "lifeos-timeline";

type TimeScale = "day" | "week" | "month" | "year";
type Tab = "overview" | "todos" | "time" | "projects" | "canvas";

const SCALE_LABEL: Record<TimeScale, string> = {
  day: "日", week: "周", month: "月", year: "年",
};

const STATUS_CLS: Record<string, string> = {
  active: "is-active", paused: "is-paused", completed: "is-completed", archived: "is-archived",
};
const STATUS_LABEL: Record<string, string> = {
  active: "进行中", paused: "暂停", completed: "已完成", archived: "归档",
};

export class TimelineView extends ItemView {
  private scale: TimeScale = "month";
  private anchor = new Date();      // 当前锚点日期
  private events: CalendarEvent[] = [];
  private loading = false;
  private tab: Tab = "overview";
  /** 下一次渲染是否强制绕过缓存（手动刷新 / 定时刷新时） */
  private forceNext = false;
  /** 四象限页签当前选中的任务 ID */
  private selectedTaskId: string | null = null;
  /** AI 助手会话与待确认动作 */
  private aiMessages: Array<{ role: "user" | "assistant"; content: string }> = [];
  private aiPending: import("./ai").AiAction[] = [];
  private aiBusy = false;
  private lastPointerDown: HTMLElement | null = null;
  /** 待随下一条 AI 消息发送的附件 */
  private aiAttachments: AiAttachment[] = [];
  /** 概览月历当前月份 */
  private overviewMonth = new Date();
  /** 待办页本次渲染用到的任务与控件：拖拽后只重建象限区域，不刷新整页 */
  private todoTasks: TaskItem[] = [];
  private todoAddInput: HTMLInputElement | null = null;
  private todoAddQuad: HTMLSelectElement | null = null;
  /** 改动后的同步状态提示：跨重绘保留，成功后几秒自动消失 */
  private quadSyncStatus: { kind: "syncing" | "ok" | "fail"; text: string } | null = null;
  private quadSyncStatusTimer: number | null = null;
  /** 是否按手持设备（只读手机/平板）布局：隐藏桌面专属操作，改用窄屏视图 */
  private handheld = false;
  /** 时间页（手持设备月视图）里点选的日期：只看这一天的日程 */
  private timeSelectedDay: Date | null = null;
  /** 顶栏数据状态胶囊：最近一次状态 */
  private dataState: DataState | null = null;
  private dataStateUnsub: (() => void) | null = null;

  constructor(leaf: WorkspaceLeaf, private plugin: LifeOSPlugin) {
    super(leaf);
  }

  getViewType(): string { return VIEW_TYPE_TIMELINE; }
  getDisplayText(): string { return "LifeOS"; }
  getIcon(): string { return "layout-dashboard"; }

  async onOpen() {
    this.repairLeakedModalScope();
    // 四象限页签的快捷键（1-4 归位、0 未分类、空格完成、退格删除）
    this.registerDomEvent(document, "keydown", (e: KeyboardEvent) => {
      void this.handleQuadrantKey(e);
    });
    // 输入焦点保持器：点击输入后若被外部立即失焦，自动恢复
    this.registerDomEvent(this.contentEl, "mousedown", (e) => {
      this.lastPointerDown = e.target as HTMLElement;
    }, true);
    this.registerDomEvent(this.contentEl, "focusin", (e) => {
      this.repairLeakedModalScope();
      this.armFocusKeeper(e.target as HTMLElement);
    }, true);
    this.dataStateUnsub = this.plugin.dataState?.subscribe((s) => {
      this.dataState = s;
      // 只更新顶栏胶囊，不重绘整个面板，避免打断输入
      const el = this.contentEl.querySelector<HTMLElement>(".lifeos-tl-datastate");
      if (el) this.paintDataState(el, s);
    }) ?? null;
    await this.render();
  }

  async onClose() {
    this.dataStateUnsub?.();
    this.dataStateUnsub = null;
  }

  /** 外部触发刷新（可指定标签或时间粒度） */
  async refresh(opts?: { tab?: Tab; scale?: TimeScale; force?: boolean }) {
    if (opts?.tab) this.tab = opts.tab;
    if (opts?.scale) this.scale = opts.scale;
    if (opts?.force) this.forceNext = true;
    await this.render();
  }

  /**
   * 修复 Obsidian 设置弹窗关闭后残留的 modal 键盘作用域：
   * 它会把面板内输入框的焦点立即 blur 掉。只弹出容器已脱离 DOM 的失效作用域。
   */
  private repairLeakedModalScope(): void {
    try {
      const km = (this.app as any).keymap;
      if (!km || typeof km.getWindowStack !== "function" || typeof km.popScope !== "function") return;
      const stack = km.getWindowStack(activeWindow);
      let guard = 0;
      while (stack && stack.scope && stack.scope.tabFocusContainerEl &&
             !stack.scope.tabFocusContainerEl.isConnected && guard < 6) {
        km.popScope(stack.scope);
        guard++;
      }
    } catch { /* 非关键路径，失败不影响使用 */ }
  }

  /** 输入框获得焦点后短时间内被不明原因夺走时，尝试恢复一次 */
  private armFocusKeeper(el: HTMLElement) {
    if (!el || !el.dataset || !el.dataset.lifeosFocus) return;
    const at = Date.now();
    window.setTimeout(() => {
      if (!el.isConnected) return;
      if (document.activeElement === el) {
        // 稳定获得焦点，清空重试计数
        window.setTimeout(() => {
          if (document.activeElement === el) delete el.dataset.lifeosRefocus;
        }, 600);
        return;
      }
      // 只处理“刚聚焦就被抢”的情况
      if (Date.now() - at > 180) return;
      const attempts = Number(el.dataset.lifeosRefocus ?? "0");
      if (attempts >= 2) return;
      const active = document.activeElement as HTMLElement | null;
      if (active && (active.tagName === "INPUT" || active.tagName === "TEXTAREA" || active.isContentEditable)) return;
      // 用户如果是点到了别处（非本输入框），不抢焦点
      if (this.lastPointerDown && this.lastPointerDown !== el &&
          this.lastPointerDown.closest && this.lastPointerDown.closest("input, textarea, [contenteditable='true'], .modal")) {
        return;
      }
      el.dataset.lifeosRefocus = String(attempts + 1);
      el.focus();
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
        try { el.setSelectionRange(el.value.length, el.value.length); } catch { /* ignore */ }
      }
    }, 120);
  }

  /** 用户是否正在本面板内输入（定时刷新应跳过，避免抢焦点） */
  isUserEditing(): boolean {
    const active = document.activeElement as HTMLElement | null;
    if (!active || !this.contentEl.contains(active)) return false;
    return active.tagName === "INPUT" || active.tagName === "TEXTAREA" || active.isContentEditable;
  }

  private async render() {
    const root = this.contentEl;

    // 只读设备每次渲染前重载快照与四象限归类，兜住同步写入不触发 vault 事件的情况
    if (this.plugin.isReadOnlyDevice()) {
      await this.plugin.cache.ensureMobileSnapshot();
      await this.plugin.loadQuadrants();
    }

    // 重绘前记住输入焦点与光标位置，重绘后恢复，避免同步/定时刷新打断输入
    const active = document.activeElement as HTMLElement | null;
    let focusKey: string | null = null;
    let selStart: number | null = null;
    let selEnd: number | null = null;
    let caretText: { text: string; offset: number } | null = null;
    let typedValue: string | null = null;
    if (active && root.contains(active)) {
      focusKey = active.dataset.lifeosFocus ?? null;
      if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
        selStart = active.selectionStart;
        selEnd = active.selectionEnd;
        typedValue = active.value;
      } else if (active.isContentEditable) {
        const sel = window.getSelection();
        caretText = { text: active.textContent ?? "", offset: sel?.anchorOffset ?? 0 };
      }
    }

    // 重绘保留滚动位置：自动同步后的刷新不应把页面跳回顶部
    const scrollTop = root.scrollTop;
    root.empty();
    root.addClass("lifeos-timeline");
    this.handheld = this.plugin.isReadOnlyDevice();
    root.toggleClass("is-handheld", this.handheld);

    await this.renderChrome(root);
    switch (this.tab) {
      case "overview": await this.renderOverviewTab(root); break;
      case "todos": await this.renderTodosTab(root); break;
      case "time": await this.renderTimeTab(root); break;
      case "projects": await this.renderProjectsTab(root); break;
      case "canvas": await this.renderCanvasTab(root); break;
    }
    this.forceNext = false;
    root.scrollTop = scrollTop;

    // 恢复焦点与光标
    if (focusKey) {
      const el = root.querySelector<HTMLElement>(`[data-lifeos-focus="${CSS.escape(focusKey)}"]`);
      if (el) {
        if ((el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) && typedValue !== null && el.value !== typedValue) {
          el.value = typedValue;
        }
        if (caretText && el.isContentEditable && el.textContent !== caretText.text) {
          el.textContent = caretText.text;
        }
        el.focus();
        if ((el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) && selStart !== null) {
          try { el.setSelectionRange(selStart, selEnd ?? selStart); } catch { /* ignore */ }
        } else if (caretText && el.isContentEditable) {
          try {
            const range = document.createRange();
            const node = el.firstChild ?? el;
            const offset = Math.min(caretText.offset, node.textContent?.length ?? 0);
            range.setStart(node, offset);
            range.collapse(true);
            const sel = window.getSelection();
            sel?.removeAllRanges();
            sel?.addRange(range);
          } catch { /* ignore */ }
        }
      }
    }
  }

  /** 顶部：标签切换 + 时间粒度切换 + 前后导航 */
  private async renderChrome(root: HTMLElement) {
    this.handheld = this.plugin.isReadOnlyDevice();
    const bar = root.createDiv({ cls: "lifeos-tl-topbar" });
    bar.toggleClass("has-scales", this.tab === "time");

    // 左侧标签
    const tabs = bar.createDiv({ cls: "lifeos-tl-tabs lifeos-tl-tabs-row" });
    const tabDefs: Array<[Tab, string]> = [
      ["overview", "概览"], ["todos", "待办"], ["time", "时间"], ["projects", "项目组织"], ["canvas", "画板"],
    ];
    for (const [id, label] of tabDefs) {
      const btn = tabs.createEl("button", {
        text: label,
        cls: `lifeos-tl-tab ${this.tab === id ? "is-selected" : ""}`,
      });
      btn.addEventListener("click", () => { this.tab = id; void this.render(); });
    }

    // 右侧：时间粒度（仅时间标签显示）+ 导航
    if (this.tab === "time") {
      const scales = bar.createDiv({ cls: "lifeos-tl-scales lifeos-tl-scales-row" });
      for (const s of ["day", "week", "month", "year"] as TimeScale[]) {
        const btn = scales.createEl("button", {
          text: SCALE_LABEL[s],
          cls: `lifeos-tl-scale ${this.scale === s ? "is-selected" : ""}`,
        });
        btn.addEventListener("click", () => { this.scale = s; void this.render(); });
      }
      const nav = bar.createDiv({ cls: "lifeos-tl-nav lifeos-tl-datenav" });
      nav.createEl("button", { text: "‹", cls: "lifeos-tl-navbtn" }).addEventListener("click", () => this.shift(-1));
      nav.createEl("button", { text: "今天", cls: "lifeos-tl-navbtn" }).addEventListener("click", () => { this.anchor = new Date(); void this.render(); });
      nav.createEl("button", { text: "›", cls: "lifeos-tl-navbtn" }).addEventListener("click", () => this.shift(1));
    }

    // 所有页签共用的刷新按钮 + 数据状态胶囊
    const actions = bar.createDiv({ cls: "lifeos-tl-nav lifeos-tl-actions" });
    const state = this.dataState ?? this.plugin.dataState?.get() ?? null;
    if (state) {
      const chip = actions.createDiv({ cls: "lifeos-tl-datastate" });
      this.paintDataState(chip, state);
      chip.addEventListener("click", () => void this.showDataStateDetail(this.dataState ?? state));
    }
    // 手持设备上只放图标，省出宽度给页签
    const refreshBtn = actions.createEl("button", { text: this.handheld ? "⟳" : "⟳ 刷新", cls: "lifeos-tl-navbtn lifeos-tl-refresh" });
    refreshBtn.setAttribute("aria-label", "刷新（强制拉取最新数据）");
    refreshBtn.addEventListener("click", () => {
      void this.refresh({ force: true });
    });
  }

  /** 根据状态更新胶囊的类名和文字（供初次渲染与订阅回调共用） */
  private paintDataState(el: HTMLElement, s: DataState): void {
    el.className = `lifeos-tl-datastate is-${s.level}`;
    el.textContent = s.label;
    el.setAttribute("aria-label", `${s.label}：${s.detail}`);
    el.title = s.detail;
  }

  /** 点击状态胶囊：显示明细并提供同步入口 */
  private showDataStateDetail(state: DataState): void {
    new DataStateModal(this.plugin, state).open();
  }

  private shift(dir: number) {
    const d = new Date(this.anchor);
    if (this.scale === "day") d.setDate(d.getDate() + dir);
    else if (this.scale === "week") d.setDate(d.getDate() + dir * 7);
    else if (this.scale === "month") d.setMonth(d.getMonth() + dir);
    else d.setFullYear(d.getFullYear() + dir);
    this.anchor = d;
    void this.render();
  }

  private dateRange(): { start: Date; end: Date; label: string } {
    const a = new Date(this.anchor);
    a.setHours(0, 0, 0, 0);
    if (this.scale === "day") {
      const end = new Date(a); end.setDate(end.getDate() + 1);
      return { start: a, end, label: `${a.getMonth() + 1}月${a.getDate()}日 周${"日一二三四五六"[a.getDay()]}` };
    }
    if (this.scale === "week") {
      const start = new Date(a); start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
      const end = new Date(start); end.setDate(end.getDate() + 7);
      return { start, end, label: `${start.getMonth() + 1}月${start.getDate()}日 ~ ${end.getMonth() + 1}月${end.getDate()}日` };
    }
    if (this.scale === "month") {
      const start = new Date(a.getFullYear(), a.getMonth(), 1);
      const end = new Date(a.getFullYear(), a.getMonth() + 1, 1);
      return { start, end, label: `${start.getFullYear()} 年 ${start.getMonth() + 1} 月` };
    }
    const start = new Date(a.getFullYear(), 0, 1);
    const end = new Date(a.getFullYear() + 1, 0, 1);
    return { start, end, label: `${start.getFullYear()} 年` };
  }

  // ============ 概览：可视化数据面板 ============
  private async renderOverviewTab(root: HTMLElement) {
    const wrap = root.createDiv({ cls: "lifeos-tl-body lifeos-ov" });
    const now = new Date();
    const week = ["日", "一", "二", "三", "四", "五", "六"];
    wrap.createEl("h2", {
      text: `${now.getMonth() + 1}月${now.getDate()}日 · 周${week[now.getDay()]}`,
      cls: "lifeos-ov-greeting",
    });
    wrap.createEl("p", { cls: "lifeos-ov-sub", text: "你的个人操作系统 · 今日概览" });

    // 顶部统计卡片（先渲染骨架，异步填数据）
    const stats = wrap.createDiv({ cls: "lifeos-stat-grid" });
    const statDefs: Array<[string, string, string]> = [
      ["日程", "lifeos-stat-cal", "—"],
      ["待办", "lifeos-stat-task", "—"],
      ["进行中项目", "lifeos-stat-proj", "—"],
      ["仓库变更", "lifeos-stat-git", "—"],
    ];
    const statEls: Record<string, HTMLElement> = {};
    for (const [label, cls, value] of statDefs) {
      const card = stats.createDiv({ cls: `lifeos-stat-card ${cls}` });
      card.createEl("span", { cls: "lifeos-stat-label", text: label });
      statEls[cls] = card.createEl("strong", { cls: "lifeos-stat-value", text: value });
      card.createEl("span", { cls: "lifeos-stat-foot", text: "加载中…" });
    }

    // 左右双栏：左侧时间信息，右侧行动与状态
    const main = wrap.createDiv({ cls: "lifeos-ov-main lifeos-ov-two-col" });
    const left = main.createDiv({ cls: "lifeos-ov-left" });
    const right = main.createDiv({ cls: "lifeos-ov-right" });

    // 左栏：今日时间轴 + 本月月历
    const timeline = this.ovSection(left, "近期时间轴", "lifeos-card-timeline");
    const timelineBody = timeline.createDiv({ cls: "lifeos-timeline-list" });
    void this.renderOverviewTimeline(timelineBody, statEls["lifeos-stat-cal"]);
    const monthSec = this.ovSection(left, "本月", "lifeos-card-month");
    this.renderOverviewMonth(monthSec);

    // 右栏：待办优先级 + 仓库近况；AI 录入仅桌面端（只读设备上没有意义，不占位置）
    const quad = this.ovSection(right, "待办优先级", "lifeos-card-quad");
    const quadBody = quad.createDiv({ cls: "lifeos-mini-quad" });
    void this.renderMiniQuadrants(quadBody, statEls["lifeos-stat-task"]);
    const repo = this.ovSection(right, "仓库近况", "lifeos-card-repo");
    const repoBody = repo.createDiv({ cls: "lifeos-repo-body" });
    void this.renderRepoOverview(repoBody, statEls["lifeos-stat-git"]);

    if (!this.handheld) {
      const aiSec = this.ovSection(right, "AI 录入", "lifeos-card-ai");
      this.renderAiQuickCard(aiSec);
    }

    // 项目统计（异步）
    void this.fillProjectStat(statEls["lifeos-stat-proj"]);
  }

  /** 概览内的 AI 快速录入 */
  private renderAiQuickCard(sec: HTMLElement) {
    if (!this.plugin.ai.isConfigured()) {
      sec.createEl("div", { cls: "lifeos-placeholder", text: "未配置 AI 接口，请到设置页填写接口地址、API Key 和模型" });
      return;
    }
    if (this.plugin.isReadOnlyDevice()) {
      // 只读设备不能写入，直接不渲染录入框，避免打完话才被拒
      sec.createEl("div", { cls: "lifeos-placeholder", text: "移动端为只读模式，AI 录入请在桌面端进行" });
      return;
    }
    const lastAssistant = [...this.aiMessages].reverse().find((m) => m.role === "assistant");
    if (lastAssistant) {
      const reply = sec.createDiv({ cls: "lifeos-ai-quick-reply", text: lastAssistant.content });
      void reply;
    }
    if (this.aiPending.length) {
      const proposal = sec.createDiv({ cls: "lifeos-ai-proposal" });
      proposal.createEl("div", { cls: "lifeos-ai-proposal-title", text: `待执行操作（${this.aiPending.length}）` });
      for (const action of this.aiPending) {
        proposal.createEl("div", { cls: "lifeos-ai-action", text: this.describeAiAction(action) });
      }
      const row = proposal.createDiv({ cls: "lifeos-ai-proposal-actions" });
      const run = row.createEl("button", { text: "执行", cls: "lifeos-btn mod-cta" });
      run.disabled = this.aiBusy;
      run.addEventListener("click", () => void this.executeAiActions());
      row.createEl("button", { text: "取消", cls: "lifeos-btn" }).addEventListener("click", () => {
        this.aiPending = [];
        void this.render();
      });
    }
    this.renderAiAttachmentRow(sec);
    const row = sec.createDiv({ cls: "lifeos-ai-input-row" });
    const input = row.createEl("textarea", {
      cls: "lifeos-ai-input lifeos-ai-input-quick",
      attr: { placeholder: "说一句话，AI 帮你记成笔记或待办…", rows: "2" },
    });
    input.dataset.lifeosFocus = "ov-ai-input";
    const submit = () => {
      const text = input.value.trim();
      if (!text || this.aiBusy) return;
      input.value = "";
      void this.sendAiText(text);
    };
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        submit();
      }
    });
    this.addPasteImageHandler(input);
    const btn = row.createEl("button", { text: this.aiBusy ? "思考中…" : "发送", cls: "lifeos-btn mod-cta lifeos-ai-send" });
    btn.disabled = this.aiBusy;
    btn.addEventListener("click", submit);
  }

  /** AI 对话+解析（AI 页签与概览共用） */
  private async sendAiText(text: string): Promise<void> {
    if (this.aiBusy) return;
    this.aiBusy = true;
    this.aiPending = [];
    const history = this.aiMessages.slice();
    const attachments = this.aiAttachments.slice();
    this.aiAttachments = [];
    const displayText = text + (attachments.length ? `
📎 ${attachments.map((a) => a.filename).join("、")}` : "");
    this.aiMessages.push({ role: "user", content: displayText });
    void this.render();
    try {
      const result = await this.plugin.ai.interpretWithAttachments(text, history, attachments);
      this.aiMessages.push({ role: "assistant", content: result.reply });
      this.aiPending = result.actions;
    } catch (e: any) {
      this.aiMessages.push({ role: "assistant", content: `出错了：${e.message}` });
    } finally {
      this.aiBusy = false;
      void this.render();
    }
  }

  /** 概览月历：当月每天的事件/待办密度，点击跳到时间页签 */
  private async renderOverviewMonth(sec: HTMLElement) {
    const build = async () => {
      sec.empty();
      const anchor = this.overviewMonth;
      const y = anchor.getFullYear();
      const m = anchor.getMonth();
      const head = sec.createDiv({ cls: "lifeos-ovmonth-head" });
      head.createEl("span", { cls: "lifeos-ovmonth-title", text: `${y}年${m + 1}月` });
      const nav = head.createDiv({ cls: "lifeos-ovmonth-nav" });
      const prev = nav.createEl("button", { text: "‹", cls: "lifeos-btn" });
      const todayBtn = nav.createEl("button", { text: "今天", cls: "lifeos-btn" });
      const next = nav.createEl("button", { text: "›", cls: "lifeos-btn" });
      prev.addEventListener("click", () => { this.overviewMonth = new Date(y, m - 1, 1); void build(); });
      next.addEventListener("click", () => { this.overviewMonth = new Date(y, m + 1, 1); void build(); });
      todayBtn.addEventListener("click", () => { this.overviewMonth = new Date(); void build(); });

      const grid = sec.createDiv({ cls: "lifeos-ovmonth-grid" });
      for (const w of ["一", "二", "三", "四", "五", "六", "日"]) {
        grid.createDiv({ cls: "lifeos-ovmonth-week", text: w });
      }
      const start = new Date(y, m, 1);
      const end = new Date(y, m + 1, 1);
      const offset = (start.getDay() + 6) % 7;
      for (let i = 0; i < offset; i++) grid.createDiv({ cls: "lifeos-ovmonth-cell is-empty" });

      // 拉取当月事件 + 带 due 的待办（向前多取 31 天兜住跨月事件）
      const counts = new Map<string, { total: number; meeting: number; task: number }>();
      try {
        const fetchStart = new Date(start); fetchStart.setDate(fetchStart.getDate() - 31);
        const [events, dues] = await Promise.all([
          this.plugin.hasGoogleData() ? this.plugin.calendar.rangeEvents(this.plugin.settings.calendarIds, fetchStart, end, 500, this.forceNext) : Promise.resolve([]),
          this.plugin.hasGoogleData() ? this.plugin.tasks.dueEvents(start, end, this.forceNext).catch(() => []) : Promise.resolve([]),
        ]);
        const all = [...events, ...dues];
        for (const ev of all) {
          const cursor = new Date(Math.max(ev.start.getTime(), start.getTime()));
          cursor.setHours(0, 0, 0, 0);
          const stop = new Date(Math.min(ev.end.getTime(), end.getTime()));
          while (cursor.getTime() < stop.getTime()) {
            if (cursor.getTime() >= start.getTime() && cursor.getTime() < end.getTime()) {
              const key = `${cursor.getFullYear()}-${cursor.getMonth()}-${cursor.getDate()}`;
              const rec = counts.get(key) ?? { total: 0, meeting: 0, task: 0 };
              rec.total++;
              if (ev.title.startsWith("☑")) rec.task++;
              else if (/会|meeting|会议/i.test(ev.title)) rec.meeting++;
              counts.set(key, rec);
            }
            cursor.setDate(cursor.getDate() + 1);
          }
        }
      } catch { /* 数据不可用时仍显示日历骨架 */ }

      const daysInMonth = new Date(y, m + 1, 0).getDate();
      const today = new Date();
      for (let d = 1; d <= daysInMonth; d++) {
        const date = new Date(y, m, d);
        const key = `${y}-${m}-${d}`;
        const cell = grid.createDiv({ cls: "lifeos-ovmonth-cell" });
        if (date.toDateString() === today.toDateString()) cell.addClass("is-today");
        cell.createSpan({ cls: "lifeos-ovmonth-day", text: String(d) });
        const rec = counts.get(key);
        if (rec) {
          const dots = cell.createDiv({ cls: "lifeos-ovmonth-dots" });
          if (rec.meeting) dots.createSpan({ cls: "lifeos-ovmonth-dot is-meeting" });
          if (rec.task) dots.createSpan({ cls: "lifeos-ovmonth-dot is-task" });
          if (rec.total > rec.meeting + rec.task) dots.createSpan({ cls: "lifeos-ovmonth-dot is-event" });
          if (rec.total) {
            cell.createSpan({ cls: "lifeos-ovmonth-count", text: String(rec.total) });
            cell.setAttribute("aria-label", `${date.getMonth() + 1}月${d}日，${rec.total}项日程或待办`);
          }
        }
        cell.addEventListener("click", () => {
          this.anchor = date;
          this.scale = "month";
          this.tab = "time";
          void this.render();
        });
      }
    };
    await build();
  }

  /** 概览时间轴：近 7 天活动，按天分组，会议/待办/其他用颜色区分 */
  private async renderOverviewTimeline(container: HTMLElement, statEl: HTMLElement) {
    if (!this.plugin.hasGoogleData()) {
      container.createEl("div", { cls: "lifeos-placeholder", text: "未连接 Google 数据" });
      statEl.setText("—");
      return;
    }
    container.createEl("div", { cls: "lifeos-placeholder", text: "加载中…" });
    try {
      const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
      const dayEnd = new Date(dayStart); dayEnd.setDate(dayEnd.getDate() + 1);
      const rangeEnd = new Date(dayStart); rangeEnd.setDate(rangeEnd.getDate() + 7);
      const [events, dues] = await Promise.all([
        this.plugin.calendar.rangeEvents(this.plugin.settings.calendarIds, dayStart, rangeEnd, 500, this.forceNext),
        this.plugin.tasks.dueEvents(dayStart, rangeEnd, this.forceNext).catch(() => []),
      ]);
      const all = [...events, ...dues].sort((a, b) => a.start.getTime() - b.start.getTime());
      const todayEvents = all.filter((e) => eventOverlapsRange(e, dayStart, dayEnd));
      statEl.setText(String(todayEvents.length));
      const foot = statEl.parentElement?.querySelector(".lifeos-stat-foot");
      if (foot) foot.setText(`今日 ${todayEvents.length} 项 · 近 7 天 ${all.length} 项`);

      container.empty();
      const legend = container.createDiv({ cls: "lifeos-activity-legend" });
      for (const [cls, label] of [["lifeos-ev-meeting", "会议"], ["lifeos-ev-task", "待办"], ["lifeos-ev-normal", "活动"]] as const) {
        const item = legend.createSpan({ cls: "lifeos-activity-legend-item" });
        item.createSpan({ cls: `lifeos-activity-dot ${cls}` });
        item.createSpan({ text: label });
      }
      if (!all.length) {
        container.createEl("div", { cls: "lifeos-placeholder", text: "近 7 天没有安排 ✨" });
        return;
      }

      const dayNames = ["日", "一", "二", "三", "四", "五", "六"];
      for (let offset = 0; offset < 7; offset++) {
        const day = new Date(dayStart); day.setDate(day.getDate() + offset);
        const next = new Date(day); next.setDate(next.getDate() + 1);
        const dayEvents = all.filter((e) => eventOverlapsRange(e, day, next));
        if (!dayEvents.length) continue;
        const dayHead = container.createDiv({ cls: "lifeos-timeline-day" });
        const label = offset === 0
          ? "今天"
          : offset === 1
            ? "明天"
            : `${day.getMonth() + 1}/${day.getDate()} 周${dayNames[day.getDay()]}`;
        dayHead.createSpan({ cls: "lifeos-timeline-day-label", text: label });
        for (const ev of dayEvents) {
          const row = container.createDiv({ cls: `lifeos-ov-event ${this.eventColor(ev)}` });
          const time = ev.allDay
            ? "全天"
            : `${String(ev.start.getHours()).padStart(2, "0")}:${String(ev.start.getMinutes()).padStart(2, "0")}`;
          row.createEl("span", { cls: "lifeos-ov-event-time", text: time });
          row.createEl("span", { cls: "lifeos-ov-event-dot" });
          const title = row.createEl("span", { cls: "lifeos-ov-event-title", text: ev.title });
          if (ev.htmlLink) {
            title.addClass("is-clickable");
            title.addEventListener("click", () => this.openExternal(ev.htmlLink!));
          }
          if (!ev.allDay) {
            row.createEl("span", {
              cls: "lifeos-ov-event-dur",
              text: `${Math.max(1, Math.round((ev.end.getTime() - ev.start.getTime()) / 60000))}min`,
            });
          }
        }
      }
    } catch (e: any) {
      container.empty();
      container.createEl("div", { cls: "lifeos-placeholder", text: `加载失败：${e.message}` });
    }
  }

  /** 概览四象限迷你视图 */
  private async renderMiniQuadrants(container: HTMLElement, statEl: HTMLElement) {
    if (!this.plugin.hasGoogleData()) {
      container.createEl("div", { cls: "lifeos-placeholder", text: "未连接 Google 数据" });
      return;
    }
    try {
      const listId = this.plugin.settings.taskListId || (await this.plugin.tasks.listTaskLists())[0]?.id;
      const tasks = listId ? await this.plugin.tasks.openTasks(listId, this.forceNext) : [];
      statEl.setText(String(tasks.length));
      const foot = statEl.parentElement?.querySelector(".lifeos-stat-foot");
      if (foot) foot.setText(listId ? "待完成" : "无任务列表");
      if (!tasks.length) {
        container.createEl("div", { cls: "lifeos-placeholder", text: "没有待办 ✨" });
        return;
      }
      const groups: Array<[string, string]> = [["1", "重要紧急"], ["2", "重要不紧急"], ["3", "紧急不重要"], ["4", "可不做"]];
      const byQ = new Map<string, typeof tasks>();
      byQ.set("inbox", []);
      for (const [q] of groups) byQ.set(q, []);
      for (const t of tasks) {
        const q = this.plugin.settings.taskQuadrants[t.id];
        const zone = q && ["1", "2", "3", "4", "inbox"].includes(q) ? q : "inbox";
        byQ.get(zone)!.push(t);
      }

      const makeTaskRow = (block: HTMLElement, t: (typeof tasks)[number], listIdValue: string) => {
        const row = block.createDiv({ cls: "lifeos-mini-task" });
        // 只读设备不显示勾选框：点了也什么都不会发生
        if (!this.handheld) {
          const check = row.createEl("button", { cls: "lifeos-mini-task-check", attr: { title: "标记完成" } });
          check.addEventListener("click", async (e) => {
            e.stopPropagation();
            // 只读设备不能写：不要把卡片做成“已完成”的样子
            if (this.plugin.isReadOnlyDevice()) {
              new Notice("移动端为只读模式，完成任务请在桌面端进行");
              return;
            }
            row.addClass("is-done");
            try {
              await this.plugin.queueTaskMutation("complete", listIdValue, t.id);
              // 与待办页保持一致：完成后清理归类，并自动同步到远端
              delete this.plugin.settings.taskQuadrants[t.id];
              await this.plugin.saveSettings();
              void this.plugin.requestAutoSync();
              const current = Number(statEl.textContent ?? "0");
              if (Number.isFinite(current) && current > 0) statEl.setText(String(current - 1));
              row.remove();
            } catch {
              row.removeClass("is-done");
            }
          });
        }
        const title = row.createSpan({ cls: "lifeos-mini-task-title", text: t.title });
        if (t.due) row.createSpan({ cls: "lifeos-mini-task-due", text: t.due.slice(5, 10) });
        title.addEventListener("click", () => {
          this.selectedTaskId = t.id;
          this.tab = "todos";
          void this.render();
        });
      };

      const grid = container.createDiv({ cls: "lifeos-mini-quad-grid" });
      for (const [q, label] of groups) {
        const list = byQ.get(q)!;
        const block = grid.createDiv({ cls: `lifeos-mini-quad-block q-${q}` });
        // 手持设备上空象限不占位置（样式里隐藏）
        block.toggleClass("is-empty", !list.length);
        const head = block.createDiv({ cls: "lifeos-mini-quad-head" });
        head.createEl("span", { cls: "lifeos-mini-quad-label", text: label });
        head.createEl("span", { cls: "lifeos-mini-quad-count", text: String(list.length) });
        const body = block.createDiv({ cls: "lifeos-mini-quad-tasks" });
        if (!list.length) {
          body.createEl("div", { cls: "lifeos-mini-empty", text: "—" });
        } else {
          for (const t of list.slice(0, 2)) makeTaskRow(body, t, listId!);
          if (list.length > 2) body.createEl("div", { cls: "lifeos-mini-more", text: `+${list.length - 2} 项` });
        }
      }

      const inbox = byQ.get("inbox")!;
      if (inbox.length) {
        const block = container.createDiv({ cls: "lifeos-mini-inbox-block" });
        const head = block.createDiv({ cls: "lifeos-mini-quad-head" });
        head.createEl("span", { cls: "lifeos-mini-quad-label", text: "未分类" });
        head.createEl("span", { cls: "lifeos-mini-quad-count", text: String(inbox.length) });
        for (const t of inbox.slice(0, 2)) makeTaskRow(block, t, listId!);
        if (inbox.length > 2) block.createEl("div", { cls: "lifeos-mini-more", text: `+${inbox.length - 2} 项` });
      }

      const footLink = container.createDiv({ cls: "lifeos-mini-quad-foot" });
      footLink.createEl("span", { text: "点击标题可在待办页选中" });
      const all = footLink.createEl("button", { text: "查看全部待办 →", cls: "lifeos-btn" });
      all.addEventListener("click", () => {
        this.selectedTaskId = null;
        this.tab = "todos";
        void this.render();
      });
    } catch (e: any) {
      container.createEl("div", { cls: "lifeos-placeholder", text: `加载失败：${e.message}` });
    }
  }

  /** 概览仓库近况 */
  private async renderRepoOverview(container: HTMLElement, statEl: HTMLElement) {
    if (!this.plugin.settings.ghToken) {
      container.createEl("div", { cls: "lifeos-placeholder", text: "未配置 GitHub token" });
      statEl.setText("—");
      return;
    }
    container.createEl("div", { cls: "lifeos-placeholder", text: "检查中…" });
    try {
      const remote = await this.plugin.gh.check();
      if (!remote.reachable) {
        container.empty();
        container.createEl("div", { cls: "lifeos-git-dirty", text: `远端不可达：${remote.message}` });
        statEl.setText("!");
        return;
      }
      const local = await this.plugin.tracker.scanWithContents();
      const remoteSnap = await this.plugin.gh.getSnapshot();
      const readOnly = this.plugin.isReadOnlyDevice();
      let changed = 0;
      // 只统计同步范围内的路径（远端可能残留已被忽略的旧文件）
      const paths = new Set<string>();
      for (const p of local.keys()) if (!this.plugin.tracker.isPathIgnored(p)) paths.add(p);
      for (const p of remoteSnap.files.keys()) if (!this.plugin.tracker.isPathIgnored(p)) paths.add(p);
      for (const p of paths) {
        const l = local.get(p);
        const r = remoteSnap.files.get(p);
        const lSha = l ? this.plugin.tracker.gitBlobSha(l) : null;
        // 只读设备永远不会推送：只把“远端有、本地落后”的文件算作待拉取
        const differs = readOnly ? (!!r && lSha !== r.sha) : lSha !== (r?.sha ?? null);
        if (differs) changed++;
      }
      statEl.setText(String(changed));
      const foot = statEl.parentElement?.querySelector(".lifeos-stat-foot");
      if (foot) foot.setText(changed ? `${changed} 个文件${readOnly ? "待拉取" : "差异"}` : "已同步");
      container.empty();
      const head = container.createDiv({ cls: "lifeos-repo-head" });
      head.createEl("span", { cls: "lifeos-repo-name", text: `${this.plugin.settings.ghOwner}/${this.plugin.settings.ghRepo}` });
      head.createEl("span", { cls: remote.branchSha ? "lifeos-repo-sha" : "", text: remote.branchSha?.slice(0, 7) ?? "—" });
      const bar = container.createDiv({ cls: "lifeos-repo-bar" });
      const synced = paths.size - changed;
      const pct = paths.size ? Math.round((synced / paths.size) * 100) : 100;
      bar.createDiv({ cls: "lifeos-repo-bar-fill", attr: { style: `width:${pct}%` } });
      container.createEl("span", { cls: "lifeos-repo-desc", text: `${synced}/${paths.size} 个文件一致` });
      // 同步按钮收进仓库卡片
      const actions = container.createDiv({ cls: "lifeos-git-actions lifeos-git-actions-modes" });
      const mk = (text: string, mode: "two-way" | "push-only" | "pull-only") => {
        const btn = actions.createEl("button", { text, cls: "lifeos-btn" });
        btn.disabled = this.plugin.syncing;
        btn.addEventListener("click", () => void this.runSyncButton(btn, mode, text));
      };
      if (readOnly) {
        // 只读设备只会拉取，不展示推送类按钮
        mk("拉取远端", "pull-only");
      } else {
        mk("双向同步", "two-way");
        mk("只推送", "push-only");
        mk("只拉取", "pull-only");
      }
      if (!readOnly && this.plugin.pendingConflicts.length) {
        const resolve = actions.createEl("button", {
          text: `解决冲突（${this.plugin.pendingConflicts.length}）`,
          cls: "lifeos-btn mod-warning",
        });
        resolve.addEventListener("click", () => this.plugin.openMergeModal());
      }
      const detail = actions.createEl("button", { text: "变更详情", cls: "lifeos-btn" });
      detail.addEventListener("click", async () => {
        detail.disabled = true;
        try {
          const changes = await computeFileChanges(
            this.plugin.gh,
            this.plugin.tracker,
            this.plugin.settings.lastSyncedCommit || null,
          );
          new ChangesModal(this.app, changes).open();
        } catch (e: any) {
          new Notice(`获取变更失败：${e.message}`);
        } finally {
          detail.disabled = false;
        }
      });
    } catch (e: any) {
      container.empty();
      container.createEl("div", { cls: "lifeos-placeholder", text: `检查失败：${e.message}` });
      statEl.setText("!");
    }
  }

  private async runSyncButton(btn: HTMLButtonElement, mode: "two-way" | "push-only" | "pull-only", label: string) {
    btn.disabled = true;
    btn.textContent = "处理中…";
    try {
      const sha = await this.plugin.doSync(mode);
      if (this.plugin.pendingConflicts.length) {
        new Notice(`有 ${this.plugin.pendingConflicts.length} 个冲突待解决`);
      } else {
        new Notice(sha ? `${label}成功 ${sha.slice(0, 7)}` : `${label}完成`, 5000);
      }
    } catch (e: any) {
      new Notice(`${label}失败：${e.message}`);
    }
    void this.render();
  }

  private async fillProjectStat(statEl: HTMLElement) {
    try {
      const projects = await loadProjects(this.app);
      const active = projects.filter((p) => p.status === "active").length;
      statEl.setText(String(active));
      const foot = statEl.parentElement?.querySelector(".lifeos-stat-foot");
      if (foot) foot.setText(`共 ${projects.length} 个项目`);
    } catch {
      statEl.setText("—");
    }
  }

  /** 概览里的分区卡片 */
  private ovSection(parent: HTMLElement, title: string, extraCls = ""): HTMLElement {
    const sec = parent.createDiv({ cls: `lifeos-section ${extraCls}`.trim() });
    sec.createEl("h3", { text: title });
    return sec;
  }

  private async renderTodayEvents(container: HTMLElement) {
    if (!this.plugin.hasGoogleData()) {
      container.createEl("div", { cls: "lifeos-placeholder", text: "未授权 Google，请到设置页完成授权" });
      return;
    }
    container.setText("加载中…");
    try {
      const events = await this.plugin.calendar.todayEvents(this.plugin.settings.calendarIds, this.forceNext);
      container.empty();
      if (!events.length) {
        container.createEl("div", { cls: "lifeos-placeholder", text: "今天没有日程 🎉" });
        return;
      }
      for (const ev of events) {
        const row = container.createDiv({ cls: "lifeos-event" });
        const time = ev.allDay
          ? "全天"
          : `${String(ev.start.getHours()).padStart(2, "0")}:${String(ev.start.getMinutes()).padStart(2, "0")}`;
        row.createEl("span", { cls: "lifeos-event-time", text: time });
        const titleEl = row.createEl("span", { cls: "lifeos-event-title", text: ev.title });
        if (ev.htmlLink) {
          titleEl.addClass("is-clickable");
          titleEl.addEventListener("click", () => this.openExternal(ev.htmlLink!));
        }
      }
    } catch (e: any) {
      container.setText(`加载失败：${e.message}`);
    }
  }

  private async renderTasks(container: HTMLElement) {
    if (!this.plugin.hasGoogleData()) {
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
      const tasks = await this.plugin.tasks.openTasks(listId, this.forceNext);
      container.empty();
      if (!tasks.length) {
        container.createEl("div", { cls: "lifeos-placeholder", text: "没有待办 ✨" });
        return;
      }
      for (const t of tasks) {
        const row = container.createDiv({ cls: "lifeos-task" });
        const cb = row.createEl("input", { type: "checkbox" });
        cb.checked = t.completed;
        cb.addEventListener("change", async () => {
          if (!this.plugin.canWriteGoogle()) {
            cb.checked = false;
            new Notice("移动端只读，请在桌面端完成该任务");
            return;
          }
          row.addClass("is-done");
          try {
            await this.plugin.tasks.completeTask(listId, t.id);
            row.remove();
          } catch {
            cb.checked = false;
            row.removeClass("is-done");
          }
        });
        row.createEl("span", { cls: "lifeos-task-title", text: t.title });
        if (t.due) row.createEl("span", { cls: "lifeos-task-due", text: t.due.slice(0, 10) });
      }
    } catch (e: any) {
      container.setText(`加载失败：${e.message}`);
    }
  }

  private async renderSyncSection(container: HTMLElement) {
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

      const actions = container.createDiv({ cls: "lifeos-git-actions lifeos-git-actions-modes" });
      const runSync = async (btn: HTMLButtonElement, mode: "two-way" | "push-only" | "pull-only", original: string) => {
        btn.disabled = true;
        btn.textContent = "处理中…";
        try {
          const sha = await this.plugin.doSync(mode);
          if (this.plugin.pendingConflicts.length) {
            new Notice(`有 ${this.plugin.pendingConflicts.length} 个冲突待解决`);
          } else {
            new Notice(sha ? `${original}成功 ${sha.slice(0, 7)}` : `${original}完成`, 5000);
          }
        } catch (e: any) {
          new Notice(`${original}失败：${e.message}`);
        }
        void this.render();
      };
      const syncBtn = actions.createEl("button", { text: "双向同步", cls: "lifeos-btn" });
      syncBtn.disabled = this.plugin.syncing;
      syncBtn.addEventListener("click", () => runSync(syncBtn, "two-way", "双向同步"));
      const pushBtn = actions.createEl("button", { text: "只推送", cls: "lifeos-btn" });
      pushBtn.disabled = this.plugin.syncing;
      pushBtn.addEventListener("click", () => runSync(pushBtn, "push-only", "只推送"));
      const pullBtn = actions.createEl("button", { text: "只拉取", cls: "lifeos-btn" });
      pullBtn.disabled = this.plugin.syncing;
      pullBtn.addEventListener("click", () => runSync(pullBtn, "pull-only", "只拉取"));
      if (this.plugin.pendingConflicts.length) {
        const resolveBtn = actions.createEl("button", {
          text: `解决冲突（${this.plugin.pendingConflicts.length}）`,
          cls: "lifeos-btn mod-warning",
        });
        resolveBtn.addEventListener("click", () => this.plugin.openMergeModal());
      }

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
          new ChangesModal(this.app, fileChanges).open();
        } catch (e: any) {
          new Notice(`获取变更失败：${e.message}`);
        } finally {
          detailBtn.disabled = false;
          detailBtn.textContent = "查看变更详情";
        }
      });
    } catch (e: any) {
      container.setText(`同步状态失败：${e.message}`);
    }
  }

  // ============ 待办四象限 ============
  private readonly QUADS: Array<{ id: string; name: string; hint: string }> = [
    { id: "1", name: "重要 · 紧急", hint: "立刻做" },
    { id: "2", name: "重要 · 不紧急", hint: "安排时间做" },
    { id: "3", name: "紧急 · 不重要", hint: "快速处理或交出去" },
    { id: "4", name: "不重要 · 不紧急", hint: "可以不做" },
  ];
  private taskListId: string | null = null;

  private async renderTodosTab(root: HTMLElement) {
    const wrap = root.createDiv({ cls: "lifeos-tl-body" });
    wrap.createEl("h3", { text: "待办 · 四象限", cls: "lifeos-tl-heading" });

    if (!this.plugin.hasGoogleData()) {
      wrap.createEl("div", { cls: "lifeos-placeholder", text: "未授权 Google，请到设置页完成授权" });
      return;
    }

    wrap.createEl("div", { text: "加载待办…", cls: "lifeos-placeholder" });
    let tasks: TaskItem[] = [];
    try {
      if (!this.taskListId) {
        this.taskListId = this.plugin.settings.taskListId || (await this.plugin.tasks.listTaskLists())[0]?.id || null;
      }
      if (!this.taskListId) {
        wrap.empty();
        wrap.createEl("h3", { text: "待办 · 四象限", cls: "lifeos-tl-heading" });
        wrap.createEl("div", { cls: "lifeos-placeholder", text: "没有可用的任务列表" });
        return;
      }
      tasks = await this.plugin.tasks.openTasks(this.taskListId, this.forceNext);
    } catch (e: any) {
      wrap.empty();
      wrap.createEl("h3", { text: "待办 · 四象限", cls: "lifeos-tl-heading" });
      wrap.createEl("div", { cls: "lifeos-placeholder", text: `待办加载失败：${e.message}` });
      return;
    }

    wrap.empty();
    wrap.createEl("h3", { text: "待办 · 四象限", cls: "lifeos-tl-heading" });

    // 拖拽/快捷键归类与快速新增只在桌面端存在；只读设备上不渲染，不占位置
    let addInput: HTMLInputElement | null = null;
    let addQuad: HTMLSelectElement | null = null;
    if (!this.handheld) {
      const hint = wrap.createDiv({ cls: "lifeos-quad-hint" });
      hint.createSpan({ text: "拖拽到象限归类 · 选中后按 " });
      for (const k of ["1", "2", "3", "4", "0", "空格"]) hint.createEl("kbd", { text: k });
      hint.createSpan({ text: " 操作 · 拖拽归类后自动同步到远端" });

      // 快速新增待办
      const addBar = wrap.createDiv({ cls: "lifeos-todo-add" });
      addInput = addBar.createEl("input", {
        type: "text",
        placeholder: "添加待办，回车提交…",
        attr: { "data-lifeos-focus": "todo-add" },
      });
      addQuad = addBar.createEl("select", { cls: "lifeos-todo-add-quad" });
      const quadChoices: Array<[string, string]> = [
        ["inbox", "未分类"], ["1", "重要紧急"], ["2", "重要不紧急"], ["3", "紧急不重要"], ["4", "可不做"],
      ];
      for (const [value, label] of quadChoices) {
        const opt = document.createElement("option");
        opt.value = value;
        opt.textContent = label;
        addQuad.appendChild(opt);
      }
      const addBtn = addBar.createEl("button", { text: "添加", cls: "lifeos-btn mod-cta" });
      const submitAdd = async () => {
        const title = addInput!.value.trim();
        if (!title || !this.taskListId) return;
        addBtn.disabled = true;
        addBtn.textContent = "添加中…";
        try {
          await this.plugin.queueTaskCreate(this.taskListId, { title, quadrant: addQuad!.value });
          addInput!.value = "";
          await this.render();
        } catch (e: any) {
          new Notice(`添加失败：${e.message}`);
        } finally {
          addBtn.disabled = false;
          addBtn.textContent = "添加";
        }
      };
      addInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          void submitAdd();
        }
      });
      addBtn.addEventListener("click", () => void submitAdd());
    }

    // 缓存本次渲染用到的数据与控件，供拖拽后只重建象限区域
    this.todoTasks = tasks;
    this.todoAddInput = addInput;
    this.todoAddQuad = addQuad;
    wrap.appendChild(this.buildQuadLayout(tasks, addInput, addQuad));
    this.paintQuadSyncStatus();

    if (!tasks.length) {
      wrap.createEl("div", { cls: "lifeos-placeholder", text: "没有未完成的待办 ✨" });
    }
  }

  /** 四象限布局（未分类列 + 2×2 象限 + 拖拽），可单独重建而不刷新整页；addInput/addQuad 为空时不显示“＋” */
  private buildQuadLayout(tasks: TaskItem[], addInput: HTMLInputElement | null, addQuad: HTMLSelectElement | null): HTMLElement {
    const layout = document.createElement("div");
    layout.addClass("lifeos-quad-layout");
    const canAdd = !!addInput && !!addQuad;
    const emptyText = (desk: string) => (this.handheld ? "暂无" : desk);

    const zones = new Map<string, HTMLElement>();
    const byQuad = new Map<string, TaskItem[]>();
    byQuad.set("inbox", []);
    for (const q of this.QUADS) byQuad.set(q.id, []);
    for (const t of tasks) {
      const q = this.plugin.settings.taskQuadrants[t.id];
      const zoneId = q && ["1", "2", "3", "4", "inbox"].includes(q) ? q : "inbox";
      byQuad.get(zoneId)!.push(t);
    }

    // 左列：未分类
    const inbox = layout.createDiv({ cls: "lifeos-quad-col lifeos-quad-inbox" });
    const inboxHead = inbox.createDiv({ cls: "lifeos-quad-head" });
    inboxHead.createSpan({ cls: "lifeos-quad-name", text: "待分类" });
    inboxHead.createSpan({ cls: "lifeos-quad-count", text: String(byQuad.get("inbox")!.length) });
    if (canAdd) {
      const inboxAdd = inboxHead.createEl("button", { text: "＋", cls: "lifeos-quad-add", attr: { title: "添加未分类待办" } });
      inboxAdd.addEventListener("click", () => {
        addQuad!.value = "inbox";
        addInput!.focus();
      });
    }
    const inboxZone = inbox.createDiv({ cls: "lifeos-quad-zone", attr: { "data-zone": "inbox" } });
    zones.set("inbox", inboxZone);
    if (!byQuad.get("inbox")!.length) {
      inboxZone.createEl("div", { cls: "lifeos-quad-empty", text: emptyText("拖到这里暂存") });
    }
    for (const t of byQuad.get("inbox")!) inboxZone.appendChild(this.buildQuadCard(t));

    // 右侧：2×2 象限
    const matrix = layout.createDiv({ cls: "lifeos-quad-matrix" });
    for (const q of this.QUADS) {
      const col = matrix.createDiv({ cls: `lifeos-quad-col q-${q.id}` });
      const head = col.createDiv({ cls: "lifeos-quad-head" });
      head.createSpan({ cls: "lifeos-quad-dot" });
      head.createSpan({ cls: "lifeos-quad-name", text: q.name });
      head.createSpan({ cls: "lifeos-quad-sub", text: q.hint });
      head.createSpan({ cls: "lifeos-quad-count", text: String(byQuad.get(q.id)!.length) });
      if (canAdd) {
        const qAdd = head.createEl("button", { text: "＋", cls: "lifeos-quad-add", attr: { title: `添加「${q.name}」待办` } });
        qAdd.addEventListener("click", () => {
          addQuad!.value = q.id;
          addInput!.focus();
        });
      }
      const zone = col.createDiv({ cls: "lifeos-quad-zone", attr: { "data-zone": q.id } });
      zones.set(q.id, zone);
      if (!byQuad.get(q.id)!.length) {
        zone.createEl("div", { cls: "lifeos-quad-empty", text: emptyText("拖任务到这里") });
      }
      for (const t of byQuad.get(q.id)!) zone.appendChild(this.buildQuadCard(t));
    }

    // 拖拽
    for (const [zoneId, zone] of zones) {
      zone.addEventListener("dragover", (e) => {
        e.preventDefault();
        zone.addClass("is-drop");
      });
      zone.addEventListener("dragleave", (e) => {
        if (!zone.contains(e.relatedTarget as Node)) zone.removeClass("is-drop");
      });
      zone.addEventListener("drop", (e) => {
        e.preventDefault();
        zone.removeClass("is-drop");
        const id = e.dataTransfer?.getData("text/plain");
        if (id) void this.moveTask(id, zoneId);
      });
    }
    return layout;
  }

  /** 只重建象限区域：拖拽归类后卡片立即出现在新象限，不刷新整页 */
  private rebuildQuadLayout(): void {
    const old = this.contentEl.querySelector<HTMLElement>(".lifeos-quad-layout");
    if (!old || !this.todoAddInput || !this.todoAddQuad) return;
    old.replaceWith(this.buildQuadLayout(this.todoTasks, this.todoAddInput, this.todoAddQuad));
  }

  private buildQuadCard(t: TaskItem): HTMLElement {
    const card = document.createElement("div");
    card.className = "lifeos-qcard" + (this.selectedTaskId === t.id ? " is-selected" : "");
    // 只读设备：不可拖拽、不显示勾选框
    card.draggable = !this.handheld;
    card.dataset.id = t.id;

    if (!this.handheld) {
      const check = document.createElement("button");
      check.className = "lifeos-qcheck";
      check.title = "标记完成";
      check.addEventListener("click", (e) => {
        e.stopPropagation();
        void this.completeTask(t.id);
      });
      card.appendChild(check);
    }

    const body = document.createElement("div");
    body.className = "lifeos-qcard-body";
    body.createDiv({ cls: "lifeos-qcard-title", text: t.title });
    if (t.due) body.createDiv({ cls: "lifeos-qcard-due", text: `⏰ ${t.due.slice(0, 10)}` });

    // 简介/备注：点击直接编辑，失焦或 Ctrl+Enter 保存；只读设备只显示已有简介
    if (this.handheld && !t.notes) {
      card.appendChild(body);
      card.addEventListener("click", () => {
        this.selectedTaskId = t.id;
      });
      return card;
    }
    const note = body.createDiv({
      cls: "lifeos-qcard-note" + (t.notes ? "" : " is-empty"),
      text: t.notes || "＋ 添加简介…",
    });
    note.dataset.lifeosFocus = `note-${t.id}`;
    note.addEventListener("click", (e) => {
      e.stopPropagation();
      // 只读设备：简介只用于查看，不可编辑
      if (this.handheld) return;
      card.draggable = false;
      note.contentEditable = "true";
      note.addClass("is-editing");
      if (!t.notes) note.setText("");
      note.focus();
      let done = false;
      const finish = async (save: boolean) => {
        if (done) return;
        done = true;
        note.contentEditable = "false";
        note.removeClass("is-editing");
        card.draggable = true;
        const text = (note.textContent ?? "").trim();
        if (save && text !== (t.notes ?? "")) {
          await this.plugin.queueTaskMutation("update", this.taskListId ?? "", t.id, { notes: text });
          t.notes = text;
        }
        note.setText(text || "＋ 添加简介…");
        note.toggleClass("is-empty", !text);
      };
      note.addEventListener("blur", () => void finish(true), { once: true });
      note.addEventListener("keydown", (ev) => {
        ev.stopPropagation();
        if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) { ev.preventDefault(); (ev.target as HTMLElement).blur(); }
        if (ev.key === "Escape") { ev.preventDefault(); note.setText(t.notes ?? ""); void finish(false); }
      });
    });
    card.appendChild(body);

    card.addEventListener("click", () => {
      this.selectedTaskId = t.id;
      for (const el of this.contentEl.querySelectorAll(".lifeos-qcard.is-selected")) el.removeClass("is-selected");
      card.addClass("is-selected");
    });
    card.addEventListener("dragstart", (e) => {
      e.dataTransfer?.setData("text/plain", t.id);
      if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
      this.selectedTaskId = t.id;
    });

    return card;
  }

  /** 局部更新象限卡片：不重绘整页 */
  private refreshQuadCard(id: string) {
    for (const card of this.contentEl.querySelectorAll<HTMLElement>(`.lifeos-qcard[data-id="${CSS.escape(id)}"]`)) {
      card.addClass("is-updated");
      window.setTimeout(() => card.removeClass("is-updated"), 600);
    }
  }

  /**
   * 拖拽或快捷键归类：卡片立即移到新象限（只重建象限区域），
   * 同时自动同步到远端，并把这次同步的真实结果显示在待办页。
   */
  private async moveTask(id: string, zone: string) {
    if (this.plugin.isReadOnlyDevice()) {
      new Notice("移动端为只读模式，归类请在桌面端进行");
      return;
    }
    const map = this.plugin.settings.taskQuadrants;
    if (map[id] === zone) return;
    const previous = map[id];
    map[id] = zone;
    this.selectedTaskId = id;
    try {
      await this.plugin.saveSettings();
    } catch (e: any) {
      if (previous === undefined) delete map[id];
      else map[id] = previous;
      new Notice(`归类保存失败：${e.message}`);
      return;
    }
    this.rebuildQuadLayout();
    this.refreshQuadCard(id);
    await this.showAutoSyncStatus("归类已保存，正在同步到远端…");
  }

  private async completeTask(id: string) {
    if (!this.taskListId) return;
    if (this.plugin.isReadOnlyDevice()) {
      new Notice("移动端为只读模式，完成任务请在桌面端进行");
      return;
    }
    try {
      await this.plugin.queueTaskMutation("complete", this.taskListId, id);
      delete this.plugin.settings.taskQuadrants[id];
      await this.plugin.saveSettings();
      if (this.selectedTaskId === id) this.selectedTaskId = null;
      // 局部更新：从当前列表移除并重排象限区域，各象限计数随之正确
      this.todoTasks = this.todoTasks.filter((t) => t.id !== id);
      this.rebuildQuadLayout();
      await this.showAutoSyncStatus("待办已完成，正在同步到远端…");
    } catch (e: any) {
      new Notice(`操作失败：${e.message}`);
    }
  }

  /**
   * 归类改动已落盘后，显式发起一次自动同步，并把真实结果显示在待办页。
   * 这里直接拿同步的 Promise 来等，不依赖“事后再问有没有同步在进行”。
   */
  private async showAutoSyncStatus(startText: string): Promise<void> {
    const sync = this.plugin.requestAutoSync();
    if (!sync) {
      this.quadSyncStatus = { kind: "fail", text: "已保存在本地（未配置 GitHub 同步，不会推送到远端）" };
      this.paintQuadSyncStatus();
      return;
    }
    this.quadSyncStatus = { kind: "syncing", text: startText };
    this.paintQuadSyncStatus();

    let synced = false;
    try {
      await sync;
      switch (this.plugin.lastSyncOutcome) {
        case "pushed":
          this.quadSyncStatus = { kind: "ok", text: "已同步到远端" };
          synced = true;
          break;
        case "none":
          this.quadSyncStatus = { kind: "ok", text: "远端已是最新" };
          synced = true;
          break;
        case "pulled":
          this.quadSyncStatus = this.plugin.settings.autoSyncMode === "pull-only"
            ? { kind: "fail", text: "已保存在本地（同步模式为只拉取，不会推送到远端）" }
            : { kind: "ok", text: "远端已是最新" };
          synced = this.plugin.settings.autoSyncMode !== "pull-only";
          break;
        case "cancelled":
          this.quadSyncStatus = { kind: "fail", text: "已取消同步，改动保存在本地，下次同步时推送" };
          break;
        case "conflicts":
          this.quadSyncStatus = { kind: "fail", text: "有冲突待解决，解决后这次改动会一并同步" };
          break;
        default:
          this.quadSyncStatus = { kind: "fail", text: "已保存在本地，尚未确认是否同步" };
      }
    } catch (e: any) {
      this.quadSyncStatus = { kind: "fail", text: `已保存在本地，同步失败：${e.message}` };
    }
    this.paintQuadSyncStatus();
    if (synced) {
      if (this.quadSyncStatusTimer !== null) window.clearTimeout(this.quadSyncStatusTimer);
      this.quadSyncStatusTimer = window.setTimeout(() => {
        this.quadSyncStatus = null;
        this.quadSyncStatusTimer = null;
        this.paintQuadSyncStatus();
      }, 4000);
    }
  }

  /** 把同步状态画到待办页提示行下方；整页重绘后也会保留，直到状态被替换或自动消失 */
  private paintQuadSyncStatus(): void {
    const existing = this.contentEl.querySelector<HTMLElement>(".lifeos-quad-syncstatus");
    const status = this.quadSyncStatus;
    if (!status) {
      existing?.remove();
      return;
    }
    let el = existing;
    if (!el) {
      const hint = this.contentEl.querySelector<HTMLElement>(".lifeos-quad-hint");
      if (!hint) return; // 不在待办页：状态留在字段里，回到待办页时再显示
      el = document.createElement("div");
      hint.after(el);
    }
    el.className = `lifeos-quad-syncstatus is-${status.kind}`;
    el.setAttribute("role", "status");
    el.setText(status.text);
  }

  private async handleQuadrantKey(e: KeyboardEvent) {
    if (this.tab !== "todos" || !this.selectedTaskId) return;
    const target = e.target as HTMLElement | null;
    const tag = target?.tagName?.toLowerCase();
    if (tag === "input" || tag === "textarea" || target?.isContentEditable) return;

    const id = this.selectedTaskId;
    if (["1", "2", "3", "4"].includes(e.key)) {
      e.preventDefault();
      await this.moveTask(id, e.key);
    } else if (e.key === "0") {
      e.preventDefault();
      await this.moveTask(id, "inbox");
    } else if (e.key === " ") {
      e.preventDefault();
      await this.completeTask(id);
    } else if (e.key === "Escape") {
      this.selectedTaskId = null;
      await this.render();
    }
  }

  // ============ 时间标签 ============
  private async renderTimeTab(root: HTMLElement) {
    const range = this.dateRange();
    const wrap = root.createDiv({ cls: "lifeos-tl-body" });
    wrap.createEl("h3", { text: range.label, cls: "lifeos-tl-heading" });

    if (!this.plugin.hasGoogleData()) {
      wrap.createEl("div", { cls: "lifeos-placeholder", text: "未授权 Google，请到设置页完成授权" });
      return;
    }

    wrap.createEl("div", { text: "加载日程中…", cls: "lifeos-placeholder" });
    try {
      // 向前多取 31 天，兜住开始于范围之前、仍跨进当前范围的跨天事件
      const fetchStart = new Date(range.start);
      fetchStart.setDate(fetchStart.getDate() - 31);
      this.events = await this.plugin.calendar.rangeEvents(
        this.plugin.settings.calendarIds,
        fetchStart,
        range.end,
        2500,
        this.forceNext,
      );
      // 把带 due 时间的待办也作为全天事件合并进来
      try {
        const dueEvents = await this.plugin.tasks.dueEvents(range.start, range.end, this.forceNext);
        this.events = [...this.events, ...dueEvents].sort((a, b) => a.start.getTime() - b.start.getTime());
      } catch { /* 待办不可用时不影响日历渲染 */ }
    } catch (e: any) {
      wrap.empty();
      wrap.createEl("h3", { text: range.label, cls: "lifeos-tl-heading" });
      wrap.createEl("div", { cls: "lifeos-placeholder", text: `日程加载失败：${e.message}` });
      return;
    }
    wrap.empty();
    wrap.createEl("h3", { text: range.label, cls: "lifeos-tl-heading" });

    // 手持设备：日视图用完整当天列表；周/月/年用“小月历 + 点选日期看日程”，避免窄屏横向挤压
    if (this.handheld && this.scale !== "day") {
      this.renderHandheldCalendar(wrap, range);
      return;
    }
    if (this.scale === "day") this.renderDayGrid(wrap, range);
    else if (this.scale === "week") this.renderWeekGrid(wrap, range);
    else if (this.scale === "month") this.renderMonthGrid(wrap, range);
    else this.renderYearGrid(wrap, range);
  }

  /** 手机上的日历视图：紧凑月历 + 点选日期查看当天日程，名称完整可读 */
  private renderHandheldCalendar(wrap: HTMLElement, range: { start: Date; end: Date }): void {
    // 年视图的 range.start 是 1 月 1 日；手机月历仍跟随用户锚点月份，避免一直停在 1 月
    const monthStart = new Date(this.anchor.getFullYear(), this.anchor.getMonth(), 1);
    const scaleName: Record<string, string> = { day: "日", week: "周", month: "月", year: "年" };
    const scope = wrap.createDiv({ cls: "lifeos-hcal-scope" });
    scope.createSpan({
      text: `${scaleName[this.scale] ?? "月"}视图 · 点日期查看当天日程`,
    });
    const today = new Date();
    // 选中日期：默认今天（若不在当前月则取当月 1 号），跨月导航后回落到当月 1 号
    const selected = this.timeSelectedDay && this.timeSelectedDay.getMonth() === monthStart.getMonth()
      && this.timeSelectedDay.getFullYear() === monthStart.getFullYear()
      ? this.timeSelectedDay
      : (today.getMonth() === monthStart.getMonth() && today.getFullYear() === monthStart.getFullYear()
          ? today : new Date(monthStart));
    const selectedStart = new Date(selected); selectedStart.setHours(0, 0, 0, 0);
    const selectedEnd = new Date(selectedStart); selectedEnd.setDate(selectedEnd.getDate() + 1);

    // 周视图：标出本周范围；年视图：给出全年日程密度摘要
    const ws = new Date(this.anchor); ws.setDate(ws.getDate() - ((ws.getDay() + 6) % 7)); ws.setHours(0, 0, 0, 0);
    const we = new Date(ws); we.setDate(we.getDate() + 7);
    if (this.scale === "week") {
      scope.createSpan({
        cls: "lifeos-hcal-scope-note",
        text: `本周 ${ws.getMonth() + 1}/${ws.getDate()}–${we.getMonth() + 1}/${we.getDate() - 1}`,
      });
    } else if (this.scale === "year") {
      const yStart = new Date(this.anchor.getFullYear(), 0, 1);
      const yEnd = new Date(this.anchor.getFullYear() + 1, 0, 1);
      const yearly = this.events.filter((e) => eventOverlapsRange(e, yStart, yEnd)).length;
      scope.createSpan({ cls: "lifeos-hcal-scope-note", text: `全年 ${yearly} 项日程` });
    }

    const grid = wrap.createDiv({ cls: "lifeos-hcal-grid" });
    for (const n of ["一", "二", "三", "四", "五", "六", "日"]) grid.createDiv({ cls: "lifeos-hcal-head", text: n });
    const offset = (monthStart.getDay() + 6) % 7;
    for (let i = 0; i < offset; i++) grid.createDiv({ cls: "lifeos-hcal-cell is-empty" });
    const days = new Date(monthStart.getFullYear(), monthStart.getMonth() + 1, 0).getDate();
    for (let d = 1; d <= days; d++) {
      const date = new Date(monthStart.getFullYear(), monthStart.getMonth(), d);
      const cell = grid.createDiv({ cls: "lifeos-hcal-cell" });
      if (date.toDateString() === today.toDateString()) cell.addClass("is-today");
      if (this.scale === "week" && date >= ws && date < we) cell.addClass("is-in-week");
      if (date.toDateString() === selected.toDateString()) cell.addClass("is-selected");
      cell.createSpan({ cls: "lifeos-hcal-day", text: String(d) });
      const ds = new Date(date); ds.setHours(0, 0, 0, 0);
      const de = new Date(ds); de.setDate(de.getDate() + 1);
      const count = this.events.filter((e) => eventOverlapsRange(e, ds, de)).length;
      if (count) cell.createSpan({ cls: "lifeos-hcal-count", text: String(count) });
      cell.addEventListener("click", () => {
        this.timeSelectedDay = date;
        // 只重绘内容区：先清掉原来的 body，再重新渲染时间页
        const host = wrap.parentElement;
        if (!host) return;
        host.querySelectorAll(".lifeos-tl-body").forEach((el) => el.remove());
        void this.renderTimeTab(host as HTMLElement);
      });
    }

    const head = wrap.createDiv({ cls: "lifeos-hcal-dayhead" });
    head.createSpan({ text: `${selected.getMonth() + 1}月${selected.getDate()}日 · 周${"日一二三四五六"[selected.getDay()]}` });
    const list = wrap.createDiv({ cls: "lifeos-tl-daylist lifeos-hcal-list" });
    const dayEvents = this.events.filter((e) => eventOverlapsRange(e, selectedStart, selectedEnd));
    if (!dayEvents.length) {
      list.createEl("div", { cls: "lifeos-placeholder", text: "这一天没有日程" });
    } else {
      for (const ev of dayEvents) {
        const row = list.createDiv({ cls: `lifeos-tl-event ${this.eventColor(ev)}` });
        const time = ev.allDay ? "全天" : `${String(ev.start.getHours()).padStart(2, "0")}:${String(ev.start.getMinutes()).padStart(2, "0")}`;
        row.createSpan({ cls: "lifeos-tl-evtime", text: time });
        row.createSpan({ cls: "lifeos-tl-evtitle", text: ev.title });
        if (!ev.allDay) row.createSpan({ cls: "lifeos-tl-evdur", text: `${Math.max(1, Math.round((ev.end.getTime() - ev.start.getTime()) / 60000))}min` });
        row.addEventListener("click", () => this.openEvent(ev));
      }
    }
    this.renderTimeSummary(wrap, range);
  }

  private eventColor(ev: CalendarEvent): string {
    if (ev.title.startsWith("☑") || (ev.calendarId ?? "").startsWith("task:")) return "lifeos-ev-task";
    if (/会|meeting|会议|路演|论坛|沙龙|workshop/i.test(ev.title)) return "lifeos-ev-meeting";
    return "lifeos-ev-normal";
  }

  private openEvent(ev: CalendarEvent) {
    if (ev.htmlLink) this.openExternal(ev.htmlLink);
  }

  /** 打开外部链接：桌面用 electron shell，移动端用 window.open */
  private openExternal(url: string) {
    try {
      if (Platform.isDesktopApp) {
        const { shell } = require("electron");
        shell.openExternal(url);
        return;
      }
    } catch { /* 回退 window.open */ }
    window.open(url, "_blank");
  }

  private renderDayGrid(wrap: HTMLElement, range: { start: Date; end: Date }) {
    const dayEvents = this.events.filter((e) => eventOverlapsRange(e, range.start, range.end));
    if (!dayEvents.length) {
      wrap.createEl("div", { cls: "lifeos-placeholder", text: "今天没有日程 🎉" });
      return;
    }
    const list = wrap.createDiv({ cls: "lifeos-tl-daylist" });
    for (const ev of dayEvents) {
      const row = list.createDiv({ cls: `lifeos-tl-event ${this.eventColor(ev)}` });
      const time = row.createSpan({ cls: "lifeos-tl-evtime", text: ev.allDay ? "全天" : `${String(ev.start.getHours()).padStart(2, "0")}:${String(ev.start.getMinutes()).padStart(2, "0")}` });
      row.createSpan({ cls: "lifeos-tl-evtitle", text: ev.title });
      if (!ev.allDay) {
        row.createSpan({ cls: "lifeos-tl-evdur", text: `${Math.max(1, Math.round((ev.end.getTime() - ev.start.getTime()) / 60000))}min` });
      } else if (ev.start.getTime() < range.start.getTime() || ev.end.getTime() > range.end.getTime()) {
        row.createSpan({ cls: "lifeos-tl-evdur", text: "跨天" });
      }
      row.addEventListener("click", () => this.openEvent(ev));
    }
    this.renderTimeSummary(wrap, range);
  }

  private renderWeekGrid(wrap: HTMLElement, range: { start: Date; end: Date }) {
    const grid = wrap.createDiv({ cls: "lifeos-tl-weekgrid" });
    const start = this.dateRange().start;
    const dayNames = ["一", "二", "三", "四", "五", "六", "日"];
    for (let i = 0; i < 7; i++) {
      const day = new Date(start); day.setDate(day.getDate() + i);
      const col = grid.createDiv({ cls: "lifeos-tl-weekcol" });
      const today = new Date().toDateString() === day.toDateString();
      if (today) col.addClass("is-today");
      col.createDiv({ cls: "lifeos-tl-weekhead", text: `周${dayNames[i]} ${day.getMonth() + 1}/${day.getDate()}` });
      const dayStart = new Date(day); dayStart.setHours(0, 0, 0, 0);
      const dayEnd = new Date(dayStart); dayEnd.setDate(dayEnd.getDate() + 1);
      const dayEvents = this.events.filter((e) => eventOverlapsDay(e, day));
      for (const ev of dayEvents) {
        const block = col.createDiv({ cls: `lifeos-tl-weekblock ${this.eventColor(ev)}` });
        // 跨天事件：在覆盖的每一天都显示，用 ⋯ 标记延续
        const continues = ev.start.getTime() < dayStart.getTime();
        const continuesAfter = ev.end.getTime() > dayEnd.getTime();
        const prefix = continues ? "⋯ " : "";
        const suffix = continuesAfter ? " ⋯" : "";
        block.setText(`${prefix}${ev.allDay ? ev.title : `${String(ev.start.getHours()).padStart(2, "0")}:${String(ev.start.getMinutes()).padStart(2, "0")} ${ev.title}`}${suffix}`);
        block.addEventListener("click", () => this.openEvent(ev));
      }
      if (!dayEvents.length) col.createDiv({ cls: "lifeos-tl-weekempty", text: "—" });
    }
    this.renderTimeSummary(wrap, range);
  }

  private renderMonthGrid(wrap: HTMLElement, range: { start: Date; end: Date }) {
    const grid = wrap.createDiv({ cls: "lifeos-tl-monthgrid" });
    // 周一开头表头
    for (const n of ["一", "二", "三", "四", "五", "六", "日"]) {
      grid.createDiv({ cls: "lifeos-tl-monthhead", text: n });
    }
    const { start } = this.dateRange();
    const firstOffset = (start.getDay() + 6) % 7;
    const daysInMonth = new Date(start.getFullYear(), start.getMonth() + 1, 0).getDate();
    for (let i = 0; i < firstOffset; i++) grid.createDiv({ cls: "lifeos-tl-monthcell is-empty" });
    for (let d = 1; d <= daysInMonth; d++) {
      const date = new Date(start.getFullYear(), start.getMonth(), d);
      const cell = grid.createDiv({ cls: "lifeos-tl-monthcell" });
      if (date.toDateString() === new Date().toDateString()) cell.addClass("is-today");
      cell.createSpan({ cls: "lifeos-tl-monthday", text: String(d) });
      const dayStart = new Date(date); dayStart.setHours(0, 0, 0, 0);
      const dayEnd = new Date(dayStart); dayEnd.setDate(dayEnd.getDate() + 1);
      const dayEvents = this.events.filter((e) => eventOverlapsDay(e, date));
      for (const ev of dayEvents.slice(0, 3)) {
        const continues = ev.start.getTime() < dayStart.getTime();
        const continuesAfter = ev.end.getTime() > dayEnd.getTime();
        cell.createDiv({
          cls: `lifeos-tl-monthevent ${this.eventColor(ev)}`,
          text: `${continues ? "⋯ " : ""}${ev.title}${continuesAfter ? " ⋯" : ""}`,
        }).addEventListener("click", () => this.openEvent(ev));
      }
      if (dayEvents.length > 3) cell.createDiv({ cls: "lifeos-tl-monthmore", text: `+${dayEvents.length - 3}` });
    }
    this.renderTimeSummary(wrap, range);
  }

  private renderYearGrid(wrap: HTMLElement, range: { start: Date; end: Date }) {
    const { start } = this.dateRange();
    const grid = wrap.createDiv({ cls: "lifeos-tl-yeargrid" });
    const monthNames = ["1月", "2月", "3月", "4月", "5月", "6月", "7月", "8月", "9月", "10月", "11月", "12月"];

    // 按“事件覆盖的每一天”计数，跨天事件在每一天都计入
    const countByDay = new Map<string, number>();
    const dayKey = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
    const yearEnd = new Date(start.getFullYear() + 1, 0, 1);
    for (const ev of this.events) {
      const from = new Date(Math.max(ev.start.getTime(), start.getTime()));
      from.setHours(0, 0, 0, 0);
      const to = new Date(Math.min(ev.end.getTime(), yearEnd.getTime()));
      const cursor = new Date(from);
      while (cursor.getTime() < to.getTime()) {
        const k = dayKey(cursor);
        countByDay.set(k, (countByDay.get(k) ?? 0) + 1);
        cursor.setDate(cursor.getDate() + 1);
      }
    }
    const maxPerDay = Math.max(1, ...countByDay.values());

    for (let mo = 0; mo < 12; mo++) {
      const col = grid.createDiv({ cls: "lifeos-tl-yearcol" });
      col.createDiv({ cls: "lifeos-tl-yearmonth", text: monthNames[mo] });
      const days = new Date(start.getFullYear(), mo + 1, 0).getDate();
      for (let d = 1; d <= days; d++) {
        const date = new Date(start.getFullYear(), mo, d);
        const count = countByDay.get(dayKey(date)) ?? 0;
        const level = count === 0 ? 0 : Math.ceil((count / maxPerDay) * 4);
        col.createDiv({ cls: `lifeos-tl-yearcell heat-${level}` });
      }
    }
    // 图例
    const legend = wrap.createDiv({ cls: "lifeos-tl-yearlegend" });
    legend.createSpan({ text: "少" });
    for (const lv of [0, 1, 2, 3, 4]) legend.createDiv({ cls: `lifeos-tl-yearcell heat-${lv}` });
    legend.createSpan({ text: "多" });
    this.renderTimeSummary(wrap, range);
  }

  private renderTimeSummary(wrap: HTMLElement, range: { start: Date; end: Date }) {
    // 只统计与当前时段有交集的事件，并把时长裁剪到时段内
    const overlapping = this.events.filter((e) => eventOverlapsRange(e, range.start, range.end));
    const totalMin = overlapping.reduce((sum, e) => {
      const from = Math.max(e.start.getTime(), range.start.getTime());
      const to = Math.min(e.end.getTime(), range.end.getTime());
      return sum + Math.max(0, (to - from) / 60000);
    }, 0);
    const meetings = overlapping.filter((e) => /会|meeting|会议/i.test(e.title)).length;
    const summary = wrap.createDiv({ cls: "lifeos-tl-summary" });
    summary.createSpan({ text: `共 ${overlapping.length} 个日程` });
    summary.createSpan({ text: `合计 ${(totalMin / 60).toFixed(1)} 小时` });
    summary.createSpan({ text: `会议 ${meetings} 个` });
  }

  // ============ 项目组织标签（甘特图） ============
  private async renderProjectsTab(root: HTMLElement) {
    const wrap = root.createDiv({ cls: "lifeos-tl-body" });
    wrap.createEl("h3", { text: "项目与组织", cls: "lifeos-tl-heading" });
    wrap.createEl("div", { text: "读取项目与组织数据…", cls: "lifeos-placeholder" });

    const projects = await loadProjects(this.app);
    const orgs = await loadOrgs(this.app, projects);
    wrap.empty();
    wrap.createEl("h3", { text: "项目与组织", cls: "lifeos-tl-heading" });

    const visible = projects.filter((p) => p.status !== "archived");
    const scheduled = visible.filter((p) => p.timing === "scheduled" && (parseLooseDate(p.due) || parseLooseDate(p.created) || p.ganttTasks.length));
    const unscheduled = visible.filter((p) => !scheduled.includes(p));
    const today = Date.now();
    const dates: number[] = [today];
    for (const p of scheduled) {
      const c = parseLooseDate(p.created);
      const d = parseLooseDate(p.due);
      if (c) dates.push(c);
      if (d) dates.push(d);
      for (const t of p.ganttTasks) { dates.push(t.start); dates.push(t.end); }
    }

    if (!visible.length) {
      wrap.createEl("div", { cls: "lifeos-placeholder", text: "01-项目 中还没有带 frontmatter 的项目笔记" });
    } else if (scheduled.length) {
      let dStart = Math.min(...dates);
      let dEnd = Math.max(...dates);
      if (dEnd - dStart < 14 * 86400000) dEnd = dStart + 14 * 86400000;
      dStart -= 3 * 86400000;
      dEnd += 7 * 86400000;
      const span = Math.max(1, dEnd - dStart);
      const pct = (t: number) => ((t - dStart) / span) * 100;

      // 图例
      const legend = wrap.createDiv({ cls: "lifeos-gantt-legend" });
      for (const [status, label] of [["active", "进行中"], ["paused", "暂停"], ["completed", "已完成"]] as const) {
        const item = legend.createSpan({ cls: "lifeos-gantt-legend-item" });
        item.createSpan({ cls: `lifeos-gantt-dot ${STATUS_CLS[status]}` });
        item.createSpan({ text: label });
      }

      const gantt = wrap.createDiv({ cls: "lifeos-gantt" });

      // 月份刻度表头
      const header = gantt.createDiv({ cls: "lifeos-gantt-row lifeos-gantt-header" });
      header.createDiv({ cls: "lifeos-gantt-label", text: "项目" });
      const headTrack = header.createDiv({ cls: "lifeos-gantt-track" });
      const cursor = new Date(dStart);
      cursor.setDate(1);
      cursor.setHours(0, 0, 0, 0);
      while (cursor.getTime() < dEnd) {
        const label = headTrack.createDiv({
          cls: "lifeos-gantt-month",
          text: `${cursor.getMonth() + 1}月`,
        });
        label.style.left = `${Math.max(0, pct(cursor.getTime()))}%`;
        cursor.setMonth(cursor.getMonth() + 1);
      }

      for (const p of scheduled) {
        const block = gantt.createDiv({ cls: "lifeos-gantt-block" });
        const row = block.createDiv({ cls: "lifeos-gantt-row" });

        const label = row.createDiv({ cls: "lifeos-gantt-label" });
        label.createSpan({ cls: `lifeos-gantt-dot ${STATUS_CLS[p.status] ?? ""}` });
        label.createSpan({ cls: "lifeos-gantt-name", text: p.name });
        if (p.ganttTasks.length) {
          const toggle = label.createEl("button", { text: `任务 ${p.ganttTasks.length}`, cls: "lifeos-gantt-toggle" });
          toggle.addEventListener("click", (e) => {
            e.stopPropagation();
            const tasksEl = block.querySelector(".lifeos-gantt-tasks") as HTMLElement | null;
            if (tasksEl) {
              const hidden = tasksEl.hasClass("is-hidden");
              if (hidden) tasksEl.removeClass("is-hidden");
              else tasksEl.addClass("is-hidden");
            }
          });
        }
        label.addEventListener("click", () => this.app.workspace.openLinkText(p.path, "", false));

        const track = row.createDiv({ cls: "lifeos-gantt-track" });

        // 项目条：created → due；只有截止日期时画一天的里程碑
        const dueMs = parseLooseDate(p.due);
        const startMs = parseLooseDate(p.created) ?? (dueMs ? dueMs - 86400000 : p.mtime);
        let endMs = dueMs ?? Math.max(startMs, today);
        if (endMs < startMs) endMs = startMs + 86400000;
        const left = pct(Math.max(startMs, dStart));
        const right = pct(Math.min(endMs, dEnd));
        const bar = track.createDiv({ cls: `lifeos-gantt-bar ${STATUS_CLS[p.status] ?? ""}` });
        bar.style.left = `${left}%`;
        bar.style.width = `${Math.max(1, right - left)}%`;
        bar.setAttribute("title", `${p.name}${p.taskTotal ? ` · ${p.taskDone}/${p.taskTotal} 任务` : ""}`);
        if (p.taskTotal) {
          const fill = bar.createDiv({ cls: "lifeos-gantt-fill" });
          fill.style.width = `${Math.round((p.taskDone / p.taskTotal) * 100)}%`;
        }
        if (dueMs && dueMs < today && p.status === "active") {
          bar.addClass("is-overdue");
        }

        // 今天标记
        const todayLine = track.createDiv({ cls: "lifeos-gantt-today" });
        todayLine.style.left = `${Math.max(0, Math.min(100, pct(today)))}%`;

        // Mermaid gantt 解析出的子任务
        if (p.ganttTasks.length) {
          const tasksWrap = block.createDiv({ cls: "lifeos-gantt-tasks" });
          for (const t of p.ganttTasks) {
            const trow = tasksWrap.createDiv({ cls: "lifeos-gantt-row lifeos-gantt-taskrow" });
            trow.createDiv({
              cls: "lifeos-gantt-label lifeos-gantt-tasklabel",
              text: t.section ? `${t.section} / ${t.name}` : t.name,
            });
            const ttrack = trow.createDiv({ cls: "lifeos-gantt-track" });
            const tLeft = pct(Math.max(t.start, dStart));
            const tRight = pct(Math.min(t.end, dEnd));
            const tbar = ttrack.createDiv({ cls: "lifeos-gantt-taskbar" });
            tbar.style.left = `${tLeft}%`;
            tbar.style.width = `${Math.max(0.5, tRight - tLeft)}%`;
            tbar.setAttribute("title", `${t.name}`);
          }
        }
      }
    }

    // 时间待定 / 未设截止的项目
    if (unscheduled.length) {
      wrap.createEl("h4", { text: `时间待定 / 进行中（${unscheduled.length}）`, cls: "lifeos-tl-grouphead" });
      const ugrid = wrap.createDiv({ cls: "lifeos-tl-projgrid" });
      for (const p of unscheduled) {
        const card = ugrid.createDiv({ cls: `lifeos-tl-projcard ${STATUS_CLS[p.status] ?? ""}` });
        card.createDiv({ cls: "lifeos-tl-projname", text: p.name });
        const meta = card.createDiv({ cls: "lifeos-tl-projmeta" });
        meta.createSpan({ cls: "lifeos-timing-badge", text: p.timing === "estimated" ? "预估中" : "时间待定" });
        if (p.priority != null) meta.createSpan({ text: `P${p.priority}` });
        if (p.role) meta.createSpan({ text: p.role });
        const when = p.due
          ? `截止 ${p.due}`
          : p.created
            ? `自 ${p.created} 起 · 未设截止`
            : p.timingNote ?? "尚无时间信息";
        meta.createSpan({ cls: "lifeos-timing-note", text: when });
        if (p.taskTotal) {
          const pct = Math.round((p.taskDone / p.taskTotal) * 100);
          const barWrap = card.createDiv({ cls: "lifeos-tl-progress" });
          barWrap.createDiv({ cls: "lifeos-tl-progress-fill", attr: { style: `width:${pct}%` } });
          card.createSpan({ cls: "lifeos-tl-projtasks", text: `${p.taskDone}/${p.taskTotal} 任务` });
        }
        card.addEventListener("click", () => this.app.workspace.openLinkText(p.path, "", false));
      }
    }

    // 组织（按类型分组）
    const byType = new Map<string, typeof orgs>();
    for (const o of orgs) {
      const type = o.type || "未分类";
      if (!byType.has(type)) byType.set(type, []);
      byType.get(type)!.push(o);
    }
    for (const [type, list] of byType) {
      wrap.createEl("h4", { text: `${type}（${list.length}）`, cls: "lifeos-tl-grouphead" });
      const ogrid = wrap.createDiv({ cls: "lifeos-tl-projgrid" });
      for (const o of list) {
        const card = ogrid.createDiv({ cls: "lifeos-tl-projcard" });
        card.createDiv({ cls: "lifeos-tl-projname", text: o.name });
        const meta = card.createDiv({ cls: "lifeos-tl-projmeta" });
        if (o.role) meta.createSpan({ text: o.role });
        meta.createSpan({ text: `进行中 ${o.activeProjects}/${o.relatedProjects} 项目` });
        card.addEventListener("click", () => this.app.workspace.openLinkText(o.path, "", false));
        if (o.projects.length) {
          const names = card.createDiv({ cls: "lifeos-org-projects" });
          for (const pr of o.projects.slice(0, 3)) {
            names.createSpan({ cls: `lifeos-org-project ${STATUS_CLS[pr.status] ?? ""}`, text: pr.name });
          }
          if (o.projects.length > 3) names.createSpan({ cls: "lifeos-org-more", text: `+${o.projects.length - 3}` });
        }
      }
    }
    if (!projects.length && !orgs.length) {
      wrap.createEl("div", { cls: "lifeos-placeholder", text: "01-项目 与 02-组织 中还没有带 frontmatter 的笔记" });
    }
  }

  // ============ 画板标签 ============
  private async renderCanvasTab(root: HTMLElement) {
    const wrap = root.createDiv({ cls: "lifeos-tl-body" });
    wrap.createEl("h3", { text: "画板", cls: "lifeos-tl-heading" });
    wrap.createEl("div", { text: "读取画板…", cls: "lifeos-placeholder" });

    const canvases: CanvasPreview[] = await loadCanvases(this.app);
    wrap.empty();
    wrap.createEl("h3", { text: "画板", cls: "lifeos-tl-heading" });

    if (!canvases.length) {
      wrap.createEl("div", { cls: "lifeos-placeholder", text: "vault 里还没有 .canvas 画板文件" });
      return;
    }

    const grid = wrap.createDiv({ cls: "lifeos-canvas-grid" });
    const W = 264, H = 150, PAD = 8;

    for (const c of canvases) {
      const card = grid.createDiv({ cls: "lifeos-canvas-card" });
      const preview = card.createDiv({ cls: "lifeos-canvas-preview" });
      preview.style.width = `${W}px`;
      preview.style.height = `${H}px`;

      const bw = Math.max(1, c.bounds.maxX - c.bounds.minX);
      const bh = Math.max(1, c.bounds.maxY - c.bounds.minY);
      const scale = Math.min((W - PAD * 2) / bw, (H - PAD * 2) / bh);
      const offX = PAD + (W - PAD * 2 - bw * scale) / 2 - c.bounds.minX * scale;
      const offY = PAD + (H - PAD * 2 - bh * scale) / 2 - c.bounds.minY * scale;

      // 连线（SVG）
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("width", String(W));
      svg.setAttribute("height", String(H));
      svg.addClass("lifeos-canvas-edges");
      const center = (id: string) => {
        const n = c.nodes.find((x) => x.id === id);
        if (!n) return null;
        return { x: offX + (n.x + n.width / 2) * scale, y: offY + (n.y + n.height / 2) * scale };
      };
      for (const e of c.edges) {
        const a = center(e.from);
        const b = center(e.to);
        if (!a || !b) continue;
        const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
        line.setAttribute("x1", String(a.x));
        line.setAttribute("y1", String(a.y));
        line.setAttribute("x2", String(b.x));
        line.setAttribute("y2", String(b.y));
        line.setAttribute("stroke", "currentColor");
        line.setAttribute("stroke-width", "1");
        line.setAttribute("opacity", "0.35");
        svg.appendChild(line);
      }
      preview.appendChild(svg);

      // 节点色块
      for (const n of c.nodes) {
        const el = preview.createDiv({ cls: `lifeos-canvas-node color-${n.color ?? "0"}` });
        const w = Math.max(6, n.width * scale);
        const h = Math.max(4, n.height * scale);
        el.style.left = `${offX + n.x * scale}px`;
        el.style.top = `${offY + n.y * scale}px`;
        el.style.width = `${w}px`;
        el.style.height = `${h}px`;
        if (w >= 48 && h >= 16) el.setText(n.text);
        el.setAttribute("title", n.text);
      }

      card.createDiv({ cls: "lifeos-canvas-name", text: c.name });
      card.createDiv({
        cls: "lifeos-canvas-meta",
        text: `${c.nodes.length} 节点 · ${c.edges.length} 连线 · ${new Date(c.mtime).toISOString().slice(5, 10)} 更新`,
      });
      card.addEventListener("click", () => this.app.workspace.openLinkText(c.path, "", false));
    }
  }



  // ============ AI 页签 ============

  /** 支持从剪贴板直接粘贴图片到 AI 输入框 */
  private addPasteImageHandler(input: HTMLTextAreaElement | HTMLInputElement) {
    input.addEventListener("paste", (ev: Event) => {
      const e = ev as ClipboardEvent;
      const items = Array.from(e.clipboardData?.items ?? []);
      const images = items.filter((i) => i.type.startsWith("image/"));
      if (!images.length) return;
      e.preventDefault();
      for (const item of images) {
        const file = item.getAsFile();
        if (!file) continue;
        const reader = new FileReader();
        reader.onload = () => {
          const dataUrl = String(reader.result ?? "");
          this.aiAttachments.push({
            filename: `粘贴图片-${Date.now()}.${(file.type.split("/")[1] || "png").replace("jpeg", "jpg")}`,
            mime: file.type,
            dataUrl,
          });
          new Notice("已添加剪贴板图片");
        };
        reader.readAsDataURL(file);
      }
    });
  }

  /** AI 附件选择行：图片/视频/PDF/文本，读取为 base64 发送 */
  private renderAiAttachmentRow(parent: HTMLElement) {
    const row = parent.createDiv({ cls: "lifeos-ai-attachments" });
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.accept = "image/*,video/*,application/pdf,text/*,.md,.txt,.json,.csv";
    input.style.display = "none";
    input.addEventListener("change", async () => {
      const files = Array.from(input.files ?? []);
      input.value = "";
      for (const file of files) {
        try {
          const buf = await file.arrayBuffer();
          const bytes = new Uint8Array(buf);
          let binary = "";
          for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
          const b64 = btoa(binary);
          const isImg = file.type.startsWith("image/");
          this.aiAttachments.push({
            filename: file.name,
            mime: file.type || "application/octet-stream",
            dataUrl: isImg ? `data:${file.type};base64,${b64}` : undefined,
            base64: isImg ? undefined : b64,
          });
        } catch (e: any) {
          new Notice(`读取附件失败 ${file.name}: ${e.message}`);
        }
      }
      if (files.length) void this.render();
    });
    parent.appendChild(input);

    for (const att of this.aiAttachments) {
      const chip = row.createSpan({ cls: "lifeos-ai-attach-chip", text: `📎 ${att.filename}` });
      chip.addEventListener("click", async () => {
        this.aiAttachments = this.aiAttachments.filter((a) => a !== att);
        void this.render();
      });
    }
    const add = row.createEl("button", { text: "＋ 附件", cls: "lifeos-btn" });
    add.addEventListener("click", () => input.click());
  }

  private describeAiAction(action: import("./ai").AiAction): string {
    if (action.type === "append_note") return `追加笔记 ${action.path ?? "03-记录/想法.md"}：${action.content.slice(0, 60)}`;
    if (action.type === "create_note") return `新建笔记 ${action.path}：${action.content.slice(0, 60)}`;
    if (action.type === "create_event") {
      return `创建日程：${action.title} @ ${action.start}${action.allDay ? "（全天）" : ""}`;
    }
    return `新建待办：${action.title}${action.due ? `（截止 ${action.due}）` : ""}${action.notes ? ` — ${action.notes.slice(0, 40)}` : ""}`;
  }

  private async executeAiActions(): Promise<void> {
    if (this.aiBusy || !this.aiPending.length) return;
    if (this.plugin.isReadOnlyDevice()) {
      this.aiPending = [];
      new Notice("移动端为只读模式，AI 写入请在桌面端进行");
      void this.render();
      return;
    }
    this.aiBusy = true;
    let ok = 0;
    const failures: string[] = [];
    try {
      const listId = await this.resolveTaskListId();
      for (const action of this.aiPending) {
        try {
          if (action.type === "append_note") {
            const path = action.path || "03-记录/想法.md";
            await this.appendToNote(path, action.content);
          } else if (action.type === "create_note") {
            await this.createOrAppendNote(action.path, action.content);
          } else if (action.type === "create_task") {
            if (!listId) throw new Error("没有可用的任务列表");
            await this.plugin.queueTaskCreate(listId, {
              title: action.title,
              notes: action.notes,
              due: action.due,
              quadrant: action.quadrant,
            });
          } else if (action.type === "create_event") {
            await this.plugin.createCalendarEvent({
              title: action.title,
              start: action.start,
              end: action.end,
              allDay: action.allDay,
              description: action.description,
              location: action.location,
            });
          }
          ok++;
        } catch (e: any) {
          failures.push(`${action.type}: ${e.message}`);
        }
      }
    } finally {
      this.aiPending = [];
      this.aiBusy = false;
      this.aiMessages.push({
        role: "assistant",
        content: failures.length
          ? `完成 ${ok} 项，失败 ${failures.length} 项：${failures.join("；")}`
          : `已完成 ${ok} 项操作。`,
      });
      new Notice(failures.length ? `AI 操作部分失败（${ok} 成功）` : `AI 操作完成（${ok} 项）`);
      void this.render();
    }
  }

  private async resolveTaskListId(): Promise<string | null> {
    if (this.plugin.settings.taskListId) return this.plugin.settings.taskListId;
    try {
      const lists = await this.plugin.tasks.listTaskLists();
      return lists[0]?.id ?? null;
    } catch {
      return null;
    }
  }

  private async ensureNoteFolder(path: string): Promise<void> {
    const idx = path.lastIndexOf("/");
    if (idx <= 0) return;
    const folder = path.slice(0, idx);
    if (!this.app.vault.getAbstractFileByPath(folder)) {
      try { await this.app.vault.createFolder(folder); } catch { /* 已存在 */ }
    }
  }

  private async appendToNote(path: string, content: string): Promise<void> {
    await this.ensureNoteFolder(path);
    const stamp = new Date();
    const line = `\n- ${content}（${String(stamp.getHours()).padStart(2, "0")}:${String(stamp.getMinutes()).padStart(2, "0")}）`;
    if (await this.app.vault.adapter.exists(path)) {
      await this.app.vault.adapter.append(path, line);
    } else {
      await this.app.vault.create(path, `# 记录\n${line}`);
    }
  }

  private async createOrAppendNote(path: string, content: string): Promise<void> {
    await this.ensureNoteFolder(path);
    if (await this.app.vault.adapter.exists(path)) {
      await this.app.vault.adapter.append(path, `\n\n${content}`);
    } else {
      await this.app.vault.create(path, content);
    }
  }

}
