// 待办四象限归类：taskId -> "1" | "2" | "3" | "4" | "inbox"
// 以 vault 内 .lifeos/task-quadrants.json 为准，随 GitHub 同步；桌面端写入，移动端只读。
// 不放在 data.json：配置目录不参与同步，手机上会全部显示未分类。

import { normalizePath } from "obsidian";
import type { DataAdapter } from "obsidian";

export const QUADRANTS_PATH = ".lifeos/task-quadrants.json";

export type QuadrantMap = Record<string, string>;

const VALID_ZONES = new Set(["1", "2", "3", "4", "inbox"]);

/** 只保留合法归类，忽略损坏或未知的值 */
export function sanitizeQuadrants(raw: unknown): QuadrantMap {
  const out: QuadrantMap = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [id, zone] of Object.entries(raw as Record<string, unknown>)) {
    if (id && typeof zone === "string" && VALID_ZONES.has(zone)) out[id] = zone;
  }
  return out;
}

/** 稳定序列化：按键排序、每项独占一行，便于行级合并，也保证内容不变时字节不变 */
export function serializeQuadrants(map: QuadrantMap): string {
  const clean = sanitizeQuadrants(map);
  const keys = Object.keys(clean).sort();
  if (!keys.length) return "{}\n";
  return "{\n" + keys.map((k) => `  ${JSON.stringify(k)}: ${JSON.stringify(clean[k])}`).join(",\n") + "\n}\n";
}

export class QuadrantStore {
  /** 最近一次读到或写入的文件内容，用来跳过无变化的写盘 */
  private lastContent: string | null = null;

  constructor(private adapter: DataAdapter, private path: string = QUADRANTS_PATH) {}

  async load(): Promise<QuadrantMap> {
    try {
      const p = normalizePath(this.path);
      if (!(await this.adapter.exists(p))) {
        this.lastContent = null;
        return {};
      }
      const raw = await this.adapter.read(p);
      this.lastContent = raw;
      return sanitizeQuadrants(JSON.parse(raw));
    } catch {
      return {};
    }
  }

  /**
   * 写入归类，内容与上次一致时不写盘。返回是否真的写入。
   * 没有任何归类且文件还不存在时不创建空文件。
   */
  async save(map: QuadrantMap): Promise<boolean> {
    const text = serializeQuadrants(map);
    if (this.lastContent === null && text === "{}\n") return false;
    if (this.lastContent === text) return false;

    const p = normalizePath(this.path);
    // 进程内还没读过该文件时先核对磁盘，避免覆盖另一台设备刚同步进来的内容
    if (this.lastContent === null) {
      try {
        if (await this.adapter.exists(p) && (await this.adapter.read(p)) === text) {
          this.lastContent = text;
          return false;
        }
      } catch { /* 读不到就继续写 */ }
    }
    const dir = p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "";
    if (dir && !(await this.adapter.exists(dir))) {
      try { await this.adapter.mkdir(dir); } catch { /* 已存在 */ }
    }
    await this.adapter.write(p, text);
    this.lastContent = text;
    return true;
  }
}
