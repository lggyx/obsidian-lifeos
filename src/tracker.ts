import * as crypto from "crypto";
import * as fs from "fs/promises";
import * as path from "path";

// 变更追踪：用「上次同步快照」对比当前文件，计算新增/修改/删除
// 快照存在插件目录下的 snapshot.json（被 .gitignore 排除）

/**
 * git 风格的 glob 匹配：* 匹配单段内任意字符（不跨 /）。
 * 例如 "06-附件/视频/*.mp4" 匹配 "06-附件/视频/a.mp4"，不匹配 "06-附件/视频/子/a.mp4"。
 * "*.log"（无斜杠）匹配任意目录下的 .log 文件（git 的无斜杠规则按文件名匹配）。
 */
function globMatch(rel: string, rule: string): boolean {
  const pattern = rule.split("/").map(escapeSeg).join("/");
  const re = new RegExp("^" + pattern + "$");
  if (rule.includes("/")) return re.test(rel);
  // 无斜杠：只匹配文件名部分
  return rel.split("/").some((seg) => re.test(seg));
}

/** 转义路径段中的正则特殊字符，* 除外（* 转成 [^/]*） */
function escapeSeg(seg: string): string {
  return seg.replace(/[.+^${}()|[\]\\?]/g, "\\$&").replace(/\*/g, "[^/]*");
}

interface Snapshot {
  // path -> sha1(content)
  files: Record<string, string>;
}

export interface Changes {
  modified: string[]; // 新增或修改
  deleted: string[];  // 已删除
}

const DEFAULT_IGNORES = [
  ".git/",
  ".obsidian/workspace.json",
  ".obsidian/workspace-mobile.json",
  ".obsidian/cache/",
  ".trash/",
  "node_modules/",
  "07-收集箱/",
  // 敏感文件：token / 密钥 / 同步快照 永不同步
  ".obsidian/plugins/lifeos/snapshot.json",
  // 日历/待办本地缓存：个人数据，只在本机使用
  ".obsidian/plugins/lifeos/cache.json",
  // 审计日志：本地记录，不同步（避免每次同步写日志又触发下次同步）
  "AUDIT-LOG.jsonl",
];

export class ChangeTracker {
  private snapshotPath: string;

  constructor(
    private vaultPath: string,
    pluginDir: string,
    private extraIgnorePatterns: string[] = [],
  ) {
    this.snapshotPath = path.join(pluginDir, "snapshot.json");
  }

  /** 计算当前 vault 相对上次快照的改动 */
  async diff(): Promise<Changes> {
    const current = await this.scan();
    const previous = await this.loadSnapshot();

    const modified: string[] = [];
    const deleted: string[] = [];

    for (const [p, hash] of Object.entries(current)) {
      if (previous.files[p] !== hash) modified.push(p);
    }
    for (const p of Object.keys(previous.files)) {
      if (!(p in current)) deleted.push(p);
    }
    return { modified, deleted };
  }

  /** 同步成功后调用，更新快照 */
  async markSynced() {
    const current = await this.scan();
    await fs.writeFile(this.snapshotPath, JSON.stringify({ files: current }), "utf-8");
  }

  /** 当前快照中的文件总数（用于状态展示） */
  async trackedCount(): Promise<number> {
    const s = await this.loadSnapshot();
    return Object.keys(s.files).length;
  }

  private async loadSnapshot(): Promise<Snapshot> {
    try {
      const raw = await fs.readFile(this.snapshotPath, "utf-8");
      return JSON.parse(raw);
    } catch {
      return { files: {} };
    }
  }

  private async scan(): Promise<Record<string, string>> {
    const result: Record<string, string> = {};
    const ignores = [...DEFAULT_IGNORES, ...this.extraIgnorePatterns];

    const walk = async (dir: string) => {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const e of entries) {
        const abs = path.join(dir, e.name);
        const rel = path.relative(this.vaultPath, abs).replace(/\\/g, "/");

        if (this.isIgnored(rel, ignores)) continue;

        if (e.isDirectory()) {
          await walk(abs);
        } else if (e.isFile()) {
          // 跳过大文件（>10MB 单独走云盘，不进 git）
          const stat = await fs.stat(abs);
          if (stat.size > 10 * 1024 * 1024) continue;
          const content = await fs.readFile(abs);
          result[rel] = crypto.createHash("sha1").update(content).digest("hex");
        }
      }
    };
    await walk(this.vaultPath);
    return result;
  }

  /** 删除本地文件时优先走回收站，失败才永久删除 */
  async removeLocal(rel: string): Promise<void> {
    const abs = path.join(this.vaultPath, rel);
    try {
      await fs.rename(abs, abs + ".lifeos-trash-" + Date.now());
    } catch {
      await fs.rm(abs, { force: true });
    }
  }

  private isIgnored(rel: string, patterns: string[]): boolean {
    // 硬编码：插件 data.json 一律不同步（含 token/secret）
    if (/^\.obsidian\/plugins\/[^/]+\/data\.json$/.test(rel)) return true;

    for (const p of patterns) {
      if (p.endsWith("/")) {
        if (rel.startsWith(p)) return true;
      } else if (p.endsWith("/*")) {
        // 目录通配：匹配该目录下的直接子项（与 git 的 dir/* 一致）
        const dir = p.slice(0, -2);
        if (rel.startsWith(dir + "/") && !rel.slice(dir.length + 1).includes("/")) return true;
      } else {
        // 精确路径或目录前缀（带 / 边界，避免 workspace.json 误伤 workspace-mobile.json）
        if (rel === p || rel.startsWith(p + "/")) return true;
      }
    }
    // 用户 .gitignore 的简化规则
    if (this.gitignoreRules.length) {
      for (const rule of this.gitignoreRules) {
        if (this.matchGitignore(rel, rule)) return true;
      }
    }
    return false;
  }

  private gitignoreRules: string[] = [];

  /** 启动时加载一次 .gitignore（简化解析：只支持精确路径、目录前缀、*.ext） */
  async loadGitignore() {
    try {
      const raw = await fs.readFile(path.join(this.vaultPath, ".gitignore"), "utf-8");
      this.gitignoreRules = raw
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("#") && !l.startsWith("!"));
    } catch {
      this.gitignoreRules = [];
    }
  }

  private matchGitignore(rel: string, rule: string): boolean {
    // 目录规则（以 / 结尾）：匹配该目录下所有内容
    if (rule.endsWith("/")) {
      return rel.startsWith(rule) || rel.includes("/" + rule);
    }
    // 通配符规则（含 *）：按 git 语义匹配路径段
    if (rule.includes("*")) {
      return globMatch(rel, rule);
    }
    // 精确路径：匹配文件本身；若该路径是目录（扫描目录时不会进来，但保险起见）也匹配其子项
    return rel === rule || rel.startsWith(rule + "/");
  }

  /** 读取本地文件内容（用于上传） */
  async readLocal(rel: string): Promise<Buffer> {
    return fs.readFile(path.join(this.vaultPath, rel));
  }

  /** 扫描全部未忽略文件并读取内容（供同步引擎做三方合并） */
  async scanWithContents(): Promise<Map<string, Buffer>> {
    const result = new Map<string, Buffer>();
    const ignores = [...DEFAULT_IGNORES, ...this.extraIgnorePatterns];

    const walk = async (dir: string) => {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const e of entries) {
        const abs = path.join(dir, e.name);
        const rel = path.relative(this.vaultPath, abs).replace(/\\/g, "/");

        if (this.isIgnored(rel, ignores)) continue;

        if (e.isDirectory()) {
          await walk(abs);
        } else if (e.isFile()) {
          const stat = await fs.stat(abs);
          if (stat.size > 10 * 1024 * 1024) continue;
          result.set(rel, await fs.readFile(abs));
        }
      }
    };
    await walk(this.vaultPath);
    return result;
  }

  /** 计算 git blob sha1（与远端 tree 里的 sha 对比用） */
  gitBlobSha(buf: Buffer): string {
    const header = `blob ${buf.length}\0`;
    return crypto.createHash("sha1").update(Buffer.concat([Buffer.from(header, "utf-8"), buf])).digest("hex");
  }
}
