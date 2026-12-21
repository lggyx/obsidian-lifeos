import { Notice, Platform, requestUrl } from "obsidian";
import type { GoogleCache } from "./cache";
import type { IcsStore } from "./ics";

// 默认 token 存储 key（localStorage，不写入 vault）
const TOKEN_KEY = "lifeos.google.token";

/** 走系统代理的 fetch：渲染进程 fetch 不读代理设置，这里用 Node https + CONNECT 实现 */
interface ProxyFetchResult {
  ok: boolean;
  status: number;
  json(): Promise<any>;
}

/** 插件设置里配置的 Google 代理（优先级最高） */
let settingsProxyProvider: (() => string | null) | null = null;
export function setGoogleProxyProvider(fn: (() => string | null) | null): void {
  settingsProxyProvider = fn;
}

async function getProxyUrl(): Promise<string | null> {
  // 仅桌面端可用：插件设置优先，其次环境变量，最后 GNOME 设置
  if (!Platform.isDesktopApp) return null;
  const fromSettings = settingsProxyProvider?.()?.trim();
  if (fromSettings) return fromSettings;
  const env = process.env.https_proxy || process.env.HTTPS_PROXY || process.env.http_proxy || process.env.HTTP_PROXY;
  if (env) return env;
  try {
    const { exec } = require("child_process");
    const mode = await new Promise<string>((resolve) =>
      exec("gsettings get org.gnome.system.proxy mode", (e: any, out: string) => resolve(e ? "" : out.trim())),
    );
    if (!mode.includes("manual")) return null;
    const read = (k: string) =>
      new Promise<string>((resolve) =>
        exec(`gsettings get org.gnome.system.proxy.${k} host`, (e: any, out: string) => resolve(e ? "" : out.trim().replaceAll("'", ""))),
      );
    const readPort = (k: string) =>
      new Promise<string>((resolve) =>
        exec(`gsettings get org.gnome.system.proxy.${k} port`, (e: any, out: string) => resolve(e ? "" : out.trim())),
      );
    const host = (await read("https")) || (await read("http"));
    const port = (await readPort("https")) || (await readPort("http"));
    if (host && port && port !== "0") return `http://${host}:${port}`;
  } catch { /* 非 GNOME 环境忽略 */ }
  return null;
}

async function proxyFetch(
  url: string,
  init?: { method?: string; body?: string; headers?: Record<string, string> },
): Promise<ProxyFetchResult> {
  // 仅桌面端调用；移动端走 httpJson 的 requestUrl 分支
  const http = require("http");
  const https = require("https");
  const envProxy = await getProxyUrl();
  const target = new URL(url);

  return new Promise((resolve, reject) => {
    const doRequest = (socket?: any) => {
      const req = https.request(
        {
          host: target.hostname,
          port: 443,
          path: target.pathname + target.search,
          method: init?.method ?? "GET",
          headers: init?.headers ?? {},
          ...(socket ? { socket, agent: false } : {}),
        },
        (res: any) => {
          let data = "";
          res.on("data", (c: any) => (data += c));
          res.on("end", () => resolve({
            ok: (res.statusCode ?? 500) >= 200 && (res.statusCode ?? 500) < 300,
            status: res.statusCode ?? 0,
            json: async () => JSON.parse(data || "{}"),
          }));
        },
      );
      req.on("error", reject);
      req.setTimeout(15_000, () => { req.destroy(new Error("请求超时")); });
      if (init?.body) req.write(init.body);
      req.end();
    };

    if (!envProxy) {
      doRequest();
      return;
    }
    // 走代理：先 CONNECT 隧道再发请求
    const proxy = new URL(envProxy);
    const connect = http.request({
      host: proxy.hostname,
      port: Number(proxy.port) || 80,
      method: "CONNECT",
      path: `${target.hostname}:443`,
      timeout: 10_000,
    });
    connect.on("connect", (res: any, socket: any) => {
      if (res.statusCode === 200) doRequest(socket);
      else reject(new Error(`代理 CONNECT 失败 HTTP ${res.statusCode}`));
    });
    connect.on("error", reject);
    connect.on("timeout", () => { connect.destroy(new Error("代理连接超时")); });
    connect.end();
  });
}

/** 统一的 HTTP JSON 请求：环境变量有代理时走 CONNECT 隧道，
 *  其余情况（含 Windows 系统代理）走 requestUrl——它用 Chromium 网络栈，会读取系统代理设置 */
async function httpJson(
  url: string,
  init?: { method?: string; body?: string; headers?: Record<string, string> },
): Promise<{ ok: boolean; status: number; data: any }> {
  if (await getProxyUrl()) {
    const res = await proxyFetch(url, init);
    return { ok: res.ok, status: res.status, data: await res.json() };
  }
  const res = await requestUrl({
    url,
    method: init?.method ?? "GET",
    headers: init?.headers,
    body: init?.body,
    throw: false,
  });
  let data: any = {};
  try { data = res.text ? JSON.parse(res.text) : {}; } catch { /* ignore */ }
  return { ok: res.status >= 200 && res.status < 300, status: res.status, data };
}

export interface CalendarEvent {
  id: string;
  title: string;
  start: Date;
  end: Date;
  allDay: boolean;
  location?: string;
  notes?: string;
  description?: string;
  htmlLink?: string;
  /** iCal UID（与 ICS 镜像对应） */
  uid?: string;
  /** 所属日历 ID（多日历聚合时区分用） */
  calendarId?: string;
}

export interface TaskItem {
  id: string;
  title: string;
  due?: string;
  notes?: string;
  completed: boolean;
}

interface StoredToken {
  accessToken: string;
  refreshToken: string;
  expiresAt: number; // epoch ms
  scope: string;
}

const SCOPES = [
  "https://www.googleapis.com/auth/calendar.readonly",
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/tasks",
];

/** 解析 Google 的事件时间：dateTime 用 Date 解析；date 只有年月日，按本地零点解析（避免 UTC 偏移） */
function parseEventTime(t: any): Date {
  if (t?.dateTime) return new Date(t.dateTime);
  const s: string = t?.date ?? "";
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return new Date(s);
}

/** 事件是否与某一天有交集（跨天事件在它覆盖的每一天都为 true） */
export function eventOverlapsDay(ev: CalendarEvent, day: Date): boolean {
  const dayStart = new Date(day);
  dayStart.setHours(0, 0, 0, 0);
  const dayEnd = new Date(dayStart);
  dayEnd.setDate(dayEnd.getDate() + 1);
  return eventOverlapsRange(ev, dayStart, dayEnd);
}

/** 事件是否与某个时间区间有交集（区间左闭右开） */
export function eventOverlapsRange(ev: CalendarEvent, start: Date, end: Date): boolean {
  return ev.start.getTime() < end.getTime() && ev.end.getTime() > start.getTime();
}

export class GoogleAuth {
  constructor(
    private getClientId: () => string,
    private getClientSecret: () => string,
  ) {}

  isAuthorized(): boolean {
    return !!this.load()?.refreshToken;
  }

  /** 当前 token 是否包含某个 scope */
  hasScope(scope: string): boolean {
    const token = this.load();
    if (!token?.scope) return false;
    return token.scope.split(/\s+/).includes(scope);
  }

  /** 是否有日历写入权限（calendar.events 或完整 calendar） */
  hasCalendarWrite(): boolean {
    return this.hasScope("https://www.googleapis.com/auth/calendar.events") ||
      this.hasScope("https://www.googleapis.com/auth/calendar");
  }

  clear() {
    localStorage.removeItem(TOKEN_KEY);
  }

  /** 启动 OAuth 流程：打开浏览器 → 本地回调拿 code → 换 token */
  async authorize(): Promise<void> {
    if (!Platform.isDesktopApp) {
      new Notice("移动端不支持 Google 授权，请在桌面端完成授权");
      throw new Error("移动端不支持 Google OAuth（需要本地回调服务器）");
    }
    const clientId = this.getClientId();
    const clientSecret = this.getClientSecret();
    if (!clientId || !clientSecret) {
      new Notice("请先在设置页填入 Google Client ID 和 Secret");
      throw new Error("missing client credentials");
    }

    // 起本地 HTTP 回调（仅桌面端）
    const http = require("http");
    const server = http.createServer();
    const port = await new Promise<number>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        if (addr && typeof addr === "object") resolve(addr.port);
      });
    });

    const redirectUri = `http://127.0.0.1:${port}`;
    const authUrl =
      `https://accounts.google.com/o/oauth2/v2/auth?` +
      `client_id=${encodeURIComponent(clientId)}` +
      `&redirect_uri=${encodeURIComponent(redirectUri)}` +
      `&response_type=code` +
      `&scope=${encodeURIComponent(SCOPES.join(" "))}` +
      `&access_type=offline&prompt=consent`;

    const code = await new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(() => {
        server.close();
        reject(new Error("OAuth 超时（120 秒未完成授权）"));
      }, 120_000);

      server.on("request", (req: any, res: any) => {
        const url = new URL(req.url ?? "/", redirectUri);
        const code = url.searchParams.get("code");
        if (code) {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end("<h2>授权成功，可以关闭此页面</h2>");
          clearTimeout(timeout);
          server.close();
          resolve(code);
        } else {
          res.writeHead(400);
          res.end();
        }
      });

      // 打开浏览器
      const { shell } = require("electron");
      shell.openExternal(authUrl);
    });

    // code → token
    const tokenRes = await httpJson("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
      }).toString(),
    });
    const data = tokenRes.data;
    if (!tokenRes.ok) {
      throw new Error(`换取 token 失败: ${data.error_description ?? data.error}`);
    }
    this.save({
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: Date.now() + data.expires_in * 1000,
      scope: data.scope,
    });
  }

  async getAccessToken(force = false): Promise<string> {
    const token = this.load();
    if (!token) throw new Error("未授权 Google，请先授权");

    if (!force && token.expiresAt - Date.now() > 60_000) {
      return token.accessToken;
    }
    // 刷新
    const res = await httpJson("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: this.getClientId(),
        client_secret: this.getClientSecret(),
        refresh_token: token.refreshToken,
        grant_type: "refresh_token",
      }).toString(),
    });
    const data = res.data;
    if (!res.ok) {
      this.clear();
      throw new Error(`刷新 token 失败，请重新授权: ${data.error}`);
    }
    token.accessToken = data.access_token;
    token.expiresAt = Date.now() + data.expires_in * 1000;
    this.save(token);
    return token.accessToken;
  }

  private load(): StoredToken | null {
    try {
      const raw = localStorage.getItem(TOKEN_KEY);
      return raw ? (JSON.parse(raw) as StoredToken) : null;
    } catch {
      return null;
    }
  }

  /**
   * 手动导入 refresh token（跳过浏览器 OAuth 流程）。
   * 兼容直接粘贴 token 或粘贴含 refresh_token 字段的 JSON；
   * 导入时立刻用它换一次 access_token，顺带验证凭据有效并取回 scope。
   */
  async importToken(input: string): Promise<void> {
    let refreshToken = input.trim();
    try {
      const parsed = JSON.parse(refreshToken) as { refresh_token?: string };
      if (parsed?.refresh_token) refreshToken = String(parsed.refresh_token).trim();
    } catch {
      /* 不是 JSON 就当纯 token 用 */
    }
    if (!refreshToken) throw new Error("粘贴内容为空");
    const clientId = this.getClientId();
    const clientSecret = this.getClientSecret();
    if (!clientId || !clientSecret) throw new Error("请先填入 Client ID 和 Client Secret");
    const res = await httpJson("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: "refresh_token",
      }).toString(),
    });
    if (!res.ok) {
      throw new Error(`refresh token 无效：${res.data?.error_description ?? res.data?.error ?? `HTTP ${res.status}`}`);
    }
    this.save({
      accessToken: res.data.access_token,
      refreshToken,
      expiresAt: Date.now() + (res.data.expires_in ?? 3600) * 1000,
      scope: res.data.scope ?? "",
    });
  }

  /**
   * 实测当前授权是否可用：强制用 refresh_token 换一次 access_token（验证凭据本身有效），
   * 再分别请求日历与任务 API（验证 scope 足够）。返回可直接展示的结果说明。
   * 刷新失败时 getAccessToken 会清掉本地 token，调用方需要刷新设置页。
   */
  async verify(): Promise<{ ok: boolean; message: string }> {
    const token = this.load();
    if (!token?.refreshToken) {
      return { ok: false, message: "本地没有 refresh token，无可验证的授权信息" };
    }
    let accessToken: string;
    try {
      accessToken = await this.getAccessToken(true);
    } catch (e: any) {
      return { ok: false, message: e.message };
    }
    const headers = { Authorization: `Bearer ${accessToken}` };
    const cal = await httpJson("https://www.googleapis.com/calendar/v3/users/me/calendarList?maxResults=100", { headers });
    if (!cal.ok) {
      return { ok: false, message: `日历 API 请求失败（HTTP ${cal.status}）：${cal.data?.error?.message ?? "无错误详情"}` };
    }
    const calCount = (cal.data?.items ?? []).length;
    const tasks = await httpJson("https://tasks.googleapis.com/tasks/v1/users/@me/lists", { headers });
    const taskCount = tasks.ok ? (tasks.data?.items ?? []).length : null;
    const parts = [`日历 API 正常（${calCount} 个日历，${this.hasCalendarWrite() ? "可读写" : "只读"}）`];
    if (taskCount !== null) {
      parts.push(`任务 API 正常（${taskCount} 个清单）`);
    } else {
      parts.push(`任务 API 不可用（HTTP ${tasks.status}）：${tasks.data?.error?.message ?? "无错误详情"}`);
    }
    return { ok: taskCount !== null, message: parts.join("；") };
  }

  private save(token: StoredToken) {
    localStorage.setItem(TOKEN_KEY, JSON.stringify(token));
  }
}

export class GoogleCalendar {
  private lastFetchFallback = false;

  constructor(
    private auth: GoogleAuth,
    private cache?: GoogleCache,
    private ics?: IcsStore,
  ) {}

  /** 上一次拉取是否回退到了本地 ICS（代理断开等） */
  didFallback(): boolean {
    return this.lastFetchFallback;
  }

  async listCalendars(): Promise<Array<{ id: string; summary: string }>> {
    const data = await this.api("https://www.googleapis.com/calendar/v3/users/me/calendarList");
    return (data.items ?? []).map((c: any) => ({ id: c.id, summary: c.summary }));
  }

  async todayEvents(calendarIds: string[], force = false): Promise<CalendarEvent[]> {
    const now = new Date();
    const start = new Date(now); start.setHours(0, 0, 0, 0);
    const end = new Date(start); end.setDate(end.getDate() + 1);
    // 向前多取 31 天，兜住开始于今天之前、仍跨到今天的跨天事件
    const fetchStart = new Date(start); fetchStart.setDate(fetchStart.getDate() - 31);
    const all = await this.rangeEvents(calendarIds, fetchStart, end, 500, force);
    return all.filter((e) => eventOverlapsRange(e, start, end));
  }

  /**
   * 拉取任意时间段的日程（时间视图用）。
   * force=false 时优先命中本地缓存（5 分钟有效），避免重复访问 Google。
   */
  async rangeEvents(
    calendarIds: string[],
    start: Date,
    end: Date,
    maxResults = 250,
    force = false,
  ): Promise<CalendarEvent[]> {
    if (!calendarIds.length) calendarIds = ["primary"];
    this.lastFetchFallback = false;

    // 本地优先：优先读 vault 里的 ICS 镜像；移动端 ICS 还没同步下来时回退到快照
    // 移动端不做任何网络请求（无授权），force 也应只读本地
    if (this.ics) {
      if (!Platform.isDesktopApp) {
        const local = await this.ics.getRange(start, end);
        if (local.length) return local;
        if (this.cache) {
          await this.cache.ensureMobileSnapshot();
          const snap = this.cache.getSnapshotEvents(start, end);
          if (snap.length) return snap;
        }
        return local;
      }
      if (!force) {
        const local = await this.ics.getRange(start, end);
        if (local.length) return local;
      }
    }

    if (this.cache) {
      await this.cache.init();
      const cached = this.cache.getRange(calendarIds, start, end, maxResults);
      if (!force && cached) return cached;
    }

    const all: CalendarEvent[] = [];
    try {
      for (const id of calendarIds) {
        const params = new URLSearchParams({
          timeMin: start.toISOString(),
          timeMax: end.toISOString(),
          singleEvents: "true",
          orderBy: "startTime",
          maxResults: String(maxResults),
        });
        const data = await this.api(
          `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(id)}/events?${params}`,
        );
        for (const ev of data.items ?? []) {
          all.push({
            id: ev.id,
            title: ev.summary ?? "(无标题)",
            start: parseEventTime(ev.start),
            end: parseEventTime(ev.end),
            allDay: !ev.start.dateTime,
            location: ev.location,
            description: ev.description,
            htmlLink: ev.htmlLink,
            uid: ev.iCalUID,
            calendarId: id,
          });
        }
      }
    } catch (e: any) {
      // 代理断开/离线时回退到本地 ICS 镜像，保证界面可用
      if (this.ics) {
        const local = await this.ics.getRange(start, end);
        if (local.length || await this.ics.hasData()) {
          this.lastFetchFallback = true;
          return local;
        }
      }
      throw e;
    }
    const sorted = all.sort((a, b) => a.start.getTime() - b.start.getTime());
    this.cache?.setRange(calendarIds, start, end, maxResults, sorted, sorted.length >= maxResults);
    // 桌面端拉取后更新 vault 内的 ICS 镜像（保留尚未回写的本地日程）
    if (Platform.isDesktopApp && this.ics) {
      await this.ics.mergeRemote(sorted);
    }
    return sorted;
  }

  private async api(url: string): Promise<any> {
    const token = await this.auth.getAccessToken();
    const res = await httpJson(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error(res.data.error?.message ?? `API ${res.status}`);
    return res.data;
  }


  /** 拉取所有日历的全部历史日程（分页），用于 ICS 全量镜像 */
  async fetchAllEvents(calendarIds?: string[]): Promise<{ events: CalendarEvent[]; complete: boolean }> {
    const ids = calendarIds && calendarIds.length
      ? calendarIds
      : (await this.listCalendars()).map((c) => c.id);
    const map = new Map<string, CalendarEvent>();
    let complete = true;
    const timeMin = "2000-01-01T00:00:00.000Z";
    const timeMax = new Date(Date.now() + 730 * 86400000).toISOString();
    for (const id of ids) {
      let pageToken = "";
      for (let page = 0; page < 40; page++) {
        const params = new URLSearchParams({
          timeMin,
          timeMax,
          singleEvents: "true",
          orderBy: "startTime",
          maxResults: "2500",
          ...(pageToken ? { pageToken } : {}),
        });
        const data = await this.api(
          `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(id)}/events?${params}`,
        );
        for (const ev of data.items ?? []) {
          const uid = ev.iCalUID ?? ev.id;
          if (!uid) continue;
          map.set(uid, {
            id: ev.id ?? uid,
            title: ev.summary ?? "(无标题)",
            start: parseEventTime(ev.start),
            end: parseEventTime(ev.end),
            allDay: !ev.start.dateTime,
            location: ev.location,
            description: ev.description,
            htmlLink: ev.htmlLink,
            uid,
            calendarId: id,
          });
        }
        if (data.nextPageToken) {
          pageToken = data.nextPageToken;
          if (page === 39) complete = false;
        } else {
          break;
        }
      }
    }
    return {
      events: [...map.values()].sort((a, b) => a.start.getTime() - b.start.getTime()),
      complete,
    };
  }

  /** 创建日历事件（仅在已授权 calendar 写权限时可用） */
  async insertEvent(data: {
    title: string;
    start: string;
    end?: string;
    allDay?: boolean;
    description?: string;
    location?: string;
    uid?: string;
  }): Promise<string> {
    const token = await this.auth.getAccessToken();
    const body: any = {
      summary: data.title,
      description: data.description || "",
      location: data.location || "",
      ...(data.uid ? { iCalUID: data.uid } : {}),
    };
    if (data.allDay) {
      body.start = { date: data.start.slice(0, 10) };
      const end = data.end ? data.end.slice(0, 10) : this.nextDay(data.start.slice(0, 10));
      body.end = { date: end };
    } else {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const normalize = (s: string): string => {
        if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
        const d = new Date(s);
        return Number.isFinite(d.getTime()) ? d.toISOString() : s;
      };
      let end = data.end;
      if (!end) {
        const d = new Date(data.start);
        if (Number.isFinite(d.getTime())) {
          d.setHours(d.getHours() + 1);
          end = d.toISOString();
        }
      }
      body.start = { dateTime: normalize(data.start), timeZone: tz };
      body.end = { dateTime: normalize(end ?? data.start), timeZone: tz };
    }
    const res = await httpJson(
      `https://www.googleapis.com/calendar/v3/calendars/primary/events`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
    );
    if (!res.ok) throw new Error(`创建日程失败: ${res.status} ${res.data?.error?.message ?? ""}`);
    await this.cache?.invalidateAllRanges?.();
    return res.data?.id ?? "";
  }

  private nextDay(dateStr: string): string {
    const m = dateStr.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return dateStr;
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    d.setDate(d.getDate() + 1);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }
}

export class GoogleTasks {
  constructor(
    private auth: GoogleAuth,
    private cache?: GoogleCache,
  ) {}

  async listTaskLists(): Promise<Array<{ id: string; title: string }>> {
    if (this.cache) {
      await this.cache.init();
      if (!Platform.isDesktopApp) {
        await this.cache.ensureMobileSnapshot();
        return this.cache.getSnapshotTaskLists().map((l) => ({ id: l.listId, title: l.title }));
      }
    }
    const data = await this.api("https://tasks.googleapis.com/tasks/v1/users/@me/lists");
    return (data.items ?? []).map((l: any) => ({ id: l.id, title: l.title }));
  }

  /** 拉取全部任务列表及所有任务（含已完成，分页），用于持久化 */
  async fetchAllTasks(): Promise<Array<{ listId: string; title: string; items: TaskItem[] }>> {
    const lists = await this.listTaskLists();
    const out: Array<{ listId: string; title: string; items: TaskItem[] }> = [];
    for (const list of lists) {
      const items: TaskItem[] = [];
      let pageToken = "";
      for (let page = 0; page < 40; page++) {
        const params = new URLSearchParams({
          showCompleted: "true",
          showHidden: "true",
          maxResults: "100",
          ...(pageToken ? { pageToken } : {}),
        });
        const data = await this.api(
          `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(list.id)}/tasks?${params}`,
        );
        for (const t of data.items ?? []) {
          items.push({
            id: t.id,
            title: t.title ?? "(无标题)",
            due: t.due,
            notes: t.notes,
            completed: t.status === "completed",
          });
        }
        if (data.nextPageToken) pageToken = data.nextPageToken;
        else break;
      }
      out.push({ listId: list.id, title: list.title, items });
    }
    return out;
  }

  async openTasks(listId: string, force = false): Promise<TaskItem[]> {
    if (this.cache) {
      await this.cache.init();
      if (!Platform.isDesktopApp) {
        await this.cache.ensureMobileSnapshot();
        return this.cache.getSnapshotTasks(listId);
      }
      const cached = this.cache.getTasks(listId);
      if (!force && cached) return cached;
    }
    const data = await this.api(
      `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(listId)}/tasks?showCompleted=false&showHidden=false&maxResults=50`,
    );
    const items = (data.items ?? []).map((t: any) => ({
      id: t.id,
      title: t.title ?? "(无标题)",
      due: t.due,
      notes: t.notes,
      completed: t.status === "completed",
    }));
    this.cache?.setTasks(listId, items);
    return items;
  }

  /** 把带截止时间(due)的待办映射为日历事件，便于在时间视图中一起展示 */
  async dueEvents(start: Date, end: Date, force = false): Promise<CalendarEvent[]> {
    const lists = await this.listTaskLists();
    const out: CalendarEvent[] = [];
    for (const list of lists) {
      const tasks = await this.openTasks(list.id, force);
      for (const t of tasks) {
        if (!t.due) continue;
        // Google Tasks due 只有日期语义，取 YYYY-MM-DD 按本地零点解析
        const m = t.due.match(/^(\d{4})-(\d{2})-(\d{2})/);
        if (!m) continue;
        const day = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
        const next = new Date(day); next.setDate(next.getDate() + 1);
        if (day < end && next > start) {
          out.push({
            id: `task-${list.id}-${t.id}`,
            title: `☑ ${t.title}`,
            start: day,
            end: next,
            allDay: true,
            notes: t.notes,
            calendarId: `task:${list.id}`,
          });
        }
      }
    }
    return out;
  }

  /** 新建任务；due 传 YYYY-MM-DD */
  async insertTask(listId: string, data: { title: string; notes?: string; due?: string | null }): Promise<string> {
    const token = await this.auth.getAccessToken();
    const body: any = { title: data.title };
    if (data.notes) body.notes = data.notes;
    if (data.due) {
      const m = data.due.match(/^(\d{4})-(\d{2})-(\d{2})$/);
      if (m) body.due = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).toISOString();
    }
    const res = await httpJson(
      `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(listId)}/tasks`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
    );
    if (!res.ok) throw new Error(`创建任务失败: ${res.status}`);
    this.cache?.invalidateTasks(listId);
    return res.data?.id ?? "";
  }

  /** 更新任务字段（标题、备注、截止时间）；due 传 ISO 日期时间，null 清除 */
  async updateTask(
    listId: string,
    taskId: string,
    patch: { title?: string; notes?: string | null; due?: string | null },
  ): Promise<void> {
    const token = await this.auth.getAccessToken();
    const original = await this.api(
      `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(listId)}/tasks/${encodeURIComponent(taskId)}`,
    );
    const body: any = { ...original };
    if (patch.title !== undefined) body.title = patch.title;
    if (patch.notes !== undefined) body.notes = patch.notes ?? "";
    if (patch.due !== undefined) body.due = patch.due ?? undefined;
    const res = await httpJson(
      `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(listId)}/tasks/${encodeURIComponent(taskId)}`,
      {
        method: "PUT",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
    );
    if (!res.ok) throw new Error(`更新任务失败: ${res.status}`);
    this.cache?.invalidateTasks(listId);
  }

  async completeTask(listId: string, taskId: string): Promise<void> {
    const token = await this.auth.getAccessToken();
    // 先取原任务（需要保留 title 等字段）
    const original = await this.api(
      `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(listId)}/tasks/${encodeURIComponent(taskId)}`,
    );
    const res = await httpJson(
      `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(listId)}/tasks/${encodeURIComponent(taskId)}`,
      {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ...original, status: "completed" }),
      },
    );
    if (!res.ok) throw new Error(`完成任务失败: ${res.status}`);
    // 完成任务后让该列表的缓存失效，下次自动拉到最新
    this.cache?.invalidateTasks(listId);
  }

  private async api(url: string): Promise<any> {
    const token = await this.auth.getAccessToken();
    const res = await httpJson(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error(res.data.error?.message ?? `API ${res.status}`);
    return res.data;
  }
}
