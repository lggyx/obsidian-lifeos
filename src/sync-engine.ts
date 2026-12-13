// 同步引擎：计算三方合并计划（拉取 / 上传 / 冲突），供主流程和合并窗口使用
// 冲突不由本文件裁决，全部返回给 UI 供用户选择

import { mergeFile, MergeOutcome, isTextPath } from "./merge";
import { GitHubSync, RemoteSnapshot, RemoteMovedError } from "./github";
import { ChangeTracker } from "./tracker";

export type ConflictKind =
  | "content"      // 同一文件双方都改了（行合并失败）
  | "add-add"      // 本地与远端同名新增但内容不同
  | "delete-modify" // 一方删除、一方修改
  | "binary";      // 二进制文件无法行合并，只能整体二选一

export interface ConflictItem {
  path: string;
  kind: ConflictKind;
  localContent: string | null;   // null 表示本地已删除
  baseContent: string | null;
  remoteContent: string | null;  // null 表示远端已删除
  outcome?: MergeOutcome;        // content 冲突时提供
}

export type SyncMode = "two-way" | "push-only" | "pull-only";

export interface SyncPlan {
  /** 本地改了、远端没改 → 上传本地 */
  upload: Array<{ path: string; content: Buffer }>;
  /** 远端改了、本地没改 → 拉取到本地 */
  pull: Array<{ path: string; remoteSha: string }>;
  /** 远端删除了、本地没改 → 从本地移除（不影响远端） */
  localRemove: string[];
  /** 本地删除了、远端没动 → 通知远端删除（不影响本地） */
  remoteRemove: string[];
  /** 需要人工处理的冲突 */
  conflicts: ConflictItem[];
  /** 远端 HEAD commit 时间（用于远端比本地新的保护判断） */
  remoteCommittedAt: string | null;
  /** 本轮推送要基于的远端 HEAD */
  remoteHead: string;
  /** 是否是首次建立基准（本地全新覆盖远端的保护标记） */
  firstSync: boolean;
}

export interface SyncDecision {
  path: string;
  /** 最终采用的内容；null 表示删除该文件 */
  resolved: string | null;
}

export class SyncPlanner {
  constructor(
    private gh: GitHubSync,
    private tracker: ChangeTracker,
  ) {}

  /** 计算同步计划。baseHead = 上次成功同步的远端 commit（null 表示从未同步） */
  async plan(baseHead: string | null, mode: SyncMode = "two-way"): Promise<SyncPlan> {
    const remoteRef = await this.gh.getRef();
    const remote = await this.gh.getSnapshot(remoteRef.commitSha, remoteRef.treeSha);
    const baseFiles = baseHead
      ? (await this.gh.getBaseSnapshot(baseHead).catch(() => null))?.files ?? null
      : null;

    // 本地扫描（复用 tracker 的忽略规则与哈希）
    const localFiles = await this.tracker.scanWithContents();
    const hasBase = baseFiles !== null;

    // 远端与 base 里也可能残留被忽略路径（如旧版本推送过的 .obsidian/ 插件文件）。
    // 用同一套忽略规则过滤，避免"远端有、本地忽略"被误判成待拉取或冲突。
    for (const path of [...remote.files.keys()]) {
      if (this.tracker.isPathIgnored(path)) remote.files.delete(path);
    }
    if (baseFiles) {
      for (const path of [...baseFiles.keys()]) {
        if (this.tracker.isPathIgnored(path)) baseFiles.delete(path);
      }
    }

    const upload: SyncPlan["upload"] = [];
    const pull: SyncPlan["pull"] = [];
    const localRemove: string[] = [];
    const remoteRemove: string[] = [];
    const conflicts: ConflictItem[] = [];

    const allPaths = new Set<string>([
      ...localFiles.keys(),
      ...remote.files.keys(),
      ...(baseFiles ? baseFiles.keys() : []),
    ]);

    for (const path of allPaths) {
      const local = localFiles.get(path) ?? null;          // Buffer | null
      const base = baseFiles?.get(path) ?? null;           // {sha} | null
      const remoteRef = remote.files.get(path) ?? null;    // {sha,size} | null

      const localDeleted = local === null;
      const remoteDeleted = remoteRef === null;
      const baseExisted = base !== null;

      // 相同内容：blob sha 一致即可判定（本地 sha 与远端 sha 都是 git blob sha）
      const localSha = local ? this.tracker.gitBlobSha(await local) : null;
      const remoteSha = remoteRef?.sha ?? null;
      const baseSha = base?.sha ?? null;

      if (localSha === remoteSha || (localDeleted && remoteDeleted)) {
        continue; // 双方一致，无需处理
      }

      // ---- 远端删除了 ----
      if (remoteDeleted) {
        if (localDeleted) continue;
        if (!baseExisted) {
          // 远端从未有过、本地新增：上传
          upload.push({ path, content: local! });
        } else if (baseSha !== localSha) {
          // 本地改了、远端删了：冲突
          conflicts.push({
            path,
            kind: "delete-modify",
            localContent: local!.toString("utf-8"),
            baseContent: null,
            remoteContent: null,
          });
        } else {
          // 本地没改、远端删了：本地移除（不推远端，远端本来就没有了）
          localRemove.push(path);
        }
        continue;
      }

      // ---- 远端存在 ----
      if (localDeleted) {
        if (!baseExisted) {
          // 远端有、本地没有、基准也没有：远端独有文件 → 拉取到本地。
          // （新设备首次同步、或远端新增文件都属于这种情况）
          pull.push({ path, remoteSha: remoteRef!.sha });
          continue;
        }
        if (baseSha !== remoteSha) {
          // 本地删了、远端改了：冲突
          conflicts.push({
            path,
            kind: "delete-modify",
            localContent: null,
            baseContent: null,
            remoteContent: await this.fetchText(remoteRef!.sha),
          });
        } else {
          // 本地删了、远端没动：通知远端删除（本地已经没有了）
          remoteRemove.push(path);
        }
        continue;
      }

      // 双方都存在且内容不同
      if (!baseExisted) {
        // add-add：双方都新增
        if (this.looksBinary(local!) || this.looksBinaryText(await this.fetchText(remoteRef!.sha))) {
          conflicts.push({
            path,
            kind: "binary",
            localContent: local!.toString("utf-8"),
            baseContent: null,
            remoteContent: await this.fetchText(remoteRef!.sha),
          });
        } else {
          const localText = local!.toString("utf-8");
          const remoteText = await this.fetchText(remoteRef!.sha);
          const outcome = mergeFile(localText, null, remoteText);
          conflicts.push({
            path,
            kind: "add-add",
            localContent: localText,
            baseContent: null,
            remoteContent: remoteText,
            outcome,
          });
        }
        continue;
      }

      if (baseSha === localSha) {
        // 本地没改，远端改了：拉取
        pull.push({ path, remoteSha: remoteRef!.sha });
        continue;
      }
      if (baseSha === remoteSha) {
        // 远端没改，本地改了：上传
        upload.push({ path, content: local! });
        continue;
      }

      // 双方都改了：尝试行级合并
      const localText = local!.toString("utf-8");
      const remoteText = await this.fetchText(remoteRef!.sha);
      const baseText = await this.fetchBaseText(baseFiles!, path, base!.sha);

      if (!isTextPath(path) || baseText === null || this.looksBinary(local!) || this.looksBinaryText(remoteText)) {
        conflicts.push({
          path,
          kind: "binary",
          localContent: localText,
          baseContent: baseText,
          remoteContent: remoteText,
        });
        continue;
      }

      const outcome = mergeFile(localText, baseText, remoteText);
      if (outcome.clean) {
        // 自动合并成功：上传合并结果
        upload.push({ path, content: Buffer.from(outcome.merged, "utf-8") });
      } else {
        conflicts.push({
          path,
          kind: "content",
          localContent: localText,
          baseContent: baseText,
          remoteContent: remoteText,
          outcome,
        });
      }
    }

    return {
      upload,
      pull,
      localRemove,
      remoteRemove,
      conflicts,
      remoteCommittedAt: remoteRef.committedAt,
      remoteHead: remote.commitSha,
      firstSync: !hasBase,
    };
  }

  private async fetchText(blobSha: string): Promise<string> {
    const buf = await this.gh.getBlob(blobSha);
    return buf.toString("utf-8");
  }

  private async fetchBaseText(baseFiles: NonNullable<RemoteSnapshot["files"]>, path: string, sha: string): Promise<string | null> {
    try {
      return await this.fetchText(sha);
    } catch {
      return null; // 基准 blob 不可读时退化为整体冲突
    }
  }

  private looksBinary(buf: Buffer): boolean {
    const sample = buf.subarray(0, 8000);
    for (const byte of sample) {
      if (byte === 0) return true;
    }
    return false;
  }

  private looksBinaryText(text: string): boolean {
    return text.includes("\u0000");
  }
}

export { RemoteMovedError };
