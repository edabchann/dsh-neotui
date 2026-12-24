import assert from "node:assert/strict";
import { mkdtemp, symlink, writeFile, truncate, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  DEEPSEEK_CHAT_IMPORT_MAX_BYTES,
  DeepseekChatImportError,
  importDeepseekChatArchive,
} from "../src/deepseek-chat-import.js";

const zip = Buffer.from([0x50, 0x4b, 0x05, 0x06, ...Array(18).fill(0)]);
const summary = {
  workspaceId: "ws /one",
  workspacePath: "/workspace/one",
  sessionIds: ["imported-1"],
  conversationCount: 1,
  omittedByLimit: 0,
  skipped: [],
};

function response(lines, { contentType = "application/x-ndjson; charset=utf-8", chunks = undefined } = {}) {
  const bytes = Buffer.from(chunks?.join("") ?? lines.map(line => JSON.stringify(line)).join("\n") + "\n");
  const pieces = chunks?.map(part => Buffer.from(part)) ?? [bytes];
  return {
    headers: { get: name => name.toLowerCase() === "content-type" ? contentType : null },
    body: new ReadableStream({
      start(controller) {
        for (const piece of pieces) controller.enqueue(piece);
        controller.close();
      },
    }),
  };
}

async function collect(body) {
  const chunks = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function withZip(run) {
  const dir = await mkdtemp(join(tmpdir(), "dsh-neotui-deepseek-import-"));
  const file = join(dir, "export.zip");
  await writeFile(file, zip, { mode: 0o600 });
  try { await run(file, dir); }
  finally { await rm(dir, { recursive: true, force: true }); }
}

test("streams an octet-stream ZIP to the exact owner route and validates NDJSON", async () => {
  await withZip(async file => {
    const progress = [];
    let request;
    const api = {
      async request(path, options, consume) {
        request = { path, options, bytes: await collect(options.body) };
        return consume(response([
          { type: "progress", done: 0, total: 1 },
          { type: "progress", done: 1, total: 1 },
          { type: "outcome", outcome: { ok: true, value: summary } },
        ]));
      },
    };
    const result = await importDeepseekChatArchive(api, summary.workspaceId, file, { onProgress: item => progress.push(item) });
    assert.deepEqual(result, summary);
    assert.equal(request.path, "/api/deepseek-chat-import/archive?workspaceId=ws%20%2Fone");
    assert.equal(request.options.method, "POST");
    assert.equal(request.options.headers["content-type"], "application/octet-stream");
    assert.equal(request.options.duplex, "half");
    assert.equal(request.options.timeoutMs, 30 * 60 * 1000);
    assert.deepEqual(request.bytes, zip);
    assert.deepEqual(progress, [
      { phase: "uploading", loaded: zip.length, total: zip.length },
      { phase: "importing", done: 0, total: 1 },
      { phase: "importing", done: 1, total: 1 },
    ]);
  });
});

test("parses NDJSON across chunk boundaries and accepts a final unterminated line", async () => {
  await withZip(async file => {
    const payload = [
      { type: "progress", done: 0, total: 1 },
      { type: "outcome", outcome: { ok: true, value: summary } },
    ].map(line => JSON.stringify(line)).join("\n");
    const api = { request: (_path, _options, consume) => consume(response([], { chunks: [...payload].map(char => char) })) };
    assert.deepEqual(await importDeepseekChatArchive(api, summary.workspaceId, file), summary);
  });
});

test("rejects Host import failures without echoing its response message", async () => {
  await withZip(async file => {
    const api = { request: (_path, _options, consume) => consume(response([
      { type: "progress", done: 0, total: 1 },
      { type: "outcome", outcome: { ok: false, error: { reason: "workspace-not-found", message: "private host detail" } } },
    ])) };
    await assert.rejects(importDeepseekChatArchive(api, summary.workspaceId, file), error => {
      assert.ok(error instanceof DeepseekChatImportError);
      assert.equal(error.code, "workspace-not-found");
      assert.doesNotMatch(error.message, /private host detail/);
      return true;
    });
  });
});

test("accepts an archive-level Host failure before progress is available", async () => {
  await withZip(async file => {
    const api = { request: (_path, _options, consume) => consume(response([
      { type: "outcome", outcome: { ok: false, error: { reason: "unsupported-version", message: "private host detail" } } },
    ])) };
    await assert.rejects(importDeepseekChatArchive(api, summary.workspaceId, file), error => {
      assert.ok(error instanceof DeepseekChatImportError);
      assert.equal(error.code, "unsupported-version");
      assert.doesNotMatch(error.message, /private host detail/);
      return true;
    });
  });
});

test("rejects malformed, oversized, reordered, and wrong-content-type responses", async () => {
  await withZip(async file => {
    const invalid = [
      response([{ type: "outcome", outcome: { ok: true, value: summary } }]),
      response([{ type: "progress", done: 1, total: 1 }, { type: "outcome", outcome: { ok: true, value: summary } }]),
      response([{ type: "progress", done: 0, total: 1 }, { type: "outcome", outcome: { ok: true, value: { ...summary, workspaceId: "other" } } }]),
      response([{ type: "progress", done: 0, total: 1 }, { type: "outcome", outcome: { ok: true, value: summary } }, { type: "progress", done: 1, total: 1 }]),
      response([], { contentType: "application/json" }),
      response([], { chunks: ["not-json\n"] }),
    ];
    for (const reply of invalid) {
      const api = { request: (_path, _options, consume) => consume(reply) };
      await assert.rejects(importDeepseekChatArchive(api, summary.workspaceId, file), error => error.code === "protocol");
    }
  });
});

test("rejects non-ZIP files, symlinks, directories, and over-limit files before request", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-neotui-deepseek-import-"));
  const invalid = join(dir, "not.zip");
  const link = join(dir, "linked.zip");
  const oversized = join(dir, "large.zip");
  await writeFile(invalid, "not a ZIP");
  await writeFile(oversized, zip);
  await truncate(oversized, DEEPSEEK_CHAT_IMPORT_MAX_BYTES + 1);
  await symlink(invalid, link);
  const api = { request: () => assert.fail("invalid local file must never call Host API") };
  try {
    await assert.rejects(importDeepseekChatArchive(api, summary.workspaceId, invalid), error => error.code === "invalid-zip");
    await assert.rejects(importDeepseekChatArchive(api, summary.workspaceId, link), error => error.code === "invalid-file");
    await assert.rejects(importDeepseekChatArchive(api, summary.workspaceId, dir), error => error.code === "invalid-file");
    await assert.rejects(importDeepseekChatArchive(api, summary.workspaceId, oversized), error => error.code === "too-large");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("preserves cancellation before any Host request", async () => {
  await withZip(async file => {
    const controller = new AbortController();
    controller.abort(new Error("cancelled by test"));
    const api = { request: () => assert.fail("aborted import must never call Host API") };
    await assert.rejects(importDeepseekChatArchive(api, summary.workspaceId, file, { signal: controller.signal }), /cancelled by test/);
  });
});
