// Read-only Agent snapshots. Never switch the App's active session/follower.
import { fmtClock, fmtDuration } from "./text.js";

const valid = n => Number.isFinite(n) && n >= 0;
const local = entry => entry.mode === "continuable" || entry.mode === "one-shot";
export const clean = value => String(value ?? "").replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
export const agentName = row => clean(row.name || row.label || row.id);
export const address = row => ({ parentSessionId: row.parentId, childSessionId: row.id, mode: row.mode });

// DSH tokenUsage has four disjoint buckets. Do not count a missing bucket
// as zero, or add cache reads a second time to an inclusive inputTokens.
export function tokenLabel(usage) {
  if (!usage) return "—";
  if (valid(usage.totalTokens)) return String(usage.totalTokens);
  const parts = [usage.uncachedInputTokens, usage.outputTokens, usage.cacheReadTokens, usage.cacheWriteTokens];
  if (parts.every(valid)) return String(parts.reduce((a, b) => a + b));
  if (valid(usage.inputTokens) && valid(usage.outputTokens)) return String(usage.inputTokens + usage.outputTokens);
  return [usage.inputTokens, ...parts].map((v, i) => valid(v) ? ["入", "未缓存入", "出", "缓存读", "缓存写"][i] + v : "").filter(Boolean).join(" ") || "—";
}

export function duration(row, now = Date.now()) {
  const timing = row.timing;
  if (!valid(timing?.settledMs)) return "—";
  if (!timing.active) return fmtDuration(timing.settledMs);
  // An abandoned open turn can survive a Host restart. Only a confirmed
  // running Agent accrues wall time beyond the projection's last event.
  const end = row.running ? now : timing.active.through;
  if (!valid(end) || !valid(timing.active.since)) return "—";
  return fmtDuration(timing.settledMs + Math.max(0, end - timing.active.since));
}

function messageText(content) {
  if (typeof content === "string") return clean(content.slice(0, 1200));
  if (!Array.isArray(content)) return "";
  return clean(content.filter(p => p?.type === "text").map(p => p.text).join(" ").slice(0, 1200));
}

export function summarizeAgent(entry, history) {
  const p = history?.projections?.values ?? history?.projections ?? {};
  const timing = p.subagentTiming;
  const tools = new Map(), log = [];
  let lastTime, reason;
  const events = history?.events ?? history?.records;
  for (const record of Array.isArray(events) ? events : []) {
    const event = record?.event ?? record;
    if (!event || event.seq < p.subagent?.seq) continue; // skip fork seed
    const d = event.data ?? {};
    const time = valid(event.time) ? fmtClock(event.time) + " " : "";
    if (valid(event.time)) lastTime = event.time;
    let text;
    switch (event.type) {
      case "turn/start": reason = undefined; tools.clear(); text = "开始执行"; break;
      case "step/start": tools.clear(); text = `步骤 ${d.step ?? ""}`; break;
      case "step/end": tools.clear(); break;
      case "user/message": text = `› ${messageText(d.content ?? d.message?.content) || "收到消息"}`; break;
      case "assistant/message": {
        const answer = messageText(d.message?.content ?? d.content);
        if (answer) text = `‹ ${answer}`;
        break;
      }
      case "tool/call": {
        const name = clean(d.name) || "工具";
        tools.set(d.callId ?? d.id, name);
        text = `调用 ${name}`;
        break;
      }
      case "tool/result": {
        const id = d.message?.source?.callId ?? d.callId;
        const error = d.error || d.message?.content?.some?.(p => p?.isError);
        text = `${tools.get(id) ?? "工具"} ${error ? "失败" : "返回"}`;
        tools.delete(id);
        break;
      }
      case "turn/end":
        tools.clear();
        reason = d.reason?.kind ?? d.reason;
        text = `本轮结束 ${clean(reason)}`;
        break;
    }
    if (text) log.push(time + clean(text).trim());
  }
  const running = entry.activity === "running" || entry.running === true;
  const closed = { completed: "本轮完成", aborted: "已中断", error: "执行失败", "max-tokens": "达到上限", refusal: "拒绝" };
  const status = running ? "运行中" : timing?.lastTurnCompleted === true ? "本轮完成"
    : Object.hasOwn(closed, reason) ? closed[reason] : entry.activity === "inactive" || entry.running === false ? "空闲" : "未知";
  const last = lastTime ?? timing?.lastTurnEndedAt ?? timing?.active?.through ?? entry.updatedAt;
  return {
    running, status, timing, tokens: tokenLabel(p.tokenUsage ?? entry.tokenUsage),
    tool: running && tools.size ? [...tools.values()].join(", ") : "—",
    recent: log.at(-1) ?? (valid(last) ? fmtClock(last) : "—"), log: log.slice(-100),
  };
}

async function catalog(api, parentSessionId) {
  const result = await api.call("subagent.list", { parentSessionId });
  const entries = result?.entries ?? result?.items;
  if (!Array.isArray(entries)) throw new Error("Host 未提供子代理目录");
  if (api.current && result.parentAvailable === false) throw new Error("会话不可用或需要迁移");
  return entries;
}

async function readChild(api, row, alive) {
  if (!local(row) || row.kind === "diagnostic") {
    row.status = row.mode === "external" ? "外部任务" : "不可用";
    row.warning = row.mode === "external" ? "外部任务没有本地历史" : `只读：${clean(row.reason ?? row.mode ?? "未知模式")}`;
    return;
  }
  let history, projections;
  try {
    history = await api.call("subagent.history", { ...address(row), maxMessages: 32 });
    if (!alive()) return;
    if (!history) throw new Error("Host 未提供历史快照");
    projections = history?.projections?.values ?? history?.projections;
    if (api.current && projections?.subagentTiming?.active && row.activity !== "running" && api.streamOnce) {
      // The status event may predate the client's connection. Do not assume
      // that an open durable turn implies a live execution.
      const state = await api.streamOnce("session/observeState", { request: { sessionId: row.id } });
      if (typeof state?.running !== "boolean") throw new Error("Host 未提供活动状态");
      row.activity = state.running ? "running" : "inactive";
    }
  } catch (e) {
    row.warning = `${history ? "状态" : "历史"}不可用：${clean(e.message)}`;
    if (history) row.activity = undefined;
  }
  if (!alive()) return;
  Object.assign(row, summarizeAgent(row, history));
  // Modern follow snapshots already include the immediate catalog. Older
  // hosts may only expose it via subagent.list. A bad branch is not fatal.
  if (row.hasChildren === false) return;
  try {
    row.children = Array.isArray(projections?.subagentCatalog) ? projections.subagentCatalog : await catalog(api, row.id);
  } catch (e) { row.warning ||= `子目录不可用：${clean(e.message)}`; }
}

/** Bound both fan-out and total reads. Prepare siblings in parallel but emit
 * stable catalog pre-order, retaining the immediate parent for every RPC. */
export async function readAgentTree(api, root, alive = () => true) {
  const seen = new Set([root]);
  const rows = [];
  let limited = false;
  async function visit(parentId, entries, depth) {
    for (let i = 0; i < entries.length && alive(); i += 4) {
      const batch = [];
      for (const entry of entries.slice(i, i + 4)) {
        if (seen.size > 64) { limited = true; break; }
        if (typeof entry?.id !== "string" || !entry.id || seen.has(entry.id)) continue;
        seen.add(entry.id);
        const activity = entry.activity ?? (api.runningSessions?.has(entry.id) ? "running" : undefined);
        batch.push({ ...entry, parentId, depth, activity, children: undefined });
      }
      await Promise.all(batch.map(row => readChild(api, row, alive)));
      for (const row of batch) {
        if (!alive()) return;
        rows.push(row);
        const children = row.children;
        delete row.children;
        if (children?.length) await visit(row.id, children, depth + 1);
      }
      if (limited) return;
    }
  }
  await visit(root, await catalog(api, root), 1);
  return { rows, limited };
}
