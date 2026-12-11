// vault 数据聚合：解析项目/组织/会议笔记的 frontmatter 与任务清单
// 供时间面板和自动报告使用；全部只读，不修改 vault 文件

import { TFile, TFolder, normalizePath } from "obsidian";
import type { App } from "obsidian";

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
  mtime: number;
}

export interface OrgInfo {
  path: string;
  name: string;
  role: string;
  type: string;
  /** 关联项目数（项目 frontmatter 引用了该组织名的） */
  relatedProjects: number;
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

/** 读全部项目（01-项目 下带 frontmatter 的笔记） */
export async function loadProjects(app: App): Promise<ProjectInfo[]> {
  const files = listMarkdownFiles(app, "01-项目");
  const out: ProjectInfo[] = [];
  for (const file of files) {
    const content = await app.vault.read(file);
    const fm = parseFrontmatter(content);
    if (!("status" in fm) && !("priority" in fm) && !("role" in fm)) continue; // 不是项目笔记
    const tasks = parseTasks(content);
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
    const related = projects.filter(
      (p) => p.role && fm.name && p.path !== file.path && content.includes(`[[${p.name}]]`),
    ).length;
    out.push({
      path: file.path,
      name: file.basename,
      role: fm.role || "",
      type: fm.type || "",
      relatedProjects: related,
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
