import { randomUUID } from "node:crypto";
import { open, unlink } from "node:fs/promises";
import { join } from "node:path";
import { Widget, wrapIndex } from "./widgets.js";
import { T } from "./theme.js";
import { truncate } from "./text.js";

const formats = ["zip", "md", "json", "jsonl", "txt", "html"];
const filters = {
  includeThinking: "思考内容",
  includeTools: "工具调用与参数",
  includeToolOutput: "工具输出",
  includeSystem: "系统、开发者与注入消息",
  includeImages: "图片引用（仅名称，不下载原图）",
  includeSubagents: "子代理回执及相关工具（受工具选项限制）",
};
const defaults = Object.fromEntries(Object.keys(filters).map(key => [key, key === "includeImages"]));
const agentTools = new Set(["subagent", "subagent_fork", "send_message", "wait_agent", "list_agents", "list_subagent_models"]);

// A page cut is exclusive. Accept overlapping windows, but never turn a stuck
// cursor or an unexpected empty continuation into a successful partial export.
async function loadHistory(api, sessionId, signal) {
  const events = new Map();
  let beforeSeq;
  for (;;) {
    signal?.throwIfAborted();
    const request = { sessionId, maxMessages: 80 };
    if (beforeSeq != null) request.beforeSeq = beforeSeq;
    const page = await api.call("session.history", request, { signal });
    signal?.throwIfAborted();
    if (!Array.isArray(page?.events)) throw new Error("Host 未返回会话历史");
    let first = Infinity;
    for (const record of page.events) {
      const event = record?.event ?? record;
      if (!Number.isSafeInteger(event?.seq) || event.seq < 0) throw new Error("会话历史缺少有效序号");
      first = Math.min(first, event.seq);
      if (!events.has(event.seq)) events.set(event.seq, event);
    }
    if ((beforeSeq != null && first >= beforeSeq) || (page.hasMore && !page.events.length)) {
      throw new Error("历史分页没有前进，已停止导出，避免保存不完整记录");
    }
    if (!page.hasMore) return [...events.values()].sort((a, b) => a.seq - b.seq);
    beforeSeq = first;
  }
}

// Render only committed, recognized content. In particular, serializing the
// entire message would reintroduce filtered reasoning via the raw stream.
function transcript(events, opts) {
  const rows = [];
  const calls = new Map();
  const add = (role, text) => {
    if (typeof text === "string" && text) rows.push({ role, text });
  };
  function call(data) {
    const id = data.callId ?? data.id;
    if (id != null && calls.has(id)) return;
    if (id != null) calls.set(id, data.name);
    if (!opts.includeTools || (!opts.includeSubagents && agentTools.has(data.name))) return;
    const args = data.arguments ?? data.args ?? "";
    add("工具调用", `${data.name ?? "unknown"}\n${typeof args === "string" ? args : JSON.stringify(args, null, 2)}`);
  }
  function result(data) {
    const message = data.message ?? data;
    const id = message.toolCallId ?? message.source?.callId ?? data.callId;
    const tool = calls.get(id) ?? message.toolName ?? data.name;
    if (!opts.includeToolOutput || (!opts.includeSubagents && agentTools.has(tool))) return;
    parts("工具输出", message.content ?? data.result);
    add("工具错误", data.error?.reason);
  }
  function parts(role, content) {
    if (typeof content === "string") return add(role, content);
    if (!Array.isArray(content)) return;
    for (const block of content) {
      switch (block?.type) {
        case "text": add(role, block.text); break;
        case "reasoning": case "thinking": if (opts.includeThinking) add("思考", block.text); break;
        case "tool-call": call(block); break;
        case "tool-result": result(block); break;
        case "image": if (opts.includeImages) add(role, `[图片：${block.attachment?.name ?? "未命名"}]`); break;
        case "file": add(role, `[文件：${block.attachment?.name ?? "未命名"}]`); break;
      }
    }
  }
  function user(data) {
    const source = data.source?.kind ?? data.message?.source?.kind ?? "user";
    const content = data.content ?? data.message?.content;
    if (source === "user") parts("用户", content);
    else if (/^(subagent|team)/.test(source)) {
      if (opts.includeSubagents) parts("子代理", content);
    } else if (opts.includeSystem) parts("系统", content);
  }
  for (const { type, data = {} } of events) {
    const message = data.message ?? data;
    switch (type) {
      case "user/message": user(data); break;
      case "assistant/message": parts("助手", message.content); break;
      case "system/message": case "developer/message":
        if (opts.includeSystem) parts("系统", message.content);
        break;
      case "agent/inbox/spliced":
        if (data.target === "next-step") for (const inserted of data.inserted ?? []) user(inserted);
        break;
      case "tool/call": call(data); break;
      case "tool/result": result(data); break;
    }
  }
  return rows;
}

function serialize(sessionId, events, format, options) {
  if (format === "json") return JSON.stringify({ sessionId, events }, null, 2) + "\n";
  if (format === "jsonl") return events.map(event => JSON.stringify(event) + "\n").join("");
  const rows = transcript(events, { ...defaults, ...options });
  if (format === "html") {
    const escape = s => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    const body = rows.map(({ role, text }) => `<h2>${role}</h2><pre>${escape(text)}</pre>`).join("\n");
    return `<!doctype html><html lang="zh"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'"><title>会话记录</title><body>${body}</body></html>\n`;
  }
  if (format === "md") {
    // Literal transcripts: indented blocks prevent embedded HTML, links and
    // unmatched fences in message content from altering the exported document.
    return rows.map(({ role, text }) => `## ${role}\n\n${text.replace(/\r\n?/g, "\n").replace(/^/gm, "    ")}\n`).join("\n");
  }
  return rows.map(({ role, text }) => `${role}：\n${text}\n`).join("\n");
}

/** Resolve to an absolute local path. Never use a Host cwd, title or ID as a path. */
export async function exportSession(app, session, format = "zip", options = {}) {
  const id = session?.sessionId;
  if (typeof id !== "string" || !id) throw new Error("请选择要导出的会话");
  if (format === "markdown") format = "md";
  if (!formats.includes(format)) throw new Error("支持 zip、md、json、jsonl、txt、html");
  const { signal, includeDescendants = false, ...custom } = options;
  if (typeof includeDescendants !== "boolean" || Object.entries(custom).some(([k, v]) => !Object.hasOwn(filters, k) || typeof v !== "boolean")) {
    throw new Error("不支持的导出选项，筛选项必须为布尔值");
  }
  if (includeDescendants && format !== "zip") throw new Error("只有 ZIP 可以包含子代理独立日志");
  const filtered = Object.keys(custom).length > 0;
  if (filtered && !["md", "txt", "html"].includes(format)) throw new Error("ZIP、JSON 和 JSONL 为原始记录，不支持内容筛选");
  signal?.throwIfAborted();
  const path = join(process.cwd(), `session-${Date.now()}-${randomUUID().slice(0, 8)}.${format}`);
  let payload;
  if (format === "zip" || (format === "md" && !filtered)) {
    payload = await app.api.exportSession(id, format, { signal, includeDescendants });
    if (!Buffer.isBuffer(payload)) throw new Error("Host 未返回有效导出文件");
  } else {
    const events = await loadHistory(app.api, id, signal);
    payload = serialize(id, events, format, custom);
  }
  signal?.throwIfAborted();
  const file = await open(path, "wx", 0o600);
  try {
    try {
      await file.writeFile(payload, { signal });
    } finally {
      await file.close();
    }
    signal?.throwIfAborted();
  } catch (error) {
    await unlink(path).catch(() => {});
    throw error;
  }
  return path;
}

export class ExportPanel extends Widget {
  constructor(app, session) {
    super();
    this.app = app;
    this.session = session;
    this.format = "zip";
    this.sel = 0;
    this.options = { ...defaults, includeDescendants: false, localMarkdown: false };
  }

  rows() {
    const rows = [["format", `格式  ‹ ${this.format.toUpperCase()} ›`]];
    if (this.format === "zip") rows.push(["includeDescendants", "包含子代理独立日志"]);
    if (this.format === "md") rows.push(["localMarkdown", "本地筛选（关闭时使用 Host 原版 Markdown）"]);
    if (this.localText()) rows.push(...Object.entries(filters));
    rows.push(["save", "保存到本机"]);
    return rows;
  }

  localText() { return ["txt", "html"].includes(this.format) || (this.format === "md" && this.options.localMarkdown); }

  render(screen) {
    const rows = this.rows();
    this.w = Math.min(76, screen.w);
    this.h = Math.min(rows.length + 6, screen.h);
    this.x = Math.floor((screen.w - this.w) / 2);
    this.y = Math.floor((screen.h - this.h) / 2);
    const { x, y, w, h } = this;
    screen.fillRect(x, y, x + w - 1, y + h - 1, " ", { bg: T.BG2 });
    screen.box(x, y, x + w - 1, y + h - 1, { fg: T.ACCENT, bg: T.BG2 }, "导出会话");
    const line = (i, text, fg = T.TXT) => screen.text(x + 2, y + i, truncate(text.replace(/[\p{Cc}]/gu, " "), w - 4), { fg, bg: T.BG2 });
    const count = Math.max(1, h - 6);
    this.start = Math.max(0, this.sel - count + 1);
    rows.slice(this.start, this.start + count).forEach(([key, label], i) => {
      const selected = this.start + i === this.sel;
      const mark = Object.hasOwn(this.options, key) ? `[${this.options[key] ? "x" : " "}] ` : "";
      line(i + 1, `${selected ? "›" : " "} ${mark}${label}`, selected ? T.ACCENT : T.TXT);
    });
    if (h >= 7) {
      const hint = this.localText() ? "仅本会话消息；子代理独立日志仅 ZIP 支持。筛选不等于脱敏。"
        : this.format === "md" ? "Host 决定内容，可能含路径和工具输出。开启本地筛选可自选。"
        : "原始记录可能包含敏感信息，不支持筛选。仅 ZIP 支持附带子代理日志。";
      line(h - 4, this.error ?? hint, this.error ? T.ERR : T.WARN);
      line(h - 3, `本机目录：${process.cwd()}`, T.DIM);
      line(h - 2, this.controller ? "导出中… Esc 取消" : "←/→ 格式 · j/k 移动 · 空格切换 · Enter 保存 · Esc 取消", T.DIM);
    }
  }

  onKey(ev) {
    const key = ev.name === "char" ? ev.key : ev.name;
    if (key === "escape" || key === "q") { this.dispose(); this.app.closeOverlay(); return true; }
    if (this.controller) return true;
    const rows = this.rows();
    const [field] = rows[this.sel];
    this.error = null;
    if (["j", "down", "k", "up"].includes(key)) this.sel = wrapIndex(this.sel + (["j", "down"].includes(key) ? 1 : -1), rows.length);
    else if (["h", "l", "left", "right"].includes(key) || (field === "format" && ["space", " "].includes(key))) {
      this.format = formats[wrapIndex(formats.indexOf(this.format) + (["h", "left"].includes(key) ? -1 : 1), formats.length)];
      this.sel = 0;
    } else if (key === "enter" || (field === "save" && ["space", " "].includes(key))) void this.save();
    else if (["space", " "].includes(key)) this.options[field] = !this.options[field];
    this.app.redraw();
    return true;
  }

  onMouse(ev) {
    if (ev.kind !== "press" || ev.button !== 0 || !this.inside(ev.x, ev.y) || this.controller) return false;
    const row = ev.y - this.y - 1;
    if (row < 0 || row >= Math.max(1, this.h - 6)) return false;
    this.sel = this.start + row;
    return this.onKey({ name: "space" });
  }

  dispose() { this.controller?.abort(); }

  async save() {
    if (this.controller) return;
    const controller = this.controller = new AbortController();
    const options = { signal: controller.signal };
    if (this.format === "zip") options.includeDescendants = this.options.includeDescendants;
    if (this.localText()) for (const key of Object.keys(filters)) options[key] = this.options[key];
    try {
      const file = await exportSession(this.app, this.session, this.format, options);
      if (this.app.overlay === this) this.app.closeOverlay();
      this.app.toast(`已导出到本机：${file.replace(/\p{Cc}/gu, " ")}`);
    } catch (error) {
      if (!controller.signal.aborted) this.error = `导出失败：${error.message}`;
    } finally {
      this.controller = null;
      this.app.redraw();
    }
  }
}
