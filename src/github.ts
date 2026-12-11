// GitHub API 同步：不使用本地 git 命令，全部走 REST API
// 文档：https://docs.github.com/en/rest/git/trees

export interface GHConfig {
  token: string;          // PAT（fine-grained，需要 Contents 读写）
  owner: string;          // 例如 lggyx
  repo: string;           // 例如 life-os
  branch: string;         // 例如 main
}

export interface RemoteStatus {
  reachable: boolean;
  branchSha?: string;     // 远端分支最新 commit
  ahead?: number;         // 本地领先远端的 commit 数（仅本地有 git 仓库时可算）
  message?: string;
}

interface LocalFile {
  path: string;           // 相对仓库根目录，使用 / 分隔
  content: Buffer;        // 文件内容
}

export class GitHubSync {
  constructor(private cfg: GHConfig) {}

  private async api(method: string, path: string, body?: any): Promise<any> {
    const res = await fetch(`https://api.github.com${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.cfg.token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data: any = {};
    try { data = text ? JSON.parse(text) : {}; } catch { /* ignore */ }
    if (!res.ok) {
      throw new Error(`GitHub ${res.status}: ${data.message ?? text.slice(0, 200)}`);
    }
    return data;
  }

  /** 校验 token + 仓库 + 分支是否可用 */
  async check(): Promise<RemoteStatus> {
    try {
      const ref = await this.api(
        "GET",
        `/repos/${this.cfg.owner}/${this.cfg.repo}/git/ref/heads/${encodeURIComponent(this.cfg.branch)}`,
      );
      return { reachable: true, branchSha: ref.object.sha };
    } catch (e: any) {
      return { reachable: false, message: e.message };
    }
  }

  /**
   * 把一批本地文件作为一个 commit 推送到远端分支。
   * 使用 Trees API：一次调用建整棵树，再建 commit，再更新 ref。
   *
   * @param files 要提交的文件（新增/修改），deletions 为要删除的路径
   * @param message commit message
   * @param onProgress 上传进度回调（blob 逐个上传时）
   */
  async pushCommit(
    files: LocalFile[],
    deletions: string[],
    message: string,
    onProgress?: (done: number, total: number) => void,
  ): Promise<string> {
    const { owner, repo, branch } = this.cfg;

    // 1. 拿当前分支 HEAD commit 和 base tree
    const ref = await this.api("GET", `/repos/${owner}/${repo}/git/ref/heads/${encodeURIComponent(branch)}`);
    const headSha = ref.object.sha;
    const headCommit = await this.api("GET", `/repos/${owner}/${repo}/git/commits/${headSha}`);
    const baseTree = headCommit.tree.sha;

    // 2. 逐文件上传 blob（GitHub Trees API 接受 base64 内容，但大文件走 blob 更稳）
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

    // 3. 建新 tree
    const newTree = await this.api("POST", `/repos/${owner}/${repo}/git/trees`, {
      base_tree: baseTree,
      tree: treeItems,
    });

    // 4. 建 commit
    const newCommit = await this.api("POST", `/repos/${owner}/${repo}/git/commits`, {
      message,
      tree: newTree.sha,
      parents: [headSha],
    });

    // 5. 更新分支 ref（fast-forward，不用 force）
    await this.api("PATCH", `/repos/${owner}/${repo}/git/refs/heads/${encodeURIComponent(branch)}`, {
      sha: newCommit.sha,
      force: false,
    });

    return newCommit.sha;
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

  /** 列出远端整棵树的文件路径（递归） */
  async listFiles(): Promise<Map<string, string>> {
    const ref = await this.api(
      "GET",
      `/repos/${this.cfg.owner}/${this.cfg.repo}/git/ref/heads/${encodeURIComponent(this.cfg.branch)}`,
    );
    const commit = await this.api("GET", `/repos/${this.cfg.owner}/${this.cfg.repo}/git/commits/${ref.object.sha}`);
    const tree = await this.api(
      "GET",
      `/repos/${this.cfg.owner}/${this.cfg.repo}/git/trees/${commit.tree.sha}?recursive=1`,
    );
    const map = new Map<string, string>();
    for (const item of tree.tree ?? []) {
      if (item.type === "blob") map.set(item.path, item.sha);
    }
    return map;
  }
}
