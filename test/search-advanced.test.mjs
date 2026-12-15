import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { compileSearch, matchPage } from "../src/search-match.js";
import { SearchScan } from "../src/search-scan.js";
import { Screen } from "../src/screen.js";

// Theme loads on import. Point it at the test tree, never a real profile.
const home = process.env.DSH_HOME;
process.env.DSH_HOME = fileURLToPath(new URL("./fixtures/no-profile/", import.meta.url));
const { AdvancedSearchPanel } = await import("../src/search-panel.js");
if (home == null) delete process.env.DSH_HOME;
else process.env.DSH_HOME = home;

const day = new Date(2025, 2, 9).getTime();
const text = value => ({ type: "text", text: value });
const event = (seq, type, data, time = day) => ({ event: { seq, type, time, data } });
const user = (seq, value = "needle", time) => event(seq, "user/message", { id: `msg${seq}`, content: [text(value)] }, time);
const page = (...events) => ({ events, hasMore: false });
const mock = (history, sessions = [{ sessionId: "a", cwd: "/here" }]) => ({
  sessions, currentSession: "a", redraw() {},
  api: { call(method, request) { assert.equal(method, "session.history"); return history(request); } },
});

test("search restricts role and content independently; raw anchors survive page boundaries", () => {
  const records = [
    user(1),
    event(2, "assistant/message", { message: { id: "assistant", content: [
      { type: "tool-call", arguments: "needle" }, { type: "reasoning", text: "needle thought" }, text("answer NEEDLE"),
    ] } }),
    event(3, "tool/call", { callId: "read", name: "read", arguments: { file_path: "src/needle.js", offset: 1 } }),
    event(4, "tool/result", { message: { source: { callId: "read" }, content: [{ type: "tool-result", content: [text("needle result")] }] } }),
    event(5, "user/message", { source: { kind: "injected" }, content: [text("needle context")] }),
    event(6, "agent/inbox/spliced", { target: "next-turn", inserted: [{ source: { kind: "user" }, content: [text("needle")] }] }),
  ];
  const get = opts => matchPage(records, compileSearch({ query: "needle", ...opts })).hits;
  assert.deepEqual(get({}).map(h => h.kind), ["text", "reasoning", "text", "tool", "output", "text"]);
  assert.deepEqual(get({ role: "user" }).map(h => h.messageId), ["msg1"]);
  assert.deepEqual(get({ role: "system" }).map(h => h.seq), [5]);
  assert.deepEqual(get({ role: "assistant", kind: "text" }).map(h => [h.messageId, h.blockIdx, h.match]), [["assistant", 1, "NEEDLE"]]);
  assert.deepEqual(get({ kind: "reasoning" }).map(h => h.blockIdx), [0]);
  assert.deepEqual(get({ kind: "tool" }).map(h => h.seq), [3]);
  assert.deepEqual(get({ kind: "output" }).map(h => [h.seq, h.callId]), [[4, "read"]]);
  assert.deepEqual(get({ kind: "path" }).map(h => h.text), ["src/needle.js"]);
  assert.equal(get({ kind: "path", query: "offset" }).length, 0);
});

test("path search handles text, escaped arguments, patches, and diff presenters", () => {
  const records = [
    user(1, "open `src/needle.js`"),
    event(2, "tool/call", { name: "read", arguments: JSON.stringify({ file_path: "folder name/needle" }) }),
    event(3, "tool/call", { name: "apply_patch", arguments: { input: "*** Update File: needle file\n@@\n+new" } }),
    { ...event(4, "tool/result", { message: { source: { callId: "x" } } }), view: { view: { diffs: [{ path: "needle" }] } } },
    user(5, "plain needle text"),
    user(6, "请检查：配置/needle.js，输出结果"),
  ];
  const found = matchPage(records, compileSearch({ kind: "path", query: "needle" })).hits;
  assert.deepEqual(found.map(h => h.text), ["src/needle.js", "folder name/needle", "needle file", "needle", "配置/needle.js"]);
});

test("date bounds use inclusive local days; invalid filters do not initiate a request", () => {
  const next = new Date(2025, 2, 10).getTime();
  const filter = compileSearch({ query: "n.e", from: "2025-03-09", to: "2025-03-09" });
  const records = [user(0, "n.e", day - 1), user(1, "n.e", day), user(2, "N.E", next - 1), user(3, "n.e", next), user(4), user(5, "n.e", null)];
  const result = matchPage(records, filter);
  assert.deepEqual(result.hits.map(h => h.seq), [1, 2]);
  assert.equal(result.undated, 1);
  assert.throws(() => compileSearch({ query: "x", from: "2025-02-29" }), /日期/);
  assert.throws(() => compileSearch({ query: "x", to: "2025-01-01", from: "2025-01-02" }), /日期/);
  assert.throws(() => compileSearch({ query: "[", regex: true }), /正则/);
});

test("scope snapshot excludes archives unless requested and includes unlisted archive IDs", async () => {
  const ids = [];
  const app = mock(({ sessionId }) => { ids.push(sessionId); return page(user(1)); }, [
    { sessionId: "a", cwd: "/here" }, { sessionId: "b", cwd: "/here" }, { sessionId: "c", cwd: "/here/sub" },
    { sessionId: "b", cwd: "/here" }, { sessionId: "d", cwd: "/here" }, { sessionId: "empty", blank: true },
  ]);
  app.archivedSessionIds = ["d", "e"];
  for (const [scope, expected] of [["current", "a"], ["directory", "ab"], ["all", "abc"], ["archived", "abcde"]]) {
    ids.length = 0;
    const scan = new SearchScan(app, { query: "needle", scope });
    assert.equal(ids.length, 0, "opening a search does not fetch histories");
    await scan.loadMore();
    assert.equal(ids.join(""), expected);
    assert.equal(scan.hits.filter(h => h.archived).length, scope === "archived" ? 2 : 0);
  }
});

test("batched, overlapping history pages resume with their own exclusive cursors and bounded previews", async () => {
  const calls = [];
  const app = mock(({ sessionId, beforeSeq = 11, maxMessages }) => {
    calls.push([sessionId, beforeSeq, maxMessages]);
    if (sessionId === "b") return page(user(1, "needle"));
    const i = beforeSeq - 1;
    const item = user(i, "a".repeat(100_000) + "needle\x1b[31m!\x1b[0m");
    return { events: [item, item, ...(i < 10 ? [user(beforeSeq)] : [])], hasMore: i > 1 };
  }, [{ sessionId: "a" }, { sessionId: "b" }]);
  const scan = new SearchScan(app, { scope: "all", query: "needle" });
  await scan.loadMore();
  assert.equal(scan.hasMore, true);
  assert.equal(scan.done, 1);
  assert.equal(calls.length, 8);
  assert.deepEqual(calls.slice(0, 3), [["a", 11, 50], ["b", 11, 50], ["a", 10, 50]]);
  await scan.loadMore();
  assert.equal(scan.warning, "");
  assert.equal(scan.hasMore, false);
  assert.equal(scan.hits.length, 11);
  assert.equal(scan.hits[0].text.length < 900, true);
  assert.match(scan.hits[0].text, /needle!$/);
  assert.equal(scan.hits[0].text.slice(scan.hits[0].offset), "needle!");
});

test("page failures, empty backward pages and non-progress cursors keep prior hits and signal partial coverage", async () => {
  const app = mock(({ sessionId, beforeSeq }) => {
    if (sessionId === "b") throw new Error("unavailable");
    if (beforeSeq && sessionId === "a") return page();
    return { events: [user(3)], hasMore: true };
  }, ["a", "b", "c"].map(sessionId => ({ sessionId })));
  const scan = new SearchScan(app, { scope: "all", query: "needle" });
  await scan.loadMore();
  assert.equal(scan.hits.length, 2);
  assert.equal(scan.failures, 3);
  assert.equal(scan.hasMore, false);
  assert.match(scan.warning, /3 个会话读取失败.*分页未推进/);
});

test("Esc interrupts an outstanding request; late response cannot overwrite resumed results", async () => {
  let resolve, attempts = 0;
  const app = mock(() => ++attempts === 1 ? new Promise(r => { resolve = r; }) : page(user(2)));
  const panel = new AdvancedSearchPanel(app);
  panel.onKey({ type: "text", text: "needle" });
  const first = panel.search();
  assert.equal(panel.scan.loading, true);
  assert.equal(panel.onKey({ type: "key", name: "escape" }), true);
  assert.equal(panel.scan.cancelled, true);
  await first;
  await panel.scan.loadMore();
  resolve(page(user(1)));
  await Promise.resolve();
  assert.deepEqual(panel.hits.map(h => h.seq), [2]);
  assert.equal(panel.onKey({ type: "key", name: "escape" }), false);
});

test("a capped result set is partial even when the last page had no continuation", async () => {
  const app = mock(() => page(event(1, "assistant/message", { message: { content: Array.from({ length: 2001 }, () => text("match")) } })));
  const scan = new SearchScan(app, { query: "match" });
  await scan.loadMore();
  assert.equal(scan.hits.length, 2000);
  assert.equal(scan.hasMore, false);
  assert.match(scan.warning, /上限/);
});

test("regex search uses real match text; preview, selection, mouse and jump state survive resize", async () => {
  const app = mock(() => page(user(1, "first NeeDle23"), user(2, "second needle44")));
  const panel = new AdvancedSearchPanel(app);
  const key = name => panel.onKey({ type: "key", name });
  const draw = (w, h) => {
    const screen = new Screen(w, h);
    panel.relayout(0, 0, w, h);
    panel.render(screen);
    return screen.cells.map(row => row.map(c => c.ch).join("")).join("\n");
  };
  assert.match(draw(100, 24), /高级搜索/);
  panel.onKey({ type: "paste", text: "needle\\d+" });
  for (let i = 0; i < 4; i++) key("tab");
  key("right");
  assert.equal(panel.options.mode, "regex");
  await panel.search();
  assert.equal(panel.scan.warning, "");
  assert.match(draw(100, 24), /second needle44/);
  key("down");
  assert.equal(panel.selected, 1);
  assert.match(draw(48, 17), /first NeeDle23/);
  draw(16, 6);
  draw(100, 24);
  panel.onMouse({ kind: "wheel-up", x: 4, y: 9 });
  assert.equal(panel.selected, 0);
  panel.onMouse({ kind: "press", x: 2, y: panel.listY + 1, button: 0 });
  let received;
  app.jumpToSearchResult = (hit, source) => { received = [hit.sessionId, hit.seq, hit.messageId, hit.match, source === panel]; };
  key("enter");
  assert.deepEqual(received, ["a", 1, "msg1", "NeeDle23", true]);
  assert.equal(panel.selected, 1);
  panel.onKey({ type: "text", text: "/" });
  key("backspace");
  assert.equal(panel.scan, null, "edits invalidate old hits and pagination state");
});
