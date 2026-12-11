// GitHub API 同步：不使用本地 git 命令，全部走 REST API
// 文档：https://docs.github.com/en/rest/git/trees
// v2：支持基准 commit 快照、远端文件拉取、原子 ref 更新和强制覆盖（带备份）
// 使用 Obsidian requestUrl（桌面/移动通用，绕过 CORS）

import { requestUrl } from "obsidian";

export interface GHConfig {
  token: string;          // PAT（fine-grained，需要 Contents 读写）
  owner: string;
  repo: string;
  branch: string;
}

export interface RemoteFileRef {
  path: string;
  sha: string;            // blob sha
  size: number;
}

export interface RemoteSnapshot {
  commitSha: string;      // 分支 HEAD commit
  treeSha: string;
  files: Map<string, RemoteFileRef>;
}

export interface PushResult {
  commitSha: string;
}

/** 远端在推送期间又被别的设备更新时抛出，由上层决定是否重算 */
export class RemoteMovedError extends Error {
  constructor(public expected: string, public actual: string) {
    super(`远端分支已从 ${expected.slice(0, 7)} 移动到 ${actual.slice(0, 7)}，需要重新计算合并`);
    this.name = "RemoteMovedError";
  }
}

export class GitHubSync {
  constructor(private cfg: GHConfig) {}

  private async api(method: string, path: string, body?: any): Promise<any> {
    const res = await requestUrl({
      url: `https://api.github.com${path}`,
      method,
      headers: {
        Authorization: `Bearer ${this.cfg.token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
      throw: false,
    });
    const text = res.text ?? "";
    let data: any = {};
    try { data = text ? JSON.parse(text) : {}; } catch { /* ignore */ }
    if (res.status < 200 || res.status >= 300) {
      const err = new Error(`GitHub ${res.status}: ${data.message ?? text.slice(0, 200)}`) as any;
      err.status = res.status;
      throw err;
    }
    return data;
  }

  /** 校验 token + 仓库 + 分支是否可用 */
  async check(): Promise<{ reachable: boolean; branchSha?: string; message?: string }> {
    try {
      const ref = await this.getRef();
      return { reachable: true, branchSha: ref.commitSha };
    } catch (e: any) {
      return { reachable: false, message: e.message };
    }
  }

  async getRef(): Promise<{ commitSha: string; treeSha: string; committedAt: string | null }> {
    const ref = await this.api(
      "GET",
      `/repos/${this.cfg.owner}/${this.cfg.repo}/git/ref/heads/${encodeURIComponent(this.cfg.branch)}`,
    );
    const commit = await this.api(
      "GET",
      `/repos/${this.cfg.owner}/${this.cfg.repo}/git/commits/${ref.object.sha}`,
    );
    return {
      commitSha: commit.sha,
      treeSha: commit.tree.sha,
      committedAt: commit.committer?.date ?? commit.author?.date ?? null,
    };
  }

  /** 分支不存在（空仓库）时返回 null，便于首次初始化 */
  async tryGetRef(): Promise<{ commitSha: string; treeSha: string; committedAt: string | null } | null> {
    try {
      return await this.getRef();
    } catch (e: any) {
      if (e.status === 409 || e.status === 404 || /409|404|Not Found|empty/i.test(e.message)) return null;
      throw e;
    }
  }

  /** 拉取整棵远端树的文件列表（递归） */
  async getSnapshot(commitSha?: string, treeSha?: string): Promise<RemoteSnapshot> {
    let head: { commitSha: string; treeSha: string };
    if (commitSha) {
      let resolvedTree = treeSha;
      if (!resolvedTree) {
        // 只给了 commit 时必须查询该 commit 自己的 tree，不能用当前分支 HEAD 的 tree
        const commit = await this.api(
          "GET",
          `/repos/${this.cfg.owner}/${this.cfg.repo}/git/commits/${commitSha}`,
        );
        resolvedTree = commit.tree.sha;
      }
      head = { commitSha, treeSha: resolvedTree! };
    } else {
      head = await this.getRef();
    }
    const tree = await this.api(
      "GET",
      `/repos/${this.cfg.owner}/${this.cfg.repo}/git/trees/${head.treeSha}?recursive=1`,
    );
    if (tree.truncated) {
      throw new Error("远端文件树过大（truncated），无法安全同步；请减少 vault 内文件数量或改用本地 git 同步");
    }
    const files = new Map<string, RemoteFileRef>();
    for (const item of tree.tree ?? []) {
      if (item.type !== "blob") continue;
      files.set(item.path, { path: item.path, sha: item.sha, size: item.size ?? 0 });
    }
    return { commitSha: head.commitSha, treeSha: head.treeSha, files };
  }

  /** 读取基准 commit 的文件快照（即使远端 main 已前进，历史 commit 仍可读） */
  async getBaseSnapshot(commitSha: string): Promise<RemoteSnapshot> {
    return this.getSnapshot(commitSha);
  }

  /** 下载远端 blob 内容 */
  async getBlob(sha: string): Promise<Buffer> {
    const data = await this.api("GET", `/repos/${this.cfg.owner}/${this.cfg.repo}/git/blobs/${sha}`);
    if (data.encoding !== "base64") throw new Error(`blob ${sha} 编码不是 base64`);
    return Buffer.from(data.content.replace(/\s/g, ""), "base64");
  }

  /** 读取远端文件（用于对比 / 拉取） */
  async getFile(path: string): Promise<{ content: Buffer; sha: string } | null> {
    try {
      const data = await this.api(
        "GET",
        `/repos/${this.cfg.owner}/${this.cfg.repo}/contents/${encodeURIComponent(path)}?ref=${encodeURIComponent(this.cfg.branch)}`,
      );
      return { content: Buffer.from(data.content, "base64"), sha: data.sha };
    } catch (e: any) {
      if (e.message.includes("404")) return null;
      throw e;
    }
  }

  /**
   * 原子推送：基于 expectedHead 建树、建 commit、更新 ref。
   * ref 更新用 force=false；如果远端 HEAD 已经不是 expectedHead（别的设备先推了），
   * PATCH 会被 GitHub 拒绝，这里转成 RemoteMovedError 让上层重算。
   */
  async pushCommit(
    files: Array<{ path: string; content: Buffer }>,
    deletions: string[],
    message: string,
    expectedHead: string | null,
    onProgress?: (done: number, total: number) => void,
  ): Promise<PushResult> {
    const { owner, repo, branch } = this.cfg;

    // 1. 重新确认当前 HEAD（可能已被其他设备推进）
    const current = expectedHead ? await this.tryGetRef() : null;
    const head = current ?? (expectedHead ? null : null);
    // 推送前远端 HEAD 必须仍等于调用方看到的 expectedHead，否则拒绝继续
    if (expectedHead && head && head.commitSha !== expectedHead) {
      throw new RemoteMovedError(expectedHead, head.commitSha);
    }
    const baseCommit = head ?? null;
    const baseTree = baseCommit?.treeSha ?? null;

    // 2. 逐文件上传 blob
    const treeItems: any[] = [];
    let done = 0;
    for (const f of files) {
      const blob = await this.api("POST", `/repos/${owner}/${repo}/git/blobs`, {
        content: f.content.toString("base64"),
        encoding: "base64",
      });
      treeItems.push({ path: f.path, mode: "100644", type: "blob", sha: blob.sha });
      done++;
      onProgress?.(done, files.length);
    }
    // 删除的文件：sha=null 表示从树中移除
    for (const p of deletions) {
      treeItems.push({ path: p, mode: "100644", type: "blob", sha: null });
    }
    if (!treeItems.length) return { commitSha: baseCommit?.commitSha ?? "" };

    // 3. 建新树（基于远端最新树）
    const newTree = await this.api("POST", `/repos/${owner}/${repo}/git/trees`, {
      ...(baseTree ? { base_tree: baseTree } : {}),
      tree: treeItems,
    });

    // 4. 建 commit（单父；本地合并结果就是一个新的常规提交）
    const newCommit = await this.api("POST", `/repos/${owner}/${repo}/git/commits`, {
      message,
      tree: newTree.sha,
      ...(baseCommit ? { parents: [baseCommit.commitSha] } : {}),
    });

    // 5. 更新分支 ref（force=false：远端若已移动，GitHub 返回 422，这里转为 RemoteMovedError）
    if (baseCommit) {
      try {
        await this.api("PATCH", `/repos/${owner}/${repo}/git/refs/heads/${encodeURIComponent(branch)}`, {
          sha: newCommit.sha,
          force: false,
        });
      } catch (e: any) {
        if (e.status === 422 || e.status === 409) {
          const latest = await this.getRef();
          throw new RemoteMovedError(baseCommit.commitSha, latest.commitSha);
        }
        throw e;
      }
    } else {
      // 空仓库：首次创建分支
      await this.api("POST", `/repos/${owner}/${repo}/git/refs`, {
        ref: `refs/heads/${branch}`,
        sha: newCommit.sha,
      });
    }
    return { commitSha: newCommit.sha };
  }

  /**
   * 覆盖前把远端当前内容备份到固定分支 lifeos-backup/<设备>。
   * 分支已存在时直接强制覆盖其内容，不新建分支、不按时间累积。
   */
  async backupToBranch(fromSha: string, deviceName: string): Promise<string> {
    const device = (deviceName || "device").replace(/[^A-Za-z0-9._-]/g, "-");
    const branch = `lifeos-backup/${device}`;
    const ref = `refs/heads/${branch}`;
    try {
      await this.api("POST", `/repos/${this.cfg.owner}/${this.cfg.repo}/git/refs`, {
        ref,
        sha: fromSha,
      });
    } catch (e: any) {
      if (e.status === 422 || e.status === 409) {
        // 分支已存在：强制覆盖备份分支指向的内容
        await this.api("PATCH", `/repos/${this.cfg.owner}/${this.cfg.repo}/git/refs/heads/${encodeURIComponent(branch)}`, {
          sha: fromSha,
          force: true,
        });
      } else {
        throw e;
      }
    }
    return branch;
  }

  /** 强制覆盖：把分支指到指定 commit。仅由“强制覆盖”入口调用，不参与正常同步 */
  async forceUpdateRef(newSha: string, expectCurrent: string): Promise<void> {
    // 覆盖前再核对一次当前远端，避免 A、B 两台设备同时强推互相覆盖
    const current = await this.getRef();
    if (current.commitSha !== expectCurrent) {
      throw new RemoteMovedError(expectCurrent, current.commitSha);
    }
    await this.api("PATCH", `/repos/${this.cfg.owner}/${this.cfg.repo}/git/refs/heads/${encodeURIComponent(this.cfg.branch)}`, {
      sha: newSha,
      force: true,
    });
  }

  /** 列出远端整棵树的文件路径（递归，兼容旧接口） */
  async listFiles(): Promise<Map<string, string>> {
    const snap = await this.getSnapshot();
    const map = new Map<string, string>();
    for (const [path, ref] of snap.files) map.set(path, ref.sha);
    return map;
  }
}
