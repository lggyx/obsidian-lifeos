// 变更详情：计算本地与远端的逐文件差异，并渲染 diff 视图
// 供仪表盘"变更详情"弹窗使用

import { Modal, App } from "obsidian";
import type LifeOSPlugin from "./main";
import { GitHubSync } from "./github";
import { ChangeTracker } from "./tracker";

export type ChangeKind = "local-new" | "local-modified" | "local-deleted" | "remote-new" | "remote-modified" | "remote-deleted";

export interface FileChange {
  path: string;
  kind: ChangeKind;
  /** 本地内容（null = 本地不存在） */
  localText: string | null;
  /** 远端内容（null = 远端不存在） */
  remoteText: string | null;
  /** 变更行统计（文本文件才有） */
  addedLines?: number;
  removedLines?: number;
  isBinary?: boolean;
}

const KIND_LABEL: Record<ChangeKind, string> = {
  "local-new": "本地新增",
  "local-modified": "本地修改",
  "local-deleted": "本地删除",
  "remote-new": "远端新增",
  "remote-modified": "远端修改",
  "remote-deleted": "远端删除",
};

const KIND_CLS: Record<ChangeKind, string> = {
  "local-new": "is-added",
  "local-modified": "is-modified",
  "local-deleted": "is-deleted",
  "remote-new": "is-pulled",
  "remote-modified": "is-modified",
  "remote-deleted": "is-deleted",
};

/** 计算本地与远端的逐文件变更（对比基准 = 上次同步 commit 的远端快照） */
export async function computeFileChanges(
  gh: GitHubSync,
  tracker: ChangeTracker,
  baseHead: string | null,
): Promise<FileChange[]> {
  const remote = await gh.getSnapshot();
  const baseFiles = baseHead
    ? (await gh.getBaseSnapshot(baseHead).catch(() => null))?.files ?? null
    : null;
  const localFiles = await tracker.scanWithContents();

  const changes: FileChange[] = [];
  const allPaths = new Set<string>([
    ...localFiles.keys(),
    ...remote.files.keys(),
    ...(baseFiles?.keys() ?? []),
  ]);
  // 与同步引擎一致：被忽略的路径（如远端残留的配置目录文件）不参与比较
  for (const path of allPaths) {
    if (tracker.isPathIgnored(path)) allPaths.delete(path);
  }

  for (const path of allPaths) {
    const local = localFiles.get(path) ?? null;
    const remoteRef = remote.files.get(path) ?? null;
    const baseSha = baseFiles?.get(path)?.sha ?? null;

    const localSha = local ? tracker.gitBlobSha(local) : null;
    const remoteSha = remoteRef?.sha ?? null;

    if (localSha === remoteSha) continue; // 双方一致

    let localText: string | null = null;
    let remoteText: string | null = null;
    let isBinary = false;

    if (local && looksBinary(local)) { isBinary = true; localText = null; }
    else if (local) localText = local.toString("utf-8");

    if (remoteRef) {
      try {
        const buf = await gh.getBlob(remoteRef.sha);
        if (looksBinary(buf)) { isBinary = true; remoteText = null; }
        else remoteText = buf.toString("utf-8");
      } catch { remoteText = null; }
    }

    // 判定变更方向
    let kind: ChangeKind;
    if (!remoteRef && local) {
      // 远端没有此文件：若基准也没有 → 本地新增；若基准有 → 远端删除
      kind = baseSha ? "remote-deleted" : "local-new";
    } else if (remoteRef && !local) {
      // 本地没有：基准有 → 本地删除；基准没有 → 远端新增
      kind = baseSha ? "local-deleted" : "remote-new";
    } else if (local && remoteRef) {
      if (!baseSha) {
        kind = "remote-new"; // 基准缺失时按远端新增处理（首次同步场景）
      } else if (baseSha === remoteSha) {
        kind = "local-modified"; // 远端没动，本地改了
      } else if (baseSha === localSha) {
        kind = "remote-modified"; // 本地没动，远端改了
      } else {
        kind = "remote-modified"; // 双方都改（将在同步时进入冲突流程）
      }
    } else {
      continue; // 双方都没有
    }

    let addedLines: number | undefined;
    let removedLines: number | undefined;
    if (!isBinary && localText !== null && remoteText !== null) {
      const stats = lineStats(localText, remoteText);
      addedLines = stats.added;
      removedLines = stats.removed;
    }

    changes.push({ path, kind, localText, remoteText, addedLines, removedLines, isBinary });
  }

  changes.sort((a, b) => a.path.localeCompare(b.path));
  return changes;
}

/** 行级统计：以远端为基准，本地相对远端的增删行数 */
function lineStats(local: string, remote: string): { added: number; removed: number } {
  const localLines = local.split("\n");
  const remoteLines = remote.split("\n");
  const localSet = new Map<string, number>();
  for (const l of localLines) localSet.set(l, (localSet.get(l) ?? 0) + 1);
  let removed = 0;
  for (const l of remoteLines) {
    const c = localSet.get(l) ?? 0;
    if (c > 0) localSet.set(l, c - 1);
    else removed++;
  }
  let added = 0;
  for (const c of localSet.values()) added += c;
  return { added, removed };
}

function looksBinary(buf: Buffer): boolean {
  for (const byte of buf.subarray(0, 8000)) {
    if (byte === 0) return true;
  }
  return false;
}

/** ===== 变更详情弹窗 ===== */
export class ChangesModal extends Modal {
  private changes: FileChange[];
  private expanded: Set<string> = new Set();

  constructor(app: App, changes: FileChange[]) {
    super(app);
    this.changes = changes;
  }

  onOpen() {
    this.modalEl.addClass("lifeos-changes-modal");
    this.setTitle(`变更详情（${this.changes.length} 个文件）`);
    this.renderList();
  }

  onClose() {
    this.contentEl.empty();
  }

  private renderList() {
    const { contentEl } = this;
    contentEl.empty();

    if (!this.changes.length) {
      contentEl.createEl("p", { text: "本地与远端一致，没有变更。", cls: "lifeos-placeholder" });
      return;
    }

    // 汇总
    const summary = contentEl.createDiv({ cls: "lifeos-changes-summary" });
    const byKind = new Map<ChangeKind, number>();
    for (const c of this.changes) byKind.set(c.kind, (byKind.get(c.kind) ?? 0) + 1);
    for (const [kind, count] of byKind) {
      summary.createEl("span", { cls: `lifeos-changes-kind ${KIND_CLS[kind]}`, text: `${KIND_LABEL[kind]} ${count}` });
    }

    // 文件列表
    const list = contentEl.createDiv({ cls: "lifeos-changes-list" });
    for (const change of this.changes) {
      const item = list.createDiv({ cls: "lifeos-changes-item" });
      const head = item.createDiv({ cls: "lifeos-changes-item-head" });
      const kindBadge = head.createSpan({ cls: `lifeos-changes-kind ${KIND_CLS[change.kind]}`, text: KIND_LABEL[change.kind] });
      const pathEl = head.createSpan({ cls: "lifeos-changes-path", text: change.path });
      pathEl.addEventListener("click", () => this.toggle(item, change));
      pathEl.style.cursor = "pointer";

      if (change.isBinary) {
        head.createSpan({ cls: "lifeos-changes-stats", text: "二进制" });
      } else if (change.addedLines !== undefined) {
        head.createSpan({
          cls: "lifeos-changes-stats",
          text: `+${change.addedLines} −${change.removedLines}`,
        });
      }

      if (this.expanded.has(change.path)) {
        item.appendChild(this.renderDiff(change));
      }
    }
  }

  private toggle(item: HTMLElement, change: FileChange) {
    if (this.expanded.has(change.path)) {
      this.expanded.delete(change.path);
      item.querySelector(".lifeos-diff")?.remove();
    } else {
      this.expanded.add(change.path);
      item.appendChild(this.renderDiff(change));
    }
  }

  /** 渲染单文件 diff：远端为左/基准，本地为右/新 */
  private renderDiff(change: FileChange): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "lifeos-diff";

    if (change.isBinary || change.localText === null || change.remoteText === null) {
      // 无法行级对比：显示两份内容或删除说明
      if (change.kind === "local-deleted") {
        wrap.createEl("div", { cls: "lifeos-diff-binary", text: "本地已删除此文件（同步后将删除远端文件）" });
      } else if (change.kind === "remote-deleted") {
        wrap.createEl("div", { cls: "lifeos-diff-binary", text: "远端已删除此文件（同步后本地文件将移除）" });
      } else if (change.isBinary) {
        wrap.createEl("div", { cls: "lifeos-diff-binary", text: "二进制文件，无法行级对比" });
      }
      // 显示可用的一侧
      const avail = change.localText ?? change.remoteText;
      if (avail !== null && !change.isBinary) {
        const pre = wrap.createEl("pre", { text: avail.slice(0, 4000) });
        pre.addClass("lifeos-diff-content");
      }
      return wrap;
    }

    // 行级 diff（简化 LCS：逐行对比，标记增删）
    const localLines = change.localText.split("\n");
    const remoteLines = change.remoteText.split("\n");
    const rows = simpleDiff(remoteLines, localLines);

    for (const row of rows) {
      const line = document.createElement("div");
      line.className = `lifeos-diff-line lifeos-diff-${row.type}`;
      if (row.type === "same") {
        line.textContent = `  ${row.text}`;
      } else if (row.type === "added") {
        line.textContent = `+ ${row.text}`;
      } else {
        line.textContent = `- ${row.text}`;
      }
      wrap.appendChild(line);
    }
    return wrap;
  }
}

interface DiffRow { type: "same" | "added" | "removed"; text: string }

/** 简化行 diff：基于 LCS 的对齐（文件较小时性能足够） */
function simpleDiff(remote: string[], local: string[]): DiffRow[] {
  // 经典 LCS 动态规划，行数过大时退化为整体替换
  if (remote.length * local.length > 250_000) {
    return [
      ...remote.map((text) => ({ type: "removed" as const, text })),
      ...local.map((text) => ({ type: "added" as const, text })),
    ];
  }
  const n = remote.length, m = local.length;
  // dp[i][j] = remote[i..] 与 local[j..] 的 LCS 长度
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = remote[i] === local[j]
        ? dp[i + 1][j + 1] + 1
        : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const rows: DiffRow[] = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (remote[i] === local[j]) {
      rows.push({ type: "same", text: remote[i] });
      i++; j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      rows.push({ type: "removed", text: remote[i] });
      i++;
    } else {
      rows.push({ type: "added", text: local[j] });
      j++;
    }
  }
  while (i < n) { rows.push({ type: "removed", text: remote[i] }); i++; }
  while (j < m) { rows.push({ type: "added", text: local[j] }); j++; }
  return rows;
}
