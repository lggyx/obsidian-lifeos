// 自动化报告：按期聚合日程/项目/待办数据，生成周/月/年复盘笔记
// 生成路径遵循 vault 结构：03-记录/复盘/2026-W50.md / 2026-12.md / 2026.md

import { normalizePath } from "obsidian";
import type { App } from "obsidian";
import type LifeOSPlugin from "./main";
import type { CalendarEvent } from "./google";
import type { ProjectInfo } from "./vault-data";
import { loadProjects } from "./vault-data";

export type ReportKind = "week" | "month" | "year";

interface DateRange {
  start: Date;
  end: Date;
  label: string;      // 文件名：2026-W50 / 2026-12 / 2026
  title: string;      // 标题：第 50 周复盘 / 12 月复盘 / 2026 年度复盘
}

/** ISO 周号 */
function isoWeek(d: Date): number {
  const date = new Date(d.getTime());
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() + 3 - ((date.getDay() + 6) % 7));
  const week1 = new Date(date.getFullYear(), 0, 4);
  return 1 + Math.round(((date.getTime() - week1.getTime()) / 86400000 - 3 + ((week1.getDay() + 6) % 7)) / 7);
}

export function currentWeekRange(now = new Date()): DateRange {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - ((start.getDay() + 6) % 7)); // 回到周一
  const end = new Date(start);
  end.setDate(end.getDate() + 7);
  const week = isoWeek(start);
  return { start, end, label: `${start.getFullYear()}-W${String(week).padStart(2, "0")}`, title: `${start.getFullYear()} 第 ${week} 周复盘` };
}

export function currentMonthRange(now = new Date()): DateRange {
  const start = new Date(now.getFullYear(), now.getMonth(), 1);
  const end = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  return { start, end, label: `${start.getFullYear()}-${String(start.getMonth() + 1).padStart(2, "0")}`, title: `${start.getFullYear()} 年 ${start.getMonth() + 1} 月复盘` };
}

export function currentYearRange(now = new Date()): DateRange {
  const start = new Date(now.getFullYear(), 0, 1);
  const end = new Date(now.getFullYear() + 1, 0, 1);
  return { start, end, label: `${start.getFullYear()}`, title: `${start.getFullYear()} 年度复盘` };
}

export function rangeFor(kind: ReportKind, now = new Date()): DateRange {
  if (kind === "week") return currentWeekRange(now);
  if (kind === "month") return currentMonthRange(now);
  return currentYearRange(now);
}

/** 报告文件是否已存在（避免重复生成） */
export async function reportExists(app: App, kind: ReportKind, now = new Date()): Promise<boolean> {
  const { label } = rangeFor(kind, now);
  const path = normalizePath(`03-记录/复盘/${label}.md`);
  return !!(app.vault.getAbstractFileByPath(path) || (await app.vault.adapter.exists(path)));
}

/** 生成复盘报告（数据：日程统计 + 项目快照 + 待办） */
export async function generateReport(plugin: LifeOSPlugin, kind: ReportKind): Promise<string> {
  const app = plugin.app;
  const range = rangeFor(kind);
  const path = normalizePath(`03-记录/复盘/${range.label}.md`);
  if (await reportExists(app, kind)) {
    throw new Error(`${range.label} 的复盘已存在：${path}`);
  }

  // 聚合数据（失败不阻断报告，标注原因）
  let events: CalendarEvent[] = [];
  let eventNote = "";
  try {
    events = await plugin.calendar.rangeEvents(plugin.settings.calendarIds, range.start, range.end, 250);
  } catch (e: any) {
    eventNote = `（日程数据获取失败：${e.message}）`;
  }

  const projects = await loadProjects(app);

  // 日程统计
  const byDay = new Map<string, number>();       // 日期 -> 分钟
  let totalMinutes = 0;
  for (const ev of events) {
    const mins = Math.max(0, Math.round((ev.end.getTime() - ev.start.getTime()) / 60000));
    const key = `${ev.start.getMonth() + 1}月${ev.start.getDate()}日`;
    byDay.set(key, (byDay.get(key) ?? 0) + mins);
    totalMinutes += mins;
  }
  const meetings = events.filter((e) => /会|meeting|会议/i.test(e.title)).length;

  // 项目快照
  const active = projects.filter((p) => p.status === "active");
  const done = projects.filter((p) => p.status === "completed");
  const paused = projects.filter((p) => p.status === "paused");

  // 待办（授权时才统计）
  let openTasks = -1;
  try {
    const listId = plugin.settings.taskListId || (await plugin.tasks.listTaskLists())[0]?.id;
    if (listId) openTasks = (await plugin.tasks.openTasks(listId)).length;
  } catch { openTasks = -1; }

  const hours = (totalMinutes / 60).toFixed(1);
  const dayLines = [...byDay.entries()].map(([d, m]) => `| ${d} | ${(m / 60).toFixed(1)}h |`).join("\n");
  const projectLine = (p: ProjectInfo) => `| [[${p.path}\\|${p.name}]] | ${p.status} | ${p.due ?? "—"} | ${p.taskTotal ? `${p.taskDone}/${p.taskTotal}` : "—"} |`;
  const fmt = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

  const content = `---
period: ${range.label}
type: ${kind === "week" ? "周复盘" : kind === "month" ? "月复盘" : "年度复盘"}
generated: ${new Date().toISOString()}
device: ${plugin.settings.deviceName}
---

# ${range.title}

> 生成自 LifeOS 自动化 · ${fmt(range.start)} ~ ${fmt(range.end)}${eventNote}

## 时间分配

本期日程共 **${hours} 小时**（${events.length} 个事件），其中会议类 ${meetings} 个。

| 日期 | 时长 |
|------|------|
${dayLines || "| — | — |"}

## 项目快照

| 项目 | 状态 | 截止 | 任务 |
|------|------|------|------|
${active.map(projectLine).join("\n") || "| — | — | — | — |"}

暂停中 ${paused.length} 个，本期完成 ${done.length} 个。

## 待办

${openTasks >= 0 ? `期末未完成待办 **${openTasks}** 项。` : "（待办数据不可用）"}

## 本期重点回顾

-

## 下期重点

- [ ]
- [ ]
- [ ]
`;

  // 确保目录存在后写入
  const folder = normalizePath("03-记录/复盘");
  if (!app.vault.getFolderByPath(folder)) {
    try { await app.vault.createFolder(folder); } catch { /* 已存在 */ }
  }
  await app.vault.create(normalizePath(path), content);
  return path;
}
