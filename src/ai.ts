// AI 助手：调用 OpenAI 兼容的 Chat Completions API，把自然语言解析为记录动作
// 支持任意兼容端点（OpenAI / DeepSeek / OpenRouter / 本地代理等）

import { requestUrl } from "obsidian";

export interface AiConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export interface AiChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export type AiAction =
  | { type: "append_note"; path?: string; content: string }
  | { type: "create_note"; path: string; content: string }
  | { type: "create_task"; title: string; notes?: string; due?: string | null; quadrant?: string };

export interface AiResult {
  reply: string;
  actions: AiAction[];
}

const SYSTEM_PROMPT = `你是 LifeOS 的个人记录助手，帮助用户把口述内容整理成笔记或待办。
当前日期：__DATE__（__WEEKDAY__）。

请只输出一个 JSON 对象，不要输出 Markdown 代码块或多余文字，格式：
{
  "reply": "给用户的简短确认（中文，一两句）",
  "actions": [
    { "type": "append_note", "path": "03-记录/想法.md", "content": "整理后的内容" },
    { "type": "create_note", "path": "03-记录/速记/2026-12-12.md", "content": "完整笔记内容" },
    { "type": "create_task", "title": "任务标题", "notes": "补充说明", "due": "2026-12-20", "quadrant": "1" }
  ]
}

规则：
1. 用户说“记一下/记录/备忘”时，默认用 append_note 追加到 03-记录/想法.md；只有用户明确要求新笔记时才用 create_note。
2. 用户说要“做/提醒我/待办/任务”时用 create_task，due 只填 YYYY-MM-DD 或 null；quadrant 可选 "1"-"4" 或 "inbox"，不确定就给 "inbox"。
   - due 必须是今天或未来日期（“周五前”“下周”等按当前日期推算），除非用户明确说要过去某天。
3. 不要编造用户没说的内容；content 保持简洁，必要时用列表。
4. 没有可执行动作时 actions 返回空数组，只回复文字。
5. 所有内容使用中文（用户原文是其他语言时保持原文）。`;

export class AiClient {
  constructor(private getConfig: () => AiConfig) {}

  isConfigured(): boolean {
    const c = this.getConfig();
    return !!c.baseUrl.trim() && !!c.apiKey.trim() && !!c.model.trim();
  }

  /** 发送对话，返回模型原始文本 */
  async chat(messages: AiChatMessage[]): Promise<string> {
    const cfg = this.getConfig();
    if (!cfg.baseUrl.trim() || !cfg.apiKey.trim() || !cfg.model.trim()) {
      throw new Error("请先在设置中配置 AI 接口地址、API Key 和模型");
    }
    const base = cfg.baseUrl.trim().replace(/\/+$/, "");
    const url = base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
    const res = await requestUrl({
      url,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cfg.apiKey.trim()}`,
      },
      body: JSON.stringify({
        model: cfg.model.trim(),
        messages,
        temperature: 0.2,
      }),
      throw: false,
    });
    if (res.status < 200 || res.status >= 300) {
      let detail = res.text?.slice(0, 300) ?? "";
      try { detail = JSON.parse(res.text)?.error?.message ?? detail; } catch { /* ignore */ }
      throw new Error(`AI 接口 ${res.status}: ${detail}`);
    }
    let data: any = {};
    try { data = JSON.parse(res.text); } catch { /* ignore */ }
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== "string" || !content.trim()) {
      throw new Error("AI 返回为空或格式无法识别");
    }
    return content;
  }

  /** 把自然语言转换为“回复 + 动作” */
  async interpret(userText: string, history: AiChatMessage[] = []): Promise<AiResult> {
    const now = new Date();
    const weekdays = ["日", "一", "二", "三", "四", "五", "六"];
    const system = SYSTEM_PROMPT
      .replace("__DATE__", `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`)
      .replace("__WEEKDAY__", `周${weekdays[now.getDay()]}`);
    const messages: AiChatMessage[] = [
      { role: "system", content: system },
      ...history.slice(-6),
      { role: "user", content: userText },
    ];
    const raw = await this.chat(messages);
    return parseAiResult(raw);
  }
}

/** 从模型输出中提取 JSON（容忍 ```json 代码块与前后杂字） */
export function parseAiResult(raw: string): AiResult {
  const text = raw.trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start >= 0 && end > start) {
    const candidate = text.slice(start, end + 1);
    try {
      const data = JSON.parse(candidate);
      const reply = typeof data.reply === "string" ? data.reply : "";
      const actions: AiAction[] = Array.isArray(data.actions)
        ? data.actions.filter((a: any) => a && typeof a.type === "string").map((a: any) => normalizeAction(a)).filter((a: any): a is AiAction => !!a)
        : [];
      return { reply: reply || (actions.length ? "已整理出待执行操作。" : raw), actions };
    } catch {
      // fall through
    }
  }
  return { reply: text, actions: [] };
}

function normalizeAction(a: any): AiAction | null {
  if (a.type === "append_note" && typeof a.content === "string") {
    return { type: "append_note", path: typeof a.path === "string" ? a.path : undefined, content: a.content };
  }
  if (a.type === "create_note" && typeof a.path === "string" && typeof a.content === "string") {
    return { type: "create_note", path: a.path, content: a.content };
  }
  if (a.type === "create_task" && typeof a.title === "string" && a.title.trim()) {
    return {
      type: "create_task",
      title: a.title.trim(),
      notes: typeof a.notes === "string" ? a.notes : undefined,
      due: typeof a.due === "string" && /^\d{4}-\d{2}-\d{2}$/.test(a.due) ? a.due : null,
      quadrant: typeof a.quadrant === "string" ? a.quadrant : "inbox",
    };
  }
  return null;
}
