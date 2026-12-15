// DSH 0.3 watches invalidate one target. A directory covers direct children
// only, and list() gives sizes, not versions. Bound both subscriptions and
// lookups; never crawl an entire tree or re-read file contents on changes.
const MAX_WATCHES = 12;
const MAX_DEPTH = 4;
const EXCLUDED = new Set(['.git', '.hg', '.svn', 'node_modules', '.venv', '__pycache__', 'target', 'dist', 'build']);

export function watchDirectories({ root, subscribe, list, stat, invalidate, onFrame, onError, onUnavailable }) {
  const watches = new Map(), pending = new Set();
  const controller = new AbortController();
  const { signal } = controller;
  let running = false;

  function emit(path, status) {
    if (signal.aborted) return;
    invalidate(path);
    const change = status ? { absolutePath: path, status } : { absolutePath: path, absent: true };
    onFrame?.({ kind: 'change', change });
  }

  function remove(dir) {
    for (const [path, watch] of watches) {
      if (path !== dir && !path.startsWith(`${dir}/`)) continue;
      watches.delete(path);
      pending.delete(watch);
      watch.sub?.close();
      for (const file of watch.files?.keys() ?? []) emit(file);
    }
  }

  async function refresh(watch) {
    const { path, files: previous, depth } = watch;
    const result = await list(path, signal);
    if (signal.aborted) return;
    if (!result.ok) { onError?.(result.error); return; }
    const { rows, truncated } = result;
    const dirs = new Set(), files = new Map();
    for (const row of rows) {
      if (!row.dir) files.set(row.path, row);
      else if (!EXCLUDED.has(row.name)) dirs.add(row.path);
    }
    // Stable sample, up to four concurrent requests across the whole tree.
    const sample = [...files.values()].slice(0, depth === 0 ? 16 : 6);
    for (let start = 0; start < sample.length; start += 4) {
      await Promise.all(sample.slice(start, start + 4).map(async row => {
        const metadata = await stat(row.path, signal);
        if (metadata?.ok && typeof metadata.value?.version === 'string') row.version = metadata.value.version;
        else row.version = previous?.get(row.path)?.version;
      }));
      if (signal.aborted) return;
    }
    if (previous || watch.created) {
      for (const [file, row] of files) {
        const old = previous?.get(file);
        if (!old) {
          if (!watch.truncated) emit(file, 'created');
        } else if (row.size !== old.size || (row.version != null && old.version != null && row.version !== old.version)) {
          emit(file, 'modified');
        }
      }
      if (!truncated) {
        for (const file of previous?.keys() ?? []) if (!files.has(file)) emit(file);
        for (const dir of watch.dirs) if (!dirs.has(dir)) remove(dir);
      }
    }
    if (depth < MAX_DEPTH) for (const dir of dirs) {
      add(dir, depth + 1, watch.created || (!!previous && !watch.truncated && !watch.dirs.has(dir)));
    }
    watch.created = false;
    watch.truncated = truncated;
    watch.files = files;
    watch.dirs = dirs;
  }

  async function schedule(watch) {
    if (signal.aborted || watches.get(watch.path) !== watch) return;
    pending.add(watch);
    if (running) return;
    running = true;
    try {
      for (const next of pending) {
        pending.delete(next);
        try { await refresh(next); }
        catch (error) { if (!signal.aborted) onError?.(error); }
      }
    } finally { running = false; }
  }

  function add(path, depth, created) {
    if (signal.aborted || watches.has(path) || watches.size >= MAX_WATCHES) return;
    const watch = { path, depth, created, dirs: new Set() };
    watches.set(path, watch);
    watch.sub = subscribe(path, {
      onItem: () => { void schedule(watch); },
      onError: error => { if (!signal.aborted && watches.has(path)) onError?.(error); },
      onUnavailable: reason => { if (!signal.aborted && !depth) onUnavailable?.(reason); },
      onEnd: () => { if (!signal.aborted && watches.has(path)) onError?.({ message: 'changes stream ended' }); },
    });
  }

  add(root, 0, false);
  return {
    get streamId() { return watches.get(root)?.sub?.streamId ?? null; },
    close() {
      controller.abort();
      pending.clear();
      for (const watch of watches.values()) watch.sub?.close();
      watches.clear();
    },
  };
}
