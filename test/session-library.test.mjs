import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

// Theme initialization also reads DSH_HOME, so isolate it before imports.
const root = resolve(tmpdir());
const home = mkdtempSync(join(root, "neotui-library-"));
process.env.DSH_HOME = home;
delete process.env.DSH_TUI_INCOGNITO;
after(() => {
  assert.equal(dirname(home), root);
  assert.ok(home.startsWith(join(root, "neotui-library-")));
  rmSync(home, { recursive: true, force: true });
});
const { SessionLibrary, SessionLibraryState } = await import("../src/session-library.js");
const { Screen } = await import("../src/screen.js");
const { savePrivacySettings } = await import("../src/config.js");

function setup(base) {
  const session = (sessionId, title, fields = {}) => ({ sessionId, projections: { values: { title } }, ...fields });
  const app = {
    screen: new Screen(95, 14), api: { base }, currentSession: "a",
    workspaceItems: [{ title: "项目", sessionIds: ["a", "c", "sub", "archived"] }],
    archivedSessionIds: ["archived"],
    sessions: [session("a", "React Panel"), session("b", "RPL", { running: true }),
      session("c", "调试笔记", { running: true }), session("sub", "子代理", { origin: "subagent" }),
      session("blank", "草稿", { blank: true }), session("archived", "已归档")],
    toast(message) { this.message = message; }, redraw() {},
    closeOverlay() { this.overlay = null; },
    openSession(id) { this.currentSession = id; this.sessionLibrary.visit(id); },
  };
  const state = app.sessionLibrary = new SessionLibraryState(app);
  const panel = app.overlay = new SessionLibrary(app);
  const key = name => panel.onKey(name.length === 1 ? { type: "text", text: name } : { type: "key", name });
  const paste = text => panel.onKey({ type: "paste", text });
  const ids = () => panel.rows().map(row => row.id);
  const render = () => {
    panel.render(app.screen);
    return app.screen.cells.map(row => row.map(c => c.ch).join("")).join("\n");
  };
  return { app, state, panel, key, paste, ids, render };
}

test("library uses sidebar visibility, live fuzzy ranking, workspace and status intersections", () => {
  const { key, ids, app, paste, render } = setup("filters");
  assert.deepEqual(ids(), ["a", "b", "c"]);
  key("/"); paste("rpl");
  assert.deepEqual(ids(), ["b", "a"]);
  key("escape"); key("w"); key("s");
  assert.deepEqual(ids(), ["c"]);
  app.sessions[2].running = false;
  assert.match(render(), /没有匹配/);
  key("s"); assert.deepEqual(ids(), ["a", "c"]);
  key("c"); key("/"); paste("调记"); key("enter");
  assert.deepEqual(ids(), ["c"]);
  key("enter"); assert.equal(app.currentSession, "c"); assert.equal(app.overlay, null);
});

test("pins are stable, bookmarks follow id, tags are editable, metadata survives restart and is Host-scoped", () => {
  const { app, key, state, ids, paste, panel, render } = setup("https://example.invalid/private-endpoint");
  key("j"); key("p"); key("f"); key("t"); paste("UI，待办 UI"); key("enter");
  assert.deepEqual(ids(), ["b", "a", "c"]);
  assert.equal(state.badge("b"), "↑★ ");
  assert.match(render(), /↑★ RPL  #UI  #待办/);
  assert.deepEqual(state.sortPinned(app.sessions.slice(0, 3)).map(s => s.sessionId), ["b", "a", "c"]);
  assert.equal(app.sessions[0].sessionId, "a");
  panel.onKey({ type: "key", name: "char", key: "f", shift: true });
  assert.deepEqual(ids(), ["b"]);
  key("F"); key("#"); paste("ui"); key("enter");
  assert.deepEqual(ids(), ["b"]);
  const stored = new SessionLibraryState(app);
  assert.deepEqual(stored.get("b"), { pinned: true, starred: true, tags: ["UI", "待办"] });
  assert.doesNotMatch(readFileSync(join(home, "tui-sessions.json"), "utf8"), /private-endpoint|React Panel/);
  key("t"); panel.onKey({ type: "key", name: "char", key: "u", ctrl: true }); key("enter");
  assert.deepEqual(ids(), []);
  app.api.base = "another-host";
  assert.equal(state.get("b").starred, false);
});

test("incognito is memory only, including transitions; concurrent edits merge under the local lock", () => {
  const { app, state } = setup("privacy");
  const other = new SessionLibraryState(app);
  other.snapshot(); state.togglePin("a"); other.toggleStar("a");
  const before = readFileSync(join(home, "tui-sessions.json"), "utf8");
  assert.equal(savePrivacySettings({ incognito: true }), true);
  try {
    assert.equal(state.get("a").pinned, false);
    state.setTags("b", "私密"); state.visit("b");
    assert.deepEqual(state.get("b").tags, ["私密"]);
    assert.deepEqual(new SessionLibraryState(app).snapshot().recent, []);
    assert.equal(readFileSync(join(home, "tui-sessions.json"), "utf8"), before);
  } finally { assert.equal(savePrivacySettings({ incognito: false }), true); }
  state.visit("a");
  assert.equal(state.badge("a"), "↑★ ");
  assert.deepEqual(state.snapshot().recent, ["a"]);
  assert.deepEqual(state.get("b").tags, []);
});

test("recent list and previous toggle ignore archived, hidden and missing sessions", () => {
  const { app, state, key, ids } = setup("recent");
  for (const id of ["a", "b", "missing", "sub", "archived", "a"]) state.visit(id);
  key("r"); assert.deepEqual(ids(), ["a", "b"]);
  key("-"); assert.equal(app.currentSession, "b"); assert.equal(app.overlay, null);
  state.switchPrevious(); assert.equal(app.currentSession, "a");
  app.archivedSessionIds.push("b"); state.switchPrevious();
  assert.match(app.message, /没有可切换/);
});

test("archive confirmation pins exact ids, cancellation and paste are safe, only failures remain checked", async () => {
  const { app, key, paste, ids, panel, render } = setup("archive");
  const calls = [];
  const refreshed = Promise.withResolvers();
  app.api.call = async (method, { sessionId }) => {
    calls.push([method, sessionId]);
    if (sessionId === "b") throw new Error("不可用");
  };
  app.refreshSessions = async () => refreshed.resolve();
  key(" "); key("j"); key(" "); key("w"); key("a");
  assert.match(render(), /确认归档 2 个会话/);
  assert.match(render(), /RPL/);
  paste("y"); key("escape"); assert.deepEqual(calls, []);
  key("a"); app.sessions.reverse(); key("y"); key("y"); key("a");
  await refreshed.promise; await Promise.resolve();
  assert.deepEqual(calls, [["workspace.archiveSession", "a"], ["workspace.archiveSession", "b"]]);
  assert.match(app.message, /已归档 1.*失败 1.*不可用/);
  assert.deepEqual([...panel.marked], ["b"]);
  assert.deepEqual(ids(), ["c"]);
});

test("Vim navigation, mouse marking, resize, and refresh keep selection by id", () => {
  const { app, panel, key, render } = setup("navigation");
  key("G"); assert.equal(panel.selectedId, "c");
  key("g"); key("g"); assert.equal(panel.selectedId, "a");
  key("k"); app.sessions.reverse(); render(); assert.equal(panel.selectedId, "c");
  panel.onMouse({ kind: "press", button: 0, x: 2, y: 3 });
  assert.deepEqual([...panel.marked], ["c"]);
  for (const [w, h] of [[40, 8], [1, 1], [120, 24]]) {
    app.screen.resize(w, h); render(); assert.equal(panel.inside(w - 1, h - 1), true);
  }
  key("q"); assert.equal(app.overlay, null);
});
