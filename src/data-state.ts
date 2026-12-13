// 顶栏数据状态：周期性计算本地与远端差异，提供轻量胶囊 UI。
// 只做只读判断，不触发同步；具体动作交给调用方执行。

import { Modal, Notice } from "obsidian";
import type { SyncMode, SyncPlan } from "./sync-engine";
import type LifeOSPlugin from "./main";

export type DataStateLevel = "synced" | "local" | "remote" | "conflict" | "pending" | "error" | "checking";

export interface DataState {
  level: DataStateLevel;
  label: string;
  detail: string;
  upload: number;
  pull: number;
  conflicts: number;
  mutations: number;
  lastSyncedAt: string | null;
  remoteHead: string | null;
  /** 是否为只读设备（移动端）：只拉取、不推送 */
  readOnly: boolean;
  checkedAt: number;
}

/** 未配置或不可用时显示的保守状态 */
const UNKNOWN: DataState = {
  level: "error",
  label: "状态不可用",
  detail: "未配置 GitHub 或状态计算失败",
  upload: 0,
  pull: 0,
  conflicts: 0,
  mutations: 0,
  lastSyncedAt: null,
  remoteHead: null,
  readOnly: false,
  checkedAt: 0,
};

export class DataStateService {
  private state: DataState | null = null;
  private listeners = new Set<(s: DataState) => void>();
  private timer: number | null = null;
  private running = false;

  constructor(private plugin: LifeOSPlugin) {}

  start(): void {
    this.schedule(3000);
  }

  stop(): void {
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
  }

  get(): DataState {
    return this.state ?? { ...UNKNOWN, level: "checking", label: "检查中…", detail: "正在计算数据状态", checkedAt: Date.now() };
  }

  subscribe(fn: (s: DataState) => void): () => void {
    this.listeners.add(fn);
    if (this.state) fn(this.state);
    return () => this.listeners.delete(fn);
  }

  /** 手动刷新（例如同步完成后），取消待执行的定时器以便尽快重算 */
  refreshSoon(): void {
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.schedule(200);
  }

  private schedule(delay: number): void {
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => {
      this.timer = null;
      void this.check();
    }, delay);
  }

  private async check(): Promise<void> {
    if (this.running) { this.schedule(5000); return; }
    this.running = true;
    let next: DataState;
    try {
      next = await this.compute();
    } catch (e: any) {
      next = { ...UNKNOWN, detail: `状态计算失败：${e?.message ?? String(e)}`, checkedAt: Date.now() };
    }
    this.running = false;
    this.state = next;
    for (const fn of this.listeners) {
      try { fn(next); } catch { /* 单个监听失败不影响其他 */ }
    }
    this.schedule(60_000);
  }

  private async compute(): Promise<DataState> {
    const p = this.plugin;
    if (!p.settings.ghToken) return { ...UNKNOWN, checkedAt: Date.now(), detail: "未配置 GitHub token" };

    const mutations = p.getPendingMutationCount();
    const lastSyncedAt = p.settings.lastSyncedAt || null;
    let plan: SyncPlan;
    try {
      plan = await p.planner.plan(p.settings.lastSyncedCommit || null, "two-way" as SyncMode);
    } catch (e: any) {
      return { ...UNKNOWN, checkedAt: Date.now(), mutations, lastSyncedAt, detail: `无法读取远端：${e?.message ?? String(e)}` };
    }

    const readOnly = p.isReadOnlyDevice();
    // 只读设备永不推送：本地改动不计入待推送；冲突在拉取时以远端为准，计入待拉取
    const upload = readOnly ? 0 : plan.upload.length + plan.remoteRemove.length;
    const pull = plan.pull.length + plan.localRemove.length + (readOnly ? plan.conflicts.length : 0);
    const conflicts = readOnly ? 0 : plan.conflicts.length + p.pendingConflicts.length;

    let level: DataStateLevel = "synced";
    let label = "与远端一致";
    let detail = readOnly ? "只读模式：本地与 GitHub 一致" : "本地与 GitHub 同步正常";

    if (conflicts > 0) {
      level = "conflict";
      label = `${conflicts} 个冲突`;
      detail = "本地与远端同时修改，需要手动解决";
    } else if (mutations > 0) {
      level = "pending";
      label = `${mutations} 项待回写`;
      detail = readOnly
        ? `早前在手机上记录的 ${mutations} 项修改在只读模式下不会应用，请在桌面端重做`
        : "Google 改动已记入本地队列，等待桌面端回写";
    } else if (upload > 0 && pull > 0) {
      level = "conflict";
      label = `双向差异 ${upload + pull}`;
      detail = `${upload} 个本地改动待推送，${pull} 个远端改动待拉取`;
    } else if (upload > 0) {
      level = "local";
      label = `${upload} 项本地未同步`;
      detail = "本地有修改尚未推送到 GitHub";
    } else if (pull > 0) {
      level = "remote";
      label = readOnly ? `${pull} 项远端更新` : `${pull} 项远端未拉取`;
      detail = readOnly ? "GitHub 上有更新，拉取后同步到本机" : "GitHub 上有更新尚未同步到本地";
    }

    return {
      level,
      label,
      detail,
      readOnly,
      upload,
      pull,
      conflicts,
      mutations,
      lastSyncedAt,
      remoteHead: plan.remoteHead || null,
      checkedAt: Date.now(),
    };
  }
}

/** 点击顶栏状态胶囊后弹出的明细窗口 */
export class DataStateModal extends Modal {
  constructor(private plugin: LifeOSPlugin, private state: DataState) {
    super(plugin.app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: "数据状态" });
    const s = this.state;
    const rows: Array<[string, string]> = [
      ["当前状态", `${s.label} — ${s.detail}`],
      ["远端待拉取", `${s.pull} 项（远端改了、本地没有）`],
    ];
    if (!s.readOnly) {
      rows.push(
        ["本地待推送", `${s.upload} 项（本地改了、远端没有）`],
        ["合并冲突", `${s.conflicts} 项`],
      );
    }
    rows.push(
      ["Google 待回写", `${s.mutations} 项`],
      ["上次同步", s.lastSyncedAt ? new Date(s.lastSyncedAt).toLocaleString("zh-CN") : "尚未同步过"],
      ["远端版本", s.remoteHead ? s.remoteHead.slice(0, 7) : "未知"],
    );
    const table = contentEl.createDiv({ cls: "lifeos-datastate-table" });
    for (const [k, v] of rows) {
      const row = table.createDiv({ cls: "lifeos-datastate-row" });
      row.createEl("span", { cls: "lifeos-datastate-key", text: k });
      row.createEl("span", { text: v });
    }
    const actions = contentEl.createDiv({ cls: "lifeos-datastate-actions" });
    const sync = (mode: SyncMode, label: string) => {
      const btn = actions.createEl("button", { text: label, cls: "mod-cta" });
      btn.disabled = this.plugin.syncing;
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        try {
          await this.plugin.doSync(mode);
          this.close();
        } catch (e: any) {
          new Notice(`同步失败：${e?.message ?? String(e)}`);
          btn.disabled = false;
        }
      });
    };
    if (s.readOnly) {
      // 只读设备只提供拉取
      sync("pull-only", "拉取远端更新");
    } else {
      sync("two-way", "双向同步");
      sync("push-only", "只推送");
      sync("pull-only", "只拉取");
    }
    if (!s.readOnly && s.conflicts > 0 && this.plugin.pendingConflicts.length) {
      actions.createEl("button", { text: "解决冲突", cls: "mod-warning" })
        .addEventListener("click", () => { this.close(); this.plugin.openMergeModal(); });
    }
    contentEl.createEl("button", { text: "关闭" }).addEventListener("click", () => this.close());
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
