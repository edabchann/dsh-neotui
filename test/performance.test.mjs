import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Test work counts and metric integrity, not machine-dependent wall times.
test("offline benchmark exercises replay, incremental updates, ANSI frames and idle loop", () => {
  const script = fileURLToPath(new URL("../scripts/benchmark.mjs", import.meta.url));
  const result = JSON.parse(execFileSync(process.execPath, [script, "--quick", "--json"], { encoding: "utf8", timeout: 30000 }));
  assert.equal(result.environment.quick, true);
  assert.equal(result.history.events, 8000);
  assert.ok(result.history.nodes > 400);
  assert.ok(result.history.incrementalEventsPerSec > 0 && result.history.fullMs > 0);
  assert.ok(result.cold.bytes > 0 && result.cold.processToFrameMs.p50Ms >= result.cold.firstFrameMs.p50Ms);
  assert.ok(result.initial.lines > result.environment.height && result.initial.paintMs > 0);
  assert.ok(result.scroll.scrolledRows > 0);
  assert.ok(result.input.reflow.samples >= 1, "at least one input edit wrapped");
  for (const phase of [result.scroll, result.input, result.streaming]) {
    const { samples, p50Ms, p95Ms, maxMs } = phase.throughPaint;
    assert.ok(samples >= 3 && p50Ms > 0 && p50Ms <= p95Ms && p95Ms <= maxMs);
  }
  assert.equal(result.streaming.merge.samples, result.streaming.rebuild.samples);
  for (const idle of [result.idle, result.idleFirstPage]) {
    assert.ok(idle.elapsedMs > 0 && idle.cpuPercentOneCore >= 0);
    assert.ok(idle.before.heapMiB > 0 && idle.after.rssMiB > 0 && idle.afterGC.heapMiB > 0);
  }
});
