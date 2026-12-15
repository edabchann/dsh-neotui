// Match durable records, not rendered chat lines. In particular a tool result
// may be on a different history page from the node that owns its callId.
import { stripVTControlCharacters } from "node:util";

export function cleanText(value) {
  return stripVTControlCharacters(String(value ?? "")).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, " ");
}

function dateBound(value, exclusiveEnd) {
  if (!value) return exclusiveEnd ? Infinity : -Infinity;
  const date = new Date(`${value}T00:00:00`);
  const [year, month, day] = value.split("-").map(Number);
  if (!/^\d{4}-\d\d-\d\d$/.test(value) || date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
    throw new Error("日期无效，请填写 YYYY-MM-DD");
  }
  // Inclusive local calendar dates (a local day is not always 86400000 ms).
  if (exclusiveEnd) date.setDate(date.getDate() + 1);
  return +date;
}

export function compileSearch({ query, regex, role = "all", kind = "all", from, to }) {
  if (!query?.trim()) throw new Error("请输入搜索内容");
  if (query.length > 512) throw new Error("搜索内容过长（最多 512 字符）");
  const start = dateBound(from, false), end = dateBound(to, true);
  if (start >= end) throw new Error("开始日期不能晚于结束日期");
  const source = regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  let pattern;
  try { pattern = new RegExp(source, "imu"); }
  catch (e) { throw new Error(`正则无效：${e.message}`); }
  return { pattern, role, kind, start, end, regex };
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map(p => p?.type === "text" ? p.text : textOf(p?.content)).filter(Boolean).join("\n");
}

function* fields({ type, data = {} }) {
  const message = data.message ?? data;
  const messageId = message.id;
  if (type === "user/message") {
    const role = (message.source?.kind ?? "user") === "user" ? "user" : "system";
    yield { role, kind: "text", text: textOf(message.content), messageId };
  } else if (type === "agent/inbox/spliced" && data.target === "next-step") {
    for (const item of data.inserted ?? []) {
      if (item.source?.kind === "user") yield { role: "user", kind: "text", text: textOf(item.content), messageId: item.id };
    }
  } else if (type === "assistant/message") {
    // As in the transcript, tool-call content is represented by tool/call.
    let blockIdx = 0;
    for (const part of message.content ?? []) {
      if (part.type === "tool-call") continue;
      if (part.type === "reasoning" || part.type === "text") {
        yield { role: "assistant", kind: part.type, text: part.text, messageId, blockIdx };
      }
      blockIdx++;
    }
  } else if (type === "tool/call" || type === "tool/code-dispatch") {
    const callId = data.rootCallId ?? data.callId;
    const args = typeof data.arguments === "string" ? data.arguments : JSON.stringify(data.arguments);
    const anchor = { role: "tool", callId, subCallId: data.subCallId };
    yield { ...anchor, kind: "tool", text: [data.name, args].filter(Boolean).join("\n"), args };
    if (type === "tool/code-dispatch") yield { ...anchor, kind: "output", text: textOf(data.content) || data.error?.message };
  } else if (type === "tool/result") {
    const callId = message.source?.callId ?? data.callId;
    yield { role: "tool", kind: "output", text: textOf(message.content) || data.error?.message, callId, messageId };
  } else if (type === "system/message" || type === "compaction") {
    yield { role: "system", kind: "text", text: textOf(message.content ?? data.message ?? data.reason), messageId };
  }
}

// Structured paths can contain spaces or have no extension. Recognise common
// plain-text references too, without treating the whole message as a path.
function* pathsIn(text, args, view) {
  let params;
  if (args) {
    try { params = JSON.parse(args); } catch { /* unstructured arguments */ }
  }
  const list = value => Array.isArray(value) ? value : [];
  for (const item of [params, view, ...list(params?.files), ...list(params?.paths), ...list(view?.diffs), ...list(view?.files)]) {
    if (typeof item === "string") yield item;
    for (const key of ["path", "file_path", "filePath", "filename", "cwd", "workdir"]) {
      if (typeof item?.[key] === "string") yield item[key];
    }
  }
  for (const match of String(params?.input ?? "").matchAll(/^\*\*\* (?:(?:Add|Delete|Update) File|Move to): (.+)$/gm)) yield match[1];
  for (const m of text.matchAll(/(?:^|[\s"'`(\[<@=：])((?:[\p{L}\d_.~:+-]*[/\\][^\s"'`<>():,;\[\]，。；]+|[\p{L}\d_-]+\.[a-zA-Z][\w-]*))(?=$|[\s"'`<>():,;\[\]，。；])/gu)) {
    if (!m[1].includes("://")) yield m[1];
  }
}

function excerpt(text, match) {
  const start = Math.max(0, match.index - 240);
  const end = Math.min(text.length, match.index + 560);
  const lead = start ? "…" : "";
  const offset = match.index - start + lead.length;
  // Copy rather than holding a slice of a potentially multi-MB tool result.
  const body = lead + Buffer.from(text.slice(start, end)).toString() + (end < text.length ? "…" : "");
  return { text: body, offset, match: body.slice(offset, offset + Math.min(256, match[0].length)) };
}

/** One result per matching block, with only a bounded preview retained. */
export function matchPage(records, filter, limit) {
  const hits = [];
  let undated = 0;
  for (const { event, view } of records) {
    const { seq, time } = event;
    if (Number.isFinite(time) && (time < filter.start || time >= filter.end)) continue;
    for (const { text, args, ...field } of fields(event)) {
      if (filter.role !== "all" && filter.role !== field.role) continue;
      if (!["all", "path", field.kind].includes(filter.kind)) continue;
      if ((filter.start !== -Infinity || filter.end !== Infinity) && !Number.isFinite(time)) { undated++; continue; }
      const body = cleanText(text);
      const pathOnly = filter.kind === "path";
      const values = pathOnly ? pathsIn(body, args, view?.view ?? view) : [body];
      for (const value of values) {
        const target = pathOnly ? cleanText(value) : value;
        if (!target) continue;
        const match = filter.pattern.exec(target);
        if (!match) continue;
        if (hits.length === limit) return { hits, undated, truncated: true };
        hits.push({ ...field, seq, time, kind: pathOnly ? "path" : field.kind, ...excerpt(target, match) });
        break;
      }
    }
  }
  return { hits, undated };
}
