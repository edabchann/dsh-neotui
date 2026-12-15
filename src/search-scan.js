import { Worker } from "node:worker_threads";
import { cleanText, compileSearch, matchPage } from "./search-match.js";

const BATCH_PAGES = 8, PAGE_MESSAGES = 50, MAX_HITS = 2000;

function targets(app, scope) {
  const current = app.currentSession;
  const sessions = new Map((app.sessions ?? []).filter(s => s?.sessionId).map(s => [s.sessionId, s]));
  const archived = new Set(app.archivedSessionIds);
  if (scope === "current" && !current) throw new Error("未选择会话，请切换范围");
  if (current && !sessions.has(current)) sessions.set(current, { sessionId: current });
  if (scope === "archived") {
    // A workspace snapshot may still reference archives absent from session.list.
    for (const id of archived) if (!sessions.has(id)) sessions.set(id, { sessionId: id });
  }
  const cwd = sessions.get(current)?.cwd ?? app.launchCwd;
  if (scope === "directory" && !cwd) throw new Error("当前目录未知，请切换范围");
  const queue = [];
  let unknownDir = 0;
  for (const session of sessions.values()) {
    const { sessionId } = session;
    const hidden = archived.has(sessionId);
    if (scope === "current") {
      if (sessionId !== current) continue;
    } else {
      if (session.blank || (hidden && scope !== "archived")) continue;
      if (scope === "directory") {
        if (!session.cwd) unknownDir++;
        if (session.cwd !== cwd) continue;
      }
    }
    const title = session.projections?.values?.title || session.title || sessionId.slice(0, 10);
    queue.push({ sessionId, title, archived: hidden });
  }
  return { queue, unknownDir, cwd };
}

function regexPage(records, filter, limit, signal) {
  const worker = new Worker(new URL("./search-worker.js", import.meta.url), { workerData: { records, filter, limit } });
  const stop = () => void worker.terminate();
  signal.addEventListener("abort", stop, { once: true });
  let timer;
  return new Promise((resolve, reject) => {
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", () => reject(new Error("正则搜索已中断")));
    timer = setTimeout(() => reject(new Error("正则匹配超时，请简化表达式")), 1500);
  }).finally(() => {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
    stop();
  });
}

/** A query snapshots the session list once. Each batch visits at most eight
 * pages in round-robin order; continuation stores cursors, not page contents. */
export class SearchScan {
  constructor(app, options) {
    this.app = app;
    this.filter = compileSearch(options);
    const { queue, unknownDir, cwd } = targets(app, options.scope ?? "current");
    this.queue = queue;
    this.cwd = cwd;
    this.unknownDir = unknownDir;
    this.total = queue.length;
    this.pages = this.failures = this.undated = 0;
    this.hits = [];
    this.cancelled = false;
    this.capped = false;
  }

  get done() { return this.total - this.queue.length; }
  get loading() { return !!this.controller; }
  get hasMore() { return this.queue.length > 0 && !this.capped; }
  get warning() {
    return [
      this.capped && `达到 ${MAX_HITS} 条上限，请缩小范围`,
      this.unknownDir && `${this.unknownDir} 个会话目录未知`,
      this.undated && `${this.undated} 个内容块缺少日期`,
      this.failures && `${this.failures} 个会话读取失败：${this.lastError}`,
    ].filter(Boolean).join(" · ");
  }

  cancel() {
    if (!this.controller) return;
    this.controller.abort();
    this.controller = null;
    this.cancelled = true;
    this.app.redraw();
  }

  async loadMore() {
    if (this.loading || !this.hasMore) return;
    this.cancelled = false;
    this.controller = new AbortController();
    const { signal } = this.controller;
    // session.history has no transport abort. Discard its eventual response;
    // keep this cursor at the head so resuming cannot lose or duplicate hits.
    const stopped = new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    try {
      for (let page = 0; page < BATCH_PAGES && this.hasMore && !signal.aborted; page++) {
        const target = this.queue[0];
        const { sessionId, beforeSeq, title, archived } = target;
        this.app.redraw();
        try {
          const request = { sessionId, maxMessages: PAGE_MESSAGES };
          if (beforeSeq != null) request.beforeSeq = beforeSeq;
          const history = await Promise.race([this.app.api.call("session.history", request), stopped]);
          if (signal.aborted) return;
          if (!Array.isArray(history?.events)) throw new Error("历史格式无效");
          const unique = new Map();
          for (const item of history.events) {
            const seq = item?.event?.seq;
            if (!Number.isFinite(seq)) throw new Error("历史缺少序号");
            if (beforeSeq == null || seq < beforeSeq) unique.set(seq, item);
          }
          const records = [...unique.values()].sort((a, b) => b.event.seq - a.event.seq);
          // The adapter can return an empty page instead of throwing if a
          // backward request fails. Never label that session fully searched.
          if (!records.length && (history.hasMore || beforeSeq != null)) throw new Error("历史分页未推进");
          const limit = MAX_HITS - this.hits.length;
          const result = this.filter.regex
            ? await regexPage(records, this.filter, limit, signal)
            : matchPage(records, this.filter, limit);
          if (signal.aborted) return;
          this.pages++;
          this.undated += result.undated;
          for (const hit of result.hits) this.hits.push({ ...hit, sessionId, title, archived });
          this.queue.shift();
          if (history.hasMore) this.queue.push({ ...target, beforeSeq: records.at(-1).event.seq });
          this.capped = !!result.truncated || (this.hits.length >= MAX_HITS && this.queue.length > 0);
        } catch (error) {
          if (signal.aborted) return;
          this.failures++;
          this.lastError = cleanText(`${title} · ${error?.message ?? error}`);
          this.queue.shift();
        }
      }
    } finally {
      if (!signal.aborted) {
        this.controller = null;
        this.app.redraw();
      }
    }
  }
}
