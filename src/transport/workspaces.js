// A workspace/follow generation begins with a complete baseline. Ordered
// increments are meaningful only within that generation; replace is a new
// filtered projection, not a merge (some rows may no longer be visible).
function apply(snapshot, frame) {
  if (frame?.type === "baseline" || frame?.type === "replace") {
    const value = frame.value;
    if (!Array.isArray(value?.items) || !value.items.every(row => typeof row?.workspaceId === "string")) return null;
    if (!Array.isArray(value.archivedSessionIds ?? [])) return null;
    return { ...value, archivedSessionIds: value.archivedSessionIds ?? [] };
  }
  if (!snapshot) return null;
  const { items } = snapshot;
  switch (frame?.type) {
    case "upsert": {
      const row = frame.workspace;
      if (typeof row?.workspaceId !== "string") return null;
      const index = items.findIndex(item => item.workspaceId === row.workspaceId);
      return { ...snapshot, items: index < 0 ? [...items, row] : items.with(index, row) };
    }
    case "remove":
      return { ...snapshot, items: items.filter(item => item.workspaceId !== frame.workspaceId) };
    // DSH 0.4 includes environment metadata in the baseline and emits these
    // frames before/alongside the Workspace upsert that changes its main path.
    // The TUI currently displays only WorkspaceView.path, but must retain the
    // projection and keep consuming later frames rather than treating these as
    // a broken feed.
    case "environment": {
      const environment = frame.environment;
      if (typeof environment?.environmentId !== "string" || !Array.isArray(environment.resources)) return snapshot;
      const previous = snapshot.environments ?? [];
      const index = previous.findIndex(row => row.environmentId === environment.environmentId);
      const environments = index < 0 ? [...previous, environment] : previous.with(index, environment);
      return { ...snapshot, environments };
    }
    case "environmentRemoved":
      if (typeof frame.environmentId !== "string") return snapshot;
      return { ...snapshot, environments: (snapshot.environments ?? []).filter(row => row.environmentId !== frame.environmentId) };
    case "order": {
      if (!Array.isArray(frame.workspaceIds)) return null;
      const rows = new Map(items.map(row => [row.workspaceId, row]));
      const ordered = frame.workspaceIds.map(id => rows.get(id));
      return ordered.includes(undefined) ? null : { ...snapshot, items: ordered };
    }
    case "archived":
      return Array.isArray(frame.archivedSessionIds) ? { ...snapshot, archivedSessionIds: frame.archivedSessionIds } : null;
    case "pinned":
      return Array.isArray(frame.pinnedSessionIds) ? { ...snapshot, pinnedSessionIds: frame.pinnedSessionIds } : null;
    default:
      // Forward-compatible stream: ignore an unknown increment without
      // discarding the last complete projection.
      return snapshot;
  }
}

/** One shared logical stream, independent of the active Session. Polling
 *  callers can join the pending baseline instead of opening duplicate streams. */
export class WorkspaceFeed {
  #listeners = new Set();
  #snapshot;
  #pending;
  #timer;
  #sub;

  get current() { return this.#pending?.promise ?? this.#snapshot; }

  subscribe(api, onSnapshot, onEmpty) {
    const listener = value => {
      try { onSnapshot(value); } catch { /* keep other consumers live */ }
    };
    this.#listeners.add(listener);
    if (!this.#sub) {
      const unavailable = () => this.#publish(null);
      const waitForBaseline = () => {
        this.#pending ??= Promise.withResolvers();
        clearTimeout(this.#timer);
        this.#timer = setTimeout(unavailable, 8000);
        this.#timer.unref?.();
      };
      waitForBaseline();
      this.#sub = api.subscribeRemote("workspace/follow", {}, {
        onOpen: waitForBaseline,
        onItem: frame => this.#publish(apply(this.#snapshot, frame)),
        onError: unavailable, onEnd: unavailable, onUnavailable: unavailable, onDisconnect: unavailable,
      });
      if (api.authFailed || api.connectionState.mux.timer) unavailable();
    } else if (this.#snapshot !== undefined) listener(this.#snapshot);
    return () => {
      if (!this.#listeners.delete(listener) || this.#listeners.size) return;
      this.#sub.close();
      this.#publish(null);
      onEmpty();
    };
  }

  #publish(value) {
    clearTimeout(this.#timer);
    this.#pending?.resolve(value);
    this.#pending = null;
    if (this.#snapshot === value) return;
    this.#snapshot = value;
    for (const listener of [...this.#listeners]) if (this.#listeners.has(listener)) listener(value);
  }
}
