// api.js — DeepSeek Harness wire client: unary RPC over HTTP POST, live frames
// over a WebSocket, responses over /api/respond (legacy) or $events/result (0.1.5).
//
// Multiple Host generations are supported behind one legacy call surface so every
// existing caller (and the unit tests that stub `app.api.call`) stays unchanged:
//
//   legacy (the pre-0.1.2 dotted surface this client was written against)
//     request  → POST /api/<dotted.method>  {type:"client-request", rpcId, method, payload:{...}}
//     frames   → WS /api/events.mux + /api/events.host server-request frames
//     respond  → POST /api/respond {type:"client-response", rpcId, result}
//   modern (dsh 0.1.5; 0.1.2-rc.1 already exposes the same namespaces)
//     request  → POST /api/<namespace>/<method>
//                {type:"client-request", rpcId, method, payload:{args:{...}}}
//     frames   → WS /api/remote.mux, logical streams `$events` (forwarded Host
//                events) and `session/control` (jobs / queue / projection),
//                translated back into the legacy frame vocabulary below
//     respond  → POST /api/$events/result {args:{clientId, eventId, outcome}}
//
//   DSH 0.3/0.4 use the same RPC envelopes but an operator Peer owns exactly one
//   mux, and binary results arrive in multipart/form-data responses.
// The callers keep speaking the legacy surface: the dotted method name plus the
// flat request body. Everything below translates that into a modern call.
//
// The tables are the empirically probed 0.1.5 contract: every entry was verified
// against a live 0.1.5 host (see CHANGELOG/tests). Namespace renames go through
// `wire`; payload reshaping goes through `args`; response reshaping goes through
// `result`; methods whose 0.1.5 replacement is not a single unary call
// (workspace.list, session.history, host.describe, session.models, subagent.history)
// use `invoke`.
//
//   response → {type:"server-response", rpcId, result:{ok:true,value} | {ok:false,error}}
//   streams  → WS {type:"open",streamId,endpoint,payload:{args}} /
//              {type:"item"|"end"|"error", streamId, ...}

import { ApiError, discardBody, withDeadline } from "./transport/http.js";
import { WorkspaceFeed } from "./transport/workspaces.js";
import { createRecordingWebSocket } from "./transport/replay.js";
export { ApiError };

const DEFAULT_BASE = "http://127.0.0.1:3080";

const transient = error => ["transport", "timeout", "cancelled"].includes(error.code)
  || error.status >= 500 || [408, 425, 429].includes(error.status);

function channel() {
  return {
    ws: null, connected: false, unsupported: false, opening: false, everOpened: false,
    retryDelay: 500, attempt: 0, timer: null, handshake: null, retryAt: null, reason: null,
  };
}

/** Protocol identifiers cached on `api.protocol`. */
export const PROTOCOL_LEGACY = "legacy";
export const PROTOCOL_015 = "0.1.5";
export const PROTOCOL_030 = "0.3";

/** Values the 0.1.5 host reports for `type:"error"` frames or bad envelopes. */
const ARGUMENT_INVALID = "gateway/arguments-invalid";

/** Random id used where the 0.1.5 contract requires a client-minted request id. */
const mintId = (prefix) =>
  `${prefix}-${globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2)}`;

/** Drop `undefined`-valued keys so a strict host decoder never sees them. */
function dense(object) {
  const out = {};
  for (const [key, value] of Object.entries(object)) if (value !== undefined) out[key] = value;
  return out;
}

/** Fold a legacy flat `{sessionId, ...}` payload into a 0.1.5 `{request:{...}}` arg. */
const asRequest = (payload) => ({ request: dense(payload ?? {}) });

/** Legacy `{sessionId}` -> 0.1.5 `{agentId}` (goals/subagents/commands address an agent). */
const asAgent = (payload) => {
  const { sessionId, ...rest } = payload ?? {};
  return dense({ agentId: sessionId, ...rest });
};

/**
 * One `sessionAddress` for the 0.1.5 session/page + session/follow pair.
 * @param {{sessionId?:string,parentSessionId?:string,childSessionId?:string,mode?:string}} payload
 * @returns {{kind:"session",sessionId:string}|{kind:"subagent",parentSessionId:string,childSessionId:string,mode:string}}
 */
function addressOf(payload) {
  if (payload?.childSessionId !== undefined) {
    return {
      kind: "subagent",
      parentSessionId: payload.parentSessionId,
      childSessionId: payload.childSessionId,
      mode: payload.mode ?? "continuable",
    };
  }
  return { kind: "session", sessionId: payload?.sessionId };
}

/**
 * Legacy `session.history`/`subagent.history` value from a 0.1.5 page.
 * The legacy surface called the record array `events`; 0.1.5 calls it `records`.
 */
const asHistory = (value) => ({
  events: value?.records ?? [],
  hasMore: value?.hasMore ?? false,
  ...(value?.projections !== undefined ? { projections: value.projections } : {}),
});

/**
 * The legacy -> 0.1.5 translation table. Keys are the method names the TUI has
 * always called; values describe how to reach the 0.1.5 host.
 *
 *  - `wire`   : the 0.1.5 endpoint posted to `/api/<wire>`
 *  - `args`   : legacy payload -> the endpoint's `args` object
 *  - `result` : the endpoint's returned value -> the legacy value
 *  - `invoke` : replacement for the whole call when no single unary endpoint
 *               reproduces the legacy behaviour (streams, derived values)
 */
export const METHODS_015 = {
  // ---- session -----------------------------------------------------------
  "session.list": {
    wire: "session/list",
    // 0.1.5 names this parameter `_request` (leading underscore) — verified live.
    args: (p) => ({ _request: dense(p ?? {}) }),
    result: (value, _payload, api) => api.rememberList(value),
  },
  "session.history": {
    wire: "session/page",
    invoke: (api, p, options) => api.sessionHistory(p, options),
  },
  "session.create": { wire: "session/create", args: asRequest },
  "session.prompt": {
    wire: "session/prompt",
    args: (p) => ({ request: dense({ ...p, requestId: p?.requestId ?? mintId("req") }) }),
  },
  "session.cancel": { wire: "session/cancel", args: asRequest },
  "session.fork": { wire: "session/fork", args: asRequest },
  "session.rename": { wire: "session/rename", args: asRequest },
  "session.search": { wire: "session/search", args: asRequest },
  "session.selectModel": { wire: "session/selectModel", args: asRequest },
  "session.updateQueue": { wire: "session/updateQueue", args: asRequest },
  "session.attachment": { wire: "session/attachment", args: asRequest },
  "session.models": {
    wire: "session/modelCatalog",
    // Legacy `{current, routable, groups, failures}` <- 0.1.5 ModelCatalog.
    invoke: async (api, p) => {
      const catalog = await api.readCatalog();
      const cached = api.modelSelectionFor(p?.sessionId);
      return {
        current: cached ?? catalog?.default ?? null,
        routable: (catalog?.routableProviders ?? []).length > 0,
        groups: catalog?.groups ?? [],
        failures: catalog?.failures ?? [],
      };
    },
  },

  // ---- workspace ---------------------------------------------------------
  // `workspace/list` was removed in 0.1.5; the workspace follower's opening
  // baseline frame carries the identical `{items, archivedSessionIds}` value.
  "workspace.list": {
    invoke: async (api) => {
      const frame = await api.streamOnce("workspace/follow", {});
      if (frame?.type === "baseline") return frame.value ?? { items: [], archivedSessionIds: [] };
      return { items: [], archivedSessionIds: [] };
    },
  },
  "workspace.create": { wire: "workspace/create", args: asRequest },
  "workspace.delete": { wire: "workspace/delete", args: asRequest },
  "workspace.rename": { wire: "workspace/rename", args: asRequest },
  "workspace.insertBefore": { wire: "workspace/insertBefore", args: asRequest },
  "workspace.insertSessionBefore": { wire: "workspace/insertSessionBefore", args: asRequest },
  "workspace.archiveSession": { wire: "workspace/archiveSession", args: asRequest },

  // ---- agent presets -----------------------------------------------------
  "agentPreset.list": { wire: "agentPresets/list", args: () => ({}) },
  "agentPreset.read": { wire: "agentPresets/read", args: (p) => ({ agentPreset: p?.agentPreset }) },
  "agentPreset.copy": {
    wire: "agentPresets/copy",
    args: (p) => dense({ from: p?.from, id: p?.agentPreset, name: p?.name }),
    result: (v, p) => ({ agentPreset: v?.agentPreset ?? p?.agentPreset ?? p?.id }),
  },
  "agentPreset.select": {
    wire: "agentPresets/select",
    args: (p) => dense({ agentId: p?.sessionId, agentPreset: p?.agentPreset }),
    result: (v) => ({ agentPreset: typeof v === "string" ? v : v?.agentPreset }),
  },
  "agentPreset.remove": {
    wire: "agentPresets/deletePreset",
    args: (p) => ({ id: p?.agentPreset ?? p?.id }),
    result: () => ({}),
  },
  "agentPreset.openDocument": {
    wire: "settings/openAgentPresetDirectory",
    args: (p) => ({ agentPreset: p?.agentPreset }),
  },

  // ---- skills / subagents ------------------------------------------------
  "skill.list": { wire: "skills/list", args: (p) => ({ request: dense({ sessionId: p?.sessionId }) }) },
  "subagent.list": { wire: "subagents/list", args: (p) => ({ parentSessionId: p?.parentSessionId }) },
  "subagent.prompt": {
    wire: "subagents/prompt",
    // 0.1.5 requires a client request id and an explicit delivery mode.
    args: (p) => ({
      request: dense({
        ...p,
        requestId: p?.requestId ?? mintId("sub"),
        delivery: p?.delivery ?? "queue",
      }),
    }),
  },
  "subagent.interrupt": {
    wire: "subagents/interruptByParent",
    args: (p) => dense({ parentSessionId: p?.parentSessionId, childSessionId: p?.childSessionId, mode: p?.mode ?? "continuable" }),
    result: () => ({ accepted: true }),
  },
  "subagent.history": {
    wire: "session/page",
    invoke: (api, p) => api.sessionHistory(p),
  },

  // ---- host --------------------------------------------------------------
  // `host.describe` is gone; the resident model catalog carries the two fields
  // the TUI reads (provider/model for the status bar).
  "host.describe": {
    invoke: async (api) => {
      const catalog = await api.readCatalog();
      return {
        // A wire dialect (notably "0.1.5" on 0.2 Hosts) is not a release.
        protocol: api.protocol,
        version: catalog?.dshVersion ?? catalog?.runtimeVersion,
        cwd: "",
        provider: catalog?.default?.provider,
        model: catalog?.default?.model,
        attachedSessions: 0,
        canOpenPath: true,
      };
    },
  },
  "host.listDirectory": { wire: "directoryPicker/list", args: (p) => dense({ path: p?.path }) },
  "host.createDirectory": {
    wire: "directoryPicker/createDirectory",
    args: (p) => dense({ path: p?.path, name: p?.name }),
    result: (v) => (typeof v === "string" ? { path: v } : (v ?? {})),
  },
  "host.openPath": {
    wire: "session/openWorkspacePath",
    args: (p) => ({ request: dense({ path: p?.path }) }),
  },

  // ---- llm ---------------------------------------------------------------
  "llm.providers": {
    wire: "llm/listConfigurableProviders",
    args: () => ({}),
    result: (v) => ({ providers: Array.isArray(v) ? v : (v?.providers ?? []) }),
  },
  "llm.models": {
    wire: "session/modelCatalog",
    args: () => ({}),
    result: (v) => ({ groups: v?.groups ?? [], failures: v?.failures ?? [] }),
  },
  "llm.discoverModels": {
    wire: "llm/discoverModels",
    args: (p) => ({
      settingsNs: p?.settingsNs,
      request: dense({ provider: p?.provider, baseURL: p?.baseURL, api: p?.api, apiKey: p?.apiKey }),
    }),
    result: (v) => ({ models: Array.isArray(v) ? v : (v?.models ?? []) }),
  },

  // ---- settings / credentials -------------------------------------------
  "settings.describe": { wire: "settings/describe", args: () => ({}) },
  "settings.mutate": {
    wire: "settings/mutate",
    args: (p) => dense({ ns: p?.ns, ops: p?.ops ?? [], expectedRevision: p?.expectedRevision }),
  },
  "settings.openDocument": {
    wire: "settings/openSettingsDocument",
    args: () => ({}),
    result: (v) => v ?? { opened: true },
  },
  "credentials.describe": { wire: "credentials/describe", args: (p) => ({ refs: p?.refs ?? [] }) },
  "credentials.set": { wire: "credentials/set", args: (p) => dense({ ref: p?.ref, value: p?.value }) },
  "credentials.unset": { wire: "credentials/unset", args: (p) => ({ ref: p?.ref }) },

  // ---- unary methods that kept both name and payload shape ---------------
  "messageFeedback/list": { wire: "messageFeedback/list", args: (p) => ({ request: dense(p?.request ?? p) }) },
  "messageFeedback/put": { wire: "messageFeedback/put", args: (p) => ({ request: dense(p?.request ?? p) }) },
  "messageFeedback/delete": { wire: "messageFeedback/delete", args: (p) => ({ request: dense(p?.request ?? p) }) },
  "commands/list": { wire: "commands/list", args: (p) => ({ agentId: p?.agentId ?? p?.sessionId }) },
  "commands/execute": {
    wire: "commands/execute",
    args: (p) => dense({
      agentId: p?.agentId ?? p?.sessionId,
      line: p?.line,
      // 0.1.5 renamed the attachment list; the old call sites still pass `images`.
      submittedAttachments: p?.submittedAttachments ?? p?.images ?? [],
    }),
    // 0.1.2 called this field `images`; ArgCompat below retries with it.
    compatArgs: (p) => dense({
      agentId: p?.agentId ?? p?.sessionId,
      line: p?.line,
      images: p?.submittedAttachments ?? p?.images ?? [],
    }),
  },
  "pluginInventory/list": { wire: "pluginInventory/list", args: () => ({}) },

  // ---- goals -------------------------------------------------------------
  "goal.create": {
    wire: "goals/create",
    args: (p) => ({
      agentId: p?.sessionId,
      request: dense({ objective: p?.objective, maxGoalRounds: p?.maxGoalRounds }),
    }),
    result: (v) => ({ ref: v?.ref ?? v }),
  },
  "goal.edit": {
    wire: "goals/edit",
    args: (p) => ({
      agentId: p?.sessionId,
      ref: p?.ref,
      request: dense({ objective: p?.objective, maxGoalRounds: p?.maxGoalRounds }),
    }),
    result: (v) => ({ ref: v?.ref ?? { id: v?.id, revision: v?.revision } }),
  },
  "goal.get": { wire: "goals/get", args: asAgent },
  "goal.pause": { wire: "goals/pause", args: asAgent, result: (v) => ({ ref: v?.ref ?? { id: v?.id, revision: v?.revision } }) },
  "goal.resume": { wire: "goals/resume", args: asAgent, result: (v) => ({ ref: v?.ref ?? { id: v?.id, revision: v?.revision } }) },
  "goal.complete": { wire: "goals/complete", args: asAgent, result: (v) => ({ ref: v?.ref ?? { id: v?.id, revision: v?.revision } }) },
  "goal.clear": { wire: "goals/clear", args: asAgent, result: () => ({ cleared: true }) },
};

// Only endpoints whose wire contract differs from 0.1.5 are overridden here.
const METHODS_030 = {
  ...METHODS_015,
  "workspace.list": { invoke: api => api.listWorkspaces() },
  // DSH 0.4 environment endpoints. Keep their request/response envelopes
  // behind the same flat legacy surface used by the TUI; older Hosts never
  // receive these calls unless the 0.4 environment UI is available.
  "workspace.updateEnvironment": {
    wire: "workspace/updateEnvironment",
    args: (p) => ({ request: dense({ environmentId: p?.environmentId, resources: p?.resources }) }),
    result: (value) => value?.environment ?? value,
  },
  "workspace.checkResources": {
    wire: "workspace/checkResources",
    args: (p) => ({ request: dense({ resources: p?.resources }) }),
    result: (value) => value?.unavailable ?? [],
  },
  "llm.models": { ...METHODS_015["llm.models"], wire: "models/catalog" },
  "host.openPath": { ...METHODS_015["host.openPath"], wire: "desktopFiles/open" },
  "subagent.list": {
    invoke: async (api, { parentSessionId }) => {
      const block = await api.callModern("session/projections", { request: { sessionId: parentSessionId } });
      const entries = (block?.values?.subagentCatalog ?? []).map(child => ({
        ...child, activity: api.runningSessions.has(child.id) ? "running" : "inactive",
      }));
      return { entries, parentAvailable: block?.kind === "sequenced" };
    },
  },
  "subagent.prompt": {
    wire: "subagents/prompt",
    args: ({ childSessionId, content, clientTimeZone, requestId, delivery }) => ({
      request: dense({ childSessionId, content, clientTimeZone, requestId: requestId ?? mintId("sub"), delivery: delivery ?? "queue" }),
    }),
  },
  "subagent.interrupt": {
    wire: "subagents/interruptByUser", args: p => ({ childSessionId: p.childSessionId }),
  },
};

// ---- 0.1.5 forwarded events ($events) --------------------------------------
/**
 * The Host-side allowlist this client consumes
 * (`@deepseek-ai/dsh-api-remotes` API_REMOTE_FORWARDED_EVENTS, probed live on
 * 0.1.5-rc.1). Every member is either:
 *
 *  - `emit`      fire-and-forget; the wire item is `{type:"emit", event, args}`
 *                where `args` is the ORIGINAL Cordis argument array, and no
 *                answer is expected (the official client never answers these);
 *  - `waterfall` a scoped Host decision that BLOCKS until this client answers
 *                through `$events/result` (`{kind:"next"}` delegates to the next
 *                answerer — fail closed for approvals —, `{kind:"result",value}`
 *                resolves it, `{kind:"rejected"}` rejects it).
 *
 * `frame` projects the wire payload into the TUI's pre-existing frame
 * vocabulary so `src/views.js` needs no changes; `answer`/`reject` project the
 * TUI's answer value back onto the waterfall result.
 */
export const REMOTE_EVENTS_015 = {
  // ---- session lifecycle (Host-wide broadcasts) --------------------------
  /** `ctx.emit("api-session/added", summary)` */
  "api-session/added": {
    mode: "emit",
    frame: (args) => (typeof args[0]?.sessionId === "string" ? [{ type: "host/session-added", sessionId: args[0].sessionId }] : []),
  },
  /** `ctx.emit("api-session/removed", sessionId)` */
  "api-session/removed": {
    mode: "emit",
    frame: (args) => (typeof args[0] === "string" ? [{ type: "host/session-removed", sessionId: args[0] }] : []),
  },
  /** `ctx.emit("api-session/status", agentId, running)` */
  "api-session/status": {
    mode: "emit",
    frame: (args) => (typeof args[0] === "string" ? [{ type: "host/session-status", sessionId: args[0], running: args[1] === true }] : []),
  },
  /** `ctx.emit("api-session/error", agentId, errorChain(error) | message)` */
  "api-session/error": {
    mode: "emit",
    frame: (args) => (typeof args[0] === "string" ? [{ type: "host/agent-error", sessionId: args[0], message: messageText(args[1]) }] : []),
  },
  // `api-session/activity(sessionId, time)` mirrors the durable
  // `session/activity` marker the sidebar already refreshes by polling; the TUI
  // has no frame for it, so it is acknowledged by ignoring it.
  "api-session/activity": { mode: "emit", frame: () => [] },

  // ---- forwarded emits with no TUI surface (documented, deliberately no-op)
  "agent-preset/selected": { mode: "emit", frame: () => [] },
  "commands/change": { mode: "emit", frame: () => [] },
  "credentials/reference-updated": { mode: "emit", frame: () => [] },
  "settings/document-updated": { mode: "emit", frame: () => [] },
  "llm/adapters-updated": { mode: "emit", frame: () => [] },
  "goal/activation-changed": { mode: "emit", frame: () => [] },
  "cordis/request-run": { mode: "emit", frame: () => [] },
  "cordis/request-run-resolved": { mode: "emit", frame: () => [] },
  "cordis/dynamic-package": { mode: "emit", frame: () => [] },
  "cordis/dynamic-retract": { mode: "emit", frame: () => [] },
  "cordis/inspect-query": { mode: "emit", frame: () => [] },
  "cordis/inspect-query-resolved": { mode: "emit", frame: () => [] },

  // ---- blocking decisions -------------------------------------------------
  /**
   * `approval/request` waterfall, request `{toolName, callId?, reason?}`
   * (the Host strips `agent`/`signal` before forwarding). Answering resolves
   * the approval gate itself, so this must stay pending until the human chose:
   * the TUI's answer value `{sessionId, approvalId, outcome}` maps to the
   * closed outcome string the Host accepts.
   */
  "approval/request": {
    mode: "waterfall",
    frame: (request, context) => [{
      type: "approval/requested",
      sessionId: context.agentId,
      approvalId: context.eventId,
      callId: request?.callId,
      toolName: request?.toolName,
      reason: request?.reason,
      __rpcId: context.eventId,
    }],
    answer: (value) => (typeof value === "string" ? value : value?.outcome),
  },
  /**
   * `user-questions/request` waterfall, request `{questions:[{id, question,
   * header?, detail?, options?, multiSelect?, intent?}]}` — the shape the TUI's
   * QuestionPopup already renders. The answer value is the whole
   * `{answers:[{id, selected, custom?}]}` batch; cancellation mirrors the
   * official client's `UserQuestionError("ASK_CANCELLED")`.
   */
  "user-questions/request": {
    mode: "waterfall",
    frame: (request, context) => [{
      type: "question/requested",
      sessionId: context.agentId,
      questions: request?.questions ?? [],
      __rpcId: context.eventId,
    }],
    answer: (value) => (value && typeof value === "object" && "answer" in value ? value.answer : value),
    reject: { name: "UserQuestionError", message: "the user cancelled ask_user_question", code: "ASK_CANCELLED" },
  },
};

/** Human-readable text for a forwarded error argument (string or error chain). */
function messageText(value) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    if (typeof value.message === "string") return value.message;
    try { return JSON.stringify(value); } catch { return String(value); }
  }
  return String(value ?? "");
}

/**
 * One `$events` item -> zero or more TUI frames (pure; unit-tested).
 * `waterfall` items also report the correlation the answer path needs.
 * @returns {{frames:object[], waterfall?:{eventId:string,kind:string,entry:object}}}
 */
export function translateRemoteItem(value) {
  if (value?.type === "emit") {
    const entry = REMOTE_EVENTS_015[value.event];
    if (entry === undefined || entry.mode !== "emit") return { frames: [] };
    const args = Array.isArray(value.args) ? value.args : [];
    return { frames: entry.frame(args, value) };
  }
  if (value?.type === "waterfall") {
    const entry = REMOTE_EVENTS_015[value.event];
    if (entry === undefined || entry.mode !== "waterfall") return { frames: [] };
    const context = { eventId: value.eventId, agentId: value.agentId };
    return {
      frames: entry.frame(value.request ?? {}, context),
      waterfall: { eventId: value.eventId, kind: value.event, entry },
    };
  }
  if (value?.type === "cancel") {
    // The Host withdrew a pending decision (turn cancelled, agent released):
    // close whichever popup is showing that event.
    return {
      frames: [
        { type: "approval/resolved", approvalId: value.eventId },
        { type: "question/resolved", questionRpcId: value.eventId },
      ],
      cancelled: value.eventId,
    };
  }
  return { frames: [] };
}

/**
 * One `session/control` stream item -> the TUI's jobs/queue/projection frames.
 * `baseline` expands into one snapshot frame per session so a fresh connection
 * carries the same per-session state the legacy mux pushed at subscribe time.
 */
export function translateControlItem(value) {
  switch (value?.type) {
    case "jobs":
      return [{ type: "session/jobs", sessionId: value.sessionId, jobs: value.jobs ?? [] }];
    case "queue":
      return [{ type: "session/queue", sessionId: value.sessionId, items: value.items ?? [] }];
    case "projection":
      if (Array.isArray(value.changes)) {
        return value.changes.flatMap(({ key, val }) => translateControlItem({
          type: "projection", sessionId: value.sessionId, seq: value.seq, key, value: val,
        }));
      }
      return [
        { type: "session/projection", sessionId: value.sessionId, key: value.key, value: value.value, seq: value.seq },
        // A title projection is what the sidebar renders: the legacy vocabulary
        // signalled it separately, so keep delivering that frame too.
        ...(value.key === "title" ? [{ type: "session/title", sessionId: value.sessionId }] : []),
      ];
    case "baseline": {
      const frames = [];
      for (const [sessionId, jobs] of Object.entries(value.value?.jobs ?? {})) frames.push({ type: "session/jobs", sessionId, jobs });
      for (const [sessionId, items] of Object.entries(value.value?.queues ?? {})) frames.push({ type: "session/queue", sessionId, items });
      for (const [sessionId, block] of Object.entries(value.value?.projections ?? {})) {
        for (const [key, projected] of Object.entries(block?.values ?? {})) {
          frames.push({ type: "session/projection", sessionId, key, value: projected, seq: block?.asOfSeq });
          if (key === "title") frames.push({ type: "session/title", sessionId });
        }
      }
      return frames;
    }
    default:
      return [];
  }
}

/**
 * Expand the compact accumulated assistant stream a `session/follow` snapshot
 * carries for an in-flight attempt (`SessionAssistantStreamBaseline.activeAttempt.stream`)
 * back into the exact ordered stream chunks. 0.1.5 does not persist
 * `assistant/chunk` events, so this is the only way a client that joins
 * mid-attempt can render the text already streamed; membership and order are
 * lossless (runs pack consecutive deltas of one block, `dt` carries the gaps).
 * @param {object[]} records compact `AssistantStreamRecord[]`.
 * @returns {{time:number,chunk:object}[]} detached timed chunks.
 */
export function expandCompactAssistantStream(records) {
  const out = [];
  for (const record of records ?? []) {
    if (record?.type === "chunk") { out.push({ time: record.time, chunk: record.chunk }); continue; }
    if (record?.type === "text-chunks" || record?.type === "reasoning-chunks") {
      const texts = record.texts ?? [];
      let time = record.time0 ?? 0;
      for (let i = 0; i < texts.length; i++) {
        if (i > 0) time += record.dt?.[i - 1] ?? 0;
        out.push({ time, chunk: { type: record.type === "text-chunks" ? "text-delta" : "reasoning-delta", index: record.index, text: texts[i] } });
      }
      continue;
    }
    if (record?.type === "tool-call-chunks") {
      const args = record.args ?? [];
      let time = record.time0 ?? 0;
      for (let i = 0; i < args.length; i++) {
        if (i > 0) time += record.dt?.[i - 1] ?? 0;
        out.push({
          time,
          chunk: { type: "tool-call-delta", index: record.index, id: record.id, ...(record.name === undefined ? {} : { name: record.name }), argumentsDelta: args[i] },
        });
      }
      continue;
    }
    // Unknown compact record: never invent a chunk from it.
  }
  return out;
}

export class Api {
  constructor({
    base = DEFAULT_BASE,
    token = undefined,
    log = () => {},
    onFrame = () => {},
    onHostFrame = () => {},
    onStateChange = () => {},
    onDegrade = () => {},
    protocol = undefined,
    timeoutMs = 30_000,
    connectTimeoutMs = 10_000,
    webSocket: WebSocketImpl = globalThis.WebSocket,
    replayRecorder = undefined,
    fetchImpl = globalThis.fetch?.bind(globalThis),
  } = {}) {
    this.setBase(base, token);
    this.log = log;
    this.onFrame = onFrame;
    this.onHostFrame = onHostFrame;
    this.onStateChange = onStateChange;
    this.onDegrade = onDegrade;
    // Recording is opt-in and in-memory. URL/options remain owned by the Host
    // connection path and never enter the recorder. Tests/replay fixtures can
    // still inject their own WebSocket implementation without a recorder.
    this.replayRecorder = replayRecorder ?? null;
    this.WebSocketImpl = replayRecorder && WebSocketImpl
      ? createRecordingWebSocket(WebSocketImpl, replayRecorder)
      : WebSocketImpl;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.connectTimeoutMs = connectTimeoutMs;
    this.latencyMs = null;
    this.ws = null;
    this.hostWs = null;
    this.muxWs = null;
    this.closed = false;
    this.connected = false;
    /** "legacy" | "0.1.5" | "0.3" | null (undetected). */
    this.protocol = this.#configuredProtocol = protocol ?? process.env.DSH_TUI_PROTOCOL ?? null;
    this.runningSessions = new Set();
    this.operatorMux = null;
    this.cookie = null;
    this.authFailed = false;
    this.connectionState = { mux: channel(), host: channel() };
    // 0.1.5 remote-mux state: the `$events` generation identity plus the
    // blocking decisions this client currently holds (eventId -> descriptor).
    this.remoteState = { clientId: null, events: null, control: null, pending: new Map(), answered: new Set() };
    // The ACTIVE session's `session/follow` subscription (null = none). It rides
    // the same mux socket, so it is re-opened per socket generation.
    this.follow = null;
    // Extra logical Remote streams the UI subscribes to (workspaceFiles/changes
    // and anything else opened through `subscribeRemote`). They ride the SAME
    // mux socket, so they are re-opened with each socket generation.
    this.remoteSubs = new Set();
    this.remoteSubById = new Map();
    this.#cursorBySession = new Map();
    this.#selectionBySession = new Map();
    this.#degraded = new Set();
    this.#detectPromise = null;
    this.#authPromise = null;
  }

  #cursorBySession;
  #selectionBySession;
  #degraded;
  #detectPromise;
  #authPromise;
  #configuredProtocol;
  #workspaceFeed;
  #sessionEventsSupported;
  #authError = null;
  #authEpoch = 0;
  #life = new AbortController();

  get modern() { return this.protocol === PROTOCOL_015 || this.current; }
  get current() { return this.protocol === PROTOCOL_030; }
  get catalogEndpoint() { return this.current ? "models/catalog" : "session/modelCatalog"; }
  get methods() { return this.current ? METHODS_030 : METHODS_015; }

  #initialCatalog;
  readCatalog() {
    const initial = this.#initialCatalog;
    this.#initialCatalog = undefined;
    return initial ?? this.callModern(this.catalogEndpoint, {});
  }

  /** Resolve a lazily supplied launch URL before any transport is opened. */
  setBase(base, token) {
    if (this.cookie || this.#authPromise || this.muxWs) throw new Error("Host already connected");
    const { url, token: urlToken } = splitToken(base);
    this.base = url.replace(/\/$/, "");
    this.token = token ?? urlToken ?? process.env.DSH_TUI_TOKEN ?? null;
  }

  /** One-time user-visible degradation notice (toast / status hook). */
  degrade(kind, message) {
    if (this.#degraded.has(kind)) return;
    this.#degraded.add(kind);
    this.log(`[api] degraded: ${kind}: ${message}`);
    try { this.onDegrade(kind, message); } catch { /* notice must never throw */ }
  }

  /** Cached model selection for one session, learned from session/list projections. */
  modelSelectionFor(sessionId) {
    return sessionId === undefined ? undefined : this.#selectionBySession.get(sessionId);
  }

  // ---- authentication ----------------------------------------------------
  /**
   * Exchange the launch token for an operator cookie, or for a browser cookie
   * on older Hosts without /connect.
   */
  async ensureAuth() {
    if (this.cookie !== null || this.authFailed || !this.token) return this.cookie;
    // Only concurrent callers share the work. A transient failure must not
    // poison future requests or reconnect attempts.
    if (this.#authPromise === null) {
      const epoch = this.#authEpoch;
      this.#authPromise = this.#exchangeToken(epoch).finally(() => {
        if (epoch === this.#authEpoch) this.#authPromise = null;
      });
    }
    return this.#authPromise;
  }

  async #requireAuth() {
    if (this.#life.signal.aborted) throw new ApiError({ code: "cancelled", message: "连接已关闭" });
    if (this.authFailed) throw this.#authError;
    if (this.token && !(await this.ensureAuth())) {
      throw this.#authError ?? new ApiError({ code: "auth", message: "Host 身份验证失败" });
    }
  }

  #resetAuth() {
    this.#authEpoch++;
    this.cookie = this.operatorMux = this.#authPromise = this.#authError = null;
    this.authFailed = false;
  }

  async #exchangeToken(epoch) {
    try {
      // Only the embedded runtime supplies this callback. Re-resolve on
      // each new authentication epoch, never on each individual RPC.
      if (this.refreshToken) {
        const fresh = await this.refreshToken();
        if (epoch !== this.#authEpoch || this.closed) return null;
        if (fresh) this.token = fresh;
      }
      const token = encodeURIComponent(this.token);
      const get = path => withDeadline(Math.min(this.connectTimeoutMs, this.timeoutMs), [this.#life.signal], async signal => {
        const response = await this.fetchImpl(`${this.base}/${path}`, { method: "GET", redirect: "manual", signal });
        discardBody(response);
        return response;
      });
      let res, mux = null;
      if (this.protocol === null || this.current) {
        res = await get(`connect?token=${token}&interactions=answer`);
        if (epoch !== this.#authEpoch) return null;
        if (res.status === 302) {
          const url = URL.parse(res.headers.get("location"), this.base);
          if (!url || url.origin !== new URL(this.base).origin || url.username || url.password || !url.pathname.endsWith("/api/remote.mux")) {
            throw new ApiError({ code: "auth", message: "Host 返回了无效的实时连接地址" });
          }
          mux = url.href.replace(/^http/, "ws");
        } else if ([404, 405, 200].includes(res.status)) res = undefined;
      }
      res ??= await get(`?token=${token}`);
      if (epoch !== this.#authEpoch) return null;
      const cookies = res.headers?.getSetCookie?.() ?? [];
      const pair = cookies.map((entry) => entry.split(";")[0]).filter(Boolean).join("; ");
      if (res.status >= 500 || [408, 425, 429].includes(res.status)) {
        throw new ApiError({ code: "http", status: res.status, message: `认证暂时不可用（HTTP ${res.status}）` });
      }
      if (!pair || res.status >= 400) {
        throw new ApiError({ code: "auth", status: res.status, message: `Host 未接受访问令牌（HTTP ${res.status}）` });
      }
      this.cookie = pair;
      this.operatorMux = mux;
      this.#authError = null;
      this.log(`[api] authenticated (${mux ? "operator" : "browser"})`);
    } catch (error) {
      if (epoch !== this.#authEpoch) return null;
      this.#authError = error;
      if (error.code === "auth") {
        this.authFailed = true;
        this.degrade("auth", error.message);
        this.#publishConnectionState();
      }
      this.log(`[api] 认证失败：${error.code ?? "transport"}`);
    }
    return this.cookie;
  }

  // ---- protocol detection ------------------------------------------------
  /**
   * Detect the host generation once and cache it. The 0.1.5 form is probed
   * first; a 404 or an unclaimed namespace means the legacy dotted surface.
   * An operator exchange is also evidence of a recent Host if the catalog
   * probe fails for a reason other than an unclaimed endpoint.
   */
  async detectProtocol() {
    if (this.protocol !== null) return this.protocol;
    if (this.#detectPromise === null) {
      const probe = this.#detect().finally(() => {
        if (this.#detectPromise === probe) this.#detectPromise = null;
      });
      this.#detectPromise = probe;
    }
    return this.#detectPromise;
  }

  async #detect() {
    const life = this.#life;
    await this.#requireAuth();
    const check = () => {
      if (life.signal.aborted) throw new ApiError({ code: "cancelled", message: "已取消协议检测" });
    };
    check();
    let modernError = null;
    try {
      await this.#rawPost("session/list", { args: { _request: {} } });
    } catch (error) {
      if (transient(error) || (this.token && [401, 403].includes(error.status))) throw error;
      modernError = error;
    }
    if (!modernError) {
      // A read-only probe distinguishes the split controllers even on a
      // pristine Host with no Sessions. Never retry a mutating RPC to detect it.
      try {
        check();
        const catalog = await this.#rawPost("models/catalog", { args: {} });
        check();
        if (Array.isArray(catalog?.groups)) this.#initialCatalog = catalog;
        this.#setProtocol(this.#initialCatalog ? PROTOCOL_030 : PROTOCOL_015);
      } catch (error) {
        if (transient(error) || (this.token && [401, 403].includes(error.status))) throw error;
        const missing = error.status === 404 || error.code === "gateway/lookup-not-found";
        this.#setProtocol(this.operatorMux && !missing ? PROTOCOL_030 : PROTOCOL_015);
      }
      return this.protocol;
    }
    try {
      check();
      await this.#rawPost("host.describe", {});
      check();
      this.#setProtocol(PROTOCOL_LEGACY);
      return this.protocol;
    } catch (error) {
      if (transient(error)) throw error;
    }
    // Only an unclaimed endpoint (404) proves the modern surface is absent.
    // Anything else — auth, transport, argument shape — keeps the modern
    // contract, which is what every current host answers.
    const legacyOnly = modernError?.status === 404;
    if (!legacyOnly && (modernError?.status === 401 || modernError?.status === 403) && !this.token) {
      this.degrade("auth-missing", "Host 需要访问令牌：请用 --token / DSH_TUI_TOKEN 提供（dsh 自托管模式会自动注入）");
    }
    this.#setProtocol(legacyOnly ? PROTOCOL_LEGACY : this.operatorMux ? PROTOCOL_030 : PROTOCOL_015);
    this.log(`[api] protocol detection inconclusive (${modernError?.status ?? modernError?.code ?? "error"}); assuming ${this.protocol}`);
    return this.protocol;
  }

  #setProtocol(protocol) {
    this.protocol = protocol;
    this.log(`[api] host protocol: ${protocol}`);
  }

  // ---- raw transport -----------------------------------------------------
  /** Authenticated, same-Host fetch. Read the body in `consume` to keep it
   *  inside the deadline. Never follow redirects or replay a request body. */
  async request(path, { signal, timeoutMs = this.timeoutMs, headers, ...options } = {}, consume = res => res) {
    if (typeof path !== "string" || !path.startsWith("/api/")) {
      throw new ApiError({ code: "protocol", message: "无效的 Host 接口路径" });
    }
    return withDeadline(timeoutMs, [signal, this.#life.signal], async deadline => {
      await this.#requireAuth();
      deadline.throwIfAborted();
      const epoch = this.#authEpoch;
      const start = performance.now();
      const res = await this.fetchImpl(`${this.base}${path}`, {
        ...options, signal: deadline, redirect: "manual",
        headers: { ...headers, ...(this.cookie ? { cookie: this.cookie } : {}) },
      });
      deadline.throwIfAborted();
      if (!res.ok) {
        discardBody(res);
        if (epoch === this.#authEpoch && [401, 403].includes(res.status)) this.#expireAuth(res.status);
        throw new ApiError({ code: "http", status: res.status, message: `HTTP ${res.status}` });
      }
      this.latencyMs = Math.round(performance.now() - start);
      return consume(res);
    });
  }

  /** Return the Host's original export bytes. Writing them belongs to the UI. */
  async exportSession(sessionId, format = "zip", { includeDescendants = false, ...options } = {}) {
    if (typeof sessionId !== "string" || !sessionId || !["zip", "md", "markdown"].includes(format)) {
      throw new ApiError({ code: "arguments", message: "无效的会话 ID 或导出格式" });
    }
    const zip = format === "zip";
    const path = `/api/session.${zip ? "export" : "markdown"}?sessionId=${encodeURIComponent(sessionId)}`
      + (zip && includeDescendants ? "&includeDescendants=true" : "");
    return this.request(path, { method: "GET", timeoutMs: options.timeoutMs, signal: options.signal }, async res => {
      const type = res.headers?.get?.("content-type")?.split(";")[0].trim().toLowerCase();
      const allowed = zip ? ["application/zip", "application/octet-stream"] : ["text/markdown", "text/plain"];
      if (type && !allowed.includes(type)) {
        discardBody(res);
        throw new ApiError({ code: "protocol", message: "Host 返回的不是所需的导出格式" });
      }
      return Buffer.from(await res.arrayBuffer());
    });
  }

  async #rawPost(method, payload, { signal, timeoutMs } = {}) {
    return this.request(`/api/${method}`, {
      method: "POST", headers: { "content-type": "application/json" }, signal, timeoutMs,
      body: JSON.stringify({ type: "client-request", rpcId: globalThis.crypto?.randomUUID?.() ?? `${Date.now()}`, method, payload }),
    }, res => this.#decode(method, res));
  }

  async #decode(method, res) {
    let body;
    if (res.headers?.get?.("content-type")?.startsWith("multipart/form-data")) {
      const form = await res.formData();
      body = JSON.parse(form.get("metadata"));
      const [attachment] = body?.attachments ?? [];
      const part = form.get(attachment?.part);
      if (method !== "workspaceFiles/readBytes" || body?.attachments?.length !== 1 ||
          attachment?.codec !== "bytes" || attachment.path?.length !== 1 || attachment.path[0] !== "data" ||
          !(part instanceof Blob) || body.result?.value?.data !== null) {
        throw new ApiError({ code: "protocol", message: "invalid binary response" });
      }
      body.result.value.data = Buffer.from(await part.arrayBuffer());
    } else body = await res.json();
    if (body?.type !== "server-response") throw new ApiError({ code: "protocol", message: "bad envelope" });
    if (!body.result?.ok) throw new ApiError(body.result?.error);
    return body.result.value;
  }

  /**
   * Invoke one 0.1.5 endpoint directly with an already-shaped args object.
   * Used by the adapter tables and by stream-backed replacements.
   */
  async callModern(wire, args, options) {
    return this.#rawPost(wire, { args: args ?? {} }, options);
  }

  /**
   * Run one translation-table entry. An entry may name a second arg shape for a
   * host generation that renamed a field (0.1.2 `commands/execute:images` vs
   * 0.1.5 `submittedAttachments`); an arguments-invalid rejection retries it once.
   */
  async #dispatch(entry, payload, options) {
    try {
      const value = await this.callModern(entry.wire, (entry.args ?? ((p) => p ?? {}))(payload ?? {}), options);
      return entry.result ? entry.result(value, payload ?? {}, this) : value;
    } catch (error) {
      if (this.current || error?.code !== ARGUMENT_INVALID || typeof entry.compatArgs !== "function") throw error;
      const value = await this.callModern(entry.wire, entry.compatArgs(payload ?? {}), options);
      return entry.result ? entry.result(value, payload ?? {}, this) : value;
    }
  }

  // ---- legacy call surface ----------------------------------------------
  /** Legacy unary call: `payload` is the pre-0.1.5 flat request body. */
  async call(method, payload = {}, options) {
    const life = this.#life;
    await this.detectProtocol();
    if (life.signal.aborted) throw new ApiError({ code: "cancelled", message: "连接已重置" });
    if (!this.modern) return this.#rawPost(method, payload, options);
    const entry = this.methods[method];
    if (entry === undefined) {
      // Unknown method: best effort — slash the namespace and wrap as args.
      this.degrade("unknown-method", `未适配的接口 ${method}，已按 0.1.5 通用形式调用`);
      return this.#rawPost(slash(method), { args: payload ?? {} }, options);
    }
    if (typeof entry.invoke === "function") return entry.invoke(this, payload ?? {}, options);
    return this.#dispatch(entry, payload, options);
  }

  /** Typert gateway RPC: POST /api/<namespace>/<method> with an args payload. */
  async rpcCall(method, payload = {}, options) {
    const life = this.#life;
    await this.detectProtocol();
    if (life.signal.aborted) throw new ApiError({ code: "cancelled", message: "连接已重置" });
    if (!this.modern) return this.#rawPost(method, { args: payload ?? {} }, options);
    const entry = this.methods[method];
    if (entry === undefined) {
      // Namespace calls (commands/list, messageFeedback/*, pluginInventory/list…)
      // already match the 0.1.5 wire form; only the arg renames below apply.
      return this.#rawPost(method, { args: payload ?? {} }, options);
    }
    if (typeof entry.invoke === "function") return entry.invoke(this, payload ?? {}, options);
    return this.#dispatch(entry, payload, options);
  }

  // ---- history -----------------------------------------------------------
  /**
   * 0.1.5 replacement for `session.history` / `subagent.history`.
   *
   * The legacy surface returned `{events, hasMore, projections?}`. The opening
   * window comes from `session/follow`; older pages use `session/events` on newer
   * Hosts and fall back to `session/page` for older 0.3 releases. A page needs an
   * inclusive `throughSeq` cut; for a backwards page the caller's `beforeSeq`
   * is itself a valid cut (`end = min(throughSeq + 1, beforeSeq)` = beforeSeq),
   * which keeps this stateless. The initial load has no cursor, so it uses the
   * follow snapshot — the same opening window the web client renders.
   */
  async sessionHistory(payload = {}, options = {}) {
    const address = addressOf(payload);
    const maxMessages = payload.maxMessages;
    const beforeSeq = payload.beforeSeq;
    const cached = address.kind === "session" ? this.#cursorBySession.get(address.sessionId) : undefined;
    // Diagnostics can anchor the first page to the last durable event observed
    // by the active follower. `lastSeq + 1` would exceed the Host's cursor.
    const cut = payload.throughSeq ?? beforeSeq ?? cached;
    if (cut !== undefined) {
      try {
        const request = { request: dense({ address, throughSeq: cut, beforeSeq, maxMessages }) };
        // DSH 0.3.0-rc.3 removed session/page in favor of session/events.
        // Keep the older 0.3.0-rc.2 and 0.2 Host path: a current-generation
        // Host gets one read-only probe, and only a 404 permits the old alias.
        const endpoint = this.current && this.#sessionEventsSupported !== false ? "session/events" : "session/page";
        let page;
        try {
          page = await this.callModern(endpoint, request, options);
          if (endpoint === "session/events") this.#sessionEventsSupported = true;
        } catch (error) {
          const unclaimed = error?.status === 404 || error?.code === "gateway/lookup-not-found";
          if (endpoint !== "session/events" || !unclaimed) throw error;
          this.#sessionEventsSupported = false;
          page = await this.callModern("session/page", request, options);
        }
        return asHistory(page);
      } catch (error) {
        // The diagnostic reader must distinguish an incomplete scan from the
        // true end of history, including when a backward page is rejected.
        if (options.signal || payload.throughSeq != null) throw error;
        this.log(`[api] session/page(throughSeq=${cut}) failed: ${error.message}`);
        if (transient(error) || error.code === "auth" || [401, 403].includes(error.status)) throw error;
        // A backwards page has no opening-window substitute; report "no more".
        if (beforeSeq !== undefined) return { events: [], hasMore: false };
      }
    }
    const frame = await this.streamOnce("session/follow", {
      request: dense({ address, maxMessages }),
    }, options);
    if (address.kind === "session" && typeof frame?.cursor === "number") this.#cursorBySession.set(address.sessionId, frame.cursor);
    return asHistory(frame);
  }

  // ---- remote streams (/api/remote.mux) ---------------------------------
  /**
   * Open one 0.1.5 Remote stream, take its first item, then cancel it.
   * Frame contract (verified live): client `{type:"open",streamId,endpoint,payload}`
   * / `{type:"cancel",streamId}`; host `{type:"item",streamId,value}` /
   * `{type:"end",streamId}` / `{type:"error",streamId,error}`.
   */
  async streamOnce(endpoint, args, { timeoutMs = 8000, signal: caller } = {}) {
    if (typeof this.WebSocketImpl !== "function") {
      throw new ApiError({ code: "transport", message: "no WebSocket implementation available" });
    }
    const signal = caller ? AbortSignal.any([caller, this.#life.signal]) : this.#life.signal;
    await this.#requireAuth();
    if (signal.aborted) throw new ApiError({ code: "cancelled", message: "连接已重置" });
    if (this.operatorMux) {
      // An operator cookie is bound to a single lifecycle socket. Even one-shot
      // workspace/history snapshots must ride that socket, not open a second.
      return new Promise((resolve, reject) => {
        const finish = (fn, value) => {
          signal.removeEventListener("abort", cancel);
          clearTimeout(timer);
          sub.close();
          fn(value);
        };
        const cancel = () => finish(reject, new ApiError({ code: "cancelled", message: "连接已重置" }));
        const fail = message => finish(reject, new ApiError({ code: "transport", message }));
        const timer = setTimeout(() => fail(`等待 ${endpoint} 首帧超时`), timeoutMs);
        const sub = this.subscribeRemote(endpoint, args, {
          onItem: value => finish(resolve, value),
          onError: error => finish(reject, new ApiError(error)),
          onEnd: () => fail(`stream ${endpoint} ended before its first item`),
          onUnavailable: fail,
        });
        signal.addEventListener("abort", cancel, { once: true });
      });
    }
    const streamId = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}`;
    const socket = new this.WebSocketImpl(`${this.base.replace(/^http/, "ws")}/api/remote.mux`, this.cookie ? { headers: { cookie: this.cookie } } : undefined);
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", cancel);
        clearTimeout(timer);
        try { socket.send?.(JSON.stringify({ type: "cancel", streamId })); } catch { /* already closed */ }
        try { socket.close?.(); } catch { /* already closed */ }
        fn(value);
      };
      const cancel = () => finish(reject, new ApiError({ code: "cancelled", message: "连接已重置" }));
      signal.addEventListener("abort", cancel, { once: true });
      const timer = setTimeout(() => finish(reject, new ApiError({ code: "transport", message: `等待 ${endpoint} 首帧超时` })), timeoutMs);
      socket.onopen = () => {
        try { socket.send(JSON.stringify({ type: "open", streamId, endpoint, payload: { args: args ?? {} } })); }
        catch (error) { finish(reject, new ApiError({ code: "transport", message: `stream open failed: ${error.message}` })); }
      };
      socket.onmessage = (message) => {
        let frame;
        try { frame = JSON.parse(String(message.data)); } catch { return; }
        if (frame?.streamId !== undefined && frame.streamId !== streamId) return;
        if (frame.type === "item") finish(resolve, frame.value);
        else if (frame.type === "error") finish(reject, new ApiError(frame.error));
        else if (frame.type === "end") finish(reject, new ApiError({ code: "transport", message: `stream ${endpoint} ended before its first item` }));
      };
      socket.onerror = () => finish(reject, new ApiError({ code: "transport", message: `stream ${endpoint} failed` }));
      socket.onclose = () => finish(reject, new ApiError({ code: "transport", message: `stream ${endpoint} closed` }));
    });
  }

  // ---- live transcript: the session/follow stream ------------------------
  /** True while a `session/follow` stream for the followed session is open and
   *  has not errored — the condition the UI uses to keep polling slow. */
  get followActive() {
    const follow = this.follow;
    return follow !== null
      && follow.streamId !== null
      && follow.broken !== true
      && this.connectionState.mux.connected;
  }

  /** Session the open follow stream belongs to (null when none). */
  get followSessionId() { return this.follow?.sessionId ?? null; }

  /** 0.3 live navigation. null tells the UI to fall back to workspace.list
   *  until the next generation supplies a complete replacement baseline. */
  followWorkspaces(onSnapshot) {
    if (this.closed || !this.current) {
      onSnapshot(null);
      return () => {};
    }
    this.#workspaceFeed ??= new WorkspaceFeed();
    return this.#workspaceFeed.subscribe(this, onSnapshot, () => { this.#workspaceFeed = null; });
  }

  async listWorkspaces() {
    const live = this.#workspaceFeed?.current;
    if (live) {
      const value = await live;
      if (value) return value;
      throw new ApiError({ code: "transport", message: "工作区实时流已中断" });
    }
    return METHODS_015["workspace.list"].invoke(this);
  }

  /**
   * Subscribe one extra logical Remote stream on the shared mux socket.
   *
   * `session/follow` is the transcript; the UI also needs side channels such as
   * `workspaceFiles/changes` (a stream Remote: `{kind:"ready"}` first, then one
   * frame per observed workspace write). Rather than give each one its own
   * socket, every subscription rides the connection `connectMux()` maintains:
   *
   *   - registered before the socket is up: opened as soon as it connects;
   *   - a reconnect re-opens it (the mux generation owns the streamIds);
   *   - a host that never answers the mux reports `onUnavailable` once.
   *
   * `handlers` = `{onOpen, onItem, onError, onEnd, onUnavailable, onDisconnect}`; every callback is
   * isolated so a consumer fault never kills the live socket.
   * @returns {{streamId:string|null, close:()=>void}}
   */
  subscribeRemote(endpoint, args = {}, handlers = {}) {
    const sub = { endpoint, args: args ?? {}, handlers: handlers ?? {}, streamId: null, closed: false };
    this.remoteSubs.add(sub);
    const handle = this.#subHandle(sub);
    if (this.closed) return handle;
    if (this.protocol === PROTOCOL_LEGACY) {
      queueMicrotask(() => this.#subUnavailable(sub, "legacy host"));
      return handle;
    }
    if (this.connectionState.mux.connected && this.muxWs !== null) this.#openSub(sub);
    else if (this.connectionState.mux.unsupported) queueMicrotask(() => this.#subUnavailable(sub, "remote mux unavailable"));
    else void this.#connectWhenReady("mux");
    return handle;
  }

  /** Public handle of one subscription (closes through the owning instance). */
  #subHandle(sub) {
    return {
      get streamId() { return sub.streamId; },
      close: () => {
        if (sub.closed) return;
        sub.closed = true;
        this.#closeSub(sub);
        this.remoteSubs.delete(sub);
      },
    };
  }

  #subUnavailable(sub, reason) {
    if (sub.closed || sub.unavailable === true) return;
    sub.unavailable = true;
    sub.streamId = null;
    try { sub.handlers.onUnavailable?.(reason); } catch (error) { this.log(`[api] ${sub.endpoint} onUnavailable threw: ${error?.message ?? error}`); }
  }

  #openSub(sub) {
    if (sub.closed || this.muxWs === null) return;
    const streamId = mintId("stream");
    try {
      this.muxWs.send(JSON.stringify({ type: "open", streamId, endpoint: sub.endpoint, payload: { args: sub.args } }));
    } catch (error) {
      this.log(`[api] ${sub.endpoint} stream open failed: ${error.message}`);
      queueMicrotask(() => this.#subUnavailable(sub, error.message));
      return;
    }
    sub.streamId = streamId;
    sub.unavailable = false;
    this.remoteSubById.set(streamId, sub);
    try { sub.handlers.onOpen?.(); } catch { /* never block other subscriptions */ }
  }

  #closeSub(sub) {
    const streamId = sub.streamId;
    if (streamId !== null) {
      this.remoteSubById.delete(streamId);
      try { this.muxWs?.send?.(JSON.stringify({ type: "cancel", streamId })); } catch { /* socket already gone */ }
      sub.streamId = null;
    }
  }

  #dropSubs() {
    this.remoteSubById.clear();
    for (const sub of [...this.remoteSubs]) {
      sub.streamId = null;
      try { sub.handlers.onDisconnect?.(); } catch { /* never block reconnection */ }
    }
  }

  /** One frame for a UI-owned subscription (never throws into the socket). */
  #onSubFrame(sub, frame) {
    if (frame.type === "error" || frame.type === "end") {
      this.remoteSubById.delete(sub.streamId);
      sub.streamId = null;
    }
    try {
      if (frame.type === "item") sub.handlers.onItem?.(frame.value);
      else if (frame.type === "error") sub.handlers.onError?.(frame.error ?? { message: `${sub.endpoint} failed` });
      else if (frame.type === "end") sub.handlers.onEnd?.();
    } catch (error) {
      this.log(`[api] ${sub.endpoint} handler threw: ${error?.message ?? error}`);
    }
  }

  /**
   * Subscribe the ACTIVE session's live transcript.
   *
   * 0.1.5 forwards no `session/event` on any channel, so this Remote stream is
   * the durable live transcript (verified against a live 0.1.5 host):
   *   first frame  `{type:"snapshot", header, cursor, records, hasMore,
   *                  projections, assistantStream?}` — `cursor` is the last
   *                  committed seq of the opening window;
   *   then         `{type:"event", event}` records, gap-free and strictly
   *                  increasing from `cursor + 1`;
   *   and, when `assistantStream:true`, interleaved
   *                `{type:"assistant-stream", frame}` frames whose dense
   *                `index` counts the attempt's frames. 0.1.5 persists NO
   *                `assistant/chunk` event, so these process-local frames are
   *                the ONLY token-level live text path.
   *
   * Frames are translated back into the legacy TUI vocabulary and delivered
   * through `onFrame`, so views.js keeps its existing `session/event` path:
   *   snapshot -> session/subscribed (lastSeq = cursor) + session/projection*
   *               + session/event per opening record + replayed stream chunks;
   *   event    -> session/event;
   *   assistant-stream -> session/event {event:{type:"assistant/chunk", …}}.
   *
   * The stream rides the shared mux socket, so it inherits that socket's
   * reconnect/backoff: every fresh generation re-opens it and the Host answers
   * with a new snapshot (whose records the UI's seq guard reconciles for free).
   * The subscription follows one session at a time — calling this for another
   * session cancels the previous stream.
   *
   * @param {string} sessionId durable session to follow.
   * @param {{maxMessages?:number,assistantStream?:boolean,restart?:boolean}} [options]
   *   `restart` forces a fresh snapshot even for the session already followed —
   *   what a reload needs, because the re-sent baseline replays the in-flight
   *   attempt's accumulated text into the rebuilt transcript.
   * @returns {object|null} the subscription state (diagnostics/tests).
   */
  followSession(sessionId, { maxMessages = 40, assistantStream = true, restart = false } = {}) {
    if (typeof sessionId !== "string" || sessionId === "") { this.stopFollow(); return null; }
    const previous = this.follow;
    // Same session, still healthy and no restart asked: keep it (switching back
    // and forth must not churn streams).
    if (previous !== null && previous.sessionId === sessionId && !previous.broken && previous.streamId !== null && !restart) return previous;
    if (previous !== null) this.#closeFollow(previous);
    const follow = {
      sessionId,
      maxMessages,
      assistantStream,
      streamId: null,
      attemptId: null,
      nextIndex: 0,
      broken: false,
    };
    this.follow = follow;
    if (!this.modern) {
      if (this.protocol === null) {
        // Protocol not detected yet (an early caller beat App.init's probe):
        // decide once detection resolves instead of mislabelling a 0.1.5 host.
        void this.detectProtocol().then(() => {
          if (this.follow !== follow) return; // replaced/stopped meanwhile
          if (this.modern) this.#openFollow();
          else this.degrade("session-follow", "该 Host 不支持 session/follow 实时流（旧协议），对话保持轮询刷新");
        }).catch(() => { /* connectMux retries detection and opens the active follow */ });
        return follow;
      }
      // Pre-0.1.5 hosts still forward `session/event` over /api/events.mux, so
      // polling keeps its original cadence here — say so once, then carry on.
      this.degrade("session-follow", "该 Host 不支持 session/follow 实时流（旧协议），对话保持轮询刷新");
      return follow;
    }
    if (this.connectionState.mux.unsupported) {
      this.degrade("session-follow", "会话实时流不可用（remote mux 未连接），对话保持轮询刷新");
      return follow;
    }
    this.#openFollow();
    return follow;
  }

  /** Cancel the live transcript subscription (session switch / teardown). */
  stopFollow() {
    if (this.follow !== null) this.#closeFollow(this.follow);
    this.follow = null;
  }

  #closeFollow(follow) {
    follow.jobs?.close();
    follow.state?.close();
    const streamId = follow.streamId;
    follow.streamId = null;
    follow.attemptId = null;
    follow.nextIndex = 0;
    if (streamId === null) return;
    try { this.connectionState.mux.ws?.send?.(JSON.stringify({ type: "cancel", streamId })); }
    catch { /* socket already gone */ }
    this.log(`[api] session/follow closed (${streamId.slice(0, 8)})`);
  }

  /** Open the follow stream on the CURRENT mux socket generation. */
  #openFollow() {
    const follow = this.follow;
    if (follow === null || this.closed || !this.modern) return;
    const state = this.connectionState.mux;
    if (state.unsupported || state.ws === null || !state.connected) return; // onopen retries
    if (follow.streamId !== null) return;
    const streamId = mintId("follow");
    follow.streamId = streamId;
    if (this.current && !follow.jobs) {
      const sessionId = follow.sessionId;
      const request = { sessionId };
      follow.jobs = this.subscribeRemote("job/list", { request }, {
        onItem: row => {
          if (row.type === "rows") this.#deliver({ type: "session/jobs", sessionId, jobs: row.jobs });
        },
        onError: err => this.degrade("jobs", `后台任务流不可用：${err.message}`),
      });
      follow.state = this.subscribeRemote("session/observeState", { request }, {
        onItem: state => {
          this.#deliver({ type: "session/queue", sessionId, items: state.queue ?? [] });
          this.#deliver({ type: "host/session-status", sessionId, running: state.running === true });
        },
        onError: err => this.degrade("queue", `消息队列流不可用：${err.message}`),
      });
    }
    const args = {
      request: dense({
        address: { kind: "session", sessionId: follow.sessionId },
        activate: this.current ? true : undefined,
        maxMessages: follow.maxMessages,
        // 0.1.5 declares the literal `true`; omit it rather than sending false.
        assistantStream: follow.assistantStream ? true : undefined,
      }),
    };
    try {
      state.ws.send(JSON.stringify({ type: "open", streamId, endpoint: "session/follow", payload: { args } }));
    } catch (error) {
      follow.streamId = null;
      this.#failFollow(`session/follow 打开失败：${error.message}`);
      return;
    }
    this.log(`[api] session/follow opened for ${follow.sessionId.slice(0, 8)} (${streamId.slice(0, 8)})`);
  }

  /** A follow stream that ended/errored: poll again, and say so once. */
  #failFollow(reason) {
    const follow = this.follow;
    if (follow === null) return;
    follow.streamId = null;
    follow.attemptId = null;
    follow.nextIndex = 0;
    follow.broken = true;
    this.log(`[api] session/follow unusable: ${reason}`);
    this.degrade("session-follow", `会话实时流不可用（${reason}），对话恢复轮询刷新`);
    this.#publishConnectionState();
  }

  /** One `session/follow` item -> the legacy TUI frame vocabulary. */
  #onFollowItem(value) {
    const follow = this.follow;
    if (follow === null) return;
    if (value?.type === "snapshot") {
      follow.broken = false;
      const baseline = value.assistantStream?.activeAttempt;
      follow.attemptId = baseline?.attemptId ?? null;
      follow.nextIndex = baseline?.nextIndex ?? 0;
      // The opening window's cursor is exactly what the legacy channel called
      // `session/subscribed`: the durable position the snapshot ends on.
      if (typeof value.cursor === "number") {
        this.#deliver({ type: "session/subscribed", sessionId: follow.sessionId, lastSeq: value.cursor });
      }
      for (const [key, projected] of Object.entries(value.projections?.values ?? {})) {
        this.#deliver({ type: "session/projection", sessionId: follow.sessionId, key, value: projected, seq: value.projections?.asOfSeq });
        if (key === "title") this.#deliver({ type: "session/title", sessionId: follow.sessionId });
      }
      this.log(`[api] session/follow baseline cursor=${value.cursor} records=${value.records?.length ?? 0}`
        + ` activeAttempt=${baseline ? `${String(baseline.attemptId).slice(-12)}@${baseline.nextIndex}` : "none"}`);
      // Opening-window records FIRST: they are the durable history the in-flight
      // attempt started after, so the transcript must see them in seq order.
      for (const record of value.records ?? []) {
        this.#deliver({ type: "session/event", sessionId: follow.sessionId, event: record.event, view: record.view });
      }
      // A mid-attempt join must then render the text streamed so far: the Host
      // ships the compact accumulated stream because the durable log has no
      // chunks. The replayed chunks keep their dense position as their identity,
      // so the transcript can drop them again if it already applied this attempt.
      if (baseline) {
        expandCompactAssistantStream(baseline.stream).forEach((entry, index) => {
          this.#emitChunk(follow, baseline.attemptId, index, entry.time, entry.chunk);
        });
      }
      return;
    }
    if (value?.type === "event") {
      this.#deliver({ type: "session/event", sessionId: follow.sessionId, event: value.event, view: value.view });
      return;
    }
    if (value?.type === "assistant-stream") { this.#onAssistantFrame(follow, value.frame); return; }
    this.log(`[api] session/follow: unknown item ${JSON.stringify(value).slice(0, 120)}`);
  }

  /**
   * One process-local assistant frame. The dense `index` is the frame identity
   * (`revision` increments per frame and is NOT an attempt identity), so a
   * re-delivered or out-of-order frame can never double-apply a delta.
   */
  #onAssistantFrame(follow, frame) {
    switch (frame?.type) {
      case "start":
        if (follow.attemptId !== frame.attemptId) { follow.attemptId = frame.attemptId; follow.nextIndex = 0; }
        return;
      case "chunk": {
        if (follow.attemptId !== frame.attemptId) { follow.attemptId = frame.attemptId; follow.nextIndex = 0; }
        if (!Number.isFinite(frame.index) || frame.index < follow.nextIndex) return; // duplicate/stale
        follow.nextIndex = frame.index + 1;
        this.#emitChunk(follow, frame.attemptId, frame.index, frame.time, frame.chunk);
        return;
      }
      case "end":
        // The durable settlement event follows on the same stream; the frame
        // only bounds the attempt's index space.
        if (Number.isFinite(frame.index)) follow.nextIndex = Math.max(follow.nextIndex, frame.index + 1);
        return;
      default:
        this.log(`[api] session/follow: unknown assistant frame ${JSON.stringify(frame).slice(0, 120)}`);
    }
  }

  /**
   * One raw stream chunk -> the TUI's assistant/chunk event (no durable seq).
   * The frame carries the attempt's dense `index` alongside the event so the
   * transcript can guard the SAME way it guards durable seqs (a reconnect
   * re-sends this attempt's accumulated stream and must not re-append it).
   */
  #emitChunk(follow, attemptId, index, time, chunk) {
    this.#deliver({
      type: "session/event",
      sessionId: follow.sessionId,
      event: { type: "assistant/chunk", time, data: { chunk } },
      stream: { attemptId, index },
    });
  }

  /**
   * Answer an approval/question frame successfully.
   *
   * On a 0.1.5 host the frame IS a Host waterfall: the answer travels through
   * `$events/result` with this connection's `clientId` and the decision is
   * applied by the Host. On a legacy host the pre-0.1.5 `/api/respond` envelope
   * is used unchanged.
   */
  async respond(rpcId, value) {
    const pending = this.remoteState.pending.get(rpcId);
    if (pending === undefined) return this.#respondEnvelope(rpcId, { ok: true, value });
    return this.#answerRemote(pending, { kind: "result", value: pending.entry.answer(value) });
  }

  /** Cancel an answerable question using the gateway's fail-closed envelope. */
  async cancelResponse(rpcId) {
    const pending = this.remoteState.pending.get(rpcId);
    if (pending !== undefined) {
      // A cancelled prompt is a rejected waterfall: the Host restores the error
      // (name + code survive) exactly as the official client's ASK_CANCELLED.
      const rejection = pending.entry.reject ?? { name: "Error", message: "cancelled by the TUI user", code: "cancelled" };
      return this.#answerRemote(pending, { kind: "rejected", error: rejection });
    }
    return this.#respondEnvelope(rpcId, {
      ok: false,
      error: { code: "cancelled", message: "cancelled by the TUI user" },
    });
  }

  /** Answer one pending `$events` waterfall by eventId + the live clientId. */
  async #answerRemote(pending, outcome) {
    const { clientId } = this.remoteState;
    if (clientId === null) {
      throw new ApiError({ code: "transport", message: "实时事件流未连接，无法回答该请求" });
    }
    this.remoteState.pending.delete(pending.eventId);
    this.#rememberSettled(pending.eventId);
    try {
      const receipt = await this.callModern("$events/result", { clientId, eventId: pending.eventId, outcome });
      this.log(`[api] answered ${pending.kind} ${pending.eventId} (${outcome.kind})`);
      return receipt ?? { ok: true };
    } catch (error) {
      // Losing the answer would leave the Host waterfall blocked: put it back
      // so the caller's toast and a retry can still resolve it.
      if (!this.closed) {
        this.remoteState.answered.delete(pending.eventId);
        this.remoteState.pending.set(pending.eventId, pending);
        this.degrade("answer-failed", `回答上报失败（${error?.message ?? error}）；请检查 Host 上的待处理请求`);
      }
      throw error;
    }
  }

  /** Bound the settled-event ledger used to ignore re-delivered duplicates. */
  #rememberSettled(eventId) {
    const answered = this.remoteState.answered;
    answered.add(eventId);
    if (answered.size > 256) {
      const oldest = answered.values().next().value;
      answered.delete(oldest);
    }
  }

  async #respondEnvelope(rpcId, result) {
    const receipt = await this.request("/api/respond", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "client-response", rpcId, result }),
    }, res => res.json());
    if (receipt?.accepted === false) {
      throw new ApiError({ code: "response-rejected", message: receipt.reason ?? "response rejected" });
    }
    return receipt;
  }

  /**
   * Connect the live-frame downlink.
   *
   * 0.1.5 removed `/api/events.mux` (approvals, questions, host state) and
   * `/api/events.host`; both are carried instead by the single Remote mux on
   * `/api/remote.mux`, where `$events` forwards the Host event allowlist and
   * `session/control` forwards jobs/queue/projection. The legacy path is kept
   * for pre-0.1.2 hosts.
   */
  connectMux() {
    void this.#connectWhenReady("mux");
  }

  /**
   * The Host-event downlink. On 0.1.5 `/api/events.host` is gone and the
   * `api-session/*` broadcasts ride the `$events` stream of the SAME mux
   * socket `connectMux()` opens, so this only connects the legacy downlink.
   */
  connectHost() {
    void this.#connectWhenReady("host");
  }

  async #connectWhenReady(kind) {
    const state = this.connectionState[kind];
    if (this.closed || state.opening || state.ws || state.timer || state.unsupported || (this.modern && kind === "host")) return;
    if (this.authFailed) { this.#publishConnectionState(); return; }
    state.opening = true;
    this.#publishConnectionState();
    try {
      await this.detectProtocol();
      if (this.closed || state !== this.connectionState[kind] || (this.modern && kind === "host")) return;
      await this.#requireAuth();
      if (this.closed || state !== this.connectionState[kind] || this.authFailed) return;
      if (typeof this.WebSocketImpl !== "function") {
        this.#markStreamsUnsupported("当前环境不支持 WebSocket");
        return;
      }
      this.#openSocket(kind);
    } catch (error) {
      if (this.closed || state !== this.connectionState[kind]) return;
      if (kind === "mux") this.#dropSubs();
      if (this.authFailed) this.#publishConnectionState();
      else {
        if (kind === "mux" && this.operatorMux) this.#resetAuth();
        this.#retry(kind, error instanceof ApiError ? error.message : "实时连接建立失败");
      }
    } finally {
      state.opening = false;
    }
  }

  // An expired cookie invalidates its socket too. Ignore late 401s from an
  // older epoch, and only re-authenticate; the failed request is never replayed.
  #expireAuth(status) {
    if (this.closed) return;
    this.#resetAuth();
    if (!this.token) {
      this.authFailed = true;
      this.#authError = new ApiError({ code: "auth", status, message: `Host 需要访问令牌（HTTP ${status}）` });
      this.degrade("auth-missing", "Host 需要访问令牌：请用 --token / DSH_TUI_TOKEN 提供");
    }
    for (const [kind, state] of Object.entries(this.connectionState)) {
      if (!state.ws) continue;
      this.#dropSocket(kind);
      if (!this.authFailed) this.#retry(kind, `Host 认证已失效（HTTP ${status}）`);
    }
    if (this.authFailed) this.#publishConnectionState();
  }

  #retry(kind, reason) {
    const state = this.connectionState[kind];
    if (this.closed || state.unsupported || state.timer || this.authFailed) return;
    const delay = state.retryDelay;
    state.reason = reason;
    state.retryAt = Date.now() + delay;
    state.attempt++;
    state.retryDelay = Math.min(delay * 2, 15_000);
    state.timer = setTimeout(() => {
      state.timer = state.retryAt = null;
      void this.#connectWhenReady(kind);
    }, delay);
    state.timer.unref?.();
    this.log(`[api] ${kind}：${reason}，${delay} 毫秒后重连`);
    this.#publishConnectionState();
  }

  #dropSocket(kind) {
    const state = this.connectionState[kind];
    const ws = state.ws;
    state.ws = null; // disown first: close() may call onclose synchronously
    state.connected = false;
    clearTimeout(state.handshake);
    clearTimeout(state.timer);
    state.timer = state.retryAt = state.handshake = null;
    if (this.ws === ws) this.ws = null;
    if (kind === "mux") {
      this.muxWs = null;
      this.remoteState.clientId = this.remoteState.events = this.remoteState.control = null;
      if (this.follow) {
        this.follow.streamId = this.follow.attemptId = null;
        this.follow.nextIndex = 0;
      }
      this.#dropSubs();
      if (this.operatorMux) this.#resetAuth();
    } else this.hostWs = null;
    try { ws?.close(); } catch { /* already closed */ }
  }

  #socketLost(kind, reason) {
    const state = this.connectionState[kind];
    this.#dropSocket(kind);
    // Pre-0.3 Hosts that never accept remote.mux historically poll instead.
    // For a current Host even a failed first upgrade is retriable.
    if (this.protocol === PROTOCOL_015 && !state.everOpened) {
      this.#markStreamsUnsupported(reason);
      return;
    }
    this.#retry(kind, reason);
  }

  wsUrl(path) {
    return `${this.base.replace(/^http/, "ws")}/api/${path}`;
  }

  // ---- 0.1.5 Remote mux ---------------------------------------------------
  /**
   * One socket carries every logical stream. `$events` opens with an empty args
   * object and answers `{type:"ready", clientId, host}` first; `session/control`
   * opens with an empty args object and answers its baseline first.
   */
  #openSocket(kind) {
    const state = this.connectionState[kind];
    const options = this.cookie ? { headers: { cookie: this.cookie } } : undefined;
    const url = this.modern ? this.operatorMux ?? this.wsUrl("remote.mux") : this.wsUrl(`events.${kind}`);
    const ws = new this.WebSocketImpl(url, options);
    state.ws = ws;
    if (kind === "mux") this.muxWs = ws;
    else this.hostWs = ws;
    this.ws = ws; // most recent socket (diagnostics only)
    const lost = reason => {
      if (state.ws === ws && !this.closed) this.#socketLost(kind, reason);
    };
    state.handshake = setTimeout(() => lost("实时连接建立超时"), this.connectTimeoutMs);
    state.handshake.unref?.();
    ws.onerror = () => lost("实时连接发生错误");
    ws.onclose = event => lost(`实时连接已断开（${event?.code ?? "未知"}）`);
    ws.onopen = () => {
      if (state.ws !== ws || this.closed) return;
      if (this.modern) {
        const openStream = endpoint => {
          const streamId = mintId("stream");
          ws.send(JSON.stringify({ type: "open", streamId, endpoint, payload: { args: {} } }));
          return streamId;
        };
        try {
          this.remoteState.events = openStream("$events");
          this.remoteState.control = openStream("session/control");
        } catch { lost("无法打开实时事件流"); return; }
      }
      state.connected = true;
      state.everOpened = true;
      // A successful upgrade alone doesn't prove the operator peer is alive.
      if (!this.current) this.#socketReady(state);
      if (!this.modern) { this.#publishConnectionState(); return; }
      // A fresh generation re-opens the active session's follow stream; the Host
      // answers with a new snapshot whose records the UI's seq guard reconciles.
      if (this.follow !== null) {
        this.follow.streamId = null;
        this.follow.attemptId = null;
        this.follow.nextIndex = 0;
        this.follow.broken = false;
        this.#openFollow();
      }
      // UI-owned side streams (e.g. workspaceFiles/changes) belong to this
      // socket generation too: reopen each one so a reconnect resumes the feed.
      for (const sub of this.remoteSubs) if (sub.streamId === null) this.#openSub(sub);
      this.log("[api] remote mux connected ($events + session/control)");
      this.#publishConnectionState();
    };
    ws.onmessage = (m) => {
      if (state.ws !== ws || this.closed) return;
      let frame;
      try { frame = JSON.parse(String(m.data)); } catch { return; }
      if (this.modern) this.#onRemoteFrame(frame);
      else if (frame?.type === "server-request") {
        const payload = { ...frame.payload, __rpcId: frame.rpcId };
        if (kind === "mux") this.onFrame(payload);
        else this.onHostFrame(payload);
      }
    };
  }

  #socketReady(state) {
    clearTimeout(state.handshake);
    state.handshake = state.reason = null;
    state.retryDelay = 500;
    state.attempt = 0;
  }

  /** One wire item from the Remote mux: dispatch it to the owning logical stream. */
  #onRemoteFrame(frame) {
    const { streamId } = frame ?? {};
    if (streamId === undefined) return;
    if (this.follow !== null && streamId === this.follow.streamId) {
      if (frame.type === "item") this.#onFollowItem(frame.value);
      else if (frame.type === "error") this.#failFollow(new ApiError(frame.error).message);
      else if (frame.type === "end") this.#failFollow("流已结束");
      return;
    }
    const sub = this.remoteSubById.get(streamId);
    if (sub !== undefined) { this.#onSubFrame(sub, frame); return; }
    if (streamId === this.remoteState.events) {
      if (frame.type === "item") this.#onRemoteEvent(frame.value);
      else if (frame.type === "error") this.#onRemoteStreamError("$events", frame.error);
      else if (frame.type === "end") this.#onRemoteStreamError("$events", { message: "实时事件流已结束" });
      return;
    }
    if (streamId === this.remoteState.control) {
      if (frame.type === "item") for (const tuiFrame of translateControlItem(frame.value)) this.#deliver(tuiFrame);
      else if (frame.type === "error") this.#onRemoteStreamError("session/control", frame.error);
      // An ended control stream only loses jobs/queue push; sessions still poll.
      return;
    }
  }

  /**
   * Fan one translated frame out to the handler the legacy vocabulary used:
   * `host/*` frames belonged to the events.host channel, everything else to the
   * events.mux channel. One socket carries both on 0.1.5, so route by family.
   * A consumer fault must never kill the live socket (the official client
   * reports and continues the same way).
   */
  #deliver(frame) {
    try {
      if (frame.type === "host/session-status") {
        if (frame.running) this.runningSessions.add(frame.sessionId);
        else this.runningSessions.delete(frame.sessionId);
      }
      if (typeof frame?.type === "string" && frame.type.startsWith("host/")) this.onHostFrame(frame);
      else this.onFrame(frame);
    } catch (error) {
      this.log(`[api] frame ${frame?.type} handler threw: ${error?.message ?? error}`);
    }
  }

  /** One forwarded `$events` item -> TUI frames, keeping waterfall state. */
  #onRemoteEvent(value) {
    if (value?.type === "ready") {
      this.remoteState.clientId = value.clientId;
      this.#socketReady(this.connectionState.mux);
      this.log(`[api] $events ready (clientId ${String(value.clientId).slice(0, 8)}, home ${value.host?.home ?? "?"})`);
      this.#publishConnectionState();
      return;
    }
    const translated = translateRemoteItem(value);
    if (value?.type === "waterfall" && translated.waterfall === undefined) {
      // A blocking Host event this client cannot present must never wedge the
      // turn: delegate it so the next answerer (or the fail-closed default)
      // decides, exactly as an unanswerable popup would.
      this.log(`[api] unhandled waterfall ${value.event}; delegating`);
      void this.#delegateRemote(value.eventId);
      return;
    }
    if (translated.waterfall !== undefined) {
      const { eventId, kind, entry } = translated.waterfall;
      // A Host decision blocks until answered; a reconnect re-delivers the very
      // same eventId, so an already-settled decision must never reopen a popup.
      if (this.remoteState.answered.has(eventId)) return;
      this.remoteState.pending.set(eventId, { eventId, kind, entry });
      this.log(`[api] ${kind} ${eventId} pending (${this.remoteState.pending.size} open)`);
    }
    if (translated.cancelled !== undefined) {
      this.remoteState.pending.delete(translated.cancelled);
      this.log(`[api] waterfall ${translated.cancelled} cancelled by the host`);
    }
    for (const tuiFrame of translated.frames) this.#deliver(tuiFrame);
  }

  /** Best-effort `next` for a binding this client cannot present. */
  async #delegateRemote(eventId) {
    const { clientId } = this.remoteState;
    if (clientId === null) return;
    try {
      await this.callModern("$events/result", { clientId, eventId, outcome: { kind: "next" } });
    } catch (error) {
      this.log(`[api] could not delegate ${eventId}: ${error.message}`);
    }
  }

  #onRemoteStreamError(endpoint, error) {
    const apiError = new ApiError(error ?? { code: "stream", message: `${endpoint} stream failed` });
    this.log(`[api] ${endpoint} stream error: ${apiError.message}`);
    this.#deliver({ type: "stream/error", message: apiError.message });
    if (endpoint === "$events") {
      if (this.current && apiError.code !== "gateway/lookup-not-found") this.#socketLost("mux", apiError.message);
      else this.#markStreamsUnsupported(apiError.message);
    }
  }

  /** The mux cannot carry live frames here: say so once and poll instead. */
  #markStreamsUnsupported(reason) {
    const mux = this.connectionState.mux;
    const host = this.connectionState.host;
    this.#dropSocket("mux");
    this.#dropSocket("host");
    mux.reason = reason;
    if (!mux.unsupported) mux.unsupported = true;
    // The Host-event channel rides the same socket on 0.1.5, so it is gone too.
    host.unsupported = true;
    this.degrade("live-streams", `实时事件流不可用（${reason}），改为轮询刷新`);
    for (const sub of [...this.remoteSubs]) this.#subUnavailable(sub, reason);
    this.remoteSubById.clear();
    if (this.follow !== null) {
      // The live transcript used the same socket: fall back to the poll cadence
      // the UI kept before the stream existed (one notice, never per tick).
      this.follow.streamId = null;
      this.follow.attemptId = null;
      this.follow.nextIndex = 0;
      this.follow.broken = true;
      this.degrade("session-follow", `会话实时流不可用（${reason}），对话改为轮询刷新`);
    }
    this.#publishConnectionState();
  }

  #publishConnectionState() {
    const { mux, host } = this.connectionState;
    const focus = !this.modern && mux.connected ? host : mux;
    this.connected = mux.connected && !mux.handshake;
    let state = "disconnected";
    if (this.authFailed) state = "auth-failed";
    else if (mux.unsupported) state = "polling";
    else if (this.connected && (this.modern || host.connected)) state = "connected";
    else if (this.connected || host.connected) state = "degraded";
    else if (focus.attempt) state = "reconnecting";
    else if (focus.opening || focus.ws) state = "connecting";
    const info = {
      attempt: focus.attempt, retryAt: focus.retryAt, latencyMs: this.latencyMs,
      reason: this.authFailed ? this.#authError?.message : focus.reason,
    };
    try { this.onStateChange(state, info); } catch { /* a UI fault must not stop retries */ }
  }

  /** Cache the list hints the derived endpoints need (cursor cut/model selection). */
  rememberList(value) {
    for (const item of value?.items ?? []) {
      if (!item?.sessionId) continue;
      const hints = item.projections;
      if (item.agentPreset === undefined && hints?.values?.agentPreset) item.agentPreset = hints.values.agentPreset;
      if (typeof hints?.asOfSeq === "number" && hints.asOfSeq >= 0) this.#cursorBySession.set(item.sessionId, hints.asOfSeq);
      const selection = hints?.values?.modelSelection;
      const current = selection?.next ?? selection?.lastUsed ?? selection?.current ?? selection?.pending ?? (selection?.provider ? selection : undefined);
      if (current?.provider && current?.model) this.#selectionBySession.set(item.sessionId, current);
    }
    return value;
  }

  /** Reconnect the mux stream. The host re-pushes the session baseline
   *  (session/subscribed + session/jobs snapshots) on every fresh mux
   *  connection, so this doubles as a "refresh jobs snapshots" request —
   *  e.g. when the connect-time snapshot arrived before a session opened.
   *  On 0.1.5 the `session/control` stream re-sends its baseline the same way. */
  refreshMux() {
    if (this.closed) return;
    const state = this.connectionState.mux;
    if (state.unsupported) return;
    this.#dropSocket("mux");
    void this.#connectWhenReady("mux");
  }

  /** Replace an expired launch token, or retry now with the original token.
   *  Keep logical subscriptions, never queued copies of RPCs. */
  reconnect({ token } = {}) {
    if (this.closed) return;
    this.#life.abort();
    this.#life = new AbortController();
    this.#dropSocket("mux");
    this.#dropSocket("host");
    this.connectionState = { mux: channel(), host: channel() };
    this.#resetAuth();
    if (token !== undefined) { this.token = token; this.refreshToken = null; }
    this.latencyMs = null;
    this.#detectPromise = null;
    this.#initialCatalog = undefined;
    this.protocol = this.#configuredProtocol;
    this.#degraded.clear();
    this.connectMux();
    this.connectHost();
  }

  get muxConnected() { return this.connected; }
  get hostConnected() { return this.modern ? this.connected : this.connectionState.host.connected; }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.#life.abort();
    this.stopFollow();
    // A pending Host waterfall blocks the agent until somebody answers. On exit
    // nobody will: delegate each one (`next`) so the Host fails closed with
    // "no approval channel available" instead of hanging the turn forever.
    const { clientId, pending } = this.remoteState;
    if (clientId !== null) for (const eventId of pending.keys()) {
      // The main request scope has been cancelled. Send only this best-effort
      // release with the current cookie; never start a new auth exchange on exit.
      const method = "$events/result";
      const payload = { args: { clientId, eventId, outcome: { kind: "next" } } };
      void withDeadline(2_000, [], async signal => {
        const res = await this.fetchImpl(`${this.base}/api/${method}`, {
          method: "POST", redirect: "manual", signal,
          headers: { "content-type": "application/json", ...(this.cookie ? { cookie: this.cookie } : {}) },
          body: JSON.stringify({ type: "client-request", rpcId: mintId("release"), method, payload }),
        });
        discardBody(res);
      }).catch(error => this.log(`[api] could not release ${eventId}: ${error.message}`));
    }
    pending.clear();
    for (const sub of [...this.remoteSubs]) this.#subUnavailable(sub, "连接已关闭");
    this.remoteSubs.clear();
    this.#dropSocket("mux");
    this.#dropSocket("host");
    this.#resetAuth();
    this.connected = false;
  }
}

/** `session.list` -> `session/list` (unknown-method best effort). */
function slash(method) {
  const index = method.indexOf(".");
  return index < 0 ? method : `${method.slice(0, index)}/${method.slice(index + 1)}`;
}

/** Split a `?token=` launch token out of a base URL. */
function splitToken(base) {
  if (typeof base !== "string" || !base.includes("?")) return { url: base, token: undefined };
  try {
    const url = new URL(base);
    const token = url.searchParams.get("token") ?? undefined;
    url.search = "";
    return { url: url.href.replace(/\/$/, ""), token };
  } catch {
    return { url: base, token: undefined };
  }
}
