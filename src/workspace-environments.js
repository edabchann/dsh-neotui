import { Popup, Widget, drawChoiceRow, wrapIndex } from "./widgets.js";
import { truncate } from "./text.js";
import { DirPicker } from "./panels.js";
import { T } from "./theme.js";

/** Find the environment a Workspace owns in one complete workspace/follow snapshot. */
export function environmentForWorkspace(snapshot, workspaceId) {
  const workspace = snapshot?.items?.find(row => row.workspaceId === workspaceId);
  if (!workspace || typeof workspace.defaultEnvironmentId !== "string") return null;
  return snapshot.environments?.find(row => row.environmentId === workspace.defaultEnvironmentId) ?? null;
}

/** Return a new ordered resource list with an existing directory promoted to main. */
export function resourcesWithMainDirectory(resources, path) {
  if (!Array.isArray(resources) || resources.length === 0) throw new TypeError("环境至少需要一个目录资源");
  const selected = resources.findIndex(resource => resource?.kind === "dir" && resource.path === path);
  if (selected < 0) throw new Error("只能选择此环境中已有的目录资源");
  return [resources[selected], ...resources.slice(0, selected), ...resources.slice(selected + 1)];
}

/** Check a selected directory on the Host, then make it the environment's main directory. */
export async function setEnvironmentMainDirectory(api, environment, path) {
  if (!environment || typeof environment.environmentId !== "string") throw new TypeError("无效的工作区环境");
  const resources = resourcesWithMainDirectory(environment.resources, path);
  const unavailable = await api.call("workspace.checkResources", {
    resources: [resources[0]],
  });
  if (unavailable.length) {
    throw new Error(`环境目录在 Host 上不可用: ${unavailable.map(resource => resource?.path).filter(Boolean).join("、")}`);
  }
  return api.call("workspace.updateEnvironment", {
    environmentId: environment.environmentId,
    resources,
  });
}

const writesByApp = new WeakMap();

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function directoryResources(environment) {
  return (environment?.resources ?? []).filter(resource => resource?.kind === "dir" && typeof resource.path === "string");
}

function resourcesWithDirectories(current, directories) {
  const resources = [];
  let inserted = false;
  for (const resource of current ?? []) {
    if (resource?.kind === "dir") {
      if (!inserted) resources.push(...directories);
      inserted = true;
    } else resources.push(resource);
  }
  if (!inserted) resources.push(...directories);
  return resources;
}

function latestEnvironment(app, workspaceId, environmentId) {
  const snapshot = app.workspaceSnapshot;
  const workspace = snapshot?.items?.find(row => row.workspaceId === workspaceId);
  if (!workspace || workspace.defaultEnvironmentId !== environmentId) return null;
  return environmentForWorkspace(snapshot, workspaceId);
}

function methodsAvailable(api) {
  return Boolean(api?.methods?.["workspace.updateEnvironment"] && api?.methods?.["workspace.checkResources"]);
}

/** Manage the saved directories of one Workspace without changing the open Session cwd. */
export function openWorkspaceDirectories(app, workspace) {
  const snapshot = app?.workspaceSnapshot;
  const environment = environmentForWorkspace(snapshot, workspace?.workspaceId);
  if (!workspace || !environment) {
    app?.toast?.("Host 未提供此工作区的可管理目录环境");
    return null;
  }
  if (!methodsAvailable(app.api)) {
    app.toast?.("当前 Host 不支持工作区目录管理");
    return null;
  }
  const panel = new WorkspaceDirectoriesPanel(app, workspace, environment);
  app.overlay = panel;
  app.focus(panel);
  app.redraw();
  void panel.checkAvailability();
  return panel;
}

class WorkspaceDirectoriesPanel extends Widget {
  constructor(app, workspace, environment) {
    const w = Math.max(1, Math.min(94, app.screen.w - 4));
    const h = Math.max(1, Math.min(22, app.screen.h - 4));
    super({ x: Math.floor((app.screen.w - w) / 2), y: Math.floor((app.screen.h - h) / 2), w, h });
    this.app = app;
    this.workspace = workspace;
    this.workspaceId = workspace.workspaceId;
    this.environmentId = environment.environmentId;
    this.base = JSON.parse(JSON.stringify(environment));
    this.sel = 0;
    this.busy = false;
    this.availability = new Map();
    this.closed = false;
  }

  resources() { return directoryResources(this.base); }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.app.overlay = null;
    this.app.focus(this.app.chat);
    this.app.redraw();
  }

  async checkAvailability() {
    const resources = this.resources();
    for (const resource of resources) this.availability.set(resource.path, "checking");
    this.app.redraw();
    try {
      const unavailable = await this.app.api.call("workspace.checkResources", { resources });
      const missing = new Set((Array.isArray(unavailable) ? unavailable : []).map(resource => resource?.path));
      for (const resource of resources) this.availability.set(resource.path, missing.has(resource.path) ? "不可用" : "可用");
    } catch {
      for (const resource of resources) this.availability.set(resource.path, "未知");
    }
    if (!this.closed) this.app.redraw();
  }

  #setOverlay(overlay) {
    this.app.overlay = overlay;
    this.app.focus(overlay);
    this.app.redraw();
  }

  #confirm(title, lines, action) {
    if (this.busy || this.closed) return;
    const width = Math.max(1, Math.min(76, this.app.screen.w - 4));
    const height = Math.max(1, Math.min(9, this.app.screen.h - 4));
    const popup = new Popup({
      x: Math.floor((this.app.screen.w - width) / 2),
      y: Math.floor((this.app.screen.h - height) / 2),
      w: width, h: height, title, lines,
      buttons: [{ label: "取消", action: "cancel" }, { label: "确认变更", action: "confirm" }],
      onAction: button => {
        if (this.closed || this.app.overlay !== popup) return;
        if (button?.action === "confirm") {
          this.#setOverlay(this);
          void action();
        } else this.#setOverlay(this);
      },
    });
    this.#setOverlay(popup);
  }

  #confirmMutation(label, mutate, checkPaths = []) {
    this.#confirm("确认工作区目录变更", [
      label,
      "此操作只修改该工作区的新会话目录列表，不改变当前会话路径。",
      "确认后将检查 Host 最新快照；若已被其他客户端修改，会拒绝覆盖。",
    ], () => this.#commit(mutate, checkPaths));
  }

  async #commit(mutate, checkPaths) {
    if (this.busy || this.closed) return;
    const locks = writesByApp.get(this.app) ?? new Set();
    writesByApp.set(this.app, locks);
    if (locks.has(this.environmentId)) {
      this.app.toast("目录变更正在进行，请勿重复提交");
      return;
    }
    locks.add(this.environmentId);
    this.busy = true;
    this.app.redraw();
    try {
      let latest = latestEnvironment(this.app, this.workspaceId, this.environmentId);
      if (!latest || canonical(latest) !== canonical(this.base)) {
        throw new Error("工作区目录已在其他位置变更；为避免覆盖，请重新打开目录管理器");
      }
      const resources = mutate(directoryResources(latest));
      if (!Array.isArray(resources) || resources.length === 0) throw new Error("工作区必须至少保留一个目录");
      if (new Set(resources.map(resource => resource.path)).size !== resources.length) throw new Error("目录列表中不能重复添加相同路径");
      if (canonical(resources) === canonical(directoryResources(latest))) {
        this.app.toast("目录列表没有变化");
        return;
      }
      if (checkPaths.length) {
        const check = checkPaths.map(path => resources.find(resource => resource.path === path)).filter(Boolean);
        const unavailable = await this.app.api.call("workspace.checkResources", { resources: check });
        if (Array.isArray(unavailable) && unavailable.length) {
          throw new Error(`所选目录在 Host 上不可用: ${unavailable.map(resource => resource?.path).filter(Boolean).join("、")}`);
        }
      }
      // Re-read the live feed snapshot after the asynchronous Host check.
      latest = latestEnvironment(this.app, this.workspaceId, this.environmentId);
      if (!latest || canonical(latest) !== canonical(this.base)) {
        throw new Error("检查目录期间工作区已被修改；为避免覆盖，本次变更已取消");
      }
      const updatedResources = resourcesWithDirectories(latest.resources, resources);
      const result = await this.app.api.call("workspace.updateEnvironment", {
        environmentId: this.environmentId,
        resources: updatedResources,
      });
      // Keep the local base aligned even when an older Host omits an update frame.
      if (result?.environmentId === this.environmentId && Array.isArray(result.resources)) this.base = JSON.parse(JSON.stringify(result));
      else this.base = { ...latest, resources: updatedResources };
      await this.checkAvailability();
      this.app.toast("工作区目录已更新");
    } catch (error) {
      this.app.toast(`目录变更失败: ${error?.message ?? error}`);
    } finally {
      locks.delete(this.environmentId);
      this.busy = false;
      if (!this.closed) this.app.redraw();
    }
  }

  #pickDirectory() {
    if (this.busy) return;
    const picker = new DirPicker(this.app, {
      startPath: this.resources()[0]?.path ?? this.workspace.path,
      onCancel: () => { this.#setOverlay(this); },
      onPick: path => {
        this.#setOverlay(this);
        if (typeof path !== "string" || !path) return;
        if (this.resources().some(resource => resource.path === path)) {
          this.app.toast("该目录已在工作区列表中");
          return;
        }
        this.#confirmMutation(`添加目录：${path}`, resources => [...resources, { kind: "dir", path }], [path]);
      },
    });
    this.#setOverlay(picker);
  }

  #setMain(resource) {
    if (!resource || resource.path === this.resources()[0]?.path || this.busy) return;
    this.#confirmMutation(`设为主目录：${resource.path}`, resources => [
      resource,
      ...resources.filter(item => item.path !== resource.path),
    ], [resource.path]);
  }

  #remove(resource) {
    if (!resource || this.busy) return;
    if (this.resources().length <= 1) {
      this.app.toast("不能删除最后一个工作区目录");
      return;
    }
    const wasMain = resource.path === this.resources()[0]?.path;
    const nextMain = this.resources().find(item => item.path !== resource.path);
    this.#confirmMutation(`移除目录：${resource.path}`, resources => {
      const remaining = resources.filter(item => item.path !== resource.path);
      return remaining;
    }, wasMain && nextMain ? [nextMain.path] : []);
  }

  #newSession(grouped) {
    const path = this.resources()[this.sel]?.path ?? this.resources()[0]?.path;
    if (!path || this.busy) return;
    this.close();
    if (grouped) void this.app.newSessionIn(this.workspace);
    else void this.app.newSessionIn({ path });
  }

  render(screen) {
    screen.fillRect(this.x, this.y, this.x + this.w - 1, this.y + this.h - 1, " ", { bg: T.BG2 });
    screen.box(this.x, this.y, this.x + this.w - 1, this.y + this.h - 1, { fg: T.ACCENT, bg: T.BG2 }, `工作区目录 · ${truncate(this.workspace.title ?? this.workspace.path ?? this.workspaceId, Math.max(1, this.w - 20))}`);
    const resources = this.resources();
    const visible = Math.max(0, this.h - 5);
    this.scroll = Math.max(0, Math.min(this.sel, Math.max(this.scroll ?? 0, this.sel - visible + 1)));
    if (!resources.length) screen.text(this.x + 2, this.y + 2, "暂无目录 · 按 a 添加目录", { fg: T.TXT, bg: T.BG2 });
    for (let index = this.scroll; index < Math.min(resources.length, this.scroll + visible); index++) {
      const resource = resources[index];
      const availability = this.availability.get(resource.path) ?? "未检查";
      const hint = `${index === 0 ? "主目录 · " : ""}${availability}`;
      drawChoiceRow(screen, this.x + 1, this.y + 2 + index - this.scroll, this.w - 2, resource.path, { selected: index === this.sel, hint, bg: T.BG2 });
    }
    if (this.busy) screen.text(this.x + 2, this.y + this.h - 3, "正在检查并保存…", { fg: T.TXT, bg: T.BG2 });
    else screen.text(this.x + 2, this.y + this.h - 3,
      truncate("Enter 主目录 · a 添加 · d 移除 · n 工作区新会话 · N 独立 cwd · Esc 返回", this.w - 4), { fg: T.FAINT, bg: T.BG2 });
  }

  onKey(event) {
    if (this.app.overlay !== this) return true;
    if (event.type === "text") {
      const key = String(event.text ?? "");
      if (key === "a") { this.#pickDirectory(); return true; }
      if (key === "d") { this.#remove(this.resources()[this.sel]); return true; }
      if (key === "n") { this.#newSession(true); return true; }
      if (key === "N") { this.#newSession(false); return true; }
      return true;
    }
    if (event.type !== "key") return true;
    const count = this.resources().length;
    switch (event.name) {
      case "escape": this.close(); return true;
      case "up": this.sel = wrapIndex(this.sel - 1, count); return true;
      case "down": this.sel = wrapIndex(this.sel + 1, count); return true;
      case "enter": this.#setMain(this.resources()[this.sel]); return true;
      case "char":
        if (event.key === "a") { this.#pickDirectory(); return true; }
        if (event.key === "d") { this.#remove(this.resources()[this.sel]); return true; }
        if (event.key === "n") { this.#newSession(true); return true; }
        if (event.key === "N" && event.shift) { this.#newSession(false); return true; }
        return true;
      default: return true;
    }
  }

  onMouse(event) {
    if (this.app.overlay !== this) return true;
    if (event.kind === "wheel-up") { this.sel = wrapIndex(this.sel - 1, this.resources().length); return true; }
    if (event.kind === "wheel-down") { this.sel = wrapIndex(this.sel + 1, this.resources().length); return true; }
    if (event.kind === "press" && event.button === 0) {
      const index = this.scroll + event.y - this.y - 2;
      if (index >= 0 && index < this.resources().length) {
        this.sel = index;
        this.#setMain(this.resources()[index]);
      }
      return true;
    }
    return true;
  }
}
