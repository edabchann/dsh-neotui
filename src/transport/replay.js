/**
 * Bounded, opt-in, privacy-preserving Remote mux replay.
 *
 * The recording protocol intentionally stores only an allowlisted mux envelope.
 * Payloads and error content are discarded wholesale; stream identifiers become
 * per-recording aliases. No body, URL, user-controlled field name or number is
 * retained. The file adapter is the only module with filesystem access.
 */

export const REPLAY_VERSION = 1;
export const REDACTED = "[REDACTED]";
export const MAX_REPLAY_BYTES = 8 * 1024 * 1024;
export const MAX_REPLAY_EVENTS = 20_000;
export const MAX_REPLAY_DURATION_MS = 7 * 24 * 60 * 60 * 1000;

const ENDPOINTS = new Set([
  "$events",
  "session/control",
  "session/follow",
  "workspace/follow",
  "session/page",
  "session/events",
  "job/list",
  "session/observeState",
  "workspaceFiles/changes",
]);

const ENDPOINT_LABELS = new Map([
  ["$events", "events"],
  ["session/control", "control"],
  ["session/follow", "session-follow"],
  ["workspace/follow", "workspace-follow"],
  ["session/page", "session-page"],
  ["session/events", "session-events"],
  ["job/list", "job-list"],
  ["session/observeState", "session-observe-state"],
  ["workspaceFiles/changes", "workspace-files-changes"],
]);

const FRAME_TYPES = new Set(["open", "cancel", "item", "end", "error"]);

/** Safe, compact labels for the offline viewer; never returns file data. */
export function replayEndpointLabel(endpoint) {
  return ENDPOINT_LABELS.get(endpoint) ?? "unknown-endpoint";
}

function plainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function streamAlias(id, aliases) {
  if (typeof id !== "string" || id.length < 1 || id.length > 256) {
    throw new TypeError("invalid replay stream identifier");
  }
  if (!aliases.has(id)) aliases.set(id, `s${aliases.size + 1}`);
  return aliases.get(id);
}

/**
 * Reconstruct a frame from the strict wire envelope allowlist. Unknown keys,
 * payloads, nested objects, numbers, paths, status/code values and source stream
 * ids are not copied. Unsupported protocol fields fail closed.
 */
function sanitizeFrame(frame, aliases) {
  if (!plainObject(frame) || typeof frame.type !== "string" || !FRAME_TYPES.has(frame.type)) {
    throw new TypeError("invalid replay frame type");
  }
  const type = frame.type;
  const allowedKeys = type === "open" ? new Set(["type", "streamId", "endpoint", "payload"])
    : type === "item" ? new Set(["type", "streamId", "value"])
      : type === "error" ? new Set(["type", "streamId", "error"])
        : new Set(["type", "streamId"]);
  if (Object.keys(frame).some(key => !allowedKeys.has(key))) throw new TypeError("unsupported replay frame field");
  const streamId = streamAlias(frame.streamId, aliases);
  if (type === "open") {
    if (typeof frame.endpoint !== "string" || !ENDPOINTS.has(frame.endpoint)) {
      throw new TypeError("unsupported replay endpoint");
    }
    if (frame.payload !== undefined && (!plainObject(frame.payload) ||
        Object.keys(frame.payload).some(key => key !== "args") ||
        (frame.payload.args !== undefined && !plainObject(frame.payload.args)))) {
      throw new TypeError("invalid replay payload");
    }
    return { type, streamId, endpoint: frame.endpoint, payload: { args: {} } };
  }
  if (type === "cancel") return { type, streamId };
  if (type === "error" && frame.error !== undefined && (!plainObject(frame.error) ||
      Object.keys(frame.error).some(key => !["code", "message", "status"].includes(key)))) {
    throw new TypeError("invalid replay error envelope");
  }
  if (type === "item") return { type, streamId, value: REDACTED };
  if (type === "end") return { type, streamId };
  return { type: "error", streamId, error: { code: "replay/error", message: REDACTED } };
}

/** Redact one standalone frame without mutating it. */
export function sanitizeReplayFrame(frame) {
  return sanitizeFrame(frame, new Map());
}

function normalizeRecordingInput(input) {
  let raw = input;
  if (typeof raw === "string") {
    if (Buffer.byteLength(raw, "utf8") > MAX_REPLAY_BYTES) throw new TypeError("replay recording exceeds size limit");
    try { raw = JSON.parse(raw); }
    catch { throw new TypeError("invalid replay JSON"); }
  } else {
    // A byte budget also protects object-based API callers from oversized files.
    let json;
    try { json = JSON.stringify(raw); }
    catch { throw new TypeError("invalid replay recording object"); }
    if (typeof json !== "string" || Buffer.byteLength(json, "utf8") > MAX_REPLAY_BYTES) {
      throw new TypeError("replay recording exceeds size limit");
    }
    try { raw = JSON.parse(json); }
    catch { throw new TypeError("invalid replay recording object"); }
  }
  return raw;
}

/** Strictly validate and reconstruct a recording supplied by an integration or file. */
export function parseReplayRecording(input) {
  const recording = normalizeRecordingInput(input);
  if (!plainObject(recording) || recording.version !== REPLAY_VERSION || !Array.isArray(recording.events)) {
    throw new TypeError(`unsupported replay recording (expected version ${REPLAY_VERSION})`);
  }
  if (recording.events.length > MAX_REPLAY_EVENTS) throw new TypeError("replay recording exceeds event limit");
  const aliases = new Map();
  const events = [];
  let previousAtMs = 0;
  for (let index = 0; index < recording.events.length; index++) {
    const entry = recording.events[index];
    if (!plainObject(entry) || (entry.direction !== "outbound" && entry.direction !== "inbound")) {
      throw new TypeError("invalid replay direction");
    }
    const frame = sanitizeFrame(entry.frame, aliases);
    const outboundType = frame.type === "open" || frame.type === "cancel";
    if ((entry.direction === "outbound") !== outboundType) throw new TypeError("invalid replay frame direction");
    // Legacy recordings have no clock; a synthetic 100ms beat preserves order.
    const atMs = entry.atMs === undefined ? index * 100 : entry.atMs;
    if (!Number.isSafeInteger(atMs) || atMs < previousAtMs || atMs > MAX_REPLAY_DURATION_MS) {
      throw new TypeError("invalid replay timestamp");
    }
    previousAtMs = atMs;
    events.push({ atMs, direction: entry.direction, frame });
  }
  return { version: REPLAY_VERSION, events };
}

export class ReplayRecorder {
  #enabled;
  #maxEvents;
  #events = [];
  #aliases = new Map();
  #start = performance.now();
  #lastAtMs = 0;

  constructor({ enabled = false, maxEvents = 10_000 } = {}) {
    this.#enabled = enabled === true;
    if (!Number.isSafeInteger(maxEvents) || maxEvents < 1 || maxEvents > MAX_REPLAY_EVENTS) {
      throw new TypeError(`maxEvents must be an integer from 1 to ${MAX_REPLAY_EVENTS}`);
    }
    this.#maxEvents = maxEvents;
  }

  get enabled() { return this.#enabled; }
  get size() { return this.#events.length; }

  record(direction, frame) {
    if (!this.#enabled || this.#events.length >= this.#maxEvents) return false;
    if (direction !== "outbound" && direction !== "inbound") return false;
    try {
      const safeFrame = sanitizeFrame(frame, this.#aliases);
      const outboundType = safeFrame.type === "open" || safeFrame.type === "cancel";
      if ((direction === "outbound") !== outboundType) return false;
      const atMs = Math.max(this.#lastAtMs, Math.min(MAX_REPLAY_DURATION_MS, Math.round(performance.now() - this.#start)));
      this.#lastAtMs = atMs;
      this.#events.push({ atMs, direction, frame: safeFrame });
      return true;
    } catch {
      // Recording is best-effort: malformed/future frames must not affect the live socket.
      return false;
    }
  }

  recordOutbound(frame) { return this.record("outbound", frame); }
  recordInbound(frame) { return this.record("inbound", frame); }

  clear() {
    this.#events.length = 0;
    this.#aliases.clear();
    this.#start = performance.now();
    this.#lastAtMs = 0;
  }

  snapshot() { return { version: REPLAY_VERSION, events: this.#events.map(event => ({ atMs: event.atMs, direction: event.direction, frame: { ...event.frame } })) }; }
  toJSON() { return JSON.stringify(this.snapshot()); }
}

export function createReplayRecorder(options) { return new ReplayRecorder(options); }

/** Return a WebSocket-shaped, offline-only replay constructor. */
export function createReplayWebSocket(recording, { strict = true, schedule = queueMicrotask } = {}) {
  const source = parseReplayRecording(recording);
  const state = { cursor: 0, streamMap: new Map() };

  return class ReplayWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;

    constructor() {
      this.readyState = ReplayWebSocket.CONNECTING;
      this.sent = [];
      this.closed = false;
      schedule(() => {
        if (this.closed) return;
        this.readyState = ReplayWebSocket.OPEN;
        this.onopen?.();
        this.#flushInbound();
      });
    }

    send(text) {
      if (this.closed || this.readyState !== ReplayWebSocket.OPEN) throw new Error("replay socket is not open");
      let frame;
      try { frame = JSON.parse(String(text)); }
      catch { throw new Error("replay socket received invalid JSON"); }
      if (!plainObject(frame) || (frame.type !== "open" && frame.type !== "cancel") ||
          typeof frame.streamId !== "string" || frame.streamId.length > 256) {
        if (strict) throw new Error("replay socket received an invalid mux frame");
        return;
      }
      const expected = source.events[state.cursor];
      if (!expected || expected.direction !== "outbound") {
        if (strict) throw new Error("replay exhausted before outbound frame");
        return;
      }
      const expectedStreamId = expected.frame.type === "cancel" ? state.streamMap.get(expected.frame.streamId) : undefined;
      const matches = expected.frame.type === frame.type &&
        (frame.type !== "open" || expected.frame.endpoint === frame.endpoint) &&
        (frame.type !== "cancel" || (expectedStreamId !== undefined && expectedStreamId === frame.streamId));
      if (!matches) {
        if (strict) throw new Error(`replay frame mismatch: expected ${expected.frame.endpoint ?? expected.frame.type}`);
        return;
      }
      this.sent.push({ type: frame.type, endpoint: frame.type === "open" ? frame.endpoint : undefined });
      state.cursor++;
      if (frame.type === "open") state.streamMap.set(expected.frame.streamId, frame.streamId);
      else state.streamMap.delete(expected.frame.streamId);
      this.#flushInbound();
    }

    close() {
      if (this.closed) return;
      this.closed = true;
      this.readyState = ReplayWebSocket.CLOSED;
      this.onclose?.({ code: 1000 });
    }

    #flushInbound() {
      while (!this.closed && source.events[state.cursor]?.direction === "inbound") {
        const recorded = source.events[state.cursor++].frame;
        const streamId = state.streamMap.get(recorded.streamId) ?? recorded.streamId;
        const frame = { ...recorded, streamId };
        schedule(() => { if (!this.closed) this.onmessage?.({ data: JSON.stringify(frame) }); });
      }
    }
  };
}

export function createReplaySocketFactory(recording, options) { return createReplayWebSocket(recording, options); }

/** Wrap a socket constructor; recording exceptions never interrupt live I/O. */
export function createRecordingWebSocket(WebSocketImpl, recorder) {
  if (typeof WebSocketImpl !== "function") throw new TypeError("WebSocketImpl must be a constructor");
  if (!recorder || typeof recorder.recordOutbound !== "function" || typeof recorder.recordInbound !== "function") {
    throw new TypeError("recorder must implement recordOutbound and recordInbound");
  }
  return class RecordingWebSocket {
    static CONNECTING = WebSocketImpl.CONNECTING ?? 0;
    static OPEN = WebSocketImpl.OPEN ?? 1;
    static CLOSING = WebSocketImpl.CLOSING ?? 2;
    static CLOSED = WebSocketImpl.CLOSED ?? 3;
    #socket;
    #handlers = new Map();
    #capture;

    constructor(...args) {
      this.#socket = new WebSocketImpl(...args);
      this.#capture = typeof args[0] === "string" && /\/api\/remote\.mux(?:[?#]|$)/.test(args[0]);
      for (const event of ["onopen", "onerror", "onclose", "onmessage"]) this.#setEvent(event, this.#socket[event]);
    }

    get readyState() { return this.#socket.readyState; }
    get bufferedAmount() { return this.#socket.bufferedAmount; }
    send(data) {
      if (this.#capture) {
        const frame = parseWireFrame(data);
        if (frame) { try { recorder.recordOutbound(frame); } catch { /* best effort */ } }
      }
      return this.#socket.send(data);
    }
    close(...args) { return this.#socket.close(...args); }
    get onopen() { return this.#handlers.get("onopen") ?? null; }
    set onopen(handler) { this.#setEvent("onopen", handler); }
    get onerror() { return this.#handlers.get("onerror") ?? null; }
    set onerror(handler) { this.#setEvent("onerror", handler); }
    get onclose() { return this.#handlers.get("onclose") ?? null; }
    set onclose(handler) { this.#setEvent("onclose", handler); }
    get onmessage() { return this.#handlers.get("onmessage") ?? null; }
    set onmessage(handler) { this.#setEvent("onmessage", handler); }

    #setEvent(name, handler) {
      this.#handlers.set(name, handler ?? null);
      if (name !== "onmessage") { this.#socket[name] = handler ?? null; return; }
      this.#socket[name] = handler ? event => {
        if (this.#capture) {
          const frame = parseWireFrame(event?.data);
          if (frame) { try { recorder.recordInbound(frame); } catch { /* best effort */ } }
        }
        return handler(event);
      } : null;
    }
  };
}

export function createReplayTransport({ recording, record = false, maxEvents, strict = true, schedule } = {}) {
  const recorder = createReplayRecorder({ enabled: record, maxEvents });
  const webSocket = recording === undefined ? undefined : createReplayWebSocket(recording, { strict, schedule });
  return { recorder, webSocket, recordOutbound: frame => recorder.recordOutbound(frame), recordInbound: frame => recorder.recordInbound(frame) };
}

function parseWireFrame(data) {
  if (typeof data === "string") {
    if (Buffer.byteLength(data, "utf8") > 64 * 1024) return null;
    try { const frame = JSON.parse(data); return plainObject(frame) ? frame : null; }
    catch { return null; }
  }
  return plainObject(data) ? data : null;
}
