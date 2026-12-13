// ICS（iCalendar）解析与序列化，以及 vault 内的日历镜像存储
// 第一版范围：单次日程（含全天），用于本地优先读取与本地新增回写 Google

import type { DataAdapter } from "obsidian";
import { normalizePath } from "obsidian";
import type { CalendarEvent } from "./google";

export interface IcsEvent {
  uid: string;
  title: string;
  start: string;      // ISO，本地时间语义
  end: string;
  allDay: boolean;
  description?: string;
  location?: string;
  /** 本地新增、尚未回写 Google */
  local?: boolean;
}

export const ICS_PATH = ".lifeos/calendar.ics";

/** 解析 ICS 文本中的 VEVENT（忽略 VALARM/VTIMEZONE 等块） */
export function parseIcs(text: string): IcsEvent[] {
  const lines = text.replace(/\r\n/g, "\n").replace(/\n[ \t]/g, "").split("\n");
  const events: IcsEvent[] = [];
  let current: Partial<IcsEvent> | null = null;
  for (const line of lines) {
    if (line === "BEGIN:VEVENT") { current = {}; continue; }
    if (line === "END:VEVENT") {
      if (current?.uid && current.start) {
        events.push({
          uid: current.uid,
          title: current.title ?? "(无标题)",
          start: current.start,
          end: current.end ?? current.start,
          allDay: !!current.allDay,
          description: current.description,
          location: current.location,
          local: current.local,
        });
      }
      current = null;
      continue;
    }
    if (!current) continue;
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const keyPart = line.slice(0, colon).toUpperCase();
    const key = keyPart.split(";")[0];
    const value = unescapeIcs(line.slice(colon + 1));
    if (key === "UID") current.uid = value;
    else if (key === "SUMMARY") current.title = value;
    else if (key === "DESCRIPTION") current.description = value;
    else if (key === "LOCATION") current.location = value;
    else if (key === "DTSTART") {
      current.start = parseIcsDate(keyPart, value);
      current.allDay = keyPart.includes("VALUE=DATE") && !keyPart.includes("VALUE=DATE-TIME");
    } else if (key === "DTEND") current.end = parseIcsDate(keyPart, value);
    else if (key === "X-LIFEOS-LOCAL") current.local = value.toUpperCase() === "TRUE";
  }
  return events;
}

/** 写出 ICS 文本；时间按本地时间写，全天用 VALUE=DATE */
export function serializeIcs(events: IcsEvent[]): string {
  const out: string[] = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//LifeOS//Calendar//CN",
    "CALSCALE:GREGORIAN",
  ];
  for (const ev of events) {
    out.push("BEGIN:VEVENT");
    out.push(`UID:${ev.uid}`);
    if (ev.allDay) {
      out.push(`DTSTART;VALUE=DATE:${formatDateOnly(ev.start)}`);
      out.push(`DTEND;VALUE=DATE:${formatDateOnly(ev.end)}`);
    } else {
      out.push(`DTSTART:${formatDateTime(ev.start)}`);
      out.push(`DTEND:${formatDateTime(ev.end)}`);
    }
    out.push(`SUMMARY:${escapeIcs(ev.title)}`);
    if (ev.description) out.push(`DESCRIPTION:${escapeIcs(ev.description)}`);
    if (ev.location) out.push(`LOCATION:${escapeIcs(ev.location)}`);
    if (ev.local) out.push("X-LIFEOS-LOCAL:TRUE");
    out.push("END:VEVENT");
  }
  out.push("END:VCALENDAR", "");
  return out.flatMap(foldLine).join("\r\n");
}

/** 把 Google 事件转成 ICS 事件（UID 优先用 iCalUID） */
export function fromCalendarEvent(ev: CalendarEvent, local = false): IcsEvent {
  return {
    uid: (ev as any).uid ?? ev.id,
    title: ev.title,
    start: ev.start.toISOString(),
    end: ev.end.toISOString(),
    allDay: ev.allDay,
    description: (ev as any).description,
    location: ev.location,
    local,
  };
}

export function toCalendarEvent(ev: IcsEvent): CalendarEvent {
  return {
    id: ev.uid,
    title: ev.title,
    start: new Date(ev.start),
    end: new Date(ev.end),
    allDay: ev.allDay,
    location: ev.location,
    calendarId: "ics",
  } as CalendarEvent;
}

function parseIcsDate(keyPart: string, value: string): string {
  const isDate = keyPart.includes("VALUE=DATE") && !keyPart.includes("VALUE=DATE-TIME");
  if (isDate && /^\d{8}$/.test(value)) {
    const y = Number(value.slice(0, 4));
    const m = Number(value.slice(4, 6));
    const d = Number(value.slice(6, 8));
    return new Date(y, m - 1, d).toISOString();
  }
  const m = value.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/);
  if (!m) {
    const parsed = new Date(value);
    return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : new Date().toISOString();
  }
  if (m[7] === "Z") {
    return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]))).toISOString();
  }
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])).toISOString();
}

function formatDateOnly(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
}

function formatDateTime(iso: string): string {
  // 统一用 UTC（带 Z）写出，避免不同设备时区把同一日程读成不同时间
  const d = new Date(iso);
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}` +
    `T${String(d.getUTCHours()).padStart(2, "0")}${String(d.getUTCMinutes()).padStart(2, "0")}${String(d.getUTCSeconds()).padStart(2, "0")}Z`;
}

/** ICS 行折行（RFC 5545 建议每行不超过 75 字节） */
function foldLine(line: string): string[] {
  if (line.length <= 73) return [line];
  const out: string[] = [];
  let rest = line;
  out.push(rest.slice(0, 73));
  rest = rest.slice(73);
  while (rest.length > 72) {
    out.push(" " + rest.slice(0, 72));
    rest = rest.slice(72);
  }
  if (rest) out.push(" " + rest);
  return out;
}

function escapeIcs(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/,/g, "\\,").replace(/;/g, "\\;");
}

function unescapeIcs(s: string): string {
  return s.replace(/\\n/gi, "\n").replace(/\\,/g, ",").replace(/\\;/g, ";").replace(/\\\\/g, "\\");
}

/** vault 内的 ICS 日历镜像（随 GitHub 同步，桌面/移动端都读它） */
export class IcsStore {
  constructor(private adapter: DataAdapter, private path: string = ICS_PATH) {}

  async load(): Promise<IcsEvent[]> {
    try {
      const p = normalizePath(this.path);
      if (!(await this.adapter.exists(p))) return [];
      return parseIcs(await this.adapter.read(p));
    } catch {
      return [];
    }
  }

  async save(events: IcsEvent[]): Promise<void> {
    const p = normalizePath(this.path);
    const text = serializeIcs(events);
    // 内容没变就不写盘，避免 ICS 每轮刷新都触发 Git 变更提示
    try {
      if (await this.adapter.exists(p) && (await this.adapter.read(p)) === text) return;
    } catch { /* 读取失败则继续写入 */ }
    const dir = p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "";
    if (dir && !(await this.adapter.exists(dir))) {
      try { await this.adapter.mkdir(dir); } catch { /* 已存在 */ }
    }
    await this.adapter.write(p, text);
  }

  /** 按时间范围读取本地事件（读路径，毫秒级） */
  async getRange(start: Date, end: Date): Promise<CalendarEvent[]> {
    const events = await this.load();
    return events
      .map(toCalendarEvent)
      .filter((e) => e.start.getTime() < end.getTime() && e.end.getTime() > start.getTime())
      .sort((a, b) => a.start.getTime() - b.start.getTime());
  }

  async hasData(): Promise<boolean> {
    return (await this.load()).length > 0;
  }

  /** 合并 Google 事件：保留尚未回写的本地事件，替换同 UID 的远端事件 */
  async mergeRemote(remote: CalendarEvent[], replace = false): Promise<void> {
    const existing = await this.load();
    const locals = existing.filter((e) => e.local);
    const map = new Map<string, IcsEvent>();
    if (!replace) for (const e of existing) if (!e.local) map.set(e.uid, e);
    for (const ev of remote) {
      const ics = fromCalendarEvent(ev);
      map.set(ics.uid, ics);
    }
    for (const l of locals) map.set(l.uid, l);
    // 按 UID 稳定排序，避免 Google 返回顺序变化导致 ICS 文本抖动
    await this.save([...map.values()].sort((a, b) => a.uid.localeCompare(b.uid)));
  }

  /** 本地新增日程（尚未回写 Google） */
  async addLocal(event: { title: string; start: string; end?: string; allDay?: boolean; description?: string; location?: string }): Promise<IcsEvent> {
    const uid = `lifeos-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@local`;
    let end = event.end;
    if (!end) {
      const d = new Date(event.start);
      if (Number.isFinite(d.getTime())) {
        if (event.allDay) d.setDate(d.getDate() + 1);
        else d.setHours(d.getHours() + 1);
        end = d.toISOString();
      } else {
        end = event.start;
      }
    }
    const ics: IcsEvent = {
      uid,
      title: event.title,
      start: event.start,
      end,
      allDay: !!event.allDay,
      description: event.description,
      location: event.location,
      local: true,
    };
    const events = await this.load();
    events.push(ics);
    await this.save(events);
    return ics;
  }

  /** 标记本地事件已回写 Google */
  async markSynced(uid: string): Promise<void> {
    const events = await this.load();
    let changed = false;
    for (const e of events) {
      if (e.uid === uid && e.local) { delete e.local; changed = true; }
    }
    if (changed) await this.save(events);
  }

  async removeLocal(uid: string): Promise<void> {
    const events = (await this.load()).filter((e) => e.uid !== uid);
    await this.save(events);
  }
}

// ==== 任务（VTODO）持久化 ====

export interface IcsTodo {
  uid: string;
  title: string;
  notes?: string;
  due?: string;
  completed: boolean;
  listId: string;
  listTitle: string;
}

export const TASKS_ICS_PATH = ".lifeos/tasks.ics";

export function parseTodoIcs(text: string): IcsTodo[] {
  const lines = text.replace(/\r\n/g, "\n").replace(/\n[ \t]/g, "").split("\n");
  const out: IcsTodo[] = [];
  let cur: Partial<IcsTodo> | null = null;
  for (const line of lines) {
    if (line === "BEGIN:VTODO") { cur = {}; continue; }
    if (line === "END:VTODO") {
      if (cur?.uid && cur.title) {
        out.push({
          uid: cur.uid,
          title: cur.title,
          notes: cur.notes,
          due: cur.due,
          completed: !!cur.completed,
          listId: cur.listId ?? "",
          listTitle: cur.listTitle ?? "",
        });
      }
      cur = null;
      continue;
    }
    if (!cur) continue;
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const keyPart = line.slice(0, colon).toUpperCase();
    const key = keyPart.split(";")[0];
    const value = unescapeIcs(line.slice(colon + 1));
    if (key === "UID") cur.uid = value;
    else if (key === "SUMMARY") cur.title = value;
    else if (key === "DESCRIPTION") cur.notes = value;
    else if (key === "DUE") cur.due = parseIcsDate(keyPart, value);
    else if (key === "STATUS") cur.completed = value.toUpperCase() === "COMPLETED";
    else if (key === "X-LIFEOS-LIST") cur.listId = value;
    else if (key === "X-LIFEOS-LIST-TITLE") cur.listTitle = value;
  }
  return out;
}

export function serializeTodoIcs(todos: IcsTodo[]): string {
  const lines: string[] = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//LifeOS//Tasks//CN", "CALSCALE:GREGORIAN"];
  for (const t of todos) {
    lines.push("BEGIN:VTODO");
    lines.push(`UID:${t.uid}`);
    lines.push(`SUMMARY:${escapeIcs(t.title)}`);
    if (t.notes) lines.push(`DESCRIPTION:${escapeIcs(t.notes)}`);
    if (t.due) lines.push(`DUE:${formatDateTime(t.due)}`);
    lines.push(`STATUS:${t.completed ? "COMPLETED" : "NEEDS-ACTION"}`);
    if (t.listId) lines.push(`X-LIFEOS-LIST:${escapeIcs(t.listId)}`);
    if (t.listTitle) lines.push(`X-LIFEOS-LIST-TITLE:${escapeIcs(t.listTitle)}`);
    lines.push("END:VTODO");
  }
  lines.push("END:VCALENDAR", "");
  return lines.flatMap(foldLine).join("\r\n");
}

export class TodoIcsStore {
  constructor(private adapter: DataAdapter, private path: string = TASKS_ICS_PATH) {}

  async load(): Promise<IcsTodo[]> {
    try {
      const p = normalizePath(this.path);
      if (!(await this.adapter.exists(p))) return [];
      return parseTodoIcs(await this.adapter.read(p));
    } catch {
      return [];
    }
  }

  async save(todos: IcsTodo[]): Promise<void> {
    const p = normalizePath(this.path);
    const text = serializeTodoIcs(todos);
    // 内容没变就不写盘，避免任务文件每轮刷新都触发 Git 变更提示
    try {
      if (await this.adapter.exists(p) && (await this.adapter.read(p)) === text) return;
    } catch { /* 读取失败则继续写入 */ }
    const dir = p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "";
    if (dir && !(await this.adapter.exists(dir))) {
      try { await this.adapter.mkdir(dir); } catch { /* 已存在 */ }
    }
    await this.adapter.write(p, text);
  }
}
