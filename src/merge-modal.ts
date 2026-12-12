// 冲突合并窗口：逐文件显示基准 / 本地 / 远端三栏与合并预览
// 用户逐段选择本地或远端，或直接编辑最终结果

import { App, Modal, Setting, Notice } from "obsidian";
import type LifeOSPlugin from "./main";
import type { ConflictItem, SyncDecision } from "./sync-engine";
import { renderConflictMarkers } from "./merge";

export class MergeConflictModal extends Modal {
  private decisions: SyncDecision[] = [];
  private current = 0;
  private currentResolved: string | null = null;
  private onSave: (decisions: SyncDecision[]) => void;

  constructor(
    app: App,
    private plugin: LifeOSPlugin,
    private conflicts: ConflictItem[],
    onSave: (decisions: SyncDecision[]) => void,
  ) {
    super(app);
    this.onSave = onSave;
  }

  onOpen() {
    this.modalEl.addClass("lifeos-merge-modal");
    this.setTitle(`解决同步冲突（${this.conflicts.length} 个文件）`);
    this.renderCurrent();
  }

  onClose() {
    this.contentEl.empty();
  }

  private renderCurrent() {
    const { contentEl } = this;
    contentEl.empty();
    const item = this.conflicts[this.current];
    // 回显已保存过的决策，翻页不丢失
    const saved = this.decisions.find((d) => d.path === item.path);
    this.currentResolved = saved ? saved.resolved : this.defaultResolution(item);

    // 顶部导航
    const nav = contentEl.createDiv({ cls: "lifeos-merge-nav" });
    nav.createEl("span", { text: `第 ${this.current + 1} / ${this.conflicts.length} 个` });
    if (this.conflicts.length > 1) {
      const prev = nav.createEl("button", { text: "上一个", cls: "lifeos-btn" });
      prev.disabled = this.current === 0;
      prev.addEventListener("click", () => { this.current--; this.renderCurrent(); });
      const next = nav.createEl("button", { text: "下一个", cls: "lifeos-btn" });
      next.disabled = this.current === this.conflicts.length - 1;
      next.addEventListener("click", () => { this.current++; this.renderCurrent(); });
    }

    contentEl.createEl("h4", { text: item.path });
    const kindLabel = {
      "content": "同一文件双方都修改",
      "add-add": "双方各自新增了同名文件",
      "delete-modify": item.localContent === null
        ? "本地已删除，远端有修改"
        : "远端已删除，本地有修改",
      "binary": "二进制/非文本文件，无法行级合并",
    }[item.kind];
    contentEl.createEl("p", { cls: "lifeos-merge-kind", text: kindLabel });

    // 快速动作
    const actions = contentEl.createDiv({ cls: "lifeos-merge-actions" });
    if (item.kind === "delete-modify") {
      const keepBtn = actions.createEl("button", { text: "恢复文件", cls: "lifeos-btn" });
      keepBtn.addEventListener("click", () => {
        this.currentResolved = (item.localContent ?? item.remoteContent) ?? "";
        this.syncEditor();
        new Notice("已选择恢复文件");
      });
      const delBtn = actions.createEl("button", { text: "确认删除", cls: "lifeos-btn" });
      delBtn.addEventListener("click", () => {
        this.currentResolved = null;
        new Notice("已选择删除该文件");
        this.renderEditorState();
      });
    } else {
      const localBtn = actions.createEl("button", { text: "用本地版本", cls: "lifeos-btn" });
      localBtn.addEventListener("click", () => {
        this.currentResolved = item.localContent ?? "";
        this.syncEditor();
      });
      const remoteBtn = actions.createEl("button", { text: "用远端版本", cls: "lifeos-btn" });
      remoteBtn.addEventListener("click", () => {
        this.currentResolved = item.remoteContent ?? "";
        this.syncEditor();
      });
      const copyBtn = actions.createEl("button", { text: "双方各存一份", cls: "lifeos-btn" });
      copyBtn.addEventListener("click", () => {
        // 主文件用远端，本地另存 conflict 副本（在保存阶段执行）
        this.currentResolved = item.remoteContent ?? "";
        this.pendingCopy = item.localContent;
        this.syncEditor();
        new Notice("保存后本地版本会另存为 .conflict- 副本");
      });
    }

    // 编辑器（最终结果，可直接修改）
    const editorWrap = contentEl.createDiv({ cls: "lifeos-merge-editor-wrap" });
    editorWrap.createEl("div", { cls: "lifeos-merge-editor-label", text: "合并结果（可直接编辑）" });
    const editor = editorWrap.createEl("textarea", { cls: "lifeos-merge-editor" });
    editor.value = this.currentResolved ?? "";
    editor.addEventListener("input", () => {
      this.currentResolved = editor.value;
    });
    this.editorEl = editor;

    // 冲突详情（可折叠查看三方原文）
    const details = contentEl.createEl("details", { cls: "lifeos-merge-details" });
    details.createEl("summary", { text: "查看三方原文" });
    const grid = details.createDiv({ cls: "lifeos-merge-grid" });
    const addPane = (title: string, content: string | null) => {
      const pane = grid.createDiv({ cls: "lifeos-merge-pane" });
      pane.createEl("div", { cls: "lifeos-merge-pane-title", text: title });
      const pre = pane.createEl("pre", { text: content ?? "（无 / 已删除）" });
      pre.addEventListener("click", () => {
        this.currentResolved = content ?? "";
        this.syncEditor();
      });
    };
    addPane("共同基准", item.baseContent);
    addPane("本地版本（点击采用）", item.localContent);
    addPane("远端版本（点击采用）", item.remoteContent);

    // 底部保存
    const footer = contentEl.createDiv({ cls: "lifeos-merge-footer" });
    const isLast = this.current === this.conflicts.length - 1;
    if (!isLast) {
      const nextBtn = footer.createEl("button", { text: "保存此文件并继续", cls: "lifeos-btn mod-cta" });
      nextBtn.addEventListener("click", () => this.saveCurrent());
    } else {
      const saveAll = footer.createEl("button", { text: "保存全部并推送", cls: "lifeos-btn mod-warning" });
      saveAll.addEventListener("click", () => this.saveCurrent(true));
    }
    const cancel = footer.createEl("button", { text: "取消（不推送）", cls: "lifeos-btn" });
    cancel.addEventListener("click", () => this.close());
  }

  private pendingCopy: string | null = null;
  private editorEl!: HTMLTextAreaElement;

  private defaultResolution(item: ConflictItem): string | null {
    if (item.kind === "delete-modify") {
      return item.localContent ?? item.remoteContent ?? "";
    }
    if (item.outcome) {
      // 以带冲突标记的版本为起点，用户可直接编辑
      return renderConflictMarkers(item.path, item.outcome);
    }
    // add-add / binary：显示双方内容对比，用户在此基础上取舍
    if (item.kind === "add-add" && item.localContent !== null && item.remoteContent !== null) {
      return (
        `<<<<<<< 本地 (lifeos)\n${item.localContent}\n` +
        `=======\n${item.remoteContent}\n>>>>>>> 远端 (${item.path})`
      );
    }
    return item.localContent ?? item.remoteContent ?? "";
  }

  private syncEditor() {
    if (this.editorEl) this.editorEl.value = this.currentResolved ?? "";
  }

  private renderEditorState() {
    if (this.editorEl) this.editorEl.value = "";
    if (this.editorEl) this.editorEl.placeholder = "（该文件将被删除）";
  }

  private async saveCurrent(finish = false) {
    const item = this.conflicts[this.current];
    this.decisions = this.decisions.filter((d) => d.path !== item.path);
    this.decisions.push({ path: item.path, resolved: this.currentResolved });
    if (this.pendingCopy !== null && this.currentResolved !== null) {
      // 等副本写完再继续，避免与后续重算计划的竞态
      const copyPath = await this.plugin.saveConflictCopy(item.path, this.pendingCopy);
      new Notice(`本地版本已另存为 ${copyPath}`);
      this.pendingCopy = null;
    }
    if (!finish) {
      this.current++;
      this.renderCurrent();
      return;
    }
    if (this.decisions.length < this.conflicts.length) {
      new Notice(`还有 ${this.conflicts.length - this.decisions.length} 个冲突未处理`);
      return;
    }
    const decisions = [...this.decisions];
    this.close();
    try {
      await this.onSave(decisions);
    } catch {
      // 错误提示由 onSave 负责，窗口保持关闭
    }
  }
}
