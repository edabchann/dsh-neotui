import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import { AgentPanel } from "../src/agent-panel.js";
import { duration, readAgentTree, summarizeAgent, tokenLabel } from "../src/agent-data.js";
import { Screen } from "../src/screen.js";

const child = (id, extra = {}) => ({ id, name: id, mode: "continuable", activity: "running", ...extra });
const event = (type, data, seq = 1) => ({ event: { type, data, seq, time: 1000 + seq } });
const history = (subagentCatalog = [], events = []) => ({
  events, projections: { values: { subagentCatalog, subagentTiming: { settledMs: 5600 }, tokenUsage: { outputTokens: 13 } } },
});
const key = (panel, name) => panel.onKey({ type: "key", name });
const char = (panel, key) => panel.onKey({ type: "key", name: "char", key, text: key });
const text = (panel, text) => panel.onKey({ type: "text", text });
function paint(panel, w = 100, h = 20) {
  const screen = new Screen(w, h);
  panel.relayout(0, 0, w, h);
  panel.render(screen);
  return screen.cells.map(line => line.map(c => c.ch).join("")).join("\n");
}
function setup(t, call) {
  const calls = [], notices = [];
  const app = { currentSession: "root", screen: new Screen(100, 20), redraws: 0,
    api: { call(name, args) { calls.push({ name, args }); return call(name, args); } },
    toast(msg) { notices.push(msg); }, redraw() { this.redraws++; },
  };
  const panel = new AgentPanel(app);
  t.after(() => panel.dispose());
  return { app, panel, calls, notices };
}

test("Agent metrics only use reported facts; parallel tools settle by call id", () => {
  assert.equal(tokenLabel(null), "—");
  assert.equal(tokenLabel({ outputTokens: null }), "—");
  assert.equal(tokenLabel({ outputTokens: 0 }), "出0");
  assert.equal(tokenLabel({ uncachedInputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 }), "10");
  assert.equal(tokenLabel({ inputTokens: 30, outputTokens: 14, cacheReadTokens: 20 }), "44");
  assert.equal(duration({}, 1000), "—");
  const timing = { settledMs: 1000, active: { since: 2000, through: 3000 } };
  assert.equal(duration({ timing, running: true }, 5000), "4秒");
  assert.equal(duration({ timing, running: false }, 5000), "2秒");
  const events = [event("user/message", { content: "fork context" }), event("tool/call", { name: "read", callId: "1" }, 2),
    event("tool/call", { name: "write", callId: "2" }, 3), event("tool/result", { message: { source: { callId: "2" } } }, 4)];
  const record = history([], events);
  record.projections.values.subagent = { seq: 2 };
  const summary = summarizeAgent(child("a"), record);
  assert.equal(summary.tool, "read");
  assert.match(summary.recent, /write 返回/);
  assert.doesNotMatch(summary.log.join(""), /fork context/);
  events.push(event("turn/end", { reason: { kind: "aborted" } }, 5));
  const ended = summarizeAgent(child("a", { activity: "inactive" }), record);
  assert.equal(ended.tool, "—");
  assert.equal(ended.status, "已中断");
});

test("tree retains immediate parents, skips cycles, supports old catalogs and partial failures", async t => {
  const { panel, calls } = setup(t, async (method, args) => {
    if (method === "subagent.list") {
      if (args.parentSessionId === "root") return { items: [child("a", { mode: "one-shot" }), child("b"), child("ext", { mode: "external" })] };
      if (args.parentSessionId === "a") return { entries: [child("nested"), child("root")] };
      throw new Error("no catalog");
    }
    if (args.childSessionId === "a") return { events: [] };
    if (args.childSessionId === "b") throw new Error("history blocked");
    return history([child("a")]);
  });
  await panel.load();
  assert.deepEqual(panel.rows.map(r => [r.id, r.parentId, r.depth]), [["a", "root", 1], ["nested", "a", 2], ["b", "root", 1], ["ext", "root", 1]]);
  assert.equal(calls.some(c => c.args.childSessionId === "ext"), false);
  assert.match(paint(panel), /历史不可用：history blocked/);
  assert.match(paint(panel), /外部任务没有本地历史/);
  char(panel, "i"); char(panel, "x"); char(panel, "y");
  assert.equal(panel.inputMode, false);
  assert.equal(calls.some(c => /prompt|interrupt/.test(c.name)), false);
});

test("Agent independent detail and monitor retain selection, scroll and fit narrow screens", async t => {
  const { panel, app } = setup(t, async (method, args) => method === "subagent.list" ? { entries: [child("alpha"), child("gamma")] }
    : history(args.childSessionId === "alpha" ? [child("beta")] : [], [
      event("assistant/message", { message: { content: [{ type: "reasoning", text: "not shown" }, { type: "text", text: "你好".repeat(160) }] } }),
      event("tool/call", { name: "bash", callId: "tool1" }),
    ]));
  await panel.load();
  assert.match(paint(panel), /运行中.*5秒.*Token 出13/);
  char(panel, " "); key(panel, "down"); text(panel, " "); text(panel, "m");
  const monitor = paint(panel);
  assert.match(monitor, /alpha.*│.*beta/);
  assert.match(monitor, /工具 bash.*│.*工具 bash/);
  assert.doesNotMatch(monitor, /gamma|not shown/);
  key(panel, "enter");
  assert.equal(panel.mode, "detail");
  assert.match(paint(panel, 50, 12), /alpha → beta/);
  key(panel, "up"); assert.ok(panel.offset > 0);
  await panel.refresh(); assert.equal(panel.selectedId, "beta");
  assert.equal(app.currentSession, "root");
  assert.equal(key(panel, "escape"), true); assert.equal(panel.mode, "monitor");
  assert.match(paint(panel, 30, 10), /beta/);
  key(panel, "escape"); assert.equal(panel.mode, "tree");
  assert.equal(key(panel, "escape"), false);
  key(panel, "down"); assert.match(paint(panel, 54, 6), /gamma/);
  assert.doesNotThrow(() => paint(panel, 1, 1));
});

test("steer and interrupt target only selected immediate child, with explicit no/default and yes", async t => {
  let entries = [child("parent")];
  const { panel, calls } = setup(t, async (method, args) => {
    if (method === "subagent.list") return { entries };
    if (method === "subagent.history") return history(args.childSessionId === "parent" ? [child("target")] : []);
    return { accepted: true };
  });
  await panel.load(); key(panel, "down"); key(panel, "enter");
  char(panel, "i"); text(panel, "请继续"); char(panel, "x"); key(panel, "enter"); key(panel, "enter"); await tick();
  const sent = calls.filter(c => c.name === "subagent.prompt");
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].args, { parentSessionId: "parent", childSessionId: "target", mode: "continuable", delivery: "steer",
    content: [{ type: "text", text: "请继续x" }], clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
  text(panel, "x"); assert.match(paint(panel), /确认中断 target/);
  key(panel, "enter"); panel.onKey({ type: "paste", text: "y" }); char(panel, "n");
  assert.equal(calls.some(c => c.name === "subagent.interrupt"), false);
  char(panel, "x"); char(panel, "y"); char(panel, "y"); await tick();
  const stopped = calls.filter(c => c.name === "subagent.interrupt");
  assert.deepEqual(stopped, [{ name: "subagent.interrupt", args: { parentSessionId: "parent", childSessionId: "target", mode: "continuable" } }]);
  text(panel, "x"); entries = [child("replacement")]; await panel.refresh(); text(panel, "y");
  assert.equal(calls.filter(c => c.name === "subagent.interrupt").length, 1);
});

test("late reads after a root change or disposal do not touch UI or start further work", async t => {
  let resolve;
  const { panel, app, calls } = setup(t, async (method, args) => {
    if (args.parentSessionId === "root") return new Promise(done => { resolve = done; });
    return { entries: [] };
  });
  const late = panel.load(); app.currentSession = "other";
  await panel.load(); resolve({ entries: [child("stale")] }); await late;
  assert.equal(calls.length, 2); assert.deepEqual(panel.rows, []);
  assert.match(paint(panel), /当前会话没有子代理/);
  assert.ok(panel.refreshTimer); assert.equal(panel.refreshTimer.hasRef(), false);
  app.currentSession = "root"; const pending = panel.load(); panel.dispose();
  resolve({ entries: [child("afterClose")] }); await pending;
  assert.equal(panel.refreshTimer, null); assert.equal(app.redraws, 1);
  app.currentSession = null; await panel.load(); assert.match(paint(panel), /请先打开会话/);
});

test("read bounds and passive current-host state checks", async () => {
  let active = 0, peak = 0, checked = 0;
  const result = await readAgentTree({ current: true,
    async call(method) {
      if (method === "subagent.list") return { entries: Array.from({ length: 80 }, (_, i) => child(String(i), { activity: "inactive" })) };
      peak = Math.max(++active, peak); await tick(); active--;
      return { projections: { values: { subagentTiming: { settledMs: 0, active: { since: 0, through: 2 } }, subagentCatalog: [] } }, events: [] };
    },
    async streamOnce(method) { checked++; assert.equal(method, "session/observeState"); return { running: true }; },
  }, "root", () => true);
  assert.equal(result.rows.length, 64); assert.ok(result.limited); assert.ok(peak <= 4);
  assert.equal(checked, 64); assert.ok(result.rows.every(r => r.running));
});

test("catalog retries and failed sends never replay nor drop a spaced draft", async t => {
  let offline = true;
  const { panel, notices, calls } = setup(t, async method => {
    if (offline) throw new Error("离线");
    if (method === "subagent.list") return { entries: [child("A", { name: "alpha" }), child("B")] };
    if (method === "subagent.history") return history();
    throw new Error("无权限");
  });
  await panel.load(); assert.match(paint(panel), /目录不可用：离线/);
  offline = false; await panel.refresh(); paint(panel);
  panel.onMouse({ kind: "press", button: 0, x: 2, y: 2 });
  assert.equal(panel.mode, "detail");
  char(panel, "i"); text(panel, "check"); text(panel, " "); text(panel, "again");
  assert.match(paint(panel), /补充给 alpha · A/);
  key(panel, "enter"); await tick(); await panel.refresh();
  assert.match(notices.at(-1), /无权限/);
  assert.equal(panel.action.input.value, "check again");
  assert.equal(calls.filter(c => c.name === "subagent.prompt").length, 1);
  key(panel, "escape"); assert.equal(panel.inputMode, false);
});
