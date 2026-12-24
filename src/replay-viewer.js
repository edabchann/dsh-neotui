/** Read-only, offline terminal/browser helpers for sanitized replay metadata. */
import { readReplayFile } from "./transport/replay-file.js";
import { replayEndpointLabel } from "./transport/replay.js";
import { emitKeypressEvents } from "node:readline";

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

export function readReplayTimeline(filePath, options) {
  return readReplayFile(filePath, options).then(recording => recording.events.map((event, index) => ({
    index,
    atMs: event.atMs,
    direction: event.direction,
    type: event.frame.type,
    stream: event.frame.streamId,
    endpoint: event.frame.type === "open" ? replayEndpointLabel(event.frame.endpoint) : "",
  })));
}

export function formatReplayTimeline(timeline, { stream, cursor = 0 } = {}) {
  const filtered = timeline.filter(row => stream === undefined || stream === "all" || row.stream === stream);
  if (filtered.length === 0) return "(no replay frames)";
  return filtered.map((row, index) => {
    const selected = index === cursor ? ">" : " ";
    const endpoint = row.endpoint ? ` ${row.endpoint}` : "";
    return `${selected} ${String(row.index).padStart(5, "0")} +${String(row.atMs).padStart(6, "0")}ms ${row.direction.padEnd(8)} ${row.type.padEnd(6)} ${row.stream}${endpoint}`;
  }).join("\n");
}

/**
 * Offline viewer. For non-TTY output it prints one sanitized timeline and exits.
 * TTY controls: ←/→ or j/k step, s cycles stream filters, Space play/pause, q quit.
 * No frame contents, key text, source ids, endpoint inputs or args are displayed.
 */
export async function runReplayViewer(filePath, {
  input = process.stdin,
  output = process.stdout,
  interactive = Boolean(input.isTTY && output.isTTY),
  speed = 1,
  ...options
} = {}) {
  const timeline = await readReplayTimeline(filePath, options);
  if (!interactive || !input.isTTY || !output.isTTY || timeline.length === 0) {
    output.write(`${formatReplayTimeline(timeline, { cursor: -1 })}\n`);
    return timeline;
  }

  const streams = ["all", ...new Set(timeline.map(row => row.stream))];
  let streamIndex = 0;
  let cursor = 0;
  let playing = false;
  let timer = null;
  let closed = false;
  let resolveViewer;
  const wasRaw = Boolean(input.isRaw);
  const wasPaused = input.isPaused?.() ?? false;
  const render = () => {
    const filtered = timeline.filter(row => streams[streamIndex] === "all" || row.stream === streams[streamIndex]);
    cursor = clamp(cursor, 0, Math.max(0, filtered.length - 1));
    output.write("\x1b[2J\x1b[H");
    output.write(`Remote replay · ${streams[streamIndex]} · ${playing ? "playing" : "paused"} · ←/→ step · s filter · Space play/pause · q quit\n`);
    output.write(`${formatReplayTimeline(timeline, { stream: streams[streamIndex], cursor })}\n`);
  };
  const stop = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    playing = false;
  };
  const cleanup = () => {
    if (closed) return;
    closed = true;
    stop();
    input.off("keypress", onKey);
    input.off("end", onEnd);
    input.off("close", onEnd);
    if (input.isTTY) input.setRawMode?.(wasRaw);
    if (wasPaused) input.pause?.();
    output.write("\x1b[?25h\x1b[0m\n");
  };
  const next = () => {
    if (closed) return;
    const filtered = timeline.filter(row => streams[streamIndex] === "all" || row.stream === streams[streamIndex]);
    if (cursor >= filtered.length - 1) { stop(); render(); return; }
    const previousAt = filtered[cursor]?.atMs ?? 0;
    cursor++;
    render();
    const delay = clamp((filtered[cursor].atMs - previousAt) / Math.max(0.05, Math.min(20, Number(speed) || 1)), 20, 10_000);
    if (playing) timer = setTimeout(next, delay);
  };
  function onKey(_str, key = {}) {
    if (closed) return;
    const name = key.name;
    if (key.ctrl && name === "c" || name === "q" || name === "escape") { cleanup(); resolveViewer?.(); return; }
    if (key.name === "space") {
      playing = !playing;
      if (playing) timer = setTimeout(next, 0);
      else if (timer) clearTimeout(timer);
      render();
      return;
    }
    if (name === "right" || name === "down" || name === "j") { stop(); const rows = timeline.filter(row => streams[streamIndex] === "all" || row.stream === streams[streamIndex]); cursor = clamp(cursor + 1, 0, rows.length - 1); render(); }
    else if (name === "left" || name === "up" || name === "k") { stop(); cursor = Math.max(0, cursor - 1); render(); }
    else if (name === "s") { stop(); streamIndex = (streamIndex + 1) % streams.length; cursor = 0; render(); }
  }
  function onEnd() { cleanup(); resolveViewer?.(); }

  input.setEncoding?.("utf8");
  emitKeypressEvents(input);
  input.setRawMode?.(true);
  input.resume?.();
  output.write("\x1b[?25l");
  input.on("keypress", onKey);
  input.on("end", onEnd);
  render();
  await new Promise(resolve => {
    resolveViewer = resolve;
    input.once("close", onEnd);
  }).finally(cleanup);
  return timeline;
}
