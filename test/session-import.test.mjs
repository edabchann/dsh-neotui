import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createSessionMigrationPlan,
  formatMigrationReport,
  inspectSessionExport,
  preflightSessionExport,
  runSessionImportPreflight,
  writeMigrationReport,
} from "../src/session-import.js";

const event = (seq, type = "user/message", data = { content: `message-${seq}` }) => ({ seq, type, data });

 test("JSON export preflight is read-only, validates events, and reports source ID conflicts", () => {
  const source = JSON.stringify({ sessionId: "source-session", events: [event(2), event(1)] });
  const report = inspectSessionExport(source, { format: "json", source: "export.json", existingSessionIds: ["source-session"] });
  assert.equal(report.ok, true);
  assert.equal(report.sessionId, "source-session");
  assert.equal(report.eventCount, 2);
  assert.equal(report.sequence.ordered, false);
  assert.equal(report.sequence.contiguous, true);
  assert.deepEqual(report.conflicts.map(item => item.code), ["session-id-exists"]);
  assert.equal(report.events[0].seq, 2, "preflight keeps source order for migration review");
  assert.match(formatMigrationReport(report), /session-id-exists/);
  assert.doesNotMatch(formatMigrationReport(report), /message-1|message-2/);
});

test("JSONL preflight catches malformed lines, duplicate sequence numbers, and gaps", () => {
  const source = [JSON.stringify(event(1)), "not-json", JSON.stringify(event(1)), JSON.stringify(event(3))].join("\n");
  const report = inspectSessionExport(source, { format: "jsonl" });
  assert.equal(report.ok, false);
  assert.deepEqual(report.errors.map(item => item.code), ["invalid-jsonl"]);
  assert.deepEqual(report.conflicts.map(item => item.code), ["duplicate-seq"]);
  assert.deepEqual(report.warnings.map(item => item.code), ["sequence-gap", "missing-session-id"]);
  assert.equal(report.eventCount, 2);
  assert.throws(() => createSessionMigrationPlan(report), /预检未通过/);
});

test("invalid roots, sequence fields, and size/event limits fail closed", () => {
  assert.equal(inspectSessionExport("[]", { format: "json" }).ok, true);
  assert.deepEqual(inspectSessionExport("{}", { format: "json" }).errors.map(item => item.code), ["missing-events"]);
  const report = inspectSessionExport(JSON.stringify({ events: [event(0), event(-1), event(1.5), { type: "x" }] }), { format: "json" });
  assert.equal(report.ok, false);
  assert.deepEqual(report.errors.map(item => item.code), ["invalid-seq", "invalid-seq", "invalid-seq"]);
  assert.throws(() => inspectSessionExport("{}", { format: "yaml" }), /仅支持/);
  const limited = inspectSessionExport(JSON.stringify({ events: [event(1), event(2)] }), { format: "json", maxEvents: 1 });
  assert.equal(limited.ok, false);
  assert.ok(limited.errors.some(item => item.code === "event-limit"));
});

test("migration plan always targets a fresh ID and does not mutate source events", () => {
  const report = inspectSessionExport(JSON.stringify({ sessionId: "old", events: [event(1)] }), { format: "json" });
  const plan = createSessionMigrationPlan(report, { targetSessionId: "new", title: "Imported copy" });
  assert.deepEqual(plan.target, { sessionId: "new", title: "Imported copy" });
  assert.equal(plan.safety.hostMutated, false);
  assert.equal(plan.safety.newSessionId, true);
  assert.deepEqual(plan.events, [event(1)]);
  plan.events[0].data.content = "changed in plan";
  assert.equal(report.events[0].data.content, "message-1", "migration plan copies event envelopes without changing report");
  assert.throws(() => createSessionMigrationPlan(report, { targetSessionId: "old" }), /新会话 ID/);
  assert.throws(() => createSessionMigrationPlan({ ...report, ok: false }), /预检未通过/);
});

test("file preflight and report writing stay local and use exclusive 0600 output", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tui-session-import-"));
  const input = join(dir, "export.jsonl");
  const output = join(dir, "migration-report.json");
  writeFileSync(input, `${JSON.stringify(event(1))}\n`, { mode: 0o600 });
  const report = await preflightSessionExport(input);
  assert.equal(report.source, input);
  assert.equal(report.format, "jsonl");
  assert.equal(report.ok, true);
  assert.equal(await writeMigrationReport(report, output), output);
  assert.equal(statSync(output).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(output, "utf8")).events, undefined);
  await assert.rejects(writeMigrationReport(report, output), /EEXIST/);
  await assert.rejects(preflightSessionExport(input, { maxBytes: 1 }), /大小上限/);
});

test("local preflight command prints no Host/API activity and returns status", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tui-session-import-cli-"));
  const input = join(dir, "export.json");
  writeFileSync(input, JSON.stringify({ sessionId: "cli", events: [event(1)] }));
  const lines = [];
  const code = await runSessionImportPreflight([input], { log: line => lines.push(line) });
  assert.equal(code, 0);
  assert.match(lines.join("\n"), /预检通过/);
  assert.match(lines.join("\n"), /未写入 Host/);
  const bad = join(dir, "bad.jsonl");
  writeFileSync(bad, "broken\n");
  assert.equal(await runSessionImportPreflight([bad], { log: line => lines.push(line) }), 2);
});
