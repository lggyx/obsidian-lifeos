// 本地缓存：日历事件按查询区间缓存、待办按任务列表缓存
// 存放在插件目录 cache.json（已被同步忽略），避免每次打开面板都请求 Google

import type { Plugin } from "obsidian";
import type { CalendarEvent, TaskItem } from "./google";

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
          await this.plugin.app.vault.adapter.write(this.path, json);
        } catch (e) {
          console.error("[lifeos] 缓存写入失败", e);
        }
      })
      .catch(() => {});
  }
}
