// vault 数据聚合：解析项目/组织/会议笔记的 frontmatter 与任务清单
// 供时间面板和自动报告使用；全部只读，不修改 vault 文件

import { TFile, TFolder, normalizePath } from "obsidian";
import type { App } from "obsidian";

export interface GanttTask {
  name: string;
  section?: string;
  start: number;   // epoch ms
  end: number;
}

export interface ProjectInfo {
  path: string;
  name: string;
  status: string;          // active | paused | completed | archived
  priority: number | null;
  role: string;
  due: string | null;
  created: string;
  /** 任务清单：总任务数 */
  taskTotal: number;
  /** 已完成任务数 */
  taskDone: number;
  /** 从项目笔记内嵌 Mermaid gantt 解析出的任务时间轴 */
  ganttTasks: GanttTask[];
  /** 时间确定性：有明确排期 / 有起点无截止 / 时间待定 */
  timing: "scheduled" | "estimated" | "undated";
  timingNote?: string;
  mtime: number;
}

export interface OrgInfo {
  path: string;
  name: string;
  role: string;
  type: string;
  /** 关联项目数（项目 frontmatter 引用了该组织名的） */
  relatedProjects: number;
  /** 关联项目详情（名称与状态） */
  projects: Array<{ name: string; status: string }>;
  activeProjects: number;
  mtime: number;
}

export interface MeetingNote {
  path: string;
  name: string;
  date: string;
  project: string;
  attendees: string[];
  actionItems: { text: string; done: boolean }[];
}

export interface NoteBrief {
  path: string;
  name: string;
  mtime: number;
}

/** 简易 YAML frontmatter 解析（只支持 key: value 与单行列表） */
function parseFrontmatter(content: string): Record<string, string> {
  const fm: Record<string, string> = {};
  const m = content.match(/^---\n([\s\S]*?)\n---/);
  if (!m) return fm;
  for (const line of m[1].split("\n")) {
    const kv = line.match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/);
    if (kv) fm[kv[1]] = kv[2].trim().replace(/^['"]|['"]$/g, "");
  }
  return fm;
}

/** 解析任务清单（- [ ] / - [x]），返回总数与完成数 */
function parseTasks(content: string): { total: number; done: number } {
  let total = 0, done = 0;
  for (const line of content.split("\n")) {
    const t = line.match(/^\s*[-*]\s+\[( |x|X)\]\s/);
    if (t) {
      total++;
      if (t[1].toLowerCase() === "x") done++;
    }
  }
  return { total, done };
}

/** 解析 "YYYY-MM-DD" / ISO 日期为本地时间戳 */
export function parseLooseDate(s: string | null | undefined): number | null {
  if (!s) return null;
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

const DURATION_MS: Record<string, number> = {
  d: 24 * 60 * 60 * 1000,
  w: 7 * 24 * 60 * 60 * 1000,
  h: 60 * 60 * 1000,
  m: 60 * 1000,
};

/**
 * 从项目笔记里解析 Mermaid gantt 块，提取任务起止时间。
 * 支持 `任务 :id, YYYY-MM-DD, 7d` 与 `任务 :id, after other, 5d` 两种写法。
 */
export function parseGanttTasks(content: string): GanttTask[] {
  const block = content.match(/```mermaid\s*\n([\s\S]*?)```/);
  if (!block || !/^\s*gantt\b/m.test(block[1])) return [];
  const lines = block[1].split("\n").map((l) => l.trim()).filter(Boolean);
  const raw: Array<{ name: string; id?: string; start?: number; end?: number; section?: string }> = [];
  const byId = new Map<string, (typeof raw)[number]>();
  let section = "";

  for (const line of lines) {
    if (/^gantt\b/.test(line)) continue;
    if (/^(title|dateFormat|axisFormat|excludes?|todayMarker|weekday|tickInterval)\b/i.test(line)) continue;
    const sec = line.match(/^section\s+(.+)$/i);
    if (sec) { section = sec[1].trim(); continue; }
    const m = line.match(/^(.+?)\s*:\s*(.+)$/);
    if (!m) continue;

    const name = m[1].trim();
    const parts = m[2].split(",").map((s) => s.trim());
    let id: string | undefined;
    let start: number | undefined;
    let end: number | undefined;

    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      if (!p) continue;
      const date = parseLooseDate(p);
      if (date !== null) {
        if (start === undefined) start = date;
        else if (end === undefined) end = date;
        continue;
      }
      const after = p.match(/^after\s+([\w-]+)$/i);
      if (after) {
        const prev = byId.get(after[1]);
        if (prev?.end !== undefined) start = prev.end;
        continue;
      }
      const dur = p.match(/^(\d+(?:\.\d+)?)\s*(d|w|h|m)$/i);
      if (dur) {
        if (start !== undefined && end === undefined) {
          end = start + Number(dur[1]) * DURATION_MS[dur[2].toLowerCase()];
        }
        continue;
      }
      if (i === 0 && !id) id = p; // 冒号后第一个非日期字段是任务 id
    }

    if (start === undefined) continue;
    if (end === undefined) end = start + DURATION_MS.d;
    const task = { name, id, start, end, section };
    raw.push(task);
    if (id) byId.set(id, task);
  }

  return raw.map((t) => ({
    name: t.name,
    section: t.section,
    start: t.start!,
    end: t.end!,
  }));
}

async function readNote(app: App, path: string): Promise<string> {
  const file = app.vault.getFileByPath(normalizePath(path));
  if (!file) return "";
  return app.vault.read(file);
}

function listMarkdownFiles(app: App, folder: string): TFile[] {
  const files: TFile[] = [];
  const visit = (f: TFolder) => {
    for (const child of f.children) {
      if (child instanceof TFolder) visit(child);
      else if (child instanceof TFile && child.extension === "md" && child.name !== "_索引.md") {
        files.push(child);
      }
    }
  };
  const root = app.vault.getFolderByPath(normalizePath(folder));
  if (root) visit(root);
  return files;
}

/** 判断项目时间确定性：有明确截止/Gantt 任务 = 已排期；只有起点 = 预估；什么都没有 = 待定 */
function detectProjectTiming(fm: Record<string, string>, gantt: GanttTask[]): "scheduled" | "estimated" | "undated" {
  const raw = (fm.timing || fm.schedule || fm.certainty || fm.timeStatus || "").toLowerCase();
  if (["undated", "tbd", "unknown", "flexible", "未定", "待定", "不确定"].some((k) => raw.includes(k))) return "undated";
  if (["estimated", "tentative", "rough", "预估", "粗略"].some((k) => raw.includes(k))) return "estimated";
  if (gantt.length || fm.due) return "scheduled";
  if (fm.created) return "estimated";
  return "undated";
}

/** 读全部项目（01-项目 下带 frontmatter 的笔记） */
export async function loadProjects(app: App): Promise<ProjectInfo[]> {
  const files = listMarkdownFiles(app, "01-项目");
  const out: ProjectInfo[] = [];
  for (const file of files) {
    const content = await app.vault.read(file);
    const fm = parseFrontmatter(content);
    if (!("status" in fm) && !("priority" in fm) && !("role" in fm)) continue; // 不是项目笔记
    const tasks = parseTasks(content);
    const gantt = parseGanttTasks(content);
    out.push({
      path: file.path,
      name: file.basename,
      status: fm.status || "active",
      priority: fm.priority ? Number(fm.priority) || null : null,
      role: fm.role || "",
      due: fm.due || null,
      created: fm.created || "",
      taskTotal: tasks.total,
      taskDone: tasks.done,
      ganttTasks: gantt,
      timing: detectProjectTiming(fm, gantt),
      timingNote: fm.timingNote || fm.scheduleNote || undefined,
      mtime: file.stat.mtime,
    });
  }
  return out.sort((a, b) => (a.priority ?? 9) - (b.priority ?? 9));
}

/** 读全部组织（02-组织） */
export async function loadOrgs(app: App, projects: ProjectInfo[]): Promise<OrgInfo[]> {
  const files = listMarkdownFiles(app, "02-组织");
  const out: OrgInfo[] = [];
  for (const file of files) {
    const content = await app.vault.read(file);
    const fm = parseFrontmatter(content);
    const related = projects
      .filter((p) => p.path !== file.path && content.includes(`[[${p.name}]]`))
      .map((p) => ({ name: p.name, status: p.status }));
    out.push({
      path: file.path,
      name: file.basename,
      role: fm.role || "",
      type: fm.type || "",
      relatedProjects: related.length,
      projects: related,
      activeProjects: related.filter((p) => p.status === "active").length,
      mtime: file.stat.mtime,
    });
  }
  return out;
}

/** 读会议笔记（frontmatter type: 会议 的文件，全 vault 扫描 01-项目 与 03-记录） */
export async function loadMeetingNotes(app: App): Promise<MeetingNote[]> {
  const out: MeetingNote[] = [];
  const candidates = [...listMarkdownFiles(app, "01-项目"), ...listMarkdownFiles(app, "03-记录")];
  for (const file of candidates) {
    const content = await app.vault.read(file);
    const fm = parseFrontmatter(content);
    if (fm.type !== "会议") continue;
    const actions: { text: string; done: boolean }[] = [];
    for (const line of content.split("\n")) {
      const t = line.match(/^\s*[-*]\s+\[( |x|X)\]\s(.+@.+)$/);
      if (t) actions.push({ text: t[2].trim(), done: t[1].toLowerCase() === "x" });
    }
    out.push({
      path: file.path,
      name: file.basename,
      date: fm.date || "",
      project: fm.project || "",
      attendees: (fm.attendees || "").replace(/^\[|\]$/g, "").split(",").map((s) => s.trim()).filter(Boolean),
      actionItems: actions,
    });
  }
  return out.sort((a, b) => b.date.localeCompare(a.date));
}

/** 复盘报告（03-记录/复盘 下按命名规则识别周/月/年报） */
export async function loadReports(app: App): Promise<NoteBrief[]> {
  const root = app.vault.getFolderByPath(normalizePath("03-记录/复盘"));
  if (!root) return [];
  const out: NoteBrief[] = [];
  const visit = (f: TFolder) => {
    for (const c of f.children) {
      if (c instanceof TFolder) visit(c);
      else if (c instanceof TFile && c.extension === "md") {
        out.push({ path: c.path, name: c.basename, mtime: c.stat.mtime });
      }
    }
  };
  visit(root);
  return out.sort((a, b) => b.mtime - a.mtime);
}

/** 最近修改的笔记（知识库“最近工作”列表），排除索引与模板 */
export async function loadRecentNotes(app: App, limit = 10): Promise<NoteBrief[]> {
  const excluded = ["_索引", "模板"];
  const all = app.vault.getMarkdownFiles().filter(
    (f) => !f.path.startsWith("05-模板") && !excluded.includes(f.basename) && !f.path.includes("07-收集箱"),
  );
  return all
    .sort((a, b) => b.stat.mtime - a.stat.mtime)
    .slice(0, limit)
    .map((f) => ({ path: f.path, name: f.basename, mtime: f.stat.mtime }));
}

/** 画板节点（Canvas JSON 的 node） */
export interface CanvasNodeInfo {
  id: string;
  type: string;
  x: number;
  y: number;
  width: number;
  height: number;
  color?: string;
  text: string;
}

export interface CanvasPreview {
  path: string;
  name: string;
  mtime: number;
  nodes: CanvasNodeInfo[];
  edges: Array<{ from: string; to: string }>;
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
}

/** 读取 vault 内全部 .canvas 并解析成缩略预览数据 */
export async function loadCanvases(app: App): Promise<CanvasPreview[]> {
  const files = app.vault.getFiles().filter((f) => f.extension === "canvas");
  const out: CanvasPreview[] = [];
  for (const file of files) {
    try {
      const raw = await app.vault.read(file);
      const data = JSON.parse(raw);
      const nodes: CanvasNodeInfo[] = (data.nodes ?? [])
        .filter((n: any) => typeof n.x === "number" && typeof n.y === "number")
        .map((n: any) => {
          const label =
            (n.text ? String(n.text).split("\n")[0] : "") ||
            (n.file ? String(n.file).split("/").pop() ?? "" : "") ||
            (n.url ? String(n.url) : "") ||
            n.type;
          return {
            id: n.id,
            type: n.type,
            x: n.x,
            y: n.y,
            width: n.width ?? 200,
            height: n.height ?? 80,
            color: n.color,
            text: String(label).slice(0, 60),
          };
        });
      const edges = (data.edges ?? [])
        .map((e: any) => ({ from: e.fromNode, to: e.toNode }))
        .filter((e: any) => e.from && e.to);
      if (!nodes.length) continue;
      const bounds = {
        minX: Math.min(...nodes.map((n) => n.x)),
        minY: Math.min(...nodes.map((n) => n.y)),
        maxX: Math.max(...nodes.map((n) => n.x + n.width)),
        maxY: Math.max(...nodes.map((n) => n.y + n.height)),
      };
      out.push({ path: file.path, name: file.basename, mtime: file.stat.mtime, nodes, edges, bounds });
    } catch {
      // 损坏或非 JSON 的 canvas 跳过
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}
