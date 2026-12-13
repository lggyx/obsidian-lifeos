// 本地缓存：日历事件按查询区间缓存、待办按任务列表缓存
// 存放在插件目录 cache.json（已被同步忽略），避免每次打开面板都请求 Google

import { Platform, normalizePath, requestUrl } from "obsidian";
import type { Plugin } from "obsidian";
import type { CalendarEvent, TaskItem } from "./google";

/** base64 → UTF-8 文本（不依赖 Buffer，移动端可用） */
function base64ToUtf8(b64: string): string {
  const clean = b64.replace(/\s/g, "");
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

interface SerializedEvent {
  id: string;
  title: string;
  start: string;      // ISO
  end: string;        // ISO
  allDay: boolean;
  location?: string;
  htmlLink?: string;
  calendarId?: string;
}

interface RangeEntry {
  events: SerializedEvent[];
  fetchedAt: number;
  partial?: boolean;
}

interface TaskEntry {
  items: TaskItem[];
  fetchedAt: number;
}

interface CacheFile {
  version: 1;
  ranges: Record<string, RangeEntry>;
  tasks: Record<string, TaskEntry>;
}

/** 移动端只读快照：桌面端写入 vault，随 GitHub 同步到手机 */
export interface MobileTaskList {
  listId: string;
  title: string;
  items: TaskItem[];
}

interface MobileSnapshot {
  version: 1;
  updatedAt: string;
  events: SerializedEvent[];
  taskLists: MobileTaskList[];
}

const MOBILE_SNAPSHOT_PATH = ".lifeos/google-cache.json";

/** 缓存有效期：5 分钟内的重复访问直接命中，不请求 Google */
export const CACHE_TTL_MS = 5 * 60 * 1000;
/** 区间缓存条目上限，超过后按最早获取时间淘汰 */
const MAX_RANGE_ENTRIES = 60;

function serializeEvent(ev: CalendarEvent): SerializedEvent {
  return {
    id: ev.id,
    title: ev.title,
    start: ev.start.toISOString(),
    end: ev.end.toISOString(),
    allDay: ev.allDay,
    location: ev.location,
    htmlLink: ev.htmlLink,
    calendarId: ev.calendarId,
  };
}

function deserializeEvent(ev: SerializedEvent): CalendarEvent {
  return {
    id: ev.id,
    title: ev.title,
    start: new Date(ev.start),
    end: new Date(ev.end),
    allDay: ev.allDay,
    location: ev.location,
    htmlLink: ev.htmlLink,
    calendarId: ev.calendarId,
  };
}

export class GoogleCache {
  private data: CacheFile = { version: 1, ranges: {}, tasks: {} };
  private snapshot: MobileSnapshot | null = null;
  private loaded = false;
  private path: string;
  private saveQueue: Promise<void> = Promise.resolve();

  constructor(private plugin: Plugin) {
    const dir = plugin.manifest.dir ?? `.obsidian/plugins/${plugin.manifest.id}`;
    this.path = `${dir}/cache.json`;
  }

  async init(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const raw = await this.plugin.app.vault.adapter.read(this.path);
      const parsed = JSON.parse(raw) as CacheFile;
      if (parsed?.version === 1) {
        this.data = {
          version: 1,
          ranges: parsed.ranges ?? {},
          tasks: parsed.tasks ?? {},
        };
      }
    } catch {
      // 首次运行没有缓存文件，忽略
    }
    // 加载快照不依赖 Platform 静态值（其初始化时机在不同端不一致）；
    // 桌面端读到自己写的快照也无害，移动端则靠它提供只读数据。
    await this.loadMobileSnapshot();
  }

  /** 重新读取 vault 里的移动端快照（同步拉取新文件后调用） */
  async reloadMobileSnapshot(): Promise<void> {
    await this.loadMobileSnapshot();
  }

  /**
   * 移动端确保快照可用：每次调用都重新读取文件。
   * 同步插件写入文件不一定触发 vault 事件，只在初始化时读一次会导致快照一直为空。
   */
  async ensureMobileSnapshot(): Promise<void> {
    await this.loadMobileSnapshot();
  }

  private async loadMobileSnapshot(): Promise<void> {
    try {
      const adapter = this.plugin.app.vault.adapter;
      const p = normalizePath(MOBILE_SNAPSHOT_PATH);
      if (!(await adapter.exists(p))) return;
      const raw = JSON.parse(await adapter.read(p)) as MobileSnapshot;
      if (raw?.version === 1) this.snapshot = raw;
    } catch {
      this.snapshot = null;
    }
  }

  /** 移动端是否有可用的快照数据 */
  hasMobileData(): boolean {
    return !!this.snapshot && (this.snapshot.events.length > 0 || this.snapshot.taskLists.length > 0);
  }

  /** 移动端快照统计（设置页检查缓存用） */
  getMobileSnapshotInfo(): { events: number; taskLists: number; tasks: number; updatedAt: string | null } {
    return {
      events: this.snapshot?.events.length ?? 0,
      taskLists: this.snapshot?.taskLists.length ?? 0,
      tasks: (this.snapshot?.taskLists ?? []).reduce((n, l) => n + l.items.length, 0),
      updatedAt: this.snapshot?.updatedAt ?? null,
    };
  }

  /**
   * 移动端兜底：本地没有缓存文件时，直接从 GitHub 仓库拉取快照写入 vault。
   * 这样即使外部同步工具没有把点开头的 .lifeos 目录拉下来，插件也能自给自足。
   */
  async fetchSnapshotFromGithub(): Promise<boolean> {
    const p = this.plugin as any;
    const token = p.settings?.ghToken;
    const owner = p.settings?.ghOwner;
    const repo = p.settings?.ghRepo;
    const branch = p.settings?.ghBranch || "main";
    if (!token || !owner || !repo) return false;
    try {
      const path = encodeURIComponent(MOBILE_SNAPSHOT_PATH);
      const res = await requestUrl({
        url: `https://api.github.com/repos/${owner}/${repo}/contents/${path}?ref=${encodeURIComponent(branch)}`,
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        throw: false,
      });
      if (res.status < 200 || res.status >= 300) return false;
      const data = typeof res.json === "function" ? res.json() : JSON.parse(res.text);
      const text = base64ToUtf8(data.content ?? "");
      const parsed = JSON.parse(text) as MobileSnapshot;
      if (parsed?.version !== 1) return false;
      // 写入 vault（移动端 adapter 可直接写）
      const adapter = this.plugin.app.vault.adapter;
      const dest = normalizePath(MOBILE_SNAPSHOT_PATH);
      const dir = dest.includes("/") ? dest.slice(0, dest.lastIndexOf("/")) : "";
      if (dir && !(await adapter.exists(dir))) {
        try { await adapter.mkdir(dir); } catch { /* 已存在 */ }
      }
      if (!(await adapter.exists(dest)) || (await adapter.read(dest)) !== text) {
        await adapter.write(dest, text);
      }
      this.snapshot = parsed;
      return true;
    } catch (e) {
      console.error("[lifeos] 从 GitHub 拉取快照失败", e);
      return false;
    }
  }

  /** 缓存文件磁盘诊断：判断是文件没同步到手机，还是读取有问题 */
  async diagnoseMobileSnapshot(): Promise<{
    fileExists: boolean;
    fileBytes: number;
    parsedEvents: number;
    memoryEvents: number;
  }> {
    const adapter = this.plugin.app.vault.adapter;
    const p = normalizePath(MOBILE_SNAPSHOT_PATH);
    let fileExists = false, fileBytes = 0, parsedEvents = 0;
    try {
      fileExists = await adapter.exists(p);
      if (fileExists) {
        const raw = await adapter.read(p);
        fileBytes = raw.length;
        try { parsedEvents = (JSON.parse(raw) as MobileSnapshot).events?.length ?? 0; } catch { /* 解析失败 */ }
      }
    } catch { /* 读取失败 */ }
    return {
      fileExists,
      fileBytes,
      parsedEvents,
      memoryEvents: this.snapshot?.events.length ?? 0,
    };
  }

  /** 从快照按时间段筛选事件 */
  getSnapshotEvents(start: Date, end: Date): CalendarEvent[] {
    if (!this.snapshot) return [];
    return this.snapshot.events
      .map(deserializeEvent)
      .filter((e) => e.start.getTime() < end.getTime() && e.end.getTime() > start.getTime())
      .sort((a, b) => a.start.getTime() - b.start.getTime());
  }

  getSnapshotTaskLists(): Array<{ listId: string; title: string }> {
    return (this.snapshot?.taskLists ?? []).map((l) => ({ listId: l.listId, title: l.title }));
  }

  getSnapshotTasks(listId?: string): TaskItem[] {
    if (!this.snapshot) return [];
    const list = listId
      ? this.snapshot.taskLists.find((l) => l.listId === listId)
      : this.snapshot.taskLists[0];
    return list?.items ?? [];
  }

  /** 桌面端：把未来一年日历与待办写入 vault 快照（移动端只读） */
  async writeMobileSnapshot(events: CalendarEvent[], taskLists: MobileTaskList[]): Promise<void> {
    if (!Platform.isDesktopApp) return;
    const serializedEvents = events.map(serializeEvent);
    const adapter = this.plugin.app.vault.adapter;
    const p = normalizePath(MOBILE_SNAPSHOT_PATH);
    // updatedAt 只在内容变化时更新，否则每次刷新都会重写快照、触发 Git 变更提示
    let updatedAt = new Date().toISOString();
    try {
      if (await adapter.exists(p)) {
        const old = JSON.parse(await adapter.read(p)) as MobileSnapshot;
        if (old?.version === 1 &&
            JSON.stringify(old.events) === JSON.stringify(serializedEvents) &&
            JSON.stringify(old.taskLists) === JSON.stringify(taskLists)) {
          if (this.snapshot?.updatedAt === old.updatedAt && old.updatedAt) {
            return; // 内容未变，连内存快照都不用重建
          }
          updatedAt = old.updatedAt; // 保留原更新时间，避免内容未变但时间戳变了
        }
      }
    } catch { /* 目录/文件不存在或读取失败，继续写入 */ }
    const snap: MobileSnapshot = {
      version: 1,
      updatedAt,
      events: serializedEvents,
      taskLists,
    };
    const json = JSON.stringify(snap);
    try {
      if (!(await adapter.exists(p))) await adapter.mkdir(".lifeos");
    } catch { /* 目录已存在或读取失败，继续写入 */ }
    await adapter.write(p, json);
    this.snapshot = snap;
  }

  /** 区间缓存 key：时间段 + 日历集合 + 上限（上限不同结果可能被截断） */
  private rangeKey(calendarIds: string[], start: Date, end: Date, maxResults: number): string {
    return `${start.getTime()}_${end.getTime()}_${maxResults}_${[...calendarIds].sort().join(",")}`;
  }

  /** 取区间事件；未过期返回，过期/不存在返回 null */
  getRange(
    calendarIds: string[],
    start: Date,
    end: Date,
    maxResults: number,
    ttl = CACHE_TTL_MS,
  ): CalendarEvent[] | null {
    const entry = this.data.ranges[this.rangeKey(calendarIds, start, end, maxResults)];
    if (!entry) return null;
    if (Date.now() - entry.fetchedAt > ttl) return null;
    // 截断过的结果不用于更长上限的查询（key 已含上限，这里只防御空缓存）
    if (entry.partial && entry.events.length >= maxResults) return null;
    return entry.events.map(deserializeEvent);
  }

  setRange(
    calendarIds: string[],
    start: Date,
    end: Date,
    maxResults: number,
    events: CalendarEvent[],
    partial = false,
  ): void {
    const key = this.rangeKey(calendarIds, start, end, maxResults);
    this.data.ranges[key] = {
      events: events.map(serializeEvent),
      fetchedAt: Date.now(),
      partial,
    };
    this.pruneRanges();
    this.queueSave();
  }

  getTasks(listId: string, ttl = CACHE_TTL_MS): TaskItem[] | null {
    const entry = this.data.tasks[listId];
    if (!entry) return null;
    if (Date.now() - entry.fetchedAt > ttl) return null;
    return entry.items;
  }

  setTasks(listId: string, items: TaskItem[]): void {
    this.data.tasks[listId] = { items, fetchedAt: Date.now() };
    this.queueSave();
  }

  invalidateTasks(listId: string): void {
    delete this.data.tasks[listId];
    this.queueSave();
  }

  /** 清除全部区间事件缓存（新增/删除日程后调用） */
  invalidateAllRanges(): void {
    this.data.ranges = {};
    this.queueSave();
  }

  /** 清除全部缓存（设置变更或手动要求时） */
  clear(): void {
    this.data = { version: 1, ranges: {}, tasks: {} };
    this.queueSave();
  }

  private pruneRanges(): void {
    const entries = Object.entries(this.data.ranges);
    if (entries.length <= MAX_RANGE_ENTRIES) return;
    entries
      .sort((a, b) => a[1].fetchedAt - b[1].fetchedAt)
      .slice(0, entries.length - MAX_RANGE_ENTRIES)
      .forEach(([key]) => delete this.data.ranges[key]);
  }

  /** 串行写盘，避免并发写坏文件 */
  private queueSave(): void {
    this.saveQueue = this.saveQueue
      .then(async () => {
        try {
          const json = JSON.stringify(this.data);
          const adapter = this.plugin.app.vault.adapter;
          if (await adapter.exists(this.path) && (await adapter.read(this.path)) === json) return;
          await adapter.write(this.path, json);
        } catch (e) {
          console.error("[lifeos] 缓存写入失败", e);
        }
      })
      .catch(() => {});
  }
}
