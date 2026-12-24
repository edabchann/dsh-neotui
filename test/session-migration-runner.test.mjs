import assert from "node:assert/strict";
import test from "node:test";
import { createSessionMigrationPlan, inspectSessionExport } from "../src/session-import.js";
import { executeSessionMigration } from "../src/session-migration-runner.js";

const event = (seq, type, data) => ({ seq, type, data });
const planFor = (events, extra = {}) => {
  const report = inspectSessionExport(JSON.stringify({ sessionId: "source", events }), { format: "json" });
  return createSessionMigrationPlan(report, { targetSessionId: "target", title: "Imported" , ...extra });
};
const methods = {
  "session.create": { wire: "session/create" },
  "session.prompt": { wire: "session/prompt" },
};

test("migration runner defaults to dry-run and never touches an injected API", async () => {
  const calls = [];
  const api = { methods, call: async (...args) => calls.push(args) };
  const plan = planFor([
    event(1, "user/message", { content: [{ type: "text", text: "hello" }] }),
    event(2, "assistant/message", { content: [{ type: "text", text: "do not send" }] }),
    event(3, "tool/call", { name: "read", arguments: "secret" }),
  ]);
  const result = await executeSessionMigration(plan, { api });
  assert.equal(result.dryRun, true);
  assert.equal(result.executed, false);
  assert.equal(result.promptCount, 1);
  assert.deepEqual(result.skippedTypes, ["assistant/message", "tool/call"]);
  assert.deepEqual(calls, []);
});

test("non-dry migration requires explicit confirmation, exact target, title and adapter", async () => {
  const plan = planFor([event(1, "user/message", { content: [{ type: "text", text: "hello" }] })]);
  await assert.rejects(executeSessionMigration(plan, { dryRun: false, confirmed: true, targetSessionId: "target", title: "Imported", api: { call() {}, methods: {} } }), { code: "migration-adapter" });
  await assert.rejects(executeSessionMigration(plan, { dryRun: false, targetSessionId: "target", title: "Imported", api: { call() {}, methods } }), { code: "migration-confirmation" });
  await assert.rejects(executeSessionMigration(plan, { dryRun: false, confirmed: true, targetSessionId: "other", title: "Imported", api: { call() {}, methods } }), { code: "migration-target" });
  await assert.rejects(executeSessionMigration(plan, { dryRun: false, confirmed: true, targetSessionId: "target", title: "", api: { call() {}, methods } }), { code: "migration-target" });
});

test("non-dry migration creates once, prompts only user messages in order, and reports skipped types", async () => {
  const calls = [];
  const api = {
    methods,
    call: async (method, payload) => {
      calls.push([method, payload]);
      return method === "session.create" ? { sessionId: "target" } : { accepted: true };
    },
  };
  const plan = planFor([
    event(1, "user/message", { content: [{ type: "text", text: "one" }] }),
    event(2, "assistant/message", { content: [{ type: "text", text: "assistant must not be replayed" }] }),
    event(3, "user/message", { content: [{ type: "text", text: "two" }] }),
  ]);
  const result = await executeSessionMigration(plan, { dryRun: false, confirmed: true, targetSessionId: "target", title: "Imported", api });
  assert.equal(result.created, true);
  assert.equal(result.prompted, 2);
  assert.deepEqual(calls, [
    ["session.create", { sessionId: "target", title: "Imported" }],
    ["session.prompt", { sessionId: "target", mode: "queue", content: [{ type: "text", text: "one" }] }],
    ["session.prompt", { sessionId: "target", mode: "queue", content: [{ type: "text", text: "two" }] }],
  ]);
  assert.deepEqual(result.skippedTypes, ["assistant/message"]);
});

test("duplicate, gap and conflicts fail closed before any Host write", async () => {
  const calls = [];
  const api = { methods, call: async (...args) => calls.push(args) };
  const duplicate = planFor([event(1, "user/message", { content: [{ type: "text", text: "a" }] }), event(2, "user/message", { content: [{ type: "text", text: "b" }] })]);
  duplicate.events[1].seq = 1;
  await assert.rejects(executeSessionMigration(duplicate, { dryRun: false, confirmed: true, targetSessionId: "target", title: "Imported", api }), { code: "migration-duplicate" });
  const gap = planFor([event(1, "user/message", { content: [{ type: "text", text: "a" }] }), event(2, "user/message", { content: [{ type: "text", text: "b" }] })]);
  gap.events[1].seq = 3;
  await assert.rejects(executeSessionMigration(gap, { dryRun: false, confirmed: true, targetSessionId: "target", title: "Imported", api }), { code: "migration-sequence" });
  const conflict = planFor([event(1, "user/message", { content: [{ type: "text", text: "a" }] })]);
  conflict.source.conflicts = [{ code: "session-id-exists" }];
  await assert.rejects(executeSessionMigration(conflict, { dryRun: false, confirmed: true, targetSessionId: "target", title: "Imported", api }), { code: "migration-conflict" });
  assert.deepEqual(calls, []);
});

test("plans without preflight conflict evidence or user content fail before create", async () => {
  const calls = [];
  const api = { methods, call: async (...args) => calls.push(args) };
  const missingEvidence = planFor([event(1, "user/message", { content: [{ type: "text", text: "a" }] })]);
  delete missingEvidence.source.conflicts;
  await assert.rejects(executeSessionMigration(missingEvidence, { dryRun: false, confirmed: true, targetSessionId: "target", title: "Imported", api }), { code: "migration-conflict" });
  const missingContent = planFor([event(1, "user/message", {})]);
  await assert.rejects(executeSessionMigration(missingContent, { dryRun: false, confirmed: true, targetSessionId: "target", title: "Imported", api }), { code: "migration-event" });
  assert.deepEqual(calls, []);
});

test("a create or prompt failure stops without retrying duplicate writes", async () => {
  const createCalls = [];
  const createFailApi = { methods, call: async method => { createCalls.push(method); throw new Error("offline"); } };
  const plan = planFor([event(1, "user/message", { content: [{ type: "text", text: "one" }] })]);
  await assert.rejects(executeSessionMigration(plan, { dryRun: false, confirmed: true, targetSessionId: "target", title: "Imported", api: createFailApi }), { code: "migration-create" });
  assert.deepEqual(createCalls, ["session.create"]);

  const promptCalls = [];
  const promptFailApi = { methods, call: async method => {
    promptCalls.push(method);
    if (method === "session.prompt") throw new Error("rejected");
    return { sessionId: "target" };
  } };
  const two = planFor([
    event(1, "user/message", { content: [{ type: "text", text: "one" }] }),
    event(2, "user/message", { content: [{ type: "text", text: "two" }] }),
  ]);
  const error = await assert.rejects(executeSessionMigration(two, { dryRun: false, confirmed: true, targetSessionId: "target", title: "Imported", api: promptFailApi }));
  assert.equal(error, undefined, "node assert.rejects does not return the error");
  assert.deepEqual(promptCalls, ["session.create", "session.prompt"]);
});
