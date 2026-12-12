// AI 助手：调用 OpenAI 兼容的 Chat Completions API，把自然语言解析为记录动作
// 支持任意兼容端点（OpenAI / DeepSeek / OpenRouter / 本地代理等）

import { requestUrl } from "obsidian";

export interface AiConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export type AiContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string; detail?: "auto" | "low" | "high" } }
  | { type: "file"; file: { filename: string; file_data: string } };

export interface AiChatMessage {
  role: "system" | "user" | "assistant";
  content: string | AiContentPart[];
  /** function calling 返回时携带 */
  tool_calls?: any[];
  tool_call_id?: string;
  name?: string;
}

/** 用户选中的附件（在发送前读取并编码） */
export interface AiAttachment {
  filename: string;
  mime: string;
  dataUrl?: string;      // 图片：data:image/...;base64,...
  base64?: string;       // 其他文件：纯 base64
}

export interface AiToolCall {
  id: string;
  name: string;
  arguments: Record<string, any>;
}

export interface AiInterpretResult {
  reply: string;
  toolCalls: AiToolCall[];
  actions: AiAction[];   // 兼容旧 JSON 模式
}

export type AiAction =
  | { type: "append_note"; path?: string; content: string }
  | { type: "create_note"; path: string; content: string }
  | { type: "create_task"; title: string; notes?: string; due?: string | null; quadrant?: string }
  | { type: "create_event"; title: string; start: string; end?: string; allDay?: boolean; description?: string; location?: string };

export interface AiResult {
  reply: string;
  toolCalls: AiToolCall[];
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
    { "type": "create_task", "title": "任务标题", "notes": "补充说明", "due": "2026-12-20", "quadrant": "1" },
    { "type": "create_event", "title": "日程标题", "start": "2026-12-20T15:00:00", "end": "2026-12-20T16:00:00", "description": "备注", "location": "地点" }
  ]
}

规则：
1. 用户说“记一下/记录/备忘”时，默认用 append_note 追加到 03-记录/想法.md；只有用户明确要求新笔记时才用 create_note。
2. 用户说要“做/提醒我/待办/任务”时用 create_task，due 只填 YYYY-MM-DD 或 null；quadrant 可选 "1"-"4" 或 "inbox"，不确定就给 "inbox"。
   - due 必须是今天或未来日期（“周五前”“下周”等按当前日期推算），除非用户明确说要过去某天。
3. 只有用户明确说“日程/会议/约/安排到日历”时用 create_event；时间建议 YYYY-MM-DDTHH:mm:ss（本地时间），全天事件用 YYYY-MM-DD 且 allDay=true；未给结束时间时按 1 小时推算。
4. 用户只是说“提醒我做/待办”时用 create_task，不要用 create_event。
5. 不要编造用户没说的内容；content 保持简洁，必要时用列表。
6. 没有可执行动作时 actions 返回空数组，只回复文字。
7. 所有内容使用中文（用户原文是其他语言时保持原文）。
8. 如果用户上传了图片/PDF/视频，先理解附件内容，再结合用户文字执行动作；在 content/notes 中概括附件要点，不要说“见附件”。`;

export class AiClient {
  constructor(private getConfig: () => AiConfig) {}

  isConfigured(): boolean {
    const c = this.getConfig();
    return !!c.baseUrl.trim() && !!c.apiKey.trim() && !!c.model.trim();
  }

  /** 发送对话，返回完整 message（支持 tools / 多模态） */
  async chatFull(
    messages: AiChatMessage[],
    tools?: any[],
  ): Promise<{ content: string; toolCalls: AiToolCall[] }> {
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
        ...(tools && tools.length ? { tools, tool_choice: "auto" } : {}),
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
    const message = data?.choices?.[0]?.message;
    const rawContent = message?.content;
    const content = typeof rawContent === "string" ? rawContent : "";
    const toolCalls: AiToolCall[] = Array.isArray(message?.tool_calls)
      ? message.tool_calls
          .filter((t: any) => t?.function?.name)
          .map((t: any) => {
            let args: Record<string, any> = {};
            try { args = JSON.parse(t.function.arguments || "{}"); } catch { /* ignore */ }
            return { id: t.id, name: t.function.name, arguments: args };
          })
      : [];
    if (!content.trim() && !toolCalls.length) {
      throw new Error("AI 返回为空或格式无法识别");
    }
    return { content, toolCalls };
  }

  /** 普通文本对话（兼容旧调用） */
  async chat(messages: AiChatMessage[]): Promise<string> {
    return (await this.chatFull(messages)).content;
  }

  /** 内置工具定义：让模型通过 tool call 精确表达动作 */
  private tools(): any[] {
    return [
      {
        type: "function",
        function: {
          name: "append_note",
          description: "把内容追加到 vault 中已有的笔记。用户说“记一下/备忘/记录”时优先使用。",
          parameters: {
            type: "object",
            properties: {
              path: { type: "string", description: "笔记相对 vault 的路径，默认 03-记录/想法.md" },
              content: { type: "string", description: "要追加的整理后的内容，保持简洁" },
            },
            required: ["content"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "create_note",
          description: "在 vault 中新建一篇笔记。用户明确说“新建笔记/写篇文章”时使用。",
          parameters: {
            type: "object",
            properties: {
              path: { type: "string", description: "笔记相对 vault 的路径，如 03-记录/会议/xxx.md" },
              content: { type: "string", description: "完整笔记内容（Markdown）" },
            },
            required: ["path", "content"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "create_event",
          description: "创建 Google 日历日程。仅当用户明确说“日程/会议/约/安排到日历”时使用。需要日历写权限。",
          parameters: {
            type: "object",
            properties: {
              title: { type: "string", description: "日程标题" },
              start: { type: "string", description: "开始时间 YYYY-MM-DDTHH:mm:ss（本地时间）；全天用 YYYY-MM-DD" },
              end: { type: "string", description: "结束时间 YYYY-MM-DDTHH:mm:ss；不填默认 1 小时" },
              allDay: { type: "boolean", description: "是否全天事件" },
              description: { type: "string", description: "备注" },
              location: { type: "string", description: "地点" },
            },
            required: ["title", "start"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "create_task",
          description: "创建一个待办任务。用户说要“做/提醒我/待办/任务”时使用。",
          parameters: {
            type: "object",
            properties: {
              title: { type: "string", description: "任务标题" },
              notes: { type: "string", description: "补充说明" },
              due: { type: "string", description: "截止日期 YYYY-MM-DD，没有则留空" },
              quadrant: { type: "string", enum: ["1", "2", "3", "4", "inbox"], description: "四象限分类" },
            },
            required: ["title"],
          },
        },
      },
    ];
  }

  /** 把自然语言（可含附件）转换为“回复 + 工具调用 + 兼容动作” */
  async interpretWithAttachments(
    userText: string,
    history: AiChatMessage[] = [],
    attachments: AiAttachment[] = [],
  ): Promise<AiInterpretResult> {
    const now = new Date();
    const weekdays = ["日", "一", "二", "三", "四", "五", "六"];
    const system = SYSTEM_PROMPT
      .replace("__DATE__", `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`)
      .replace("__WEEKDAY__", `周${weekdays[now.getDay()]}`);

    const parts: AiContentPart[] = [{ type: "text", text: userText || "请整理下面附件的内容" }];
    for (const att of attachments) {
      if (att.dataUrl && att.mime.startsWith("image/")) {
        parts.push({ type: "image_url", image_url: { url: att.dataUrl, detail: "auto" } });
      } else if (att.base64) {
        parts.push({ type: "file", file: { filename: att.filename, file_data: att.base64 } });
      }
    }

    const messages: AiChatMessage[] = [
      { role: "system", content: system },
      ...history.slice(-6),
      { role: "user", content: parts },
    ];

    let res: { content: string; toolCalls: AiToolCall[] };
    try {
      res = await this.chatFull(messages, this.tools());
    } catch (e: any) {
      // tool calling 失败时降级为普通 JSON 模式
      res = await this.chatFull(messages);
    }

    const toolActions = res.toolCalls
      .map((call) => toolCallToAction(call))
      .filter((a): a is AiAction => !!a);
    const jsonResult = parseAiResult(res.content);
    return {
      reply: res.content || (toolActions.length ? "已整理出待执行操作。" : ""),
      toolCalls: res.toolCalls,
      actions: toolActions.length ? toolActions : jsonResult.actions,
    };
  }

  /** 兼容旧调用 */
  async interpret(userText: string, history: AiChatMessage[] = []): Promise<AiInterpretResult> {
    return this.interpretWithAttachments(userText, history, []);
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
      return { reply: reply || (actions.length ? "已整理出待执行操作。" : raw), toolCalls: [], actions };
    } catch {
      // fall through
    }
  }
  return { reply: text, toolCalls: [], actions: [] };
}

function normalizeAction(a: any): AiAction | null {
  if (a.type === "append_note" && typeof a.content === "string") {
    return { type: "append_note", path: typeof a.path === "string" ? a.path : undefined, content: a.content };
  }
  if (a.type === "create_note" && typeof a.path === "string" && typeof a.content === "string") {
    return { type: "create_note", path: a.path, content: a.content };
  }
  if (a.type === "create_event" && typeof a.title === "string" && typeof a.start === "string") {
    return {
      type: "create_event",
      title: a.title.trim(),
      start: a.start,
      end: typeof a.end === "string" ? a.end : undefined,
      allDay: !!a.allDay,
      description: typeof a.description === "string" ? a.description : undefined,
      location: typeof a.location === "string" ? a.location : undefined,
    };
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

/** 把模型 tool call 转成统一动作 */
export function toolCallToAction(call: AiToolCall): AiAction | null {
  const a = call.arguments ?? {};
  if (call.name === "append_note" && typeof a.content === "string") {
    return { type: "append_note", path: typeof a.path === "string" ? a.path : undefined, content: a.content };
  }
  if (call.name === "create_note" && typeof a.path === "string" && typeof a.content === "string") {
    return { type: "create_note", path: a.path, content: a.content };
  }
  if (call.name === "create_event" && typeof a.title === "string" && typeof a.start === "string") {
    return {
      type: "create_event",
      title: a.title.trim(),
      start: a.start,
      end: typeof a.end === "string" ? a.end : undefined,
      allDay: !!a.allDay,
      description: typeof a.description === "string" ? a.description : undefined,
      location: typeof a.location === "string" ? a.location : undefined,
    };
  }
  if (call.name === "create_task" && typeof a.title === "string" && a.title.trim()) {
    const due = typeof a.due === "string" && /^\d{4}-\d{2}-\d{2}$/.test(a.due) ? a.due : null;
    const quadrant = ["1", "2", "3", "4", "inbox"].includes(a.quadrant) ? a.quadrant : "inbox";
    return { type: "create_task", title: a.title.trim(), notes: typeof a.notes === "string" ? a.notes : undefined, due, quadrant };
  }
  return null;
}
