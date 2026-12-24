// Read-only view of already-observed Agent, job, and queue snapshots.
import { Widget, wrapIndex } from "./widgets.js";
import { T } from "./theme.js";
import { clean } from "./agent-data.js";
import { truncate } from "./text.js";

const TYPES = ["all", "agent", "job", "queue", "goal"];
const TYPE_NAMES = { all: "全部", agent: "Agent", job: "任务", queue: "队列", goal: "目标" };
const stateOf = item => clean(item?.activity ?? item?.status ?? item?.mode ?? "未知");
const source = value => value?.projections?.values ?? value?.projectionValues ?? {};
const validId = id => typeof id === "string" && id.length > 0 && id.length <= 256 && id === id.trim() && !/[\x00-\x1f\x7f-\x9f]/.test(id);
const keyOf = row => row?.key ?? `${row?.kind}:${row?.sessionId ?? ""}:${row?.parentSessionId ?? ""}:${row?.item?.id ?? row?.item?.jobId ?? row?.item?.requestId ?? ""}`;
const failed = item => item?.failed === true || ["failed", "error", "aborted"].includes(String(item?.status ?? "").toLowerCase());
const textOf = content => {
  if (typeof content === "string") return clean(content).replace(/\s+/g, " ").trim();
  if (!Array.isArray(content)) return "";
  return clean(content.filter(part => part?.type === "text").map(part => part.text ?? "").join(" ")).replace(/\s+/g, " ").trim();
};

/** Full-screen inventory. It only reads App snapshots and subagent.list; it
 * never sends prompts, interrupts work, or mutates the source rosters. */
export class TaskConsole extends Widget {
  constructor(app) {
    super({ w: app.screen.w, h: app.screen.h });
    this.app = app;
    this.kind = "all";
    this.sessionId = "*";
    this.sel = 0;
    this.scroll = 0;
    this.selectedKey = null;
    this.armedAction = null;
    this.rows = [];
    this.agentSnapshot = null;
    this.generation = 0;
    this.loading = false;
    this.error = null;
    this.rebuild();
  }

  relayout(x, y, w, h) { Object.assign(this, { x, y, w, h }); }
  dispose() { this.generation++; this.loading = false; }

  #sessions() {
    const ids = new Set((this.app.sessions ?? []).map(s => s?.sessionId).filter(Boolean));
    for (const map of [this.app.jobsBySession, this.app.queueBySession, this.app.projectionsBySession]) {
      if (map instanceof Map) for (const id of map.keys()) if (id) ids.add(id);
    }
    if (this.app.currentSession) ids.add(this.app.currentSession);
    return ["*", ...[...ids].sort((a, b) => {
      const sessions = this.app.sessions ?? [];
      const ai = sessions.findIndex(s => s.sessionId === a), bi = sessions.findIndex(s => s.sessionId === b);
      return (ai < 0 ? Infinity : ai) - (bi < 0 ? Infinity : bi) || a.localeCompare(b);
    })];
  }

  #sessionLabel(id) {
    if (id === "*") return "全部会话";
    const session = this.app.sessions?.find(s => s.sessionId === id);
    return clean(session?.projections?.values?.title ?? session?.title ?? id);
  }

  #collect() {
    const out = [];
    const seenAgents = new Set();
    const projected = this.app.projectionsBySession instanceof Map ? this.app.projectionsBySession : new Map();
    const sessions = this.app.sessions ?? [];
    const catalogs = new Map();
    for (const session of sessions) {
      if (!session?.sessionId) continue;
      const values = { ...source(session), ...(projected.get(session.sessionId) ?? {}) };
      if (Array.isArray(values.subagentCatalog)) catalogs.set(session.sessionId, values.subagentCatalog);
    }
    for (const [id, values] of projected) if (Array.isArray(values?.subagentCatalog)) catalogs.set(id, values.subagentCatalog);
    if (this.agentSnapshot && this.agentSessionId) catalogs.set(this.agentSessionId, this.agentSnapshot);

    const addAgents = (parentId, entries, depth = 1) => {
      if (!Array.isArray(entries) || depth > 12 || out.length > 512) return;
      for (const agent of entries) {
        if (!agent || typeof agent.id !== "string" || !agent.id || agent.kind === "diagnostic") continue;
        const key = `${parentId}\0${agent.id}`;
        if (seenAgents.has(key)) continue;
        seenAgents.add(key);
        out.push({ kind: "agent", key: `agent:${parentId}:${agent.id}`, sessionId: agent.id, parentSessionId: parentId, depth, item: agent,
          status: stateOf(agent), text: clean(agent.label ?? agent.name ?? agent.id), failed: failed(agent) });
        addAgents(agent.id, catalogs.get(agent.id), depth + 1);
      }
    };
    for (const [parentId, entries] of catalogs) addAgents(parentId, entries);

    const jobsBySession = this.app.jobsBySession instanceof Map ? this.app.jobsBySession : new Map();
    for (const [sessionId, jobs] of jobsBySession) for (const job of jobs ?? []) {
      if (job) out.push({ kind: "job", key: `job:${job.owner ?? sessionId}:${job.id ?? job.jobId ?? job.kind ?? "unknown"}`, sessionId: job.owner ?? sessionId, item: job, status: stateOf(job),
        text: clean(job.label ?? job.kind ?? job.id ?? "任务"), failed: failed(job) });
    }
    if (!jobsBySession.has(this.app.currentSession)) for (const job of this.app.jobs ?? []) {
      if (job) out.push({ kind: "job", key: `job:${job.owner ?? this.app.currentSession}:${job.id ?? job.jobId ?? job.kind ?? "unknown"}`, sessionId: job.owner ?? this.app.currentSession, item: job, status: stateOf(job),
        text: clean(job.label ?? job.kind ?? job.id ?? "任务"), failed: failed(job) });
    }

    const queueBySession = this.app.queueBySession instanceof Map ? this.app.queueBySession : new Map();
    for (const [sessionId, items] of queueBySession) for (const item of items ?? []) {
      if (item) out.push({ kind: "queue", key: `queue:${sessionId}:${item.id ?? item.requestId ?? "unknown"}`, sessionId, item, status: clean(item.placement ?? "排队"),
        text: textOf(item.message?.content) || clean(item.id ?? "排队消息"), failed: failed(item) });
    }
    if (!queueBySession.has(this.app.currentSession)) for (const item of this.app.queueItems ?? []) {
      if (item) out.push({ kind: "queue", key: `queue:${this.app.currentSession}:${item.id ?? item.requestId ?? "unknown"}`, sessionId: this.app.currentSession, item, status: clean(item.placement ?? "排队"),
        text: textOf(item.message?.content) || clean(item.id ?? "排队消息"), failed: failed(item) });
    }

    const goalData = this.app.goalData;
    const goal = goalData?.goal ?? goalData;
    if (goal && typeof goal === "object") out.push({ kind: "goal", key: `goal:${this.app.currentSession}:${goal.id ?? "unknown"}`, sessionId: this.app.currentSession,
      item: goal, status: clean(goal.phase ?? "未知"), text: clean(goal.objective ?? "自动持续目标"), failed: Boolean(goal.blockedReason) });
    return out;
  }

  rebuild() {
    const all = this.#collect();
    const previousKey = this.selected?.key ?? this.selectedKey;
    this.rows = all.filter(row => (this.kind === "all" || row.kind === this.kind)
      && (this.sessionId === "*" || row.sessionId === this.sessionId || row.parentSessionId === this.sessionId));
    this.rows.sort((a, b) => a.kind.localeCompare(b.kind) || String(a.sessionId ?? "").localeCompare(String(b.sessionId ?? "")) || keyOf(a).localeCompare(keyOf(b)));
    const retained = previousKey ? this.rows.findIndex(row => row.key === previousKey) : -1;
    if (retained >= 0) this.sel = retained;
    else this.sel = Math.max(0, Math.min(this.sel, this.rows.length - 1));
    this.selectedKey = this.rows[this.sel]?.key ?? null;
    const visible = Math.max(1, this.h - 4);
    if (this.sel < this.scroll) this.scroll = this.sel;
    else if (this.sel >= this.scroll + visible) this.scroll = this.sel - visible + 1;
    this.scroll = Math.max(0, Math.min(this.scroll, Math.max(0, this.rows.length - visible)));
    return this.rows;
  }

  get selected() { return this.rows[this.sel] ?? null; }

  #actionFor(row) {
    if (row?.kind === "agent") {
      const item = row.item;
      if (item?.kind === "diagnostic" || item?.mode !== "continuable" || !(item?.running === true || item?.activity === "running")) return null;
      if (!validId(row.parentSessionId) || !validId(item.id)) return null;
      return { kind: "interrupt", key: row.key, sessionId: row.parentSessionId, id: item.id, mode: item.mode };
    }
    if (row?.kind === "goal") {
      const goal = row.item;
      if (!validId(goal?.id) || !Number.isSafeInteger(goal?.revision) || goal.revision < 0 || !validId(row.sessionId)) return null;
      if (goal.phase === "active") return { kind: "pause", key: row.key, sessionId: row.sessionId, id: goal.id, revision: goal.revision };
      if (goal.phase === "paused") return { kind: "resume", key: row.key, sessionId: row.sessionId, id: goal.id, revision: goal.revision };
    }
    return null;
  }

  #sameAction(action) {
    const row = this.#collect().find(candidate => candidate.key === action?.key);
    if (!row || this.#actionFor(row)?.kind !== action.kind) return false;
    const fresh = this.#actionFor(row);
    return fresh?.id === action.id && fresh?.sessionId === action.sessionId
      && (action.kind === "interrupt" ? fresh.mode === action.mode : fresh.revision === action.revision);
  }

  async #executeAction(action) {
    if (!action || !this.#sameAction(action) || typeof this.app.api?.call !== "function") {
      this.armedAction = null;
      this.app.toast?.("活动项已变化或操作未受支持；请刷新后重试");
      this.app.redraw?.();
      return;
    }
    this.armedAction = null;
    try {
      if (action.kind === "interrupt") await this.app.api.call("subagent.interrupt", {
        parentSessionId: action.sessionId, childSessionId: action.id, mode: "continuable",
      });
      else await this.app.api.call(`goal.${action.kind}`, {
        sessionId: action.sessionId, ref: { id: action.id, revision: action.revision },
      });
      this.app.toast?.(action.kind === "interrupt" ? "已请求中断 Agent" : action.kind === "pause" ? "已请求暂停目标" : "已请求恢复目标");
      if (action.kind !== "interrupt" && action.sessionId === this.app.currentSession) {
        try { const result = await this.app.api.call("goal.get", { sessionId: action.sessionId }); this.app.goalData = result; } catch { /* retain last observed snapshot */ }
      }
      void this.refresh();
    } catch {
      this.app.toast?.("操作失败或 Host 不支持；原始错误已隐藏");
    } finally { this.rebuild(); this.app.redraw?.(); }
  }

  async refresh() {
    const sessionId = this.app.currentSession;
    if (!sessionId || this.loading || typeof this.app.api?.call !== "function") return;
    this.agentSessionId = sessionId;
    const generation = ++this.generation;
    this.loading = true; this.error = null; this.app.redraw?.();
    try {
      const result = await this.app.api.call("subagent.list", { parentSessionId: sessionId });
      if (generation !== this.generation || this.app.currentSession !== sessionId) return;
      this.agentSnapshot = result?.entries ?? result?.items ?? [];
      this.rebuild();
    } catch (error) {
      if (generation !== this.generation) return;
      this.error = clean(error?.message ?? error);
    } finally {
      if (generation === this.generation) { this.loading = false; this.app.redraw?.(); }
    }
  }

  #cycleSession(direction) {
    const sessions = this.#sessions();
    this.sessionId = sessions[wrapIndex(sessions.indexOf(this.sessionId) + direction, sessions.length)];
    this.sel = this.scroll = 0;
    this.rebuild();
  }

  async #jump() {
    const target = this.selected?.kind === "agent" ? this.selected.parentSessionId : this.selected?.sessionId;
    if (!target || typeof this.app.openSession !== "function") return;
    this.app.closeFullBuffer?.();
    await this.app.openSession(target);
  }

  onKey(ev) {
    if (ev.type === "text" && ev.text?.length === 1) return this.onKey({ type: "key", name: "char", key: ev.text });
    if (ev.type !== "key") return false;
    const key = ev.name === "char" ? (ev.shift ? ev.key?.toUpperCase() : ev.key) : ev.name;
    if (this.armedAction) {
      const action = this.armedAction;
      this.armedAction = null;
      if (key === "y") { void this.#executeAction(action); return true; }
      if (key === "escape" || key === "n") { this.app.redraw?.(); return true; }
    }
    switch (key) {
      case "escape": case "q": this.app.closeFullBuffer?.(); return true;
      case "up": case "k": this.sel = wrapIndex(this.sel - 1, this.rows.length); break;
      case "down": case "j": this.sel = wrapIndex(this.sel + 1, this.rows.length); break;
      case "pgup": this.sel = Math.max(0, this.sel - Math.max(1, this.h - 4)); break;
      case "pgdn": this.sel = Math.min(Math.max(0, this.rows.length - 1), this.sel + Math.max(1, this.h - 4)); break;
      case "s": this.#cycleSession(1); break;
      case "S": this.#cycleSession(-1); break;
      case "f": this.kind = TYPES[wrapIndex(TYPES.indexOf(this.kind) + 1, TYPES.length)]; this.sel = this.scroll = 0; this.rebuild(); break;
      case "1": case "2": case "3": case "4": this.kind = TYPES[Number(key) - 1]; this.sel = this.scroll = 0; this.rebuild(); break;
      case "r": void this.refresh(); break;
      case "enter": void this.#jump(); return true;
      case "x": {
        const action = this.#actionFor(this.selected);
        if (!action) { this.app.toast?.("此项没有明确支持的中断/暂停/恢复操作"); break; }
        this.armedAction = action;
        this.app.toast?.(`${action.kind === "interrupt" ? "中断 Agent" : action.kind === "pause" ? "暂停目标" : "恢复目标"}：再按 y 确认（Esc/n 取消）`);
        break;
      }
      default: return false;
    }
    this.selectedKey = this.selected?.key ?? null;
    this.rebuild(); this.app.redraw?.(); return true;
  }

  onMouse(ev) {
    if (ev.kind === "wheel-up" || ev.kind === "wheel-down") {
      this.sel = wrapIndex(this.sel + (ev.kind === "wheel-down" ? 1 : -1), this.rows.length);
      this.app.redraw?.(); return true;
    }
    if (ev.kind === "press" && ev.button === 0) {
      const index = this.scroll + ev.y - this.y - 2;
      if (index >= 0 && index < this.rows.length) { this.sel = index; this.selectedKey = this.selected?.key ?? null; void this.#jump(); }
      return true;
    }
    return false;
  }

  render(screen) {
    const { x, y, w, h } = this;
    if (w < 1 || h < 1) return;
    this.rebuild();
    screen.fillRect(x, y, x + w - 1, y + h - 1, " ", { bg: T.BG2 });
    const write = (line, text, fg = T.DIM) => { if (line >= 0 && line < h) screen.text(x + 1, y + line, truncate(text, w - 2), { fg }); };
    write(0, ` 任务 / Agent 只读控制台 · ${this.rows.length} 项${this.loading ? " · 刷新中…" : ""}`, T.ACCENT);
    write(1, ` 会话: ${this.#sessionLabel(this.sessionId)} · 类型: ${TYPE_NAMES[this.kind]}${this.error ? ` · 读取失败: ${this.error}` : ""}`, this.error ? T.WARN : T.DIM);
    const count = Math.max(0, h - 4);
    if (!this.rows.length) write(2, this.app.currentSession ? " 暂无匹配的 Agent、任务或队列项" : " 请先打开会话", T.FAINT);
    for (let i = 0; i < count; i++) {
      const index = this.scroll + i, row = this.rows[index];
      if (!row) break;
      const marker = row.kind === "agent" ? "◇" : row.kind === "job" ? "⚙" : "◷";
      const session = this.#sessionLabel(row.kind === "agent" ? row.parentSessionId : row.sessionId);
      const action = this.#actionFor(row);
      const failure = row.failed ? " · 失败/阻塞（详情隐藏）" : "";
      const line = `${marker} ${row.kind.toUpperCase()} ${row.status} · ${row.text} · ${session}${failure}${index === this.sel && action ? ` · x 再按 y ${action.kind}` : ""}`;
      screen.text(x + 1, y + 2 + i, truncate(line, w - 2), { fg: index === this.sel ? T.SELFG : row.kind === "agent" ? T.ACCENT : T.TXT, attrs: index === this.sel ? 1 : 0, bg: index === this.sel ? T.MENUSEL : undefined });
    }
    write(h - 1, " ↑↓选择 · Enter 来源会话 · x/y 二次确认中断/暂停/恢复 · s/S 会话 · 1-5 类型 · r 刷新 · q 返回", T.DIM);
  }
}

export function openTaskConsole(app) {
  const panel = new TaskConsole(app);
  app.openFullBuffer(panel);
  void panel.refresh();
  return panel;
}
