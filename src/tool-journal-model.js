// Keep this a projection of the loaded chat, not a second event store. No
// commands, file reads, or annotations on the original transcript are needed.
import { fmtDuration } from "./text.js";

function card(view) { return view?.view ?? view ?? {}; }

export function journalEntries(nodes) {
  const entries = [];
  let run = 0, previous;
  function visit(node, root, block, depth) {
    if (!block || depth > 12) return;
    const name = typeof block.name === "string" ? block.name : "tool";
    if (name !== previous) run++;
    previous = name;
    entries.push({ node, root, block, name, depth, run });
    if (Array.isArray(block.subCalls)) for (const child of block.subCalls) visit(node, root, child, depth + 1);
  }
  for (const node of nodes ?? []) {
    if (node?.kind === "user") previous = null;
    if (node?.kind !== "assistant" || !Array.isArray(node.blocks)) continue;
    for (const b of node.blocks) if (b?.kind === "tool") visit(node, b, b, 0);
  }
  return entries.reverse();
}

export function groupRuns(entries) {
  const groups = [];
  for (const entry of entries) {
    if (groups.at(-1)?.[0].run === entry.run) groups.at(-1).push(entry);
    else groups.push([entry]);
  }
  return groups;
}

export function statusOf({ block, node }, now = Date.now()) {
  const start = block.startedAt, end = block.endedAt;
  const view = card(block.resultView ?? block.view), call = card(block.view);
  const code = view.exitCode ?? block.exitCode ?? block.result?.exitCode ?? call.exitCode;
  const signal = view.signal ?? block.signal ?? block.result?.signal ?? call.signal;
  const stopped = block.stopped || signal === "SIGINT" || signal === "SIGTERM";
  const failed = block.isError || block.error || signal || (code != null && Number(code) !== 0);
  const done = block.result != null || code != null || (view.running !== true &&
    (view.stdout != null || view.stderr != null || view.output != null || block.stdout != null || block.stderr != null));
  const active = !block.done && !node.finalized && (node.streaming || view.running);
  const state = stopped ? "停止" : failed ? "失败" : done ? "完成" : active ? "运行" : "未保留";
  const until = state === "运行" ? now : state === "未保留" ? null : end;
  const ms = Number.isFinite(start) && Number.isFinite(until) ? Math.max(0, until - start) : null;
  const duration = ms == null ? "—" : ms < 1000 ? `${ms}ms` : fmtDuration(ms);
  return { start, code, signal, state, duration };
}

function asText(value) {
  if (typeof value === "string") return value;
  if (value == null) return "";
  try { return JSON.stringify(value) ?? ""; } catch { return "[无法序列化]"; }
}

function parseJSON(text) {
  if (text.length > 256 * 1024 || !/^\s*[\[{]/.test(text)) return null;
  try { return JSON.parse(text); } catch { return null; }
}

function spillPath(text) {
  // Only a recognizable truncation notice is actionable. It is still an
  // untrusted Host path; preview must be explicit and session-scoped.
  const tail = text.slice(-4096);
  const match = /(?:^|\n)\s*\[[^\n\]]*truncated[^\n\]]*full output(?: (?:saved|stored))?(?: at)?:?\s+([^\n\]]+)\]/i.exec(tail)
    ?? /(?:^|\n)\s*Full [^\n]*?result stored at:\s*([^\n]+)/i.exec(tail);
  return match?.[1]?.trim();
}

/** Do not interpret arbitrary tool output as shell metadata, infer exit 0
 * from a successful call, or pass combined output off as separate streams. */
export function toolData({ block, name }) {
  const call = card(block.view), result = card(block.resultView);
  const rawArgs = asText(block.args);
  const args = typeof block.args === "object" ? block.args : parseJSON(rawArgs);
  const terminal = name === "bash" || call.card === "terminal" || result.card === "terminal";
  const command = terminal ? [args?.command, call.command, result.command, block.command].find(s => typeof s === "string" && s.length) : null;
  const rawResult = asText(block.result);
  // A program may print JSON with a "stdout" key. Do not silently throw the
  // rest away: only structured metadata supplied by the host splits streams.
  const data = terminal && typeof block.result === "object" ? block.result : null;
  const stdout = result.stdout ?? block.stdout ?? data?.stdout ?? call.stdout;
  const stderr = result.stderr ?? block.stderr ?? data?.stderr ?? call.stderr;
  const combined = result.output ?? block.output ?? data?.output ?? call.output;
  const output = [];
  if (stdout != null) output.push({ label: "stdout", text: asText(stdout) });
  if (stderr != null) output.push({ label: "stderr", text: asText(stderr) });
  if (!output.length) {
    const text = typeof block.result === "string" ? rawResult || asText(combined) : asText(combined) || rawResult;
    if (text || block.result != null) output.push({ label: terminal ? "输出 · Host 未分流" : "结果", text });
  }
  if (block.error) output.push({ label: "错误", text: asText(block.error.message ?? block.error) });
  const spill = [result.fullOutputPath, result.spillPath, block.fullOutputPath, spillPath(rawResult), spillPath(asText(combined))]
    .find(s => typeof s === "string" && s && s.length < 4096 && !/[\x00-\x1f]/.test(s));
  return { command, args: rawArgs, output, spill, cwd: call.cwd ?? result.cwd ?? args?.workdir };
}

export function formatJSON(text, pretty, folded) {
  const value = parseJSON(text);
  if (!value) return { text };
  if (folded) {
    const count = Object.keys(value).length;
    return { text: Array.isArray(value) ? `[ … ${count} 项 ]` : `{ … ${count} 项 }`, json: true };
  }
  // Avoid expanding a deeply nested but tiny JSON payload into a huge string.
  let budget = 512 * 1024;
  try {
    if (pretty) {
      const stack = [[value, 0]];
      while (stack.length) {
        const [v, depth] = stack.pop();
        budget -= 2 * depth + 2;
        if (depth > 64 || budget < 0) return { text, json: true };
        if (v && typeof v === "object") for (const child of Object.values(v)) stack.push([child, depth + 1]);
      }
    }
    return { text: pretty ? JSON.stringify(value, null, 2) : text, json: true };
  } catch { return { text }; }
}
