import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import { Api, PROTOCOL_015, PROTOCOL_030 } from "../src/api.js";

function client(t, protocol = PROTOCOL_030) {
  const sockets = [];
  class Socket {
    constructor() {
      this.sent = [];
      sockets.push(this);
      queueMicrotask(() => this.onopen?.());
    }
    send(text) { this.sent.push(JSON.parse(text)); }
    close() { this.onclose?.({ code: 1006 }); }
    get opens() { return this.sent.filter(message => message.endpoint === "workspace/follow"); }
    push(value, type = "item", streamId = this.opens.at(-1).streamId) {
      this.onmessage({ data: JSON.stringify({ streamId, type, value }) });
    }
  }
  const api = new Api({ protocol, token: "fixture", webSocket: Socket,
    fetchImpl: async () => new Response(null, { status: 302,
      headers: { location: "/api/remote.mux", "set-cookie": "operator=fixture; HttpOnly" },
    }),
  });
  t.after(() => api.close());
  return { api, sockets };
}

const row = id => ({ workspaceId: id, title: id, sessionIds: [id] });
const baseline = (...ids) => ({ type: "baseline", value: { items: ids.map(row), archivedSessionIds: [] } });

test("0.3 工作区首帧和增量共享一条流；轮询和额外监听者不会重复开流", async t => {
  const { api, sockets } = client(t);
  const snapshots = [], more = [];
  const dispose = api.followWorkspaces(value => snapshots.push(value));
  const polling = api.call("workspace.list");
  await tick();
  const [socket] = sockets;
  assert.equal(socket.opens.length, 1);
  assert.deepEqual(socket.opens[0].payload, { args: {} });
  socket.push(baseline("one"));
  assert.deepEqual(await polling, snapshots[0]);
  const stop = api.followWorkspaces(value => more.push(value));
  assert.deepEqual(more, snapshots);
  socket.push({ type: "upsert", workspace: row("two") });
  socket.push({ type: "upsert", workspace: { ...row("one"), title: "新名称" } });
  socket.push({ type: "order", workspaceIds: ["two", "one"] });
  socket.push({ type: "archived", archivedSessionIds: ["old"] });
  socket.push({ type: "pinned", pinnedSessionIds: ["new"] });
  const expected = {
    items: [row("two"), { ...row("one"), title: "新名称" }],
    archivedSessionIds: ["old"], pinnedSessionIds: ["new"],
  };
  assert.deepEqual(snapshots.at(-1), expected);
  assert.deepEqual(await api.call("workspace.list"), expected);
  assert.deepEqual(snapshots[0], baseline("one").value, "历史快照不受后续增量影响");
  dispose();
  socket.push({ type: "remove", workspaceId: "one" });
  assert.deepEqual(more.at(-1).items, [row("two")]);
  assert.deepEqual(snapshots.at(-1), expected);
  socket.push({ ...baseline("other"), type: "replace" });
  assert.deepEqual(more.at(-1), baseline("other").value);
  stop();
  stop();
  assert.equal(socket.opens.length, 1);
  assert.deepEqual(socket.sent.filter(x => x.type === "cancel"), [{ type: "cancel", streamId: socket.opens[0].streamId }]);
  socket.push(baseline("late"));
  assert.deepEqual(more.at(-1), baseline("other").value);
});

test("0.4 environment 帧与未知增量不清空快照，后续 workspace 更新仍继续", async t => {
  const { api, sockets } = client(t);
  const snapshots = [];
  const stop = api.followWorkspaces(value => snapshots.push(value));
  await tick();
  const [socket] = sockets;
  const environment = { environmentId: "env1", resources: [{ kind: "dir", path: "/main" }] };
  socket.push({ type: "baseline", value: {
    items: [row("one")], archivedSessionIds: [], environments: [environment],
  } });
  socket.push({ type: "environment", environment: {
    environmentId: "env1", resources: [{ kind: "dir", path: "/main" }, { kind: "dir", path: "/shared" }],
  } });
  const changed = snapshots.at(-1);
  assert.equal(changed.items[0].workspaceId, "one");
  assert.deepEqual(changed.environments[0].resources.map(item => item.path), ["/main", "/shared"]);
  socket.push({ type: "some-future-increment", arbitrary: true });
  assert.equal(snapshots.at(-1), changed, "unknown frame is ignored without publishing feed failure");
  socket.push({ type: "upsert", workspace: { ...row("one"), path: "/new-main", defaultEnvironmentId: "env1" } });
  assert.equal(snapshots.at(-1).items[0].path, "/new-main");
  socket.push({ type: "environmentRemoved", environmentId: "env1" });
  assert.deepEqual(snapshots.at(-1).environments, []);
  socket.push({ type: "archived", archivedSessionIds: ["archived"] });
  assert.deepEqual(snapshots.at(-1).archivedSessionIds, ["archived"]);
  stop();
});

test("断开通知 null，重连后只接受新基线；取消后不再订阅", async t => {
  const { api, sockets } = client(t);
  const seen = [];
  const stop = api.followWorkspaces(value => seen.push(value));
  await tick();
  sockets[0].push(baseline("old"));
  sockets[0].close();
  assert.deepEqual(seen, [baseline("old").value, null]);
  api.reconnect();
  await tick();
  assert.equal(sockets[1].opens.length, 1);
  sockets[0].push(baseline("late"));
  sockets[1].push({ type: "upsert", workspace: row("stale") });
  sockets[1].push(baseline("new"));
  assert.deepEqual(seen, [baseline("old").value, null, baseline("new").value]);
  stop();
  api.reconnect();
  await tick();
  assert.equal(sockets[2].opens.length, 0);
});

test("工作区流结束或出错时恢复旧的一次性 workspace.list，不重新使用失效快照", async t => {
  for (const type of ["error", "end"]) {
    const { api, sockets } = client(t);
    const seen = [];
    const stop = api.followWorkspaces(value => seen.push(value));
    await tick();
    const [socket] = sockets;
    socket.push(baseline("before"));
    socket.push(null, type);
    socket.push(baseline("stale"));
    assert.deepEqual(seen, [baseline("before").value, null]);
    const polling = api.call("workspace.list");
    await tick();
    assert.equal(socket.opens.length, 2);
    socket.push(baseline("polled"));
    assert.deepEqual(await polling, baseline("polled").value);
    assert.equal(socket.sent.at(-1).type, "cancel");
    stop();
  }
});

test("不支持的协议回调 null；在握手前取消不会打开工作区流", async t => {
  const legacy = client(t, PROTOCOL_015);
  const seen = [];
  const stop = legacy.api.followWorkspaces(value => seen.push(value));
  stop();
  assert.deepEqual(seen, [null]);
  assert.equal(legacy.sockets.length, 0);
  const { api, sockets } = client(t);
  const dispose = api.followWorkspaces(value => seen.push(value));
  dispose();
  await tick();
  assert.equal(sockets[0].opens.length, 0);
  assert.deepEqual(seen, [null]);
});
