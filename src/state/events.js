import { prettyJson } from "../text.js";

// ---- Chat node model ----

/** Apply ONE event onto a mutable nodes array (shared by full-window
 *  derivation and the incremental mux merge — the two paths must agree).
 *  `state` carries the current step number across calls ({ step: number }). */
function applyEvent(nodes, event, view, log, state = null) {
  const st = state ?? { step: null };
  const cur = () => nodes[nodes.length - 1];
  const d = event.data ?? {};
  switch (event.type) {
      case "step/start": {
        st.step = d.step ?? (st.step ?? 0) + 1;
        st.stepStartAt = event.time ?? Date.now();
        st.firstTokenAt = undefined;
        st.lastUsage = undefined;
        break;
      }
      case "user/message": {
        const message = d.message ?? d;
        const content = d.content ?? message.content;
        const text = partsToText(content);
        const images = partsToImages(content);
        const id = d.id ?? message.id ?? null;
        const source = d.source ?? message.source ?? { kind: "user" };
        // Only a direct human prompt starts a foreground turn timer. Injected
        // context, goal rounds and subagent receipts are distinct transcript
        // nodes and must never masquerade as the user's own speech.
        const direct = source?.kind === "user";
        const turnStartAt = direct ? (st.turnStart ?? event.time ?? Date.now()) : null;
        const kind = direct ? "user" : source?.kind === "goal" ? "goal-round"
          : (source?.kind === "subagent-report" || source?.kind === "subagent-settled") ? "subagent-receipt" : "context";
        if (text !== null || images) nodes.push({ kind, text: text ?? "", images, id, source, step: st.step, turnStartAt });
        break;
      }
      case "assistant/message": {
        const parts = d.message?.content ?? [];
        const blocks = [];
        for (const p of parts) {
          if (p.type === "text") blocks.push({ kind: "text", text: p.text ?? "" });
          else if (p.type === "reasoning") blocks.push({ kind: "reasoning", text: p.text ?? "" });
          // tool-call content parts are SKIPPED: the tool/call event that
          // immediately follows carries the callId and args, and tool/result
          // attaches to that block. Emitting one here too doubles every bash.
          else if (p.type === "tool-call") { /* handled by tool/call event */ }
          else blocks.push({ kind: "other", text: (prettyJson(JSON.stringify(p)) ?? JSON.stringify(p)).slice(0, 500) });
        }
        // Finalization stamps: endedAt marks when the message completed. The
        // final message REPLACES the chunk-built blocks, so carry their start
        // times by position (same rule as syncTail's inheritStarts) —
        // otherwise every reloaded think block loses 耗时 after completion.
        const last = cur();
        const prevBlocks = last && last.kind === "assistant" ? last.blocks ?? [] : [];
        for (const b of blocks) b.endedAt = event.time ?? Date.now();
        for (let bi = 0; bi < blocks.length; bi++) {
          if (blocks[bi].startedAt === undefined && prevBlocks[bi]?.startedAt !== undefined) blocks[bi].startedAt = prevBlocks[bi].startedAt;
        }
        const images = partsToImages(d.message?.content);
        const id = d.message?.id ?? null;
        if (last && last.kind === "assistant" && last.streaming !== false) {
          last.blocks = blocks;
          last.images = images ?? last.images;
          last.id = id ?? last.id;
          last.streaming = false;
        } else {
          nodes.push({ kind: "assistant", blocks, images, id, streaming: false, step: st.step, turn: st.turn });
        }
        break;
      }
      case "assistant/chunk": {
        const ch = d.chunk ?? {};
        let node = cur();
        if (!node || node.kind !== "assistant" || node.finalized) {
          node = { kind: "assistant", blocks: [], streaming: true, finalized: false, step: st.step, turn: st.turn, turnStartAt: st.turnStart ?? undefined };
          nodes.push(node);
        }
        node.streaming = true;
        if (ch.type === "block-start") {
          // Unknown block kinds must never masquerade as markdown text; they
          // render as a bounded "unknown block" card like the Web UI's JSON view.
          const kind = ch.blockType === "tool-call" ? "tool"
            : ch.blockType === "text" || ch.blockType === "reasoning" ? ch.blockType : "other";
          const text = kind === "other" ? `[未知内容块: ${ch.blockType ?? "?"}]` : "";
          node.blocks[ch.index ?? 0] = { kind, text, args: kind === "tool" ? "" : undefined, streaming: true, startedAt: event.time ?? Date.now() };
        } else if (ch.type === "text-delta") {
          // TTFT anchor: the first streamed token of the step.
          if (st.firstTokenAt === undefined) st.firstTokenAt = event.time ?? Date.now();
          const b = node.blocks[ch.index ?? 0];
          // 0.1.5's live StreamChunk names the fragment `text` (the legacy
          // fixture vocabulary called it `delta`); accept both so the follow
          // stream's assistant-stream chunks render unchanged.
          if (b) b.text = (b.text ?? "") + (ch.delta ?? ch.text ?? "");
        } else if (ch.type === "usage") {
          st.lastUsage = ch.usage ?? null;
        } else if (ch.type === "reasoning-delta") {
          const b = node.blocks[ch.index ?? 0];
          if (b) b.text = (b.text ?? "") + (ch.text ?? "");
        } else if (ch.type === "tool-call-delta") {
          const b = node.blocks[ch.index ?? 0];
          if (b) {
            if (ch.name !== undefined) b.name = ch.name;
            if (ch.id !== undefined) b.callId = ch.id;
            if (ch.argumentsDelta !== undefined) b.args = (b.args ?? "") + ch.argumentsDelta;
          }
        } else if (ch.type === "block-end") {
          const b = node.blocks[ch.index ?? 0];
          if (b) { b.streaming = false; b.endedAt = event.time ?? b.endedAt; }
        }
        break;
      }
      case "tool/call": {
        const callId = d.callId;
        // Refresh the block the streaming/assistant path already emitted for
        // this callId (authoritative name/args/view win), rather than deduping
        // it away or minting a duplicate — one card per call, always.
        let block = null;
        for (const nd of nodes) {
          if (nd.kind !== "assistant") continue;
          block = nd.blocks.find((b) => b.kind === "tool" && b.callId === callId);
          if (block) break;
        }
        if (block) {
          if (d.name !== undefined) block.name = d.name;
          if (d.arguments !== undefined) block.args = d.arguments;
          if (view?.view !== undefined) block.view = view.view;
          block.result = null;
          if (block.startedAt === undefined) block.startedAt = event.time ?? Date.now();
          break;
        }
        let node = cur();
        if (!node || node.kind !== "assistant") {
          node = { kind: "assistant", blocks: [], streaming: true, finalized: false, step: st.step, turn: st.turn, turnStartAt: st.turnStart ?? undefined };
          nodes.push(node);
        }
        node.blocks.push({ kind: "tool", name: d.name, args: d.arguments, callId, view: view?.view, result: null, subCalls: [], startedAt: event.time ?? Date.now() });
        break;
      }
      case "tool/code-dispatch-start": {
        addDispatch(nodes, d, event, false);
        break;
      }
      case "tool/code-dispatch": {
        addDispatch(nodes, d, event, true);
        break;
      }
      case "tool/result": {
        const callId = d.message?.source?.callId;
        const text = partsToText(d.message?.content);
        const node = nodes.findLast((nd) => nd.kind === "assistant" && nd.blocks.some((b) => b.kind === "tool" && b.callId === callId));
        let block = node?.blocks.find((b) => b.kind === "tool" && b.callId === callId);
        if (!block) {
          // the callId did not match (missed tool/call in the loaded window):
          // attach to the most recent tool block still awaiting a result —
          // otherwise a SUCCESSFUL bash renders as a red failure label
          outer:
          for (let ni = nodes.length - 1; ni >= 0; ni--) {
            const nd = nodes[ni];
            if (nd.kind !== "assistant") continue;
            for (const b of nd.blocks ?? []) {
              if (b.kind === "tool" && b.result == null) { block = b; break outer; }
            }
          }
        }
        if (block) {
          block.result = text ?? (prettyJson(JSON.stringify(d)) ?? JSON.stringify(d)).slice(0, 400);
          if (view?.view !== undefined) block.resultView = view.view;
          block.isError = d.message?.content?.some?.((p) => p?.isError === true) || !!d.error;
          block.error = d.error;
          block.endedAt = event.time ?? Date.now();
        }
        break;
      }
      case "turn/start": {
        st.turnStart = event.time ?? Date.now();
        st.turn = d.turn ?? st.turn;
        // One global turn marker is independent of whether the model has begun
        // reasoning or invoked any tool, so the deep-diving clock never blinks.
        const stale = [...nodes].reverse().find((n) => n.kind === "turn-progress" && n.streaming);
        if (stale) { stale.streaming = false; stale.endedAt = st.turnStart; stale.incomplete = true; }
        nodes.push({ kind: "turn-progress", turn: d.turn, startedAt: st.turnStart, streaming: true });
        break;
      }
      case "turn/end": {
        const end = event.time ?? Date.now();
        const turn = d.turn ?? st.turn;
        let progress = [...nodes].reverse().find((n) => n.kind === "turn-progress" && n.turn === turn && n.streaming);
        // A paged window or reconnect may contain turn/end without its start;
        // never leave a stale prior timer running, and synthesize a bounded
        // completed marker only when the end event carries usable timing.
        if (!progress) progress = [...nodes].reverse().find((n) => n.kind === "turn-progress" && n.streaming);
        if (progress) { progress.streaming = false; progress.endedAt = end; progress.reason = d.reason; }
        const node = [...nodes].reverse().find((n) => n.kind === "assistant");
        if (node && st.turnStart !== undefined) node.turnMs = Math.max(0, end - st.turnStart);
        // Per-turn metrics from per-step readings (web parity): TTFT of the
        // first step, decode window and output tokens where both ends exist.
        const readings = nodes.filter((n) => n.kind === "assistant" && n.turn === turn && n.timing);
        if (readings.length) {
          const first = readings.reduce((a, b) => ((b.step ?? Infinity) < (a.step ?? Infinity) ? b : a));
          const ttft = first.timing.firstTokenTime != null ? Math.max(0, first.timing.firstTokenTime - first.timing.stepStartTime) : null;
          let decodeMs = 0, tokens = 0;
          for (const r of readings) {
            if (r.timing.firstTokenTime != null && r.timing.completedTime != null) decodeMs += Math.max(0, r.timing.completedTime - r.timing.firstTokenTime);
            const out = Number(r.usage?.outputTokens ?? r.usage?.output ?? NaN);
            if (Number.isFinite(out)) tokens += out;
          }
          const metrics = { ttftMs: ttft, decodeMs: decodeMs > 0 ? decodeMs : null, tokens: tokens > 0 ? tokens : null, tokPerSec: tokens > 0 && decodeMs > 0 ? tokens / (decodeMs / 1000) : null, turnMs: node?.turnMs ?? null };
          if (ttft != null || metrics.tokens != null || metrics.tokPerSec != null) {
            const target = readings.reduce((a, b) => ((a.step ?? -1) < (b.step ?? -1) ? b : a));
            if (target) target.turnMetrics = metrics;
          }
        }
        const reason = d.reason?.kind;
        if (reason === "error") nodes.push({ kind: "turn-error", text: d.reason?.error?.message ?? "模型请求失败", code: d.reason?.error?.code });
        else if (reason === "max-tokens") nodes.push({ kind: "turn-max-tokens", text: "已达到本轮最大输出 token 限制；内容已保留，发送『继续』可让模型接着输出" });
        else if (["cancelled", "interrupted", "aborted"].includes(reason)) {
          for (const assistant of nodes) for (const block of assistant.kind === "assistant" ? assistant.blocks ?? [] : []) if (block.kind === "tool" && block.result == null) block.stopped = true;
          nodes.push({ kind: "system", text: "■ 本轮已停止" });
        } else if (reason === "blocked") nodes.push({ kind: "system", text: "⚠ 本轮已阻塞" });
        st.turnStart = null;
        break;
      }
      case "llm/retry": {
        nodes.push({ kind: "retry", turn: d.turn, attempt: d.attempt, status: "scheduled", text: d.failure?.message ?? d.error?.message ?? "模型请求失败", delayMs: d.delayMs });
        break;
      }
      case "llm/retry-started": {
        const retry = [...nodes].reverse().find((n) => n.kind === "retry" && (d.turn == null || n.turn === d.turn));
        if (retry) retry.status = "started";
        else nodes.push({ kind: "retry", turn: d.turn, attempt: d.attempt, status: "started", text: "模型请求正在重试" });
        break;
      }
      case "step/end": {
        const node = cur();
        if (node && node.kind === "assistant") {
          node.streaming = false;
          node.finalized = true;
          // a missed block-end must not leave a forever-running timer
          for (const b of node.blocks ?? []) {
            b.streaming = false;
            if (b.endedAt === undefined) b.endedAt = event.time ?? Date.now();
          }
          // Per-step timing/usage (web parity): TTFT + decode window + output tokens.
          if (st.stepStartAt !== undefined) {
            node.timing = { stepStartTime: st.stepStartAt, firstTokenTime: st.firstTokenAt ?? null, completedTime: event.time ?? Date.now() };
            if (st.lastUsage !== undefined) node.usage = st.lastUsage;
          }
        }
        st.firstTokenAt = undefined;
        st.lastUsage = undefined;
        st.stepStartAt = undefined;
        break;
      }
      case "session/title": {
        nodes.push({ kind: "title", text: d.title ?? "" });
        break;
      }
      case "compaction": {
        nodes.push({ kind: "system", text: "⟳ " + (d.message ?? d.reason ?? "上下文压缩") });
        break;
      }
      case "command/run": {
        nodes.push({ kind: "command", commandId: d.commandId, text: `/${d.name}${d.args ?? ""}`, status: "running" });
        break;
      }
      case "command/done": {
        const command = [...nodes].reverse().find((n) => n.kind === "command" && n.commandId === d.commandId);
        if (command) { command.status = d.kind; command.detail = d.text; }
        else nodes.push({ kind: "command", commandId: d.commandId, text: "命令", status: d.kind, detail: d.text });
        break;
      }
      case "agent/inbox/spliced": {
        for (const message of d.inserted ?? []) {
          if (message.source?.kind !== "user") continue;
          const text = partsToText(message.content);
          // next-turn entries belong to the transient queue dock, not the
          // durable transcript. Only next-step is actual steering history.
          if (text != null && d.target === "next-step") nodes.push({ kind: "steering", text, id: message.id, source: message.source });
        }
        break;
      }
      default: {
        // known benign control events: silently ignored
        const KNOWN = new Set(["todo/write", "goal/change", "plan/mode", "request/header", "request/context", "permission/preset",
          "sandbox/mode", "approval/policy", "session/title-llm-request", "session/end-seed"]);
        if (!KNOWN.has(event.type) && !SEEN_TYPES.has(event.type)) {
          SEEN_TYPES.add(event.type);
          log(`[chat] unknown event type: ${event.type}`);
        }
      }
    }
}

/** Re-derive the whole node list from a complete event window (open/poll). */
export function nodeForEvents(events, log) {
  const nodes = [];
  const state = { step: null };
  for (const { event, view } of events) {
    const before = nodes.length;
    applyEvent(nodes, event, view, log, state);
    // Durable search/jump anchor: the event that created each derived node.
    const seq = event?.seq;
    if (Number.isFinite(seq)) {
      if (nodes.length > before) {
        // The event appended one or more sibling nodes: never leak its seq into
        // the previous sibling (that would make search jumps land one early).
        for (let i = before; i < nodes.length; i++) {
          if (nodes[i].firstSeq == null) nodes[i].firstSeq = seq;
          nodes[i].lastSeq = seq;
        }
      }
      // Mutation-only events keep the node's original anchor. A later tool
      // result or turn/end may mutate a non-tail node, so assigning that seq to
      // the array tail would create another false jump range.
    }
  }
  return nodes;
}

const SEEN_TYPES = new Set();

function partsToImages(content) {
  if (!Array.isArray(content)) return null;
  const refs = [];
  const walk = (arr) => {
    for (const p of arr) {
      if (!p || typeof p !== "object") continue;
      if (p.type === "image" && p.attachment && typeof p.attachment === "object") refs.push(p.attachment);
      else if (Array.isArray(p.content)) walk(p.content);
    }
  };
  walk(content);
  return refs.length ? refs : null;
}

function partsToText(content) {
  if (!Array.isArray(content)) return typeof content === "string" ? content : null;
  const texts = [];
  const walk = (arr) => {
    for (const p of arr) {
      if (!p || typeof p !== "object") continue;
      if (p.type === "text" && typeof p.text === "string") texts.push(p.text);
      else if (Array.isArray(p.content)) walk(p.content);
    }
  };
  walk(content);
  return texts.length ? texts.join("\n") : null;
}

// ---- Nested code-dispatch (run_code sub-tool calls) ----
// A run_code tool call can itself dispatch sub-tools (bash/read/…), which may
// nest. The host streams `tool/code-dispatch-start` (a sub-call began) and
// `tool/code-dispatch` (that sub-call settled) with a rootCallId → parentCallId
// → subCallId linkage. We fold those into the parent tool block's subCalls
// tree, bounded so a malformed/deep stream cannot blow up the terminal render.

const DISPATCH_MAX_DEPTH = 16;     // max nesting depth (tool block = depth 0)
const DISPATCH_MAX_NODES = 128;    // max total sub-dispatch nodes per tool call
const DISPATCH_RESULT_MAX = 4000;  // max result text chars kept per sub-dispatch
const DISPATCH_RENDER_LINES = 400; // max rendered lines for one tool's sub-tree

/** Find the tool block whose callId matches (search newest assistant first). */
function findToolBlock(nodes, callId) {
  for (let ni = nodes.length - 1; ni >= 0; ni--) {
    const nd = nodes[ni];
    if (nd.kind !== "assistant") continue;
    for (let bi = (nd.blocks ?? []).length - 1; bi >= 0; bi--) {
      const b = nd.blocks[bi];
      if (b.kind === "tool" && b.callId === callId) return b;
    }
  }
  return null;
}

/** Total number of sub-dispatch nodes in a tool block's tree. */
function countDispatch(block) {
  let n = 0;
  const stack = [...(block.subCalls ?? [])];
  while (stack.length) {
    const c = stack.pop();
    n++;
    if (c.subCalls?.length) stack.push(...c.subCalls);
  }
  return n;
}

/** Visit every sub-dispatch node under a node's tool blocks (pre-order-ish). */
function forEachDispatch(node, fn) {
  for (const b of node.blocks ?? []) {
    if (b.kind !== "tool") continue;
    const stack = [...(b.subCalls ?? [])];
    while (stack.length) {
      const c = stack.pop();
      fn(c, b);
      if (c.subCalls?.length) stack.push(...c.subCalls);
    }
  }
}

/** Locate a sub-dispatch node by callId within one tool block's tree. */
function findDispatchInTree(block, callId) {
  const stack = [{ children: block.subCalls ?? [], depth: 0 }];
  while (stack.length) {
    const frame = stack.pop();
    for (let i = 0; i < frame.children.length; i++) {
      const child = frame.children[i];
      const depth = frame.depth + 1;
      if (child.callId === callId) return { child, container: frame.children, index: i, depth };
      if (child.subCalls?.length) stack.push({ children: child.subCalls, depth });
    }
  }
  return null;
}

/** Find a dispatch parent by callId (the tool block itself counts as depth 0),
 *  returning the node plus its depth and ancestor callIds for cycle checks. */
function findDispatchParent(block, parentCallId) {
  if (block.callId === parentCallId) return { node: block, depth: 0, ancestors: [] };
  const stack = [{ node: block, children: block.subCalls ?? [], depth: 0, ancestors: [] }];
  while (stack.length) {
    const frame = stack.pop();
    for (let i = 0; i < frame.children.length; i++) {
      const child = frame.children[i];
      const depth = frame.depth + 1;
      const ancestors = [...frame.ancestors, frame.node.callId];
      if (child.callId === parentCallId) return { node: child, depth, ancestors };
      if (child.subCalls?.length) stack.push({ node: child, children: child.subCalls, depth, ancestors });
    }
  }
  return null;
}

/** The root tool block a dispatch event targets: exact rootCallId match, else
 *  the most recent tool block (prefer one still awaiting its result). */
function locateDispatchRoot(nodes, rootCallId) {
  if (rootCallId != null) {
    const exact = findToolBlock(nodes, rootCallId);
    if (exact) return exact;
  }
  const scan = (wantPending) => {
    for (let ni = nodes.length - 1; ni >= 0; ni--) {
      const nd = nodes[ni];
      if (nd.kind !== "assistant") continue;
      for (let bi = (nd.blocks ?? []).length - 1; bi >= 0; bi--) {
        const b = nd.blocks[bi];
        if (b.kind === "tool" && (!wantPending || b.result == null)) return b;
      }
    }
    return null;
  };
  return scan(true) ?? scan(false);
}

function dispatchArgs(d) {
  if (d.arguments === undefined || d.arguments === null) return "";
  return typeof d.arguments === "string" ? d.arguments : JSON.stringify(d.arguments);
}

/** Fill a dispatch node with the settle payload of a tool/code-dispatch event. */
function settleDispatch(node, d, event) {
  if (d.name !== undefined) node.name = d.name;
  if (d.arguments !== undefined) node.args = dispatchArgs(d);
  node.content = d.content ?? null;
  node.isError = d.isError === true || !!d.error;
  node.error = d.error ?? null;
  const text = partsToText(d.content);
  node.result = text != null ? String(text).slice(0, DISPATCH_RESULT_MAX)
    : (node.isError ? String(d.error?.message ?? "错误").slice(0, DISPATCH_RESULT_MAX) : "");
  node.endedAt = event.time ?? node.endedAt ?? Date.now();
}

/** Apply one code-dispatch event onto the tree rooted at its tool block. */
function addDispatch(nodes, d, event, settle) {
  const subCallId = typeof d.subCallId === "string" && d.subCallId !== "" ? d.subCallId : null;
  if (subCallId == null) return;
  const block = locateDispatchRoot(nodes, typeof d.rootCallId === "string" && d.rootCallId !== "" ? d.rootCallId : null);
  if (!block) return;
  if (!Array.isArray(block.subCalls)) block.subCalls = [];

  const existing = findDispatchInTree(block, subCallId)?.child;
  if (existing) {
    if (settle) settleDispatch(existing, d, event);
    return;
  }

  const parent = findDispatchParent(block, typeof d.parentCallId === "string" && d.parentCallId !== "" ? d.parentCallId : block.callId);
  const parentNode = parent ? parent.node : block;
  const depth = parent ? parent.depth + 1 : 1;
  if (depth > DISPATCH_MAX_DEPTH) return;                       // depth guard
  if (subCallId === parentNode.callId) return;                  // self-loop
  if (parent?.ancestors?.includes(subCallId)) return;           // cycle
  if (countDispatch(block) >= DISPATCH_MAX_NODES) return;       // volume guard
  if (findDispatchInTree(block, subCallId)) return;             // duplicate under another parent

  const node = {
    kind: "dispatch", callId: subCallId, name: d.name, args: dispatchArgs(d),
    result: null, content: null, isError: false, error: null,
    startedAt: event.time ?? Date.now(), endedAt: null, subCalls: [],
  };
  if (!Array.isArray(parentNode.subCalls)) parentNode.subCalls = [];
  parentNode.subCalls.push(node);
  if (settle) settleDispatch(node, d, event);
}

export { partsToText, applyEvent, countDispatch, forEachDispatch, DISPATCH_MAX_DEPTH, DISPATCH_MAX_NODES, DISPATCH_RENDER_LINES };
