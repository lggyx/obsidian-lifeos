// 三方合并：基于上次同步基准 commit 的文件内容，比较本地与远端改动
// 纯文本文件走 diff3 行级合并；二进制或基准缺失时退化为整体冲突

import { diff3MergeRegions, IRegion } from "node-diff3";

export interface MergeRegionOk {
  stable: true;
  lines: string[];
}
export interface MergeRegionConflict {
  stable: false;
  base: string[];
  local: string[];
  remote: string[];
}
export type MergeRegion = MergeRegionOk | MergeRegionConflict;

export interface MergeOutcome {
  clean: boolean;           // 无任何冲突，可直接采用 merged
  merged: string;           // clean 时的完整合并结果
  regions: MergeRegion[];   // 供冲突界面渲染
}

/** 判断是否可以做行级三方合并（目前仅纯文本） */
export function isTextPath(path: string): boolean {
  return /\.(md|txt|canvas|base|json|csv|log|ya?ml|toml)$/i.test(path) || !path.includes(".");
}

/**
 * 对单个文件执行三方合并。
 * a=本地，o=共同基准，b=远端；任一为 null 视为该侧不存在（新增/删除）。
 */
export function mergeFile(
  local: string | null,
  base: string | null,
  remote: string | null,
): MergeOutcome {
  // 一侧不存在时无法做行合并，交给上层按新增/删除冲突处理
  if (local === null || base === null || remote === null) {
    return { clean: false, merged: "", regions: [], };
  }
  if (local === remote) {
    return { clean: true, merged: local, regions: [{ stable: true, lines: local.split("\n") }] };
  }
  if (local === base) {
    // 本地未动，远端是新版
    return { clean: true, merged: remote, regions: [{ stable: true, lines: remote.split("\n") }] };
  }
  if (remote === base) {
    // 远端未动，本地是新版
    return { clean: true, merged: local, regions: [{ stable: true, lines: local.split("\n") }] };
  }

  const aLines = local.split("\n");
  const oLines = base.split("\n");
  const bLines = remote.split("\n");
  const regions: IRegion<string>[] = diff3MergeRegions(aLines, oLines, bLines);

  let clean = true;
  const out: MergeRegion[] = [];
  const mergedLines: string[] = [];
  for (const r of regions) {
    if (r.stable) {
      out.push({ stable: true, lines: r.bufferContent });
      mergedLines.push(...r.bufferContent);
    } else {
      // 双方都改了同一段：只有当改成一样时才算自动合并
      if (r.aContent.join("\n") === r.bContent.join("\n")) {
        out.push({ stable: true, lines: r.aContent });
        mergedLines.push(...r.aContent);
      } else {
        clean = false;
        out.push({
          stable: false,
          base: r.oContent,
          local: r.aContent,
          remote: r.bContent,
        });
      }
    }
  }
  return { clean, merged: clean ? mergedLines.join("\n") : "", regions: out };
}

/** 用三方合并结果重构文件内容：冲突段以标记占位，供人工编辑 */
export function renderConflictMarkers(path: string, outcome: MergeOutcome): string {
  const parts: string[] = [];
  for (const r of outcome.regions) {
    if (r.stable) {
      parts.push(r.lines.join("\n"));
    } else {
      parts.push(
        `<<<<<<< 本地 (lifeos)\n${r.local.join("\n")}\n=======\n${r.remote.join("\n")}\n>>>>>>> 远端 (${path})`,
      );
    }
  }
  return parts.join("\n");
}
