// Offline, headless TUI benchmark. Run `node scripts/benchmark.mjs --json`.
// --quick is for checking the harness, NOT for comparing full-run timings.
// Wall times include V8 and GC; no PTY, transport, frame delay or Host startup.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const quick = process.argv.includes("--quick");
const turns = quick ? 200 : 2500;
const frames = quick ? 12 : 60;
const idleMs = quick ? 100 : 2500;
const width = 120, height = 36;
const now = () => performance.now();
const round = n => Number(n.toFixed(4));

function stats(samples) {
  const values = [...samples].sort((a, b) => a - b);
  const quantile = q => round(values[Math.ceil(q * values.length) - 1]);
  return { samples: values.length, p50Ms: quantile(0.50), p95Ms: quantile(0.95), maxMs: quantile(1) };
}

// Exactly 40 records per turn: durable seqs interleaved with attempt-local
// chunk indices. Exercise Markdown, wide glyphs, tools and step/turn metrics.
function fixture(count) {
  const rows = [];
  let seq = 0;
  const add = (type, data, stream) => {
    const event = { type, time: 1700000000000 + 10 * rows.length, data };
    if (!stream) event.seq = ++seq;
    rows.push({ event, stream });
  };
  for (let turn = 1; turn <= count; turn++) {
    const callId = `c${turn}`;
    let index = 0;
    const chunk = item => add("assistant/chunk", { chunk: { index: 0, ...item } }, { attemptId: `a${turn}`, index: index++ });
    add("turn/start", { turn });
    add("user/message", { id: `u${turn}`, content: [{ type: "text", text: `请检查第 ${turn} 条记录。` }] });
    add("step/start", { step: turn });
    chunk({ type: "block-start", blockType: "text" });
    let answer = "";
    for (let i = 0; i < 29; i++) {
      const text = i === 0 ? `**${turn}**: ` : ["内容 ", "`ok` ", "test ", "✅ "][i % 4];
      answer += text;
      chunk({ type: "text-delta", text });
    }
    chunk({ type: "block-end", block: { type: "text", text: answer } });
    chunk({ type: "usage", usage: { inputTokens: 80, outputTokens: 29 } });
    add("assistant/message", { message: { id: `m${turn}`, content: [{ type: "text", text: answer }] } });
    add("tool/call", { callId, name: "read", arguments: '{"file_path":"demo.txt"}' });
    add("tool/result", { message: { source: { callId }, content: [{ type: "text", text: "ok" }] } });
    add("step/end", {});
    add("turn/end", { turn, reason: { kind: "stop" } });
  }
  assert.equal(rows.length, count * 40);
  return rows;
}

function headless({ App, Screen }) {
  const output = { writes: 0, bytes: 0, write(s) { this.writes++; this.bytes += Buffer.byteLength(s); } };
  const offline = () => { throw new Error("Unexpected Host request in offline benchmark"); };
  const app = new App({
    screen: new Screen(width, height), term: { output },
    api: { call: offline }, versionFetcher: offline,
    log: (...args) => { throw new Error(args.join(" ")); },
  });
  app.connState = "connected";
  app.currentSession = app.chat.sessionId = "bench";
  app.sessions = [{ sessionId: "bench", title: "Offline benchmark", blank: false }];
  app.sidebar.setData([], app.sessions, [], null);
  return app;
}

function firstScreen(tui) {
  const importedMs = now(); // Node's performance clock starts at process startup.
  const app = headless(tui);
  const readyMs = now();
  const page = fixture(40);
  const start = now();
  app.chat.mergeEvents(page);
  app.renderFrame();
  const drawn = now();
  assert.ok(app.term.output.bytes && app.chat.lines.length > height);
  return { importedMs, readyMs, firstFrameMs: drawn - start, processToFrameMs: drawn, bytes: app.term.output.bytes };
}

function replay(tui, nodeForEvents, app) {
  const records = fixture(turns);
  // Warm the same code paths on a different app. Never reuse nodes or caches.
  const page = records.slice(0, 400);
  nodeForEvents(page, assert.fail);
  const warm = headless(tui);
  warm.chat.mergeEvents(page);
  warm.renderFrame();
  const start = now();
  const nodes = nodeForEvents(records, assert.fail);
  const fullMs = now() - start;
  const batches = [];
  for (let i = 0; i < records.length; i += 80) batches.push(records.slice(i, i + 80));
  const mergeStart = now();
  let accepted = 0;
  for (const batch of batches) accepted += app.chat.mergeEvents(batch);
  const incrementalMs = now() - mergeStart;
  assert.equal(accepted, records.length);
  assert.equal(app.chat.nodes.length, nodes.length);
  assert.equal(nodes.at(-1).id, `m${turns}`);
  assert.equal(app.chat.nodes.at(-1).blocks[0].text, nodes.at(-1).blocks[0].text);
  assert.equal(app.chat.nodes.at(-1).blocks.at(-1).result, "ok");
  assert.equal(app.chat.running, false);
  return { events: accepted, nodes: nodes.length, fullMs: round(fullMs), batchSize: 80,
    incrementalMs: round(incrementalMs), incrementalEventsPerSec: Math.round(1000 * accepted / incrementalMs) };
}

function interactive(app) {
  const { chat } = app;
  const start = now();
  chat.flushRebuild();
  const built = now();
  app.renderFrame();
  const initial = { lines: chat.lines.length, rebuildMs: round(built - start), paintMs: round(now() - built) };
  const run = (count, action) => {
    const dispatch = [], total = [], reflow = [];
    for (let i = 0; i < count; i++) {
      const oldHeight = chat.input.h;
      const t = now();
      action(i);
      dispatch.push(now() - t);
      app.renderFrame();
      total.push(now() - t);
      if (oldHeight !== chat.input.h) reflow.push(total.at(-1));
    }
    return { dispatch: stats(dispatch), throughPaint: stats(total), reflow: reflow.length ? stats(reflow) : null };
  };
  const before = chat.view.scrollY;
  const scroll = run(frames, () => app.onEvent({ type: "mouse", kind: "wheel-up", x: chat.view.x + 2, y: chat.view.y + 2 }));
  const scrolledRows = before - chat.view.scrollY;
  assert.ok(scrolledRows > 0);
  chat.view.scroll(chat.view.maxScroll());
  app.focus(chat.input);
  // Keep all 60 characters in quick mode too: the width change at the first
  // wrap exercises a different path from a typical one-line input edit.
  const input = run(60, i => app.onEvent({ type: "text", text: i % 2 ? "a" : "中" }));
  assert.equal(chat.input.value.length, 60);
  app.focus(chat);
  return { initial, scroll: { ...scroll, scrolledRows }, input };
}

function streamTail(app) {
  const { chat } = app;
  const token = (index, chunk) => ({ stream: { attemptId: "tail", index }, event: { type: "assistant/chunk", data: { chunk: { index: 0, ...chunk } } } });
  chat.mergeEvents([token(0, { type: "block-start", blockType: "text" })]);
  app.renderFrame();
  const merge = [], rebuild = [], total = [];
  for (let i = 1; i <= (quick ? 3 : 20); i++) {
    const item = token(i, { type: "text-delta", text: "增" });
    const t = now();
    chat.mergeEvents([item]);
    const added = now();
    chat.flushRebuild();
    const built = now();
    app.renderFrame();
    total.push(now() - t);
    merge.push(added - t);
    rebuild.push(built - added);
  }
  assert.equal(chat.nodes.at(-1).blocks[0].text, "增".repeat(total.length));
  // Finish before sampling the idle loop, otherwise timer updates would
  // deliberately redraw a live turn every second.
  chat.mergeEvents([{ event: { type: "step/end", seq: chat.lastSeq + 1, data: {} } }]);
  app.renderFrame();
  assert.equal(chat.running, false);
  return { merge: stats(merge), rebuild: stats(rebuild), throughPaint: stats(total) };
}

function memory() {
  const { rss, heapUsed } = process.memoryUsage();
  return { rssMiB: round(rss / 2 ** 20), heapMiB: round(heapUsed / 2 ** 20) };
}

async function idle(app) {
  app.run(); // actual dirty-frame clock, without init's network polling
  try {
    await delay(80);
    global.gc(); // drop the source fixture, replay nodes and transient frames
    const before = memory();
    const writes = app.term.output.writes;
    const t = now(), cpu = process.cpuUsage();
    await delay(idleMs);
    const { user, system } = process.cpuUsage(cpu);
    const elapsed = now() - t;
    const frames = app.term.output.writes - writes;
    const after = memory();
    global.gc(); // retained heap, not temporary allocations between clock ticks
    return { elapsedMs: round(elapsed), frames,
      cpuMs: round((user + system) / 1000), cpuPercentOneCore: round((user + system) / (elapsed * 10)),
      before, after, afterGC: memory() };
  } finally { clearTimeout(app.timer); }
}

async function worker(mode) {
  // Isolate before importing any TUI code, including modules with top-level
  // config reads. Never inherit a launch token, a profile or a version lookup.
  const root = mkdtempSync(join(tmpdir(), "neotui-bench-"));
  try {
    Object.assign(process.env, { HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: root,
      DSH_HOME: root, DSH_PROFILE_DIR: root, DSH_VERSION: "offline", DSH_TUI_USER_PREFIX: "bench" });
    globalThis.fetch = globalThis.WebSocket = () => { throw new Error("Offline benchmark"); };
    const tui = await import("../src/index.js");
    if (mode === "--cold") return firstScreen(tui);
    const { nodeForEvents } = await import("../src/views.js");
    const app = headless(tui);
    // A fresh process keeps RSS from being dominated by the prior stress test.
    if (mode === "--idle") {
      app.chat.mergeEvents(fixture(40));
      app.renderFrame();
      return await idle(app);
    }
    const history = replay(tui, nodeForEvents, app);
    const interaction = interactive(app);
    const streaming = streamTail(app);
    return { history, ...interaction, streaming, idle: await idle(app) };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

function benchmark() {
  const launch = mode => JSON.parse(execFileSync(process.execPath, ["--expose-gc", fileURLToPath(import.meta.url),
    mode, ...(quick ? ["--quick"] : [])], { encoding: "utf8", env: { TZ: "UTC", LANG: "C.UTF-8", SystemRoot: process.env.SystemRoot } }));
  const cold = Array.from({ length: quick ? 1 : 3 }, () => launch("--cold"));
  return {
    environment: { node: process.version, platform: process.platform, arch: process.arch, cpu: cpus()[0]?.model, width, height, quick, turns },
    cold: { ...Object.fromEntries(["importedMs", "readyMs", "firstFrameMs", "processToFrameMs"].map(k => [k, stats(cold.map(row => row[k]))])),
      pageTurns: 40, bytes: cold[0].bytes },
    idleFirstPage: launch("--idle"),
    ...launch("--measure"),
  };
}

const mode = process.argv.find(arg => ["--cold", "--idle", "--measure"].includes(arg));
if (mode) {
  console.log(JSON.stringify(await worker(mode)));
} else {
  const result = benchmark();
  if (process.argv.includes("--json")) console.log(JSON.stringify(result));
  else {
    console.log("Headless TUI • offline • Node startup to ANSI output, no terminal/network latency", result.environment);
    console.log("Cold startup / first screen (40 turns)", result.cold);
    console.log("History (no rendering)", result.history);
    console.log("Long transcript first render", result.initial);
    console.table({ scroll: result.scroll.throughPaint, input: result.input.throughPaint, inputHeightChange: result.input.reflow,
      tokenMerge: result.streaming.merge, tokenRebuild: result.streaming.rebuild, tokenToPaint: result.streaming.throughPaint });
    console.log("Idle first page (App.run, no Host polling)", result.idleFirstPage);
    console.log("Idle long transcript (after stress test)", result.idle);
  }
}
