import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as tick, setTimeout as wait } from "node:timers/promises";
import { Api, PROTOCOL_030 } from "../src/api.js";

const accepted = value => Response.json({ type: "server-response", result: { ok: true, value } });
const peer = id => new Response(null, {
  status: 302, headers: { location: "/api/remote.mux", "set-cookie": `peer=${id}; Path=/; HttpOnly` },
});

function fixture(t, extra = {}) {
  const states = [], sockets = [], calls = [];
  class Socket {
    constructor(url, options) {
      this.url = url;
      this.options = options;
      this.sent = [];
      sockets.push(this);
    }
    send(body) { this.sent.push(JSON.parse(body)); }
    ready() {
      this.onopen();
      const { streamId } = this.sent.find(x => x.endpoint === "$events");
      this.onmessage({ data: JSON.stringify({ type: "item", streamId, value: { type: "ready", clientId: "client" } }) });
    }
    close() { this.closed = true; this.onclose?.({ code: 1000 }); }
  }
  const api = new Api({
    protocol: PROTOCOL_030, token: "test", webSocket: Socket,
    fetchImpl: async url => { calls.push(url); return peer(calls.length); },
    onStateChange: (state, info) => states.push({ state, ...info }), ...extra,
  });
  t.after(() => api.close());
  return { api, states, sockets, calls };
}

test('embedded reconnect refreshes the launch URL once; an explicit replacement wins', async t => {
  const {api,calls} = fixture(t);
  let n = 0; api.refreshToken = async () => `rotated-${++n}`;
  await Promise.all([api.ensureAuth(),api.ensureAuth()]);
  api.reconnect(); await api.ensureAuth();
  api.reconnect({token:'manual'}); await api.ensureAuth();
  assert.deepEqual(calls.map(s => new URL(s).searchParams.get('token')),['rotated-1','rotated-2','manual']);
});

test("并发认证共享一次交换；网络中断与 503 不会锁死后续协议检测", async t => {
  let exchanges = 0;
  const posts = [], logs = [];
  const { api } = fixture(t, {
    protocol: null, log: message => logs.push(message), token: "hidden-value",
    fetchImpl: async (url, init) => {
      if (init.method === "GET") {
        if (++exchanges === 1) throw new Error(url);
        if (exchanges === 2) return new Response(null, { status: 503 });
        return peer(3);
      }
      posts.push(JSON.parse(init.body).method);
      return accepted({ groups: [] });
    },
  });
  await Promise.all([api.call("session.create"), api.call("session.prompt")].map(p => assert.rejects(p, { code: "transport" })));
  assert.equal(exchanges, 1);
  assert.equal(api.authFailed, false);
  assert.equal(api.protocol, null);
  await assert.rejects(api.detectProtocol(), { status: 503 });
  assert.deepEqual(posts, []);
  assert.equal(await api.detectProtocol(), PROTOCOL_030);
  assert.deepEqual(posts, ["session/list", "models/catalog"]);
  assert.equal(exchanges, 3);
  assert.doesNotMatch(logs.join(""), /hidden-value/);
});

test("冷启动断网不缓存错误版本，探测恢复前不发送业务请求", async t => {
  const posts = [];
  const { api } = fixture(t, { protocol: null, token: "", fetchImpl: async (_url, init) => {
    posts.push(JSON.parse(init.body).method);
    if (posts.length === 1) throw new Error("offline");
    return accepted({ groups: [] });
  } });
  await assert.rejects(api.call("session.prompt"), { code: "transport" });
  assert.equal(api.protocol, null);
  assert.equal(await api.detectProtocol(), PROTOCOL_030);
  assert.deepEqual(posts, ["session/list", "session/list", "models/catalog"]);
});

test("0.3 不回退重发旧版命令参数；手动重连前尚未发出的写入直接取消", async t => {
  const posts = [];
  const { api } = fixture(t, { token: "", fetchImpl: async (_url, init) => {
    posts.push(JSON.parse(init.body).method);
    return Response.json({ type: "server-response", result: { ok: false, error: { code: "gateway/arguments-invalid" } } });
  } });
  await assert.rejects(api.rpcCall("commands/execute", {}), { code: "gateway/arguments-invalid" });
  const prompt = api.call("session.prompt");
  api.reconnect();
  await assert.rejects(prompt, { code: "cancelled" });
  assert.deepEqual(posts, ["commands/execute"]);
});

test("访问令牌被拒后停下，手动提供新令牌只建立一条 mux", async t => {
  const attempts = [];
  const { api, states, sockets } = fixture(t, { fetchImpl: async url => {
    attempts.push(url);
    return attempts.length === 1 ? new Response(null, { status: 401 }) : peer("new");
  } });
  api.connectMux();
  await tick();
  assert.equal(states.at(-1).state, "auth-failed");
  assert.equal(api.connectionState.mux.timer, null);
  assert.equal(sockets.length, 0);
  await assert.rejects(api.call("session.prompt"), { status: 401 });
  assert.equal(attempts.length, 1);
  api.reconnect({ token: "n ew" });
  api.connectMux();
  api.connectHost();
  await tick();
  assert.match(attempts.at(-1), /token=n%20ew/);
  assert.equal(sockets.length, 1);
  sockets[0].ready();
  assert.equal(states.at(-1).state, "connected");
  assert.equal(api.cookie, "peer=new");
});

test("首次握手失败自动退避，重新认证并重开逻辑流；旧代事件不生效", async t => {
  const { api, states, sockets } = fixture(t);
  api.connectionState.mux.retryDelay = 10;
  api.followSession("s");
  api.subscribeRemote("workspaceFiles/changes");
  await tick();
  assert.equal(states.at(-1).state, "connecting");
  sockets[0].onerror();
  assert.equal(states.at(-1).state, "reconnecting");
  assert.equal(states.at(-1).attempt, 1);
  assert.ok(Number.isFinite(states.at(-1).retryAt));
  assert.equal(api.connectionState.mux.retryDelay, 20);
  assert.equal(api.cookie, null);
  await wait(30);
  assert.equal(sockets.length, 2);
  sockets[1].ready();
  assert.equal(sockets[1].options.headers.cookie, "peer=2");
  assert.equal(states.at(-1).state, "connected");
  assert.equal(states.at(-1).attempt, 0);
  assert.equal(states.at(-1).retryAt, null);
  api.reconnect();
  await tick();
  sockets[2].ready();
  sockets[1].onclose({ code: 1006 });
  assert.equal(api.cookie, "peer=3");
  assert.equal(api.followActive, true);
  for (const endpoint of ["session/follow", "session/observeState", "job/list", "workspaceFiles/changes"]) {
    assert.equal(sockets[2].sent.filter(item => item.endpoint === endpoint).length, 1);
  }
});

test("握手一直没有 ready 时主动断开；关闭时撤销定时器", async t => {
  const { api, states, sockets } = fixture(t, { connectTimeoutMs: 15 });
  api.connectMux();
  await tick();
  sockets[0].onopen();
  assert.equal(api.connected, false);
  await wait(30);
  assert.equal(sockets[0].closed, true);
  assert.equal(states.at(-1).state, "reconnecting");
  assert.match(states.at(-1).reason, /超时/);
  assert.ok(api.connectionState.mux.timer);
  api.close();
  assert.equal(api.connectionState.mux.timer, null);
  assert.equal(api.connectionState.mux.handshake, null);
});

test("正在获取的快照随手动重连取消，持续订阅仍会恢复", async t => {
  const { api, sockets } = fixture(t);
  const snapshot = api.call("workspace.list");
  api.followSession("s");
  await tick();
  sockets[0].ready();
  api.reconnect();
  await assert.rejects(snapshot, { code: "cancelled" });
  await tick();
  sockets[1].ready();
  assert.equal(api.followActive, true);
  assert.equal(sockets[1].sent.some(msg => msg.endpoint === "workspace/follow"), false);
});

test("过期 cookie 触发重新认证，旧请求的 401 不会踢掉新连接，也不重放写入", async t => {
  let exchanges = 0, finish;
  const calls = [];
  const { api, sockets } = fixture(t, { fetchImpl: async (_url, init) => {
    if (init.method === "GET") return peer(++exchanges);
    const { method } = JSON.parse(init.body);
    calls.push([method, init.headers.cookie]);
    if (method === "session/create") return new Promise(resolve => { finish = resolve; });
    if (method === "session/prompt") return new Response(null, { status: 401 });
    return accepted({ items: [] });
  } });
  api.connectMux();
  await tick();
  sockets[0].ready();
  const late = api.call("session.create");
  await assert.rejects(api.call("session.prompt"), { status: 401 });
  assert.ok(sockets[0].closed);
  assert.equal(api.cookie, null);
  await api.call("session.list");
  finish(new Response(null, { status: 401 }));
  await assert.rejects(late, { status: 401 });
  assert.equal(api.cookie, "peer=2");
  assert.deepEqual(calls, [["session/create", "peer=1"], ["session/prompt", "peer=1"], ["session/list", "peer=2"]]);
});

test("超时覆盖响应体；信号取消上传和退出取消 HTTP 请求，均不重试", async t => {
  const calls = [];
  const { api } = fixture(t, { token: "", fetchImpl: async (url, init) => {
    calls.push([url, init]);
    return { ok: true, json: () => new Promise(() => {}) };
  } });
  await assert.rejects(api.call("session.prompt", {}, { timeoutMs: 10 }), { code: "timeout" });
  assert.ok(calls[0][1].signal.aborted);
  const abort = new AbortController();
  const body = (async function* () { yield Buffer.from("test"); })();
  const upload = api.request("/api/session/uploadFileBinary?name=name", {
    method: "POST", body, duplex: "half", signal: abort.signal,
  }, res => res.json());
  await tick();
  abort.abort();
  await assert.rejects(upload, { code: "cancelled" });
  assert.equal(calls[1][1].body, body);
  assert.equal(calls[1][1].duplex, "half");
  assert.ok(calls[1][1].signal.aborted);
  const pending = api.callModern("session/list", {});
  await tick();
  api.close();
  await assert.rejects(pending, { code: "cancelled" });
  assert.ok(calls[2][1].signal.aborted);
  assert.equal(calls.length, 3);
});

test("手动重连取消旧认证，延迟响应不会覆盖新令牌", async t => {
  let previous, finish;
  const { api, sockets } = fixture(t, { fetchImpl: async (url, init) => {
    if (url.includes("token=new")) return peer("new");
    previous = init.signal;
    return new Promise(resolve => { finish = resolve; });
  } });
  api.connectMux();
  await tick();
  api.reconnect({ token: "new" });
  await tick();
  assert.ok(previous.aborted);
  finish(peer("old"));
  await tick();
  assert.equal(api.cookie, "peer=new");
  assert.equal(sockets.length, 1);
});

test("ZIP 和 Markdown 导出携带 cookie、保留原始字节并拒绝登录页", async t => {
  const calls = [], zip = Buffer.from([80, 75, 3, 4, 255]);
  const { api } = fixture(t, { fetchImpl: async (url, init) => {
    if (url.includes("/connect?")) return peer(1);
    calls.push({ url, init });
    if (url.includes(".export?")) return new Response(zip, { headers: { "content-type": "application/zip" } });
    if (url.includes("sessionId=bad")) return new Response("login", { headers: { "content-type": "text/html" } });
    return new Response("# 对话\n", { headers: { "content-type": "text/markdown; charset=utf-8" } });
  } });
  assert.deepEqual(await api.exportSession("id &/?", "zip", { includeDescendants: true }), zip);
  assert.equal((await api.exportSession("s", "md")).toString(), "# 对话\n");
  await assert.rejects(api.exportSession("bad", "markdown"), { code: "protocol" });
  await assert.rejects(api.exportSession("s", "other"), { code: "arguments" });
  assert.equal(calls.length, 3);
  assert.equal(calls[0].url, `${api.base}/api/session.export?sessionId=id%20%26%2F%3F&includeDescendants=true`);
  assert.equal(calls[1].url, `${api.base}/api/session.markdown?sessionId=s`);
  for (const { init } of calls) {
    assert.equal(init.method, "GET");
    assert.equal(init.headers.cookie, "peer=1");
    assert.equal(init.redirect, "manual");
  }
  assert.ok(Number.isFinite(api.latencyMs));
});
