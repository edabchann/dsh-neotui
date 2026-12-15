// Ephemeral inbox: consume App hooks, never open a second event stream. Current
// work comes from snapshots; only observed changes belong in the recent log.
import { Widget, wrapIndex } from "./widgets.js";
import { fmtClock, truncate } from "./text.js";
import { clean, tokenLabel } from "./agent-data.js";
import { T } from "./theme.js";

const LIMIT = 80;
const label = value => clean(value).trim().slice(0, 240);
const jobStates = new Map([["running", "运行中"], ["stopping", "停止中"], ["completed", "完成"], ["failed", "失败"], ["killed", "已终止"]]);
const turnStates = new Map([["completed", "本轮完成"], ["error", "本轮失败"], ["aborted", "本轮中断"], ["max-tokens", "达到上限"], ["refusal", "拒绝"]]);
const tabs = ["全部", "待处理", "运行中", "最近", "用量"];

export class NotificationCenter {
  constructor(app) {
    this.app = app;
    this.recent = [];
    this.sessions = new Map(); // id → lightweight navigation/status metadata
    this.jobs = new Map(); // source session → last complete roster
    this.cursors = new Map();
    this.sequence = 0;
    this.unread = 0;
  }
  clear() { this.recent = []; this.unread = 0; }
  dispose() {
    this.clear(); this.sessions.clear(); this.jobs.clear(); this.cursors.clear();
  }
  open() {
    this.unread = 0;
    const panel = new NotificationPanel(this);
    this.app.openFullBuffer(panel);
    return panel;
  }
  #add(sessionId, title, { failed = false, time, kind = "session" } = {}) {
    this.recent.unshift({ id: `event:${++this.sequence}`, sessionId, title: label(title), failed, kind,
      time: Number.isFinite(time) ? time : Date.now(), group: 3 });
    if (this.recent.length > LIMIT) this.recent.pop();
    if (this.app.fullBuffer?.center !== this) this.unread = Math.min(LIMIT, this.unread + 1);
  }
  #session(id) {
    if (!this.sessions.has(id)) this.sessions.set(id, { id });
    return this.sessions.get(id);
  }
  #running(item, running) {
    if (typeof running !== "boolean") return;
    if (item.running !== undefined && item.running !== running) {
      this.#add(item.id, `${item.child ? "子代理" : "会话"} · ${running ? "开始运行" : "转为空闲"}`);
    }
    item.running = running;
  }
  onSessions(sessions) {
    for (const s of sessions ?? []) {
      if (!s?.sessionId) continue;
      const item = this.#session(s.sessionId);
      const values = s.projections?.values ?? s.projectionValues ?? {};
      item.title = label(values.title || s.title || item.title);
      item.child = s.origin === "subagent" || !!item.child;
      if (item.child && s.parentSessionId) item.parent = s.parentSessionId;
      if (values.tokenUsage) item.tokens = tokenLabel(values.tokenUsage);
      if (Array.isArray(values.subagentCatalog)) this.onAgents(item.id, values.subagentCatalog);
      this.#running(item, s.running);
    }
  }
  onAgents(sessionId, entries) {
    for (const child of entries ?? []) {
      if (!child?.id || child.id === sessionId || child.kind === "diagnostic" || child.mode === "external") continue;
      const item = this.#session(child.id);
      item.child = true; item.parent = sessionId;
      item.name = label(child.label || child.name || item.name);
      if (child.tokenUsage) item.tokens = tokenLabel(child.tokenUsage);
      if (child.activity === "running" || child.activity === "inactive") this.#running(item, child.activity === "running");
    }
  }
  #jobs(sessionId, jobs) {
    const prev = this.jobs.get(sessionId);
    const next = new Map();
    for (const job of jobs ?? []) {
      if (!job || !jobStates.has(job.status)) continue;
      const id = job.id ?? job.jobId ?? `${sessionId}:${next.size}`;
      const item = { id, sessionId: job.owner ?? sessionId, title: label(job.label || job.kind || id), status: job.status,
        time: job.startedAt, progress: label(job.progress) };
      next.set(id, item);
      const old = prev?.get(id);
      // Initial snapshots may contain a long history of finished jobs. Never
      // convert that history (or mere removal from a roster) into new alerts.
      if (prev && old?.status !== item.status && item.status !== "running") {
        this.#add(item.sessionId, `任务${jobStates.get(item.status)} · ${item.title}`, {
          time: job.finishedAt, failed: job.status === "failed", kind: "job",
        });
      }
    }
    this.jobs.set(sessionId, next);
  }
  #removeSession(id) {
    if (!id) return;
    const removed = new Set([id]);
    for (const item of this.sessions.values()) {
      if (item.child && this.#root(item.id, id) === id) removed.add(item.id);
    }
    for (const key of removed) {
      this.sessions.delete(key); this.jobs.delete(key); this.cursors.delete(key);
    }
    for (const roster of this.jobs.values()) {
      for (const job of roster.values()) if (removed.has(job.sessionId)) roster.delete(job.id);
    }
    // Only the newest `unread` entries were received since opening the panel.
    // Removing those must not turn older, already read entries back into alerts.
    const keep = row => !removed.has(row.sessionId);
    this.unread = this.recent.slice(0, this.unread).filter(keep).length;
    this.recent = this.recent.filter(keep);
  }
  onFrame(frame) {
    const id = frame.sessionId ?? this.app.currentSession;
    switch (frame.type) {
      case "host/session-removed": this.#removeSession(frame.sessionId); break;
      case "host/session-status": if (id) this.#running(this.#session(id), frame.running); break;
      case "host/agent-error": this.#add(id, `执行失败 · ${label(frame.message)}`, { failed: true }); break;
      case "stream/error": this.#add(frame.sessionId, `连接错误 · ${label(frame.message ?? frame.error?.message)}`, { failed: true }); break;
      case "session/jobs": this.#jobs(id, frame.jobs); break;
      case "session/queue":
        if (id) this.#session(id).queued = Array.isArray(frame.items) ? frame.items.length : 0;
        break;
      case "session/projection":
        if (!id) break;
        if (frame.key === "tokenUsage") this.#session(id).tokens = tokenLabel(frame.value);
        if (frame.key === "subagentCatalog" && Array.isArray(frame.value)) this.onAgents(id, frame.value);
        break;
      case "session/subscribed":
        // The API emits the snapshot cursor *before* replaying its records.
        if (Number.isFinite(frame.lastSeq)) this.cursors.set(id, frame.lastSeq);
        break;
      case "session/event": {
        const e = frame.event;
        if (e?.type !== "turn/end") break;
        if (Number.isFinite(e.seq)) {
          if (e.seq <= (this.cursors.get(id) ?? -1)) break;
          this.cursors.set(id, e.seq);
        }
        const reason = e.data?.reason?.kind ?? e.data?.reason;
        this.#add(id, turnStates.get(reason) ?? "本轮结束", { failed: reason === "error", time: e.time });
        break;
      }
    }
  }
  #root(id, stopAt) {
    const seen = new Set();
    while (id !== stopAt && this.sessions.get(id)?.child) {
      if (seen.has(id)) return null;
      seen.add(id);
      id = this.sessions.get(id).parent;
    }
    return id;
  }
  rows() {
    const app = this.app;
    const rows = [];
    // The existing queue is the sole authority, including locally answered
    // prompts that never get a matching /resolved frame. We cannot approve here.
    for (const prompt of [app.activePrompt, ...(app.promptQueue ?? [])]) {
      if (!prompt?.frame) continue;
      const { frame } = prompt;
      const approval = prompt.type === "approval/requested";
      rows.push({ id: `prompt:${prompt.key ?? frame.__rpcId ?? frame.approvalId ?? rows.length}`, sessionId: frame.sessionId,
        group: 1, title: approval ? `待审批 · ${label(frame.toolName || "工具请求")}` : "等待回答", kind: "prompt" });
    }
    for (const item of this.sessions.values()) {
      if (item.queued) rows.push({ id: `queue:${item.id}`, sessionId: item.id,
        group: 1, title: `排队消息 · ${item.queued} 条`, kind: "queue" });
    }
    const seen = new Set();
    for (const roster of this.jobs.values()) {
      for (const job of roster.values()) {
        if (!["running", "stopping"].includes(job.status)) continue;
        const id = `job:${JSON.stringify([job.sessionId, job.id])}`;
        if (seen.has(id)) continue;
        seen.add(id);
        rows.push({ ...job, id, group: 2, kind: "job",
          title: `任务${jobStates.get(job.status)} · ${job.title}${job.progress ? ` · ${job.progress}` : ""}` });
      }
    }
    const usage = [];
    for (const item of this.sessions.values()) {
      if (item.running) rows.push({ id: `active:${item.id}`, sessionId: item.id, group: 2, title: item.child ? "后台子代理 · 运行中" : "会话运行中" });
      if (item.tokens && item.tokens !== "—") usage.push({ id: `tokens:${item.id}`, sessionId: item.id, group: 4, title: `Token ${item.tokens}` });
    }
    if (app.currentSession && !usage.some(r => r.sessionId === app.currentSession)) {
      const tokens = tokenLabel(app.projections?.tokenUsage ?? app.tokenUsage);
      if (tokens !== "—") usage.unshift({ id: `tokens:${app.currentSession}`, sessionId: app.currentSession, group: 4, title: `Token ${tokens}` });
    }
    return [...rows, ...this.recent, ...usage].map(row => {
      const item = this.sessions.get(row.sessionId);
      return { ...row, target: this.#root(row.sessionId), child: item?.child,
        session: item?.name || item?.title || label(row.sessionId || "Host"), tokens: item?.tokens };
    });
  }
  async jump(row) {
    if (!row?.target) { this.app.toast?.("没有可跳转的关联会话"); return; }
    const app = this.app;
    app.closeFullBuffer();
    try {
      if (row.target !== app.currentSession) await app.openSession(row.target);
      if (app.currentSession === row.target && !app.fullBuffer) app.setTab?.(row.child ? "subagent" : ["job", "queue"].includes(row.kind) ? "tasks" : "chat");
    } catch (e) { app.toast?.(`跳转失败：${label(e.message)}`); }
  }
}

class NotificationPanel extends Widget {
  constructor(center) {
    super({ w: center.app.screen.w, h: center.app.screen.h });
    this.center = center;
    this.tab = this.scroll = 0;
    this.visible = [];
  }
  relayout(x, y, w, h) { Object.assign(this, { x, y, w, h }); }
  #list() {
    const rows = this.center.rows();
    const result = !this.tab ? rows : rows.filter(row => row.group === this.tab);
    if (!result.some(row => row.id === this.id)) this.id = result[0]?.id;
    return result;
  }
  render(screen) {
    const { x, y, w, h } = this;
    screen.fillRect(x, y, x + w - 1, y + h - 1, " ", { bg: T.BG2 });
    const line = (n, text, fg, attrs = 0) => {
      if (n >= 0 && n < h) screen.text(x, y + n, truncate(text, w), { fg, attrs });
    };
    const rows = this.#list();
    const count = Math.max(0, h - 4);
    const index = rows.findIndex(r => r.id === this.id);
    this.scroll = Math.max(0, Math.min(index, rows.length - count, Math.max(this.scroll, index - count + 1)));
    this.visible = rows.slice(this.scroll, this.scroll + count);
    line(0, ` 通知中心 · ${tabs[this.tab]}  ${index + 1}/${rows.length}  ·  仅本次连接已观察到的状态`, T.ACCENT, 1);
    line(1, " " + tabs.map((tab, i) => this.tab === i ? `[${tab}]` : tab).join("  "), T.TXT);
    if (!rows.length) line(2, this.tab === 4 ? " 暂无 Host 报告的 Token 用量" : " 暂无通知", T.DIM);
    this.visible.forEach((row, i) => {
      const sel = this.id === row.id;
      if (sel) screen.hline(x, x + w - 1, y + 2 + i, " ", { bg: T.MENUSEL });
      const time = Number.isFinite(row.time) ? `${fmtClock(row.time)} ` : "";
      const fg = row.failed ? T.ERR : row.group === 1 ? T.WARN : row.group === 2 ? T.OK : T.TXT;
      line(i + 2, ` ${sel ? "›" : " "} ${time}${row.title}  ·  ${row.session}`, fg, sel ? 1 : 0);
    });
    const selected = rows[index];
    if (selected) line(h - 2, ` ${selected.session} · ${clean(selected.target || "无关联会话")} · 会话 Token ${selected.tokens ?? "—"}`, T.DIM);
    line(h - 1, " Tab 分类 · ↑↓ 选择 · Enter 跳转 · c 清空最近 · Esc 返回", T.ACCENT);
  }
  onKey(ev) {
    const key = ev.type === "text" ? ev.text : ev.type === "key" && !ev.ctrl ? ev.name === "char" ? ev.key : ev.name : null;
    if (key === "escape") return false;
    if (key === "q") this.center.app.closeFullBuffer();
    else if (key === "c") this.center.clear();
    else if (["tab", "backtab", "left", "right"].includes(key)) {
      this.tab = wrapIndex(this.tab + (key === "left" || key === "backtab" || ev.shift ? -1 : 1), tabs.length);
      this.id = null; this.scroll = 0;
    } else {
      const rows = this.#list();
      const index = rows.findIndex(row => row.id === this.id);
      if (key === "enter" && index >= 0) void this.center.jump(rows[index]);
      if (["up", "down", "j", "k"].includes(key)) this.id = rows[wrapIndex(index + (key === "up" || key === "k" ? -1 : 1), rows.length)]?.id;
    }
    return true;
  }
  onMouse(ev) {
    if (ev.kind === "wheel-up" || ev.kind === "wheel-down") return this.onKey({ type: "key", name: ev.kind === "wheel-up" ? "up" : "down" });
    const row = this.visible[ev.y - this.y - 2];
    if (row && ev.kind === "press" && ev.button === 0) void this.center.jump(row);
    return true;
  }
}
