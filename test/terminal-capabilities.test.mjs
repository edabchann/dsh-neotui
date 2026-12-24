import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { Term } from "../src/term.js";
import { connectionLabel } from "../src/connection-panel.js";
import {
  ConnectionHistory, formatConnectionSummary, latencyLabel, latencyMode,
  notificationSequence, terminalText, titleSequence,
} from "../src/terminal-capabilities.js";

test("title sequences sanitize controls and support optional tmux passthrough", () => {
  assert.equal(terminalText("  alpha\x1b]52;c;evil\x07\n beta  "), "alpha ]52;c;evil beta");
  assert.equal(titleSequence("会话 A"), "\x1b]2;会话 A\x07");
  assert.equal(titleSequence("x\x1b\\y", "tmux"), "\x1bPtmux;\x1b\x1b]2;x \\y\x07\x1b\\");
  assert.equal(titleSequence("ignored", "none"), "");
  assert.equal(titleSequence("\x1b\x07"), "");
  assert.equal(titleSequence("x".repeat(200)).length, "\x1b]2;".length + 120 + 1);
});

test("notifications are opt-in and OSC 9/777 payloads are control-safe", () => {
  assert.equal(notificationSequence("title", "body"), "");
  assert.equal(notificationSequence("title", "hello\x1b]52;c;secret", "osc9"), "\x1b]9;hello ]52;c;secret\x07");
  assert.equal(notificationSequence("a;title", "body", "osc777"), "\x1b]777;notify;a;title;body\x07");
  assert.equal(notificationSequence("title", "body", "bell"), "\x07");
  assert.equal(notificationSequence("title", "", "osc9"), "");
});

test("Term title and notification methods honor modes and write only encoded output", () => {
  const input = new PassThrough(), writes = [];
  const term = new Term({ input, output: { write: text => { writes.push(text); return true; } }, titleMode: "tmux", notificationMode: "osc777" });
  term.setTitle("safe\x1b]2;injected");
  term.notify("DSH", "connected");
  assert.deepEqual(writes, [
    "\x1bPtmux;\x1b\x1b]2;safe ]2;injected\x07\x1b\\",
    "\x1b]777;notify;DSH;connected\x07",
  ]);
});

test("latency is classified and labeled at explicit thresholds", () => {
  assert.deepEqual([-1, NaN, 0, 100, 101, 300, 301].map(latencyMode), ["unknown", "unknown", "low", "low", "medium", "medium", "high"]);
  assert.deepEqual([NaN, 80, 180, 900].map(latencyLabel), ["延迟未知", "低延迟", "中延迟", "高延迟"]);
  assert.equal(connectionLabel({ connState: "connected", connectionInfo: {}, api: { latencyMs: 180 } }), "● 已连接 180ms · 中延迟");
});

test("connection history ignores cold start and summarizes an outage once restored", () => {
  const history = new ConnectionHistory("connecting");
  assert.equal(history.update("disconnected", {}, 100), null);
  assert.equal(history.update("connected", {}, 500), null);
  assert.equal(history.update("reconnecting", { attempt: 1 }, 1000), null);
  assert.equal(history.update("reconnecting", { attempt: 3 }, 2500), null);
  const summary = history.update("connected", {}, 4800);
  assert.deepEqual(summary, { durationMs: 3800, attempts: 3 });
  assert.equal(formatConnectionSummary(summary), "连接已恢复 · 断线 4s · 重连 3 次");
  assert.equal(history.update("connected", {}, 5000), null);
});
