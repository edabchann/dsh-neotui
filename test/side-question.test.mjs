import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callDeepSeek, runSideQuestion } from "../src/side-question.mjs";

const selection = { provider: "fake", model: "main" };
const finish = { type: "finish", reason: { kind: "stop" } };
const text = value => ({ type: "text-delta", text: value });

test("/btw defaults to the current Host model and streams only visible text", async () => {
  const deltas = [];
  let input;
  const llm = { async *stream(opts) {
    input = opts;
    yield { type: "reasoning-delta", text: "private" };
    yield text("甲");
    assert.deepEqual(deltas, ["甲"]);
    yield text("乙\x07");
    yield finish;
  } };
  const result = await runSideQuestion("问题", "头" + "文".repeat(6000), {
    llm, selection, onDelta: delta => deltas.push(delta),
  });
  assert.deepEqual(result, { answer: "甲乙", err: null });
  assert.deepEqual(deltas, ["甲", "乙"]);
  assert.equal(input.provider, selection.provider);
  assert.equal(input.model, selection.model);
  assert.equal(input.messages.length, 2);
  assert.ok(input.messages[0].content[0].text.endsWith("文".repeat(6000)));
  assert.ok(!input.messages[0].content[0].text.includes("头"));
  assert.deepEqual(input.messages[1], { role: "user", content: [{ type: "text", text: "问题" }] });
  assert.match(input.system, /NO tools/);
  assert.equal(input.tools, undefined);
  assert.equal(input.sessionId, undefined);
});

test("/btw Host route overrides need opt-in to share context across providers", async () => {
  const inputs = [];
  const llm = { async *stream(opts) { inputs.push(opts); yield text("ok"); yield finish; } };
  const config = { provider: "other", model: "light" };
  await runSideQuestion("Q", "excerpt", { llm, selection, config });
  await runSideQuestion("Q", "excerpt", { llm, selection, config: { ...config, includeContext: true } });
  await runSideQuestion("Q", "excerpt", { llm, selection, config: { includeContext: false } });
  assert.equal(inputs[0].provider, "other");
  assert.equal(inputs[0].model, "light");
  assert.deepEqual(inputs.map(input => input.messages.length), [1, 2, 1]);
});

test("/btw never silently switches transport or displays raw Host errors", async () => {
  const config = { baseURL: "https://example.invalid", apiKeyEnv: "BTW_FAKE_KEY" };
  const llm = { async *stream() { throw new Error("sensitive"); } };
  const unavailable = await runSideQuestion("Q", "", { selection, config });
  assert.match(unavailable.err, /Host.*未发送/);
  const noModel = await runSideQuestion("Q", "", { llm });
  assert.match(noModel.err, /模型.*未发送/);
  const result = await runSideQuestion("Q", "", { llm, selection, config });
  assert.ok(result.err && !result.err.includes("sensitive"));
  const failed = await runSideQuestion("Q", "", { selection, llm: { async *stream() {
    yield text("partial");
    yield { type: "finish", reason: { kind: "error", failure: { message: "sensitive" } } };
  } } });
  assert.equal(failed.answer, null);
  assert.ok(failed.err && !failed.err.includes("sensitive"));
});

test("/btw cancellation and timeout settle promptly even for an uncooperative Host", async () => {
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  const signals = [], deltas = [];
  const llm = { async *stream(opts) {
    signals.push(opts.signal);
    await waiting;
    yield text("late");
    yield finish;
  } };
  const opts = { llm, selection, onDelta: value => deltas.push(value) };
  const controller = new AbortController();
  const run = runSideQuestion("Q", "", { ...opts, signal: controller.signal });
  controller.abort();
  assert.equal((await run).cancelled, true);
  assert.equal((await runSideQuestion("Q", "", { ...opts, signal: controller.signal })).cancelled, true);
  assert.match((await runSideQuestion("Q", "", { ...opts, timeoutMs: 10 })).err, /超时/);
  assert.deepEqual(signals.map(s => s.aborted), [true, true]);
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(deltas, []);
});

test("/btw rejects invalid destinations before credential lookup; direct does not reuse the Host token", async () => {
  for (const baseURL of [undefined, "http://example.invalid", "https://fake:key@example.invalid", "https://example.invalid?token=fake"]) {
    const result = await runSideQuestion("Q", "", { selection, config: { mode: "direct", baseURL } });
    assert.match(result.err, /baseURL/);
    assert.doesNotMatch(result.err, /key|token=fake/);
  }
  const config = { mode: "direct", baseURL: "https://example.invalid", apiKeyEnv: "DSH_TUI_TOKEN" };
  assert.match((await runSideQuestion("Q", "", { selection, config })).err, /apiKeyEnv/);
});

const event = delta => `data: ${JSON.stringify({ choices: [{ delta }] })}\r\n\r\n`;
test("Chat Completions handles UTF-8 and line boundaries, rejects redirects and broken streams", async () => {
  const encoded = Buffer.from(": heartbeat\n\n" + event({ reasoning_content: "hidden" }) + event({ content: "👋" }) + "data: [DONE]\n\n");
  const deltas = [];
  let request;
  const answer = await callDeepSeek("fake", [], {
    onDelta: value => deltas.push(value),
    fetchImpl: async (_, opts) => {
      request = opts;
      return { ok: true, body: (async function* () { for (const byte of encoded) yield Uint8Array.of(byte); })() };
    },
  });
  assert.equal(request.redirect, "error");
  assert.deepEqual(deltas, ["👋"]);
  assert.equal(answer, "👋");
  await assert.rejects(callDeepSeek("fake", [], {
    onDelta() {}, fetchImpl: async () => new Response(event({ content: "partial" })),
  }), /响应中断/);
  await assert.rejects(callDeepSeek("fake", [], { fetchImpl: async () => { throw new Error("fake"); } }), e => !e.message.includes("fake"));
});

// Exercise the real IPC worker with synthetic credentials and a loopback-only
// endpoint. No Host, profile file or external model service is involved.
async function loopback(t, handle) {
  const server = createServer(handle).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  return `http://127.0.0.1:${server.address().port}/v1/`;
}

test("/btw direct worker reads only an explicitly selected fake file and streams before EOF", async t => {
  const dir = await mkdtemp(join(tmpdir(), "tui-side-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const credentialsFile = join(dir, "keys");
  await writeFile(credentialsFile, "FAKE_KEY: 'fake-file-value'\n");
  let next, request;
  const baseURL = await loopback(t, async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    request = { path: req.url, body: JSON.parse(body), auth: req.headers.authorization };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    next = () => res.end(event({ content: "B" }) + "data: [DONE]\n\n");
    res.write(event({ content: "A" }));
  });
  const config = { mode: "direct", apiKeyEnv: "FAKE_KEY", credentialsFile, baseURL, model: "custom" };
  const result = await runSideQuestion("Q", "private", {
    config, selection, timeoutMs: 5000, onDelta: delta => { if (delta === "A") next(); },
  });
  assert.deepEqual(result, { answer: "AB", err: null });
  assert.equal(request.path, "/v1/chat/completions");
  assert.equal(request.auth, "Bearer fake-file-value");
  assert.equal(request.body.model, "custom");
  assert.equal(request.body.stream, true);
  assert.equal(request.body.tools, undefined);
  assert.equal(request.body.messages.length, 2);
  assert.doesNotMatch(JSON.stringify(request.body), /private|fake-file-value/);
});

test("/btw direct cancellation closes a stalled worker connection and discards provider errors", async t => {
  process.env.BTW_SYNTHETIC_TEST_ONLY = "fake-env-value";
  t.after(() => { delete process.env.BTW_SYNTHETIC_TEST_ONLY; });
  let closed, sent, requests = 0;
  const baseURL = await loopback(t, async (req, res) => {
    requests++;
    let body = "";
    for await (const chunk of req) body += chunk;
    sent = JSON.parse(body);
    if (requests > 1) { res.writeHead(403); res.end("fake-env-value"); return; }
    closed = once(res, "close", { signal: AbortSignal.timeout(5000) });
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(event({ content: "first" }));
  });
  const config = { mode: "direct", apiKeyEnv: "BTW_SYNTHETIC_TEST_ONLY", baseURL, includeContext: true };
  const controller = new AbortController();
  const opts = { config, selection, timeoutMs: 5000 };
  const result = await runSideQuestion("Q", "ctx", { ...opts, signal: controller.signal, onDelta: () => controller.abort() });
  assert.equal(result.cancelled, true);
  assert.equal(sent.model, selection.model);
  assert.match(sent.messages[1].content, /ctx/);
  await closed;
  const failed = await runSideQuestion("Q", "ctx", opts);
  assert.equal(failed.err, "API 响应 403");
});
