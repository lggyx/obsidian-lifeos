// 变更追踪：基于 Obsidian Vault Adapter 的文件扫描（桌面与移动端通用）
// 忽略规则：内置规则 + vault 根目录 .gitignore（git 语义子集）
//
// 移动端兼容：不再使用 Node 的 fs/path/crypto，改用 adapter API 与纯 JS SHA-1。

import type { DataAdapter } from "obsidian";

const MAX_FILE_SIZE = 10 * 1024 * 1024;

/** 与具体配置目录名无关的内置忽略项（配置目录由构造参数单独处理） */
const DEFAULT_IGNORES = [
  ".git/",
  ".trash/",
  "node_modules/",
  "07-收集箱/",
  // 顶层噪音文件：vault 根可能混入 Obsidian 应用自身的清单
  "package.json",
  "package-lock.json",
  // 审计日志：本地记录，不同步（避免每次同步写日志又触发下次同步）
  "AUDIT-LOG.jsonl",
  // 数据备份：本地保留，不进入 GitHub
  ".lifeos/backups/",
];

/** 纯 JS SHA-1（移动端无 Node crypto） */
function sha1Hex(bytes: Uint8Array): string {
  const bitLen = bytes.length * 8;
  const totalLen = (Math.floor((bytes.length + 8) / 64) + 1) * 64;
  const buf = new Uint8Array(totalLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(totalLen - 8, Math.floor(bitLen / 0x100000000));
  view.setUint32(totalLen - 4, bitLen >>> 0);

  let h0 = 0x67452301, h1 = 0xefcdab89, h2 = 0x98badcfe, h3 = 0x10325476, h4 = 0xc3d2e1f0;
  const w = new Uint32Array(80);

  for (let i = 0; i < totalLen; i += 64) {
    for (let j = 0; j < 16; j++) w[j] = view.getUint32(i + j * 4);
    for (let j = 16; j < 80; j++) {
      const v = w[j - 3] ^ w[j - 8] ^ w[j - 14] ^ w[j - 16];
      w[j] = (v << 1) | (v >>> 31);
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4;
    for (let j = 0; j < 80; j++) {
      let f: number, k: number;
      if (j < 20) { f = (b & c) | (~b & d); k = 0x5a827999; }
      else if (j < 40) { f = b ^ c ^ d; k = 0x6ed9eba1; }
      else if (j < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdc; }
      else { f = b ^ c ^ d; k = 0xca62c1d6; }
      const t = (((a << 5) | (a >>> 27)) + f + e + k + w[j]) >>> 0;
      e = d; d = c; c = ((b << 30) | (b >>> 2)) >>> 0; b = a; a = t;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
  }
  return [h0, h1, h2, h3, h4].map((x) => x.toString(16).padStart(8, "0")).join("");
}

export class ChangeTracker {
  private gitignoreRules: string[] = [];

  constructor(
    private adapter: DataAdapter,
    private extraIgnorePatterns: string[] = [],
    /** 配置目录名（默认 .obsidian，用户可在 Obsidian 中改名），整目录不参与同步 */
    private configDir = ".obsidian",
  ) {}

  /** 完整忽略规则：内置 + 配置目录 + 用户 .gitignore */
  private getIgnores(): string[] {
    const base = [...DEFAULT_IGNORES, ...this.extraIgnorePatterns];
    if (this.configDir) base.push(this.configDir.replace(/\/+$/, "") + "/");
    return base;
  }

  /** 加载 vault 根目录 .gitignore（简化解析：精确路径、目录前缀、*.ext 等） */
  async loadGitignore(): Promise<void> {
    try {
      if (!(await this.adapter.exists(".gitignore"))) {
        this.gitignoreRules = [];
        return;
      }
      const raw = await this.adapter.read(".gitignore");
      this.gitignoreRules = raw
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("#") && !l.startsWith("!"));
    } catch {
      this.gitignoreRules = [];
    }
  }

  /** 读取本地文件内容（用于上传） */
  async readLocal(rel: string): Promise<Buffer> {
    return Buffer.from(await this.adapter.readBinary(rel));
  }

  /** 扫描全部未忽略文件并读取内容（供同步引擎做三方合并） */
  async scanWithContents(): Promise<Map<string, Buffer>> {
    const result = new Map<string, Buffer>();
    const ignores = this.getIgnores();

    const walk = async (dir: string) => {
      let listed;
      try {
        listed = await this.adapter.list(dir);
      } catch {
        return;
      }
      for (const rawPath of listed.files) {
        const rel = rawPath.replace(/^\/+/, "");
        if (this.isIgnored(rel, ignores)) continue;
        try {
          const stat = await this.adapter.stat(rel);
          if (stat && stat.size > MAX_FILE_SIZE) continue;
          result.set(rel, Buffer.from(await this.adapter.readBinary(rel)));
        } catch {
          // 单个文件失败不阻断整次扫描
        }
      }
      for (const rawFolder of listed.folders) {
        const rel = rawFolder.replace(/^\/+/, "");
        if (this.isIgnored(rel + "/", ignores)) continue;
        await walk(rel);
      }
    };
    await walk("/");
    return result;
  }

  /** 删除本地文件：优先回收站，失败再永久删除 */
  async removeLocal(rel: string): Promise<void> {
    try {
      await this.adapter.trashLocal(rel);
    } catch {
      await this.adapter.remove(rel);
    }
  }

  /** 计算 git blob sha1（与远端 tree 里的 sha 对比用，纯 JS 实现） */
  gitBlobSha(buf: Buffer): string {
    const header = `blob ${buf.length}\0`;
    const headerBytes = new TextEncoder().encode(header);
    const all = new Uint8Array(headerBytes.length + buf.length);
    all.set(headerBytes, 0);
    all.set(buf, headerBytes.length);
    return sha1Hex(all);
  }

  /** 供同步引擎判断某路径是否属于同步范围（本地/远端/base 用同一规则） */
  isPathIgnored(rel: string): boolean {
    return this.isIgnored(rel, this.getIgnores());
  }

  private isIgnored(rel: string, patterns: string[]): boolean {
    // 硬编码：任意插件的 data.json 一律不同步（含 token/secret）
    const cfg = (this.configDir || ".obsidian").replace(/\/+$/, "");
    if (new RegExp(`^${cfg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/plugins/[^/]+/data\\.json$`).test(rel)) return true;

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
    for (const rule of this.gitignoreRules) {
      if (this.matchGitignore(rel, rule)) return true;
    }
    return false;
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
    // 精确路径：匹配文件本身；若该路径是目录也匹配其子项
    return rel === rule || rel.startsWith(rule + "/");
  }
}

/**
 * git 风格的 glob 匹配：* 匹配单段内任意字符（不跨 /）。
 * "06-附件/视频/*.mp4" 匹配 "06-附件/视频/a.mp4"，不匹配子目录。
 * "*.log"（无斜杠）匹配任意目录下的 .log 文件。
 */
function globMatch(rel: string, rule: string): boolean {
  const pattern = rule.split("/").map(escapeSeg).join("/");
  const re = new RegExp("^" + pattern + "$");
  if (rule.includes("/")) return re.test(rel);
  return rel.split("/").some((seg) => re.test(seg));
}

/** 转义路径段中的正则特殊字符，* 除外（* 转成 [^/]*） */
function escapeSeg(seg: string): string {
  return seg.replace(/[.+^${}()|[\]\\?]/g, "\\$&").replace(/\*/g, "[^/]*");
}
