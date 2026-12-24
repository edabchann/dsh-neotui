import test from "node:test";
import assert from "node:assert/strict";
import {
  environmentForWorkspace,
  openWorkspaceDirectories,
  resourcesWithMainDirectory,
  setEnvironmentMainDirectory,
} from "../src/workspace-environments.js";

const resources = [
  { kind: "dir", path: "/project" },
  { kind: "dir", path: "/shared" },
  { kind: "dir", path: "/tools" },
];
const environment = { environmentId: "env-1", resources };

test("workspace environment resolves only through defaultEnvironmentId", () => {
  const snapshot = {
    items: [
      { workspaceId: "w1", defaultEnvironmentId: "env-1" },
      { workspaceId: "w2", defaultEnvironmentId: "env-missing" },
    ],
    environments: [environment],
  };
  assert.equal(environmentForWorkspace(snapshot, "w1"), environment);
  assert.equal(environmentForWorkspace(snapshot, "w2"), null);
  assert.equal(environmentForWorkspace({ items: [{ workspaceId: "legacy" }] }, "legacy"), null);
});

test("promoting a main directory preserves the remaining resource order", () => {
  assert.deepEqual(resourcesWithMainDirectory(resources, "/tools"), [
    resources[2], resources[0], resources[1],
  ]);
  assert.deepEqual(resourcesWithMainDirectory(resources, "/project"), resources);
  assert.throws(() => resourcesWithMainDirectory(resources, "/new"), /已有的目录资源/);
  assert.throws(() => resourcesWithMainDirectory([], "/new"), /至少需要一个目录/);
});

test("main-directory change checks only the selected directory and preserves all resources", async () => {
  const retainedMissing = { kind: "dir", path: "/deleted-but-retained" };
  const current = { ...environment, resources: [...resources, retainedMissing] };
  const calls = [];
  const api = { call: async (method, payload) => {
    calls.push({ method, payload });
    return method === "workspace.checkResources" ? [] : { environment: { ...environment, resources: payload.resources } };
  } };
  const updated = await setEnvironmentMainDirectory(api, current, "/tools");
  assert.deepEqual(calls, [
    { method: "workspace.checkResources", payload: { resources: [resources[2]] } },
    { method: "workspace.updateEnvironment", payload: { environmentId: "env-1", resources: [resources[2], resources[0], resources[1], retainedMissing] } },
  ]);
  assert.deepEqual(updated.environment.resources.map(resource => resource.path), [
    "/tools", "/project", "/shared", "/deleted-but-retained",
  ]);
});

test("an unavailable selected directory aborts the update without a mutation", async () => {
  const methods = [];
  const api = { call: async method => {
    methods.push(method);
    return [{ kind: "dir", path: "/shared" }];
  } };
  await assert.rejects(() => setEnvironmentMainDirectory(api, environment, "/shared"), /目录在 Host 上不可用/);
  assert.deepEqual(methods, ["workspace.checkResources"]);
});

test("only the selected future main directory must be available; retained resources stay intact", async () => {
  const calls = [];
  const api = { call: async (method, payload) => {
    calls.push([method, payload]);
    if (method === "workspace.checkResources") return [];
    return payload;
  } };
  const withMissingOptionalResource = { ...environment, resources: [resources[0], resources[1], { kind: "dir", path: "/missing-but-stored" }] };
  const updated = await setEnvironmentMainDirectory(api, withMissingOptionalResource, "/shared");
  assert.deepEqual(calls[0], ["workspace.checkResources", { resources: [resources[1]] }]);
  assert.deepEqual(calls[1][1].resources.map(resource => resource.path), ["/shared", "/project", "/missing-but-stored"]);
  assert.equal(updated.environmentId, "env-1");
});

function managerFixture() {
  const workspace = { workspaceId: "w1", title: "项目", path: "/project", defaultEnvironmentId: "env-1" };
  const current = { environmentId: "env-1", resources: [...resources] };
  const app = {
    screen: { w: 100, h: 30 },
    workspaceSnapshot: { items: [workspace], environments: [current] },
    api: { methods: { "workspace.checkResources": {}, "workspace.updateEnvironment": {} }, call: async () => [] },
    chat: {}, toast(message) { this.toastMessage = message; }, redraw() {}, focus(widget) { this.focused = widget; },
    newSessionIn(value) { this.createdWith = value; },
  };
  return { app, workspace, current };
}

test("directory manager requires explicit confirmation and leaves current session untouched", async () => {
  const { app, workspace } = managerFixture();
  const calls = [];
  app.api.call = async (method, payload) => {
    calls.push([method, payload]);
    return method === "workspace.checkResources" ? [] : { environmentId: "env-1", resources: payload.resources };
  };
  const panel = openWorkspaceDirectories(app, workspace);
  await Promise.resolve(); // finish the initial availability probe
  calls.length = 0;
  panel.sel = 2;
  panel.onKey({ type: "key", name: "enter" });
  assert.equal(calls.length, 0, "opening the confirmation does not write");
  assert.equal(app.overlay?.constructor?.name, "Popup");
  app.overlay.onAction({ action: "cancel" });
  assert.equal(calls.length, 0, "cancel does not check or write");
  panel.onKey({ type: "key", name: "enter" });
  app.overlay.onAction({ action: "confirm" });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(calls, [
    ["workspace.checkResources", { resources: [resources[2]] }],
    ["workspace.updateEnvironment", { environmentId: "env-1", resources: [resources[2], resources[0], resources[1]] }],
    ["workspace.checkResources", { resources: [resources[2], resources[0], resources[1]] }],
  ]);
  assert.equal(app.currentSession, undefined, "manager never changes or reassigns the current session");
});

test("directory manager rejects stale snapshots and old Hosts without environment methods", async () => {
  const { app, workspace } = managerFixture();
  const calls = [];
  app.api.call = async (method, payload) => {
    calls.push([method, payload]);
    return [];
  };
  const panel = openWorkspaceDirectories(app, workspace);
  await Promise.resolve();
  calls.length = 0;
  app.workspaceSnapshot = {
    ...app.workspaceSnapshot,
    environments: [{ environmentId: "env-1", resources: [...resources, { kind: "dir", path: "/other-client" }] }],
  };
  panel.sel = 1;
  panel.onKey({ type: "key", name: "enter" });
  app.overlay.onAction({ action: "confirm" });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(calls, [], "stale snapshot detection runs before every Host write");
  assert.match(app.toastMessage, /其他位置变更/);

  const legacy = managerFixture();
  legacy.app.api.methods = {};
  assert.equal(openWorkspaceDirectories(legacy.app, legacy.workspace), null);
  assert.match(legacy.app.toastMessage, /不支持工作区目录管理/);
});

test("directory manager asks separately for a grouped workspace or independent cwd", () => {
  const { app, workspace } = managerFixture();
  const panel = openWorkspaceDirectories(app, workspace);
  panel.sel = 1;
  panel.onKey({ type: "text", text: "N" });
  assert.deepEqual(app.createdWith, { path: "/shared" }, "independent sessions receive only the explicitly selected cwd");
  assert.equal(app.overlay, null);

  const grouped = managerFixture();
  const groupedPanel = openWorkspaceDirectories(grouped.app, grouped.workspace);
  groupedPanel.onKey({ type: "text", text: "n" });
  assert.equal(grouped.app.createdWith, grouped.workspace, "grouped sessions are explicitly created with the workspace id object");
});

test("directory manager rechecks the latest snapshot after asynchronous availability checks", async () => {
  const { app, workspace } = managerFixture();
  const calls = [];
  let probe = true;
  app.api.call = async (method, payload) => {
    calls.push([method, payload]);
    if (method === "workspace.checkResources" && !probe) {
      app.workspaceSnapshot = {
        ...app.workspaceSnapshot,
        environments: [{ environmentId: "env-1", resources: [...resources, { kind: "dir", path: "/concurrent" }] }],
      };
      return [];
    }
    probe = false;
    return [];
  };
  const panel = openWorkspaceDirectories(app, workspace);
  await Promise.resolve();
  calls.length = 0;
  panel.sel = 2;
  panel.onKey({ type: "key", name: "enter" });
  app.overlay.onAction({ action: "confirm" });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(calls.map(([method]) => method), ["workspace.checkResources"]);
  assert.match(app.toastMessage, /检查目录期间工作区已被修改/);
});
