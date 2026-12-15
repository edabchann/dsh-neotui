// The Host's tokenUsage projection and individual assistant settlements have
// disjoint input buckets. In the latter, omitted cache buckets are *unknown*:
// pi-ai strips zeros and some upstreams don't report caching at all.
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const ratio = (read, input) => read != null && input > 0 ? read / input : null;

/** Shared by the footer (projection) and the diagnostic panel (durable usage). */
export function cacheStats(usage) {
  const read = count(usage?.cacheReadTokens);
  const write = count(usage?.cacheWriteTokens);
  const uncached = count(usage?.uncachedInputTokens ?? usage?.inputTokens);
  const output = count(usage?.outputTokens);
  let total = count(usage?.totalTokens);
  const known = (uncached ?? 0) + (read ?? 0) + (write ?? 0);
  const complete = uncached !== null && read !== null && write !== null;
  let input = complete ? count(known) : null;
  // An exact total can establish the denominator without synthesizing either
  // cache bucket. Reject contradictory totals instead of showing >100% hits.
  if (total !== null && output !== null) {
    const prompt = total - output;
    if (prompt < known || (complete && prompt !== known)) total = input = null;
    else input = prompt;
  } else if (input !== null && output !== null) total = count(input + output);
  return { read, write, uncached, input, output, total, hit: ratio(read, input) };
}

// Legacy *projection* inputTokens is an inclusive prompt count, unlike
// inputTokens on assistant usage. Keep the old projection off that code path.
export function projectedCacheStats(usage) {
  if (usage?.uncachedInputTokens != null || usage?.inputTokens == null) return cacheStats(usage);
  const input = count(usage.inputTokens), output = count(usage.outputTokens);
  const read = count(usage.cacheReadTokens), write = count(usage.cacheWriteTokens);
  const uncached = input !== null && read !== null && write !== null ? count(input - read - write) : null;
  return { input, output, read, write, uncached, hit: read <= input ? ratio(read, input) : null,
    total: input === null || output === null ? null : count(input + output) };
}

function lastUsage(stream) {
  if (!Array.isArray(stream)) return undefined;
  for (let i = stream.length - 1; i >= 0; i--) {
    const record = stream[i];
    if (record?.type === 'chunk' && record.chunk?.type === 'usage') return record.chunk.usage;
  }
}

// Never hold a message body, tool args, raw stream, prompt, headers, or error
// text in the panel. Render only bounded, terminal-safe route identifiers.
const name = s => typeof s === 'string' && s.length ? s.slice(0, 160).replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '�') : null;
export function cacheFact(event) {
  const { seq, type, data } = event;
  if (type === 'compaction/end') return { seq, type, failed: data?.error != null };
  const turn = count(data?.turn), step = count(data?.step);
  if (type === 'llm/retry-started') return { seq, type, turn, step };
  if (type !== 'assistant/message' && type !== 'assistant/attempt') return null;
  const source = data?.message?.source;
  const usage = data?.usage ?? lastUsage(data?.stream);
  return { seq, type, turn, step, provider: name(source?.provider), model: name(source?.model),
    reported: usage != null, stats: cacheStats(usage) };
}

function aggregate(rows) {
  // Show a period hit rate only for complete coverage; also compute a clearly
  // delimited sample rate for partially disclosed histories, weighted by input.
  const result = { count: rows.length, measured: 0 };
  for (const key of ['input', 'read', 'write', 'uncached', 'output', 'total']) {
    let sum = 0;
    for (const { stats } of rows) {
      if (stats[key] === null) { sum = null; break; }
      sum += stats[key];
    }
    result[key] = rows.length ? count(sum) : null;
  }
  let read = 0, input = 0;
  for (const { stats } of rows) {
    if (stats.hit === null) continue;
    result.measured++;
    read += stats.read;
    input += stats.input;
  }
  result.hit = ratio(result.read, result.input);
  result.sampleHit = ratio(count(read), count(input));
  return result;
}

/** Merge same-attempt settlements, honoring the Host's retry boundary. */
export function summarizeCache(facts) {
  const rows = [], compactions = [], drops = [];
  let last = null;
  for (const fact of facts) {
    if (fact.type === 'compaction/end') { compactions.push({ ...fact }); continue; }
    const same = last && fact.turn !== null && fact.step !== null && last.turn === fact.turn && last.step === fact.step;
    if (fact.type === 'llm/retry-started') { if (same) last = null; continue; }
    if (same) {
      last = { ...fact, provider: fact.provider ?? last.provider, model: fact.model ?? last.model,
        reported: fact.reported || last.reported, stats: fact.reported ? fact.stats : last.stats };
      rows[rows.length - 1] = last;
    } else {
      last = { ...fact };
      rows.push(last);
    }
  }

  const groups = new Map();
  let ci = 0, prior;
  for (const row of rows) {
    const key = JSON.stringify([row.provider, row.model]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
    while (ci < compactions.length && compactions[ci].seq < row.seq) {
      const marker = compactions[ci++];
      marker.before = prior?.stats.hit ?? null;
      marker.after = row.stats.hit;
      if (!marker.failed) row.afterCompaction = true;
    }
    // A 25 percentage point drop between adjacent, measured requests is a
    // comparison, not a diagnosis. Never bridge an unknown or a route switch.
    if (prior && row.model && row.provider && row.model === prior.model && row.provider === prior.provider
        && prior.stats.hit !== null && row.stats.hit !== null && prior.stats.hit - row.stats.hit >= 0.25 - Number.EPSILON) {
      drops.push({ seq: row.seq, before: prior.stats.hit, after: row.stats.hit, afterCompaction: !!row.afterCompaction });
    }
    prior = row;
  }
  while (ci < compactions.length) compactions[ci++].before = prior?.stats.hit ?? null;
  const routes = [...groups.values()].map(group => ({ provider: group[0].provider, model: group[0].model, ...aggregate(group) }))
    .sort((a, b) => b.count - a.count);
  return { rows, compactions, drops, routes, current: aggregate(rows.slice(-1)), recent10: aggregate(rows.slice(-10)),
    recent50: aggregate(rows.slice(-50)), all: aggregate(rows) };
}

const compatFields = {
  promptCacheKeyMode: ['auto', 'enabled', 'disabled'],
  supportsLongCacheRetention: [true, false],
  cacheControlFormat: ['anthropic'],
  supportsCacheControlOnTools: [true, false],
};

/** Explicit settings only. Catalog defaults and wire payloads are not visible. */
export function cacheExpectation(namespaces, provider, model) {
  if (!provider || !Array.isArray(namespaces)) return null;
  let profile = namespaces.find(ns => ns.ns === 'llm-pi-ai')?.value?.providers?.[provider];
  // pi-ai's standalone provider row has a flat schema and overrides the dict.
  const row = namespaces.find(ns => ns.value?.provider === provider && ('models' in ns.value || 'api' in ns.value));
  if (row) profile = row.value;
  if (!profile || typeof profile !== 'object') return null;
  const item = Array.isArray(profile.models) ? profile.models.find(m => m.id === model) : profile.modelOverrides?.[model];
  const api = ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'].includes(profile.api) ? profile.api : null;
  const fields = {};
  const overrides = [];
  if (['none', 'short', 'long'].includes(profile.cacheRetention)) fields.cacheRetention = profile.cacheRetention;
  for (const [key, allowed] of Object.entries(compatFields)) {
    if (api && (api === 'google-generative-ai'
        || (key === 'promptCacheKeyMode' && api === 'anthropic-messages')
        || (key === 'cacheControlFormat' && api !== 'openai-completions')
        || (key === 'supportsCacheControlOnTools' && api !== 'anthropic-messages'))) continue;
    const override = item?.compat?.[key];
    if (allowed.includes(override)) overrides.push(key);
    const value = override ?? profile.compat?.[key];
    if (allowed.includes(value)) fields[key] = value;
  }
  return { provider: name(provider), model: name(model), api, fields, overrides };
}
