import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import test from "node:test";
import { exportSession, ExportPanel } from "../src/session-export.js";
import { Screen } from "../src/screen.js";

// This test file runs in its own test-runner process. No real Host, profile,
// session or user-supplied path is involved.
function localDir(t) {
  const original = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), "neotui-export-"));
  process.chdir(dir);
  t.after(() => {
    process.chdir(original);
    rmSync(dir, { recursive: true, force: true });
  });
  return process.cwd();
}
const session = { sessionId: "../../synthetic?x=1", cwd: "/not-a-local-directory", title: "../../ignored" };
const text = value => ({ type: "text", text: value });
const row = (seq, type, data) => ({ event: { seq, type, data }, view: { secret: "view-only" } });
const message = (...content) => ({ message: { content } });
const events = [
  row(1, "system/message", message(text("SYSTEM-CONTENT"))),
  row(2, "user/message", { content: [text("USER-CONTENT"), { type: "image", attachment: { name: "PHOTO.png", data: "BYTES" } }] }),
  row(3, "assistant/message", { ...message({ type: "reasoning", text: "THOUGHT" }, text("ANSWER </pre><script>unsafe()</script>&"),
    { type: "tool-call", id: "c1", name: "read", arguments: "ARGUMENT" }), stream: ["STREAM-COPY"] }),
  row(4, "tool/call", { callId: "c1", name: "read", arguments: "ARGUMENT" }),
  row(5, "tool/result", { message: { toolCallId: "c1", content: [text("OUTPUT")] }, meta: { detail: "PRIVATE-META" } }),
  row(6, "user/message", { source: { kind: "subagent-report" }, content: [text("RECEIPT")] }),
  row(7, "tool/call", { callId: "c2", name: "subagent", arguments: "AGENT-ARGS" }),
  row(8, "tool/result", { message: { source: { callId: "c2" }, content: [text("AGENT-RESULT")] } }),
  row(9, "developer/message", message(text("DEVELOPER-CONTENT"))),
  row(10, "user/message", { source: { kind: "subagent-settled" }, ...message(text("NESTED-RECEIPT")) }),
];
const historyApp = { api: { async call() { return { events, hasMore: false }; } } };

test("Host bytes are unchanged; exclusive 0600 files stay in local cwd", async t => {
  const cwd = localDir(t);
  const signal = new AbortController().signal;
  const bytes = Buffer.from([0x50, 0x4b, 0, 0xff]);
  const calls = [];
  const app = { api: { async exportSession(...args) { calls.push(args); return args[1] === "zip" ? bytes : Buffer.from("# 测试\n"); } } };
  const first = await exportSession(app, session, undefined, { signal, includeDescendants: true });
  const second = await exportSession(app, session);
  const md = await exportSession(app, session, "md", { signal });
  assert.deepEqual(calls[0], [session.sessionId, "zip", { signal, includeDescendants: true }]);
  assert.deepEqual(calls[2], [session.sessionId, "md", { signal, includeDescendants: false }]);
  assert.notEqual(first, second);
  assert.equal(extname(first), ".zip");
  assert.equal(extname(md), ".md");
  for (const file of [first, second, md]) {
    assert.equal(dirname(file), cwd);
    assert.equal(statSync(file).mode & 0o777, 0o600);
  }
  assert.deepEqual(readFileSync(first), bytes);
  assert.equal(readFileSync(md, "utf8"), "# 测试\n");
});

test("JSON and JSONL page backwards by seq, deduplicate overlap, and discard presentation metadata", async t => {
  localDir(t);
  const signal = new AbortController().signal;
  const calls = [];
  const app = { api: { async call(method, params, options) {
    assert.equal(method, "session.history");
    assert.equal(params.sessionId, session.sessionId);
    assert.equal(options.signal, signal);
    calls.push(params.beforeSeq);
    if (params.beforeSeq === undefined) return { events: events.slice(5).reverse(), hasMore: true };
    return { events: events.slice(0, 6), hasMore: false };
  } } };
  const json = JSON.parse(readFileSync(await exportSession(app, session, "json", { signal }), "utf8"));
  const lines = readFileSync(await exportSession(app, session, "jsonl", { signal }), "utf8");
  assert.deepEqual(calls, [undefined, 6, undefined, 6]);
  assert.deepEqual(json, { sessionId: session.sessionId, events: events.map(r => r.event) });
  assert.deepEqual(lines.trimEnd().split("\n").map(line => JSON.parse(line)), json.events);
});

test("local Markdown includes selected content only, without duplicate calls or raw stream leakage", async t => {
  localDir(t);
  const md = async opts => readFileSync(await exportSession(historyApp, session, "md", opts), "utf8");
  const minimal = await md({ includeImages: false });
  assert.match(minimal, /用户[\s\S]+USER-CONTENT[\s\S]+助手[\s\S]+ANSWER/);
  assert.doesNotMatch(minimal, /THOUGHT|PHOTO|SYSTEM-CONTENT|DEVELOPER-CONTENT|RECEIPT|ARGUMENT|OUTPUT|AGENT-|STREAM-COPY|PRIVATE-META/);
  const calls = await md({ includeTools: true });
  assert.equal(calls.match(/ARGUMENT/g).length, 1);
  assert.doesNotMatch(calls, /OUTPUT|AGENT-ARGS|RECEIPT/);
  const results = await md({ includeToolOutput: true });
  assert.match(results, /OUTPUT/);
  assert.doesNotMatch(results, /ARGUMENT|AGENT-RESULT/);
  const all = await md({ includeImages: true, includeThinking: true, includeTools: true, includeToolOutput: true, includeSystem: true, includeSubagents: true });
  for (const word of ["THOUGHT", "PHOTO.png", "SYSTEM-CONTENT", "DEVELOPER-CONTENT", "RECEIPT", "NESTED-RECEIPT", "AGENT-ARGS", "AGENT-RESULT"]) assert.ok(all.includes(word), word);
  assert.doesNotMatch(all, /BYTES|STREAM-COPY|PRIVATE-META|view-only/);
});

test("text and inert HTML omit hidden history and escape untrusted content", async t => {
  localDir(t);
  const html = readFileSync(await exportSession(historyApp, session, "html"), "utf8");
  assert.match(html, /&lt;\/pre&gt;&lt;script&gt;unsafe\(\)&lt;\/script&gt;&amp;/);
  assert.match(html, /default-src 'none'/);
  assert.doesNotMatch(html, /<script>|THOUGHT|PRIVATE-META/);
  const txt = readFileSync(await exportSession(historyApp, session, "txt"), "utf8");
  assert.match(txt, /ANSWER <\/pre>/);
  assert.doesNotMatch(txt, /THOUGHT|OUTPUT/);
});

test("unsupported combinations, failed or non-progressing pages and aborts do not save partial files", async t => {
  const dir = localDir(t);
  for (const format of ["zip", "json", "jsonl"]) await assert.rejects(exportSession({}, session, format, { includeThinking: false }), /不支持内容筛选/);
  await assert.rejects(exportSession({}, session, "md", { includeDescendants: true }), /只有 ZIP/);
  await assert.rejects(exportSession({}, session, "../invalid"), /支持 zip/);
  await assert.rejects(exportSession({}, session, "txt", { includeMystery: true }), /不支持的导出选项/);
  for (const page of [{ events: [], hasMore: true }, { events: events.slice(5), hasMore: true }]) {
    await assert.rejects(exportSession({ api: { call: async () => page } }, session, "txt"), /分页没有前进/);
  }
  const controller = new AbortController();
  const api = { async call() { controller.abort(); return { events }; } };
  await assert.rejects(exportSession({ api }, session, "json", { signal: controller.signal }), { name: "AbortError" });
  await assert.rejects(exportSession({ api: { call: async () => { throw new Error("offline"); } } }, session, "jsonl"), /offline/);
  assert.deepEqual(readdirSync(dir), []);
});

test("overlay keyboard and mouse choose local Markdown; Escape aborts a pending Host export", async t => {
  const dir = localDir(t);
  const screen = new Screen(84, 22);
  const app = { screen, ...historyApp, redraw() {}, closeOverlay() { this.overlay = null; }, toast(message) { this.saved = message; } };
  const panel = app.overlay = new ExportPanel(app, session);
  panel.onKey({ name: "right" });
  panel.onKey({ name: "down" });
  panel.onKey({ name: "char", key: " " });
  panel.render(screen);
  assert.match(screen.toPlain().replaceAll(" ", ""), /思考内容/);
  panel.onMouse({ kind: "press", button: 0, x: panel.x + 4, y: panel.y + 3 });
  await panel.save();
  assert.equal(app.overlay, null);
  assert.match(app.saved, /已导出到本机/);
  const [name] = readdirSync(dir);
  assert.equal(extname(name), ".md");
  assert.match(readFileSync(join(dir, name), "utf8"), /THOUGHT/);
  const pending = Promise.withResolvers();
  let signal;
  app.api = { exportSession: async (id, format, opts) => { signal = opts.signal; return pending.promise; } };
  const zip = app.overlay = new ExportPanel(app, session);
  const saving = zip.save();
  zip.onKey({ name: "escape" });
  assert.equal(signal.aborted, true);
  pending.resolve(Buffer.from("cancelled"));
  await saving;
  assert.equal(app.overlay, null);
  assert.deepEqual(readdirSync(dir), [name]);
});
