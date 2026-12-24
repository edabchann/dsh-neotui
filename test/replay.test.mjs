import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAX_REPLAY_BYTES,
  REDACTED,
  REPLAY_VERSION,
  createReplayRecorder,
  createReplaySocketFactory,
  createRecordingWebSocket,
  parseReplayRecording,
  sanitizeReplayFrame,
} from "../src/transport/replay.js";
import { replayFileFrames, validateNewReplayPath, writeReplayFile } from "../src/transport/replay-file.js";
import { formatReplayTimeline, readReplayTimeline, runReplayViewer } from "../src/replay-viewer.js";

const open = (streamId = "raw-stream", endpoint = "$events", payload = {}) => ({ type: "open", streamId, endpoint, payload });
const item = (streamId = "raw-stream", value = {}) => ({ type: "item", streamId, value });

test("recording is opt-in and disabled recorder never retains frames", () => {
  const recorder = createReplayRecorder();
  assert.equal(recorder.enabled, false);
  assert.equal(recorder.recordOutbound(open()), false);
  assert.deepEqual(recorder.snapshot(), { version: REPLAY_VERSION, events: [] });
});

test("recorder reconstructs only allowlisted envelope, aliases ids, and discards payloads", () => {
  const recorder = createReplayRecorder({ enabled: true });
  assert.equal(recorder.recordOutbound(open("stream-original", "workspaceFiles/changes", { args: { token: "launch-token", path: "/private/project" } })), true);
  assert.equal(recorder.recordInbound(item("stream-original", { type: "change", path: "/private/project/file", content: "sensitive source", status: 201, code: "private-code", nested: [1, 2, { token: "secret" }] })), true);
  assert.equal(recorder.recordInbound({ ...item("stream-original"), debugCode: "never-store" }), false);
  const recording = recorder.snapshot();
  assert.deepEqual(recording.events.map(event => event.frame), [
    { type: "open", streamId: "s1", endpoint: "workspaceFiles/changes", payload: { args: {} } },
    { type: "item", streamId: "s1", value: REDACTED },
  ]);
  assert.ok(recording.events.every(event => Number.isSafeInteger(event.atMs)));
  assert.doesNotMatch(recorder.toJSON(), /launch-token|real-cookie|private\/project|sensitive source|private-code|debugCode|stream-original|nested/);
});

test("sanitizeReplayFrame fails closed and does not preserve arbitrary type/code/status or arrays", () => {
  const safe = sanitizeReplayFrame({ type: "error", streamId: "private-id", error: { code: "secret-code", status: 599, message: "secret" } });
  assert.deepEqual(safe, { type: "error", streamId: "s1", error: { code: "replay/error", message: REDACTED } });
  assert.throws(() => sanitizeReplayFrame({ type: "user-controlled-secret", streamId: "x" }), /invalid replay frame type/);
  assert.throws(() => sanitizeReplayFrame({ type: "item", streamId: "x", arbitrary: ["secret"] }), /unsupported replay frame field/);
});

test("replay socket remaps aliased ids and emits only reconstructed inbound frames offline", async () => {
  const recording = {
    version: REPLAY_VERSION,
    events: [
      { direction: "outbound", frame: open("old-events", "$events", { args: { secret: "not stored" } }) },
      { direction: "inbound", frame: item("old-events", { type: "ready", clientId: "private" }) },
      { direction: "outbound", frame: open("old-sub", "workspaceFiles/changes", { args: { path: "/private" } }) },
      { direction: "inbound", frame: item("old-sub", { status: 200 }) },
      { direction: "outbound", frame: { type: "cancel", streamId: "old-sub" } },
    ],
  };
  const ReplaySocket = createReplaySocketFactory(recording);
  const socket = new ReplaySocket("ws://offline.invalid/api/remote.mux");
  const inbound = [];
  socket.onmessage = message => inbound.push(JSON.parse(message.data));
  await new Promise(resolve => { socket.onopen = resolve; });
  socket.send(JSON.stringify(open("new-events", "$events", { args: { arbitrary: "ignored" } })));
  socket.send(JSON.stringify(open("new-sub", "workspaceFiles/changes", { args: {} })));
  socket.send(JSON.stringify({ type: "cancel", streamId: "new-sub" }));
  await new Promise(resolve => queueMicrotask(resolve));
  assert.deepEqual(inbound, [
    { type: "item", streamId: "new-events", value: REDACTED },
    { type: "item", streamId: "new-sub", value: REDACTED },
  ]);
  socket.close();
});

test("parser rejects malformed directions, frame types, endpoint, alias ids and timestamps", () => {
  assert.throws(() => parseReplayRecording({ version: 99, events: [] }), /unsupported replay recording/);
  assert.throws(() => parseReplayRecording({ version: REPLAY_VERSION, events: [{ direction: "sideways", frame: open() }] }), /invalid replay direction/);
  assert.throws(() => parseReplayRecording({ version: REPLAY_VERSION, events: [{ direction: "outbound", frame: open("x", "/private/path") }] }), /unsupported replay endpoint/);
  assert.throws(() => parseReplayRecording({ version: REPLAY_VERSION, events: [{ direction: "inbound", frame: { type: "host/secret", streamId: "x" } }] }), /invalid replay frame type/);
  assert.throws(() => parseReplayRecording({ version: REPLAY_VERSION, events: [{ direction: "outbound", atMs: -1, frame: open() }] }), /invalid replay timestamp/);
  assert.throws(() => parseReplayRecording({ version: REPLAY_VERSION, events: [{ direction: "outbound", frame: { ...open(), extra: "secret" } }] }), /unsupported replay frame field/);
  assert.throws(() => parseReplayRecording(JSON.stringify({ version: REPLAY_VERSION, events: [] }) + " ".repeat(MAX_REPLAY_BYTES)), /size limit/);
});

test("recording WebSocket factory never lets recording errors block online I/O", () => {
  const recorder = { recordOutbound() { throw new Error("recording failed"); }, recordInbound() { throw new Error("recording failed"); } };
  class FakeSocket {
    constructor(url) { this.url = url; this.readyState = 1; FakeSocket.instances.push(this); }
    send(data) { this.lastSent = data; }
    close() {}
    emit(data) { this.onmessage?.({ data }); }
  }
  FakeSocket.instances = [];
  const RecordingSocket = createRecordingWebSocket(FakeSocket, recorder);
  const socket = new RecordingSocket("wss://host.invalid/api/remote.mux");
  const raw = JSON.stringify(open("s", "$events"));
  assert.doesNotThrow(() => socket.send(raw));
  assert.equal(FakeSocket.instances[0].lastSent, raw);
  socket.onmessage = () => {};
  assert.doesNotThrow(() => FakeSocket.instances[0].emit(JSON.stringify(item("s"))));
});

test("recording wrapper ignores non-mux sockets and malformed or non-JSON traffic", () => {
  const recorder = createReplayRecorder({ enabled: true });
  class FakeSocket { constructor() {} send() {} }
  const RecordingSocket = createRecordingWebSocket(FakeSocket, recorder);
  new RecordingSocket("ws://host.invalid/api/events/mux").send(JSON.stringify(open("legacy")));
  new RecordingSocket("wss://host.invalid/api/remote.mux").send("not json");
  assert.deepEqual(recorder.snapshot().events, []);
});

test("replay files are explicit, owner-only, bounded and never overwrite", async t => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-replay-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = join(dir, "capture.json");
  const recording = { version: REPLAY_VERSION, events: [{ direction: "outbound", frame: open("private-id") }] };
  assert.equal(await validateNewReplayPath(target), target);
  assert.equal(await writeReplayFile(target, recording), target);
  assert.equal((await stat(target)).mode & 0o777, 0o600);
  const saved = JSON.parse(await readFile(target, "utf8"));
  assert.equal(saved.events[0].frame.streamId, "s1");
  assert.doesNotMatch(await readFile(target, "utf8"), /private-id/);
  await assert.rejects(writeReplayFile(target, recording), /EEXIST|file exists/i);
  await assert.rejects(validateNewReplayPath(target), /already exists/);
  await assert.rejects(validateNewReplayPath("../escape.json", { cwd: dir }), /path traversal/);
  await assert.rejects(validateNewReplayPath("nested\\..\\escape.json", { cwd: dir }), /path traversal/);
  const targetLink = join(dir, "link.json");
  await symlink(target, targetLink);
  await assert.rejects(writeReplayFile(targetLink, recording), /symbolic link|EEXIST/i);
});

test("replay input rejects symlink and oversized file", async t => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-replay-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const real = join(dir, "real.json");
  await writeFile(real, JSON.stringify({ version: REPLAY_VERSION, events: [] }));
  const link = join(dir, "link.json");
  await symlink(real, link);
  await assert.rejects(readReplayTimeline(link), /symbolic link/);
  const large = join(dir, "large.json");
  await writeFile(large, " ".repeat(MAX_REPLAY_BYTES + 1));
  await assert.rejects(readReplayTimeline(large), /size limit/);
});

test("offline replay file produces sanitized inbound frame data", async t => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-replay-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "capture.json");
  await writeFile(path, JSON.stringify({ version: REPLAY_VERSION, events: [
    { direction: "outbound", frame: open("recorded") },
    { direction: "inbound", frame: item("recorded", { type: "ready", secret: "hidden" }) },
  ] }));
  const frames = await replayFileFrames(path);
  assert.deepEqual(frames, [{ type: "item", streamId: "s1", value: REDACTED }]);
});

test("viewer timeline is safe, single-command non-TTY output and stream filter works", async t => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-replay-view-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "capture.json");
  await writeFile(path, JSON.stringify({ version: REPLAY_VERSION, events: [
    { atMs: 0, direction: "outbound", frame: open("private-a", "$events", { args: { sessionId: "secret" } }) },
    { atMs: 42, direction: "inbound", frame: item("private-a", { text: "content" }) },
    { atMs: 63, direction: "outbound", frame: open("private-b", "session/follow") },
  ] }));
  const timeline = await readReplayTimeline(path);
  assert.deepEqual(timeline.map(row => [row.index, row.atMs, row.direction, row.type, row.stream]), [
    [0, 0, "outbound", "open", "s1"], [1, 42, "inbound", "item", "s1"], [2, 63, "outbound", "open", "s2"],
  ]);
  assert.match(formatReplayTimeline(timeline, { stream: "s2" }), /session-follow/);
  assert.doesNotMatch(formatReplayTimeline(timeline), /private-a|private-b|sessionId|secret|content/);
  const output = { text: "", write(text) { this.text += text; } };
  await runReplayViewer(path, { interactive: false, output });
  assert.match(output.text, /session-follow/);
  assert.doesNotMatch(output.text, /private-a|private-b|secret|content/);
});

test("TTY viewer installs and removes key handlers and restores raw mode on exit", async t => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-replay-view-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "capture.json");
  await writeFile(path, JSON.stringify({ version: REPLAY_VERSION, events: [
    { direction: "outbound", frame: open("private", "$events") },
  ] }));
  class FakeInput extends EventEmitter {
    isTTY = true;
    isRaw = false;
    isPaused() { return false; }
    setRawMode(value) { this.isRaw = value; }
    setEncoding() {}
    resume() {}
    on(event, listener) {
      super.on(event, listener);
      if (event === "keypress" && this.listenerCount("keypress") === 1) {
        queueMicrotask(() => this.emit("keypress", "q", { name: "q" }));
      }
      return this;
    }
  }
  const input = new FakeInput();
  const output = { isTTY: true, text: "", write(text) { this.text += text; } };
  const running = runReplayViewer(path, { input, output, interactive: true });
  await running;
  assert.equal(input.isRaw, false);
  assert.equal(input.listenerCount("keypress"), 0);
  assert.match(output.text, /Remote replay/);
});

test("CLI --replay-file remains offline and emits sanitized JSON lines", async t => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-replay-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "capture.json");
  await writeFile(path, JSON.stringify({ version: REPLAY_VERSION, events: [
    { direction: "outbound", frame: open("private", "$events") },
    { direction: "inbound", frame: item("private", { type: "ready" }) },
  ] }));
  const cli = fileURLToPath(new URL("../bin/dsh-tui.js", import.meta.url));
  const result = spawnSync(process.execPath, [cli, "--replay-file", path], { encoding: "utf8", timeout: 5000, env: { ...process.env, HOME: dir, DSH_HOME: join(dir, "dsh") } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.equal(result.stdout.trim(), JSON.stringify({ direction: "inbound", frame: { type: "item", streamId: "s1", value: REDACTED } }));
  assert.doesNotMatch(result.stdout, /private/);
});
