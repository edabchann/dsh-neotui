import { open, readFile, stat, unlink } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";

/**
 * Local export preflight and migration planning.
 *
 * This module deliberately has no Host/API dependency.  It only reads an
 * existing JSON/JSONL export and produces a report/plan; callers must decide
 * whether and how to submit a plan to a Host.  In particular, no function in
 * this module creates, mutates, or deletes a Host session.
 */

export const IMPORT_FORMATS = Object.freeze(["json", "jsonl"]);
export const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
export const DEFAULT_MAX_EVENTS = 250_000;

const CONTROL = /[\u0000-\u001f\u007f]/;
const SAFE_ID = /^[^\u0000-\u001f\u007f]{1,256}$/u;
const BLOCKING_CONFLICTS = new Set(["duplicate-seq"]);

function issue(code, message, detail = {}) {
  return { code, message, ...detail };
}

function formatFromPath(path) {
  const extension = extname(String(path ?? "")).toLowerCase();
  return extension === ".jsonl" || extension === ".ndjson" ? "jsonl" : extension === ".json" ? "json" : null;
}

function normalizeFormat(format, source) {
  const value = String(format ?? formatFromPath(source) ?? "").toLowerCase().replace(/^\./, "");
  if (!IMPORT_FORMATS.includes(value)) {
    throw new TypeError("仅支持 .json 或 .jsonl 导出文件");
  }
  return value;
}

function parseJsonLines(text, errors, maxEvents) {
  const records = [];
  const lines = String(text).split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (!line.trim()) continue;
    if (records.length >= maxEvents) {
      errors.push(issue("event-limit", `事件数量超过上限 ${maxEvents}`, { line: index + 1 }));
      break;
    }
    try {
      records.push({ value: JSON.parse(line), line: index + 1 });
    } catch (error) {
      errors.push(issue("invalid-jsonl", `第 ${index + 1} 行不是有效 JSON`, { line: index + 1, reason: error.message }));
    }
  }
  return { records, sessionId: null };
}

function parseJson(text, errors, maxEvents) {
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    errors.push(issue("invalid-json", "文件不是有效 JSON", { reason: error.message }));
    return { records: [], sessionId: null };
  }
  if (Array.isArray(value)) {
    if (value.length > maxEvents) errors.push(issue("event-limit", `事件数量超过上限 ${maxEvents}`));
    return { records: value.slice(0, maxEvents).map((entry, index) => ({ value: entry, line: index + 1 })), sessionId: null };
  }
  if (!value || typeof value !== "object") {
    errors.push(issue("invalid-root", "JSON 顶层必须是包含 events 的对象或事件数组"));
    return { records: [], sessionId: null };
  }
  if (!Array.isArray(value.events)) {
    errors.push(issue("missing-events", "JSON 顶层缺少 events 数组"));
    return { records: [], sessionId: typeof value.sessionId === "string" ? value.sessionId : null };
  }
  if (value.events.length > maxEvents) errors.push(issue("event-limit", `事件数量超过上限 ${maxEvents}`));
  return {
    records: value.events.slice(0, maxEvents).map((entry, index) => ({ value: entry, line: index + 1 })),
    sessionId: typeof value.sessionId === "string" ? value.sessionId : null,
  };
}

function unwrapRecord(value) {
  // Older callers may have retained the history wrapper.  The exporter emits
  // raw events, but accepting this wrapper makes the report useful for old
  // hand-copied packages without importing presentation metadata.
  if (value && typeof value === "object" && value.event && typeof value.event === "object" && value.seq == null) {
    return value.event;
  }
  return value;
}

function normalizeEvents(records, errors, warnings, conflicts) {
  const events = [];
  const seen = new Map();
  let previousSeq = null;
  for (const record of records) {
    const value = unwrapRecord(record.value);
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      errors.push(issue("invalid-event", "事件必须是 JSON 对象", { line: record.line }));
      continue;
    }
    if (!Number.isSafeInteger(value.seq) || value.seq < 0) {
      errors.push(issue("invalid-seq", "事件缺少非负整数 seq", { line: record.line, seq: value.seq }));
      continue;
    }
    if (typeof value.type !== "string" || !value.type.trim()) {
      errors.push(issue("invalid-type", "事件缺少非空 type", { line: record.line, seq: value.seq }));
      continue;
    }
    const event = { seq: value.seq, type: value.type, data: value.data };
    if (seen.has(event.seq)) {
      const first = seen.get(event.seq);
      conflicts.push(issue("duplicate-seq", `事件序号 ${event.seq} 重复`, {
        seq: event.seq,
        lines: [first.line, record.line],
      }));
      continue;
    }
    seen.set(event.seq, record);
    if (previousSeq != null) {
      if (event.seq < previousSeq) warnings.push(issue("out-of-order", `事件序号在 ${previousSeq} 后回退到 ${event.seq}`, { seq: event.seq, line: record.line }));
      else if (event.seq > previousSeq + 1) warnings.push(issue("sequence-gap", `事件序号 ${previousSeq} 到 ${event.seq} 之间存在缺口`, { from: previousSeq, to: event.seq }));
    }
    previousSeq = event.seq;
    events.push(event);
  }
  return events;
}

function sequenceSummary(events) {
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  let gaps = 0;
  for (let index = 1; index < sorted.length; index++) gaps += Math.max(0, sorted[index].seq - sorted[index - 1].seq - 1);
  return {
    first: sorted[0]?.seq ?? null,
    last: sorted.at(-1)?.seq ?? null,
    ordered: events.every((event, index) => index === 0 || event.seq > events[index - 1].seq),
    contiguous: gaps === 0,
    gaps,
  };
}

function conflictSet(value) {
  if (value == null) return new Set();
  if (typeof value === "string") return new Set([value]);
  try { return new Set(value); } catch { return new Set(); }
}

/**
 * Inspect already-read JSON/JSONL bytes without touching a Host or filesystem.
 * The returned `events` are normalized raw event records and are intended for
 * `createSessionMigrationPlan`; `formatMigrationReport` omits their contents.
 */
export function inspectSessionExport(input, options = {}) {
  const source = options.source ?? null;
  const format = normalizeFormat(options.format, source);
  const maxEvents = Number.isSafeInteger(options.maxEvents) && options.maxEvents > 0 ? options.maxEvents : DEFAULT_MAX_EVENTS;
  const errors = [];
  const warnings = [];
  const conflicts = [];
  const text = Buffer.isBuffer(input) ? input.toString("utf8") : String(input ?? "");
  const parsed = format === "jsonl" ? parseJsonLines(text, errors, maxEvents) : parseJson(text, errors, maxEvents);
  const events = normalizeEvents(parsed.records, errors, warnings, conflicts);
  const sourceSessionId = parsed.sessionId;
  if (!sourceSessionId) warnings.push(issue("missing-session-id", "导出文件未包含 sessionId；迁移时会生成全新的会话 ID"));
  else if (CONTROL.test(sourceSessionId) || sourceSessionId.length > 256) errors.push(issue("invalid-session-id", "sessionId 必须为 1-256 个不含控制字符的文本"));
  if (!events.length && !errors.length) warnings.push(issue("empty-session", "导出文件不包含事件"));

  const existing = conflictSet(options.existingSessionIds);
  if (sourceSessionId && existing.has(sourceSessionId)) {
    conflicts.push(issue("session-id-exists", `源会话 ID 已存在：${sourceSessionId}`, { sessionId: sourceSessionId, resolution: "迁移为新会话时不会复用此 ID" }));
  }
  const report = {
    // Duplicate sequence numbers cannot be replayed deterministically.  A
    // source-ID conflict is informational because the migration plan always
    // allocates a fresh target ID; malformed/duplicate records are blocking.
    ok: errors.length === 0 && !conflicts.some(item => BLOCKING_CONFLICTS.has(item.code)),
    format,
    source,
    sessionId: sourceSessionId,
    eventCount: events.length,
    sequence: sequenceSummary(events),
    errors,
    warnings,
    conflicts,
    // Kept for callers that want to create a plan.  Human/JSON reports omit
    // content so a migration report cannot accidentally dump the transcript.
    events,
  };
  return report;
}

/** Read a local export and run the same read-only preflight as above. */
export async function preflightSessionExport(filePath, options = {}) {
  if (typeof filePath !== "string" || !filePath.trim()) throw new TypeError("请提供本地 JSON/JSONL 文件路径");
  const path = resolve(filePath);
  const format = normalizeFormat(options.format, path);
  const maxBytes = Number.isSafeInteger(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : DEFAULT_MAX_BYTES;
  const metadata = await stat(path);
  if (!metadata.isFile()) throw new Error("导入路径不是普通文件");
  if (metadata.size > maxBytes) throw new Error(`导出文件超过大小上限 ${maxBytes} 字节`);
  const text = await readFile(path, "utf8");
  return inspectSessionExport(text, { ...options, format, source: path });
}

function targetId(value) {
  const id = value ?? randomUUID();
  if (typeof id !== "string" || !SAFE_ID.test(id)) throw new TypeError("目标会话 ID 必须是 1-256 个非控制字符");
  return id;
}

function titleValue(value, fallback) {
  const title = value == null ? fallback : String(value);
  if (!title || CONTROL.test(title) || title.length > 256) throw new TypeError("会话标题必须为 1-256 个不含控制字符的文本");
  return title;
}

/**
 * Build a Host-independent migration plan.  It always assigns a new target ID
 * and never mutates the source event objects.  Submitting this plan is a
 * separate, explicit integration decision for the caller/Host adapter.
 */
export function createSessionMigrationPlan(report, options = {}) {
  if (!report || report.ok !== true) throw new Error("预检未通过，不能生成迁移计划");
  const id = targetId(options.targetSessionId);
  if (report.sessionId && id === report.sessionId) throw new Error("迁移目标必须是新会话 ID，不能复用源 ID");
  const title = titleValue(options.title, report.sessionId ? `导入：${report.sessionId}` : "导入会话");
  const events = report.events.map(event => ({
    seq: event.seq,
    type: event.type,
    ...(event.data === undefined ? {} : { data: structuredClone(event.data) }),
  }));
  return {
    kind: "dsh-session-migration",
    version: 1,
    source: {
      format: report.format,
      sessionId: report.sessionId,
      eventCount: report.eventCount,
      sequence: report.sequence,
      // Preserve every preflight conflict for an execution layer.  A source
      // ID collision is informational for a fresh-ID plan, but the Host
      // migration runner still fails closed rather than guessing a resolution.
      conflicts: report.conflicts.map(item => ({ ...item })),
    },
    target: { sessionId: id, title },
    events,
    safety: {
      readOnlyPreflight: true,
      newSessionId: true,
      hostMutated: false,
    },
  };
}

function publicReport(report) {
  const { events: _events, ...summary } = report;
  return summary;
}

/** Return a stable JSON migration report without transcript contents. */
export function formatMigrationReport(report, { pretty = true } = {}) {
  if (!report || typeof report !== "object") throw new TypeError("无效的预检报告");
  return JSON.stringify(publicReport(report), null, pretty ? 2 : 0) + "\n";
}

/**
 * Write a summary report with exclusive creation and mode 0600.  This is the
 * only writer in the module; preflight and plan construction remain read-only.
 */
export async function writeMigrationReport(report, outputPath) {
  if (typeof outputPath !== "string" || !outputPath.trim()) throw new TypeError("请提供报告输出路径");
  const path = resolve(outputPath);
  const file = await open(path, "wx", 0o600);
  try {
    try {
      await file.writeFile(formatMigrationReport(report));
    } catch (error) {
      await unlink(path).catch(() => {});
      throw error;
    }
  } finally {
    await file.close();
  }
  return path;
}

function cliUsage() {
  return "用法：node src/session-import.js <session.json|session.jsonl> [--report <path>]";
}

/** Small local command entrypoint; it never calls a Host. */
export async function runSessionImportPreflight(argv = process.argv.slice(2), io = console) {
  const [filePath, ...rest] = argv;
  if (!filePath || filePath === "--help" || filePath === "-h") {
    io.log(cliUsage());
    return 0;
  }
  let reportPath;
  for (let index = 0; index < rest.length; index++) {
    if (rest[index] === "--report") {
      reportPath = rest[++index];
      if (!reportPath || reportPath.startsWith("--")) throw new Error("--report 需要输出路径");
    }
    else throw new Error(`未知参数：${rest[index]}`);
  }
  const report = await preflightSessionExport(filePath);
  io.log(`${report.ok ? "预检通过" : "预检失败"}：${report.format.toUpperCase()}，${report.eventCount} 个事件`);
  if (report.sessionId) io.log(`源会话：${report.sessionId}`);
  for (const item of [...report.errors, ...report.conflicts, ...report.warnings]) io.log(`${item.code}：${item.message}`);
  if (report.ok) {
    const plan = createSessionMigrationPlan(report);
    io.log(`迁移目标（未写入 Host）：${plan.target.sessionId}`);
  }
  if (reportPath) io.log(`报告：${await writeMigrationReport(report, reportPath)}`);
  return report.ok ? 0 : 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runSessionImportPreflight().then(code => { process.exitCode = code; }).catch(error => {
    console.error(`预检命令失败：${error.message}`);
    process.exitCode = 1;
  });
}
