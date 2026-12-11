// 旧版侧栏仪表盘视图：已合并到完整 LifeOS 面板
// 保留视图类型以避免旧工作区布局恢复失败；打开时只显示跳转卡片

import { ItemView, WorkspaceLeaf } from "obsidian";
import type LifeOSPlugin from "./main";

export const VIEW_TYPE_LIFEOS = "lifeos-view";

export class LifeOSView extends ItemView {
  constructor(leaf: WorkspaceLeaf, private plugin: LifeOSPlugin) {
    super(leaf);
  }

  getViewType(): string {
    return VIEW_TYPE_LIFEOS;
  }

  getDisplayText(): string {
    return "LifeOS（已合并）";
  }

  getIcon(): string {
    return "layout-dashboard";
  }

  async onOpen() {
    const root = this.contentEl;
    root.empty();
    const wrap = root.createDiv({ cls: "lifeos-legacy" });
    wrap.createEl("h3", { text: "LifeOS" });
    wrap.createEl("p", {
      cls: "lifeos-placeholder",
      text: "仪表盘已合并到完整的 LifeOS 面板（概览 / 时间 / 项目组织 / 会议 / 复盘与知识库）。",
    });
    const btn = wrap.createEl("button", { text: "打开 LifeOS 面板", cls: "lifeos-btn mod-cta" });
    btn.addEventListener("click", () => {
      void this.plugin.activateTimeline().then(() => this.leaf.detach());
    });
  }

  async onClose() {}
}
