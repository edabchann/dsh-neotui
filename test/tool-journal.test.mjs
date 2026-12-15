import { test } from "node:test";
import assert from "node:assert/strict";
import { ToolJournal } from "../src/tool-journal.js";
import { groupRuns, journalEntries, statusOf, toolData, formatJSON } from "../src/tool-journal-model.js";
import { Screen } from "../src/screen.js";

const call = (name, extra = {}) => ({ kind: "tool", name, result: "ok", startedAt: 1000, endedAt: 1123, ...extra });
const assistant = (...blocks) => ({ kind: "assistant", blocks });
const key = (panel, text) => panel.onKey({ type: "text", text });
function build(...blocks) {
  const app = {
    currentSession: "id", screen: new Screen(120, 20),
    chat: { nodes: [assistant(...blocks)], sessionId: "id", lastSeq: 10, view: {} },
    redraw() {}, closeFullBuffer() { this.closed = true; }, setTab(tab) { this.tab = tab; },
    showDiffBuffer() { this.openedDiff = true; }, copyText(text) { this.copied = text; },
    toast(text) { this.notice = text; },
  };
  return new ToolJournal(app);
}
function screen(panel, w = 120, h = 20) {
  const s = panel.app.screen;
  s.resize(w, h); panel.relayout(0, 0, w, h); panel.render(s);
  return s.cells.map(row => row.map(c => c.ch).join("")).join("\n");
}

test("loaded tool blocks only; groups split at other tools and user turns, subcalls retained", () => {
  const nodes = [assistant(call("bash"), call("bash")), { kind: "user" }, assistant(call("bash"),
    { kind: "text", text: "skip" }, call("run_code", { subCalls: [call("read"), call("read")] }))];
  const before = structuredClone(nodes);
  const entries = journalEntries(nodes);
  assert.deepEqual(groupRuns(entries).map(g => [g[0].name, g.length]), [["read", 2], ["run_code", 1], ["bash", 1], ["bash", 2]]);
  assert.equal(entries[0].depth, 1);
  assert.deepEqual(nodes, before);
});

test("status preserves missing results, live elapsed time, stopped and nonzero exit", () => {
  const state = b => statusOf({ block: b, node: { streaming: true } }, 2600);
  assert.equal(state(call("bash", { result: null, endedAt: undefined })).duration, "1秒");
  assert.equal(state(call("bash", { result: null, stopped: true })).state, "停止");
  assert.equal(state(call("bash", { resultView: { card: "terminal", exitCode: 7 } })).state, "失败");
  assert.equal(state(call("bash", { result: null, done: true })).state, "未保留");
  assert.equal(state(call("read")).duration, "123ms");
  assert.equal(state(call("bash")).code, undefined);
});

test("command, stdout and stderr remain separate; y copies command only; no terminal escapes", () => {
  const p = build(call("bash", {
    args: JSON.stringify({ command: "echo hi", workdir: "/here" }),
    resultView: { view: { card: "terminal", stdout: "hi\n\x1b[31mred", stderr: "problem", exitCode: 2 } },
  }));
  const frame = screen(p);
  assert.match(frame, /失败.*exit 2/);
  assert.match(frame, /命令[\s\S]*echo hi[\s\S]*stdout[\s\S]*hi[\s\S]*stderr[\s\S]*problem/);
  assert.doesNotMatch(frame, /\x1b/);
  key(p, "y"); assert.equal(p.app.copied, "echo hi");
  const raw = toolData({ name: "bash", block: call("bash", { result: "only combined" }) });
  assert.match(raw.output[0].label, /未分流/);
});

test("JSON formatting and collapse, group fold, latest call first, narrow layout and scrolling", () => {
  const p = build(call("read"), call("read"), call("read", { args: { path: "abc" }, result: '{"a":[1,2]}' }));
  assert.match(screen(p), /"a": \[/);
  key(p, "f"); assert.match(screen(p), /\{ … 1 项 \}/);
  key(p, "p"); assert.match(screen(p), /\{"a":\[1,2\]\}/);
  key(p, "z"); assert.equal(p.items.length, 1);
  key(p, "z"); assert.equal(p.items.length, 3);
  key(p, "j"); assert.equal(p.sel, 1);
  key(p, "gg"); assert.equal(p.sel, 0);
  key(p, "y"); assert.equal(p.app.copied, undefined);
  key(p, "l"); assert.match(screen(p, 40, 9), /详情/);
  screen(p, 40, 7); key(p, "G"); assert.ok(p.scroll > 0);
  assert.doesNotThrow(() => screen(p, 2, 2));
  assert.equal(formatJSON("{bad}", true, false).text, "{bad}");
});

test("spill preview is opt-in, Host-only, session-scoped and pageable", async () => {
  const p = build(call("bash", { result: "tail\n[output truncated; full output: /host/a log.txt]" }));
  const requests = [];
  p.app.files = { usable: true, async readText(path, options) {
    requests.push([path, options.sessionId, options.offset]);
    return { ok: true, value: { text: `page ${options.offset}`, lines: 200, eof: options.offset > 1 } };
  } };
  screen(p); assert.equal(requests.length, 0);
  await p.openOutput(); assert.match(screen(p), /page 1/);
  key(p, "]"); await Promise.resolve();
  assert.match(screen(p), /page 201/);
  assert.deepEqual(requests, [["/host/a log.txt", "id", 1], ["/host/a log.txt", "id", 201]]);
  key(p, "q"); assert.equal(p.preview, null);
  p.app.files.usable = false;
  await p.openOutput(); assert.match(screen(p), /Host 读取失败/);
  assert.equal(requests.length, 2);
});

test("combined output with JSON-looking stdout stays intact; spill path can contain spaces", () => {
  const result = '{"stdout":"hello","other":true}';
  const data = toolData({ name: "bash", block: call("bash", { result }) });
  assert.equal(data.output[0].text, result);
  const host = toolData({ name: "bash", block: call("bash", { result: "[output truncated; full output saved at: /host/file log]" }) });
  assert.equal(host.spill, "/host/file log");
});

test("long results are previewed in chunks and late Host pages cannot overwrite a new selection", async () => {
  const p = build(call("bash", { result: "x".repeat(33000) + "\ncompleted" }), call("bash", { result: "[output truncated; full output: /host/path]" }));
  const { resolve, promise } = Promise.withResolvers();
  p.app.files = { usable: true, readText() { return promise; } };
  const pending = p.openOutput();
  key(p, "q"); key(p, "h"); key(p, "j");
  resolve({ ok: true, value: { text: "stale" } }); await pending;
  assert.equal(p.preview, null);
  await p.openOutput(); screen(p); key(p, "]");
  assert.match(screen(p), /completed/);
});

test("c jumps to correct sibling tool card; d opens app-owned Diff; r refreshes", () => {
  const p = build(call("read"), call("write"));
  p.app.chat.blockItems = [{ nodeIdx: 0, blockIdx: 0, headerLine: 4 }, { nodeIdx: 0, blockIdx: 1, headerLine: 31 }];
  key(p, "c");
  assert.equal(p.app.tab, "chat"); assert.equal(p.app.chat.blockSel, 1);
  assert.equal(p.app.chat.view.scrollY, 29);
  key(p, "d"); assert.ok(p.app.openedDiff);
  p.app.chat.nodes[0].blocks.push(call("foo")); key(p, "r");
  assert.equal(p.items.length, 3);
  p.app.currentSession = "other"; assert.match(screen(p), /暂无工具调用/);
});
