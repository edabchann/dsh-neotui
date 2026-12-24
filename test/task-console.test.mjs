import { test } from "node:test";
import assert from "node:assert/strict";
import { TaskConsole, openTaskConsole } from "../src/task-console.js";
import { SLASH_COMMANDS, isLocalCommand } from "../src/commands.js";
import { ChatView } from "../src/views.js";
import { Screen } from "../src/screen.js";

const key = (panel, name, extra = {}) => panel.onKey({ type: "key", name, ...extra });
const child = (id, extra = {}) => ({ id, name: id, mode: "continuable", activity: "running", ...extra });

function setup() {
  const calls = [];
  const app = {
    screen: new Screen(100, 18), currentSession: "root",
    sessions: [
      { sessionId: "root", title: "Root session" },
      { sessionId: "other", title: "Other session" },
    ],
    jobsBySession: new Map([
      ["root", [{ id: "j1", kind: "bash", label: "build root", status: "running" }]],
      ["other", [{ id: "j2", kind: "node", label: "build other", status: "completed" }]],
    ]),
    queueBySession: new Map([
      ["root", [{ id: "q1", placement: "queued", message: { content: [{ type: "text", text: "root queued prompt" }] } }]],
      ["other", [{ id: "q2", placement: "steering", message: { content: [{ type: "text", text: "other queued prompt" }] } }]],
    ]),
    projectionsBySession: new Map([["root", { subagentCatalog: [child("agent-root")] }]]),
    api: { async call(method, args) { calls.push({ method, args }); return { entries: [child("agent-live")] }; } },
    openFullBuffer(panel) { this.fullBuffer = panel; },
    closeFullBuffer() { this.closed = true; this.fullBuffer = null; },
    async openSession(id) { this.opened = id; this.currentSession = id; },
    redraw() {},
  };
  return { app, panel: new TaskConsole(app), calls };
}

function paint(panel, w = 100, h = 18) {
  const screen = new Screen(w, h);
  panel.relayout(0, 0, w, h);
  panel.render(screen);
  return screen.cells.map(row => row.map(cell => cell.ch).join("")).join("\n");
}

test("read-only console combines agent, job, and queue snapshots across sessions", async () => {
  const { panel, calls } = setup();
  const frame = paint(panel);
  assert.match(frame, /agent-root/);
  assert.match(frame, /build root/);
  assert.match(frame, /root queued prompt/);
  assert.match(frame, /build other/);
  assert.match(frame, /other queued prompt/);

  await panel.refresh();
  assert.deepEqual(calls, [{ method: "subagent.list", args: { parentSessionId: "root" } }]);
  assert.match(paint(panel), /agent-live/);
  assert.equal(calls.some(call => /prompt|interrupt|remove|delete/.test(call.method)), false);
});

test("type and session filters retain only the selected source rows", () => {
  const { panel } = setup();
  key(panel, "3");
  assert.ok(panel.rows.length > 0 && panel.rows.every(row => row.kind === "job"));
  assert.match(paint(panel), /build root/);
  assert.doesNotMatch(paint(panel), /root queued prompt/);

  key(panel, "s"); // all -> root session
  assert.equal(panel.sessionId, "root");
  assert.ok(panel.rows.every(row => row.sessionId === "root" || row.parentSessionId === "root"));
  key(panel, "4");
  assert.ok(panel.rows.every(row => row.kind === "queue"));
  assert.match(paint(panel), /root queued prompt/);
  assert.doesNotMatch(paint(panel), /other queued prompt/);
});

test("selected item jumps to its associated session without write calls", async () => {
  const { app, panel, calls } = setup();
  key(panel, "3");
  panel.sel = panel.rows.findIndex(row => row.item.id === "j2");
  key(panel, "enter");
  await Promise.resolve();
  assert.equal(app.closed, true);
  assert.equal(app.opened, "other");
  assert.deepEqual(calls, []);
});

test("console refresh drops stale results after current-session changes", async () => {
  const { app, panel } = setup();
  let resolve;
  app.api.call = () => new Promise(done => { resolve = done; });
  const pending = panel.refresh();
  app.currentSession = "other";
  resolve({ entries: [child("stale-agent")] });
  await pending;
  assert.equal(panel.agentSnapshot, null);
  assert.equal(panel.loading, false);
  assert.doesNotThrow(() => paint(panel, 1, 1));
});

test("/activity is advertised as a local command and opens the read-only console", async () => {
  const { app, calls } = setup();
  assert.equal(SLASH_COMMANDS.some(command => command.name === "/activity"), true);
  assert.equal(isLocalCommand("/activity"), true);
  const panel = openTaskConsole(app);
  assert.equal(app.fullBuffer, panel);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [{ method: "subagent.list", args: { parentSessionId: "root" } }]);
});

test("ChatView.send dispatches /activity locally instead of sending it to the Host", async () => {
  const { app, calls } = setup();
  ChatView.prototype.send.call({ app }, "/activity");
  assert.equal(app.fullBuffer instanceof TaskConsole, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [{ method: "subagent.list", args: { parentSessionId: "root" } }]);
});
