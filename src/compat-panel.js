// compat-panel.js — read-only Host compatibility diagnostics.
//
// This module deliberately probes only metadata/read APIs. It never sends a
// prompt, changes settings, writes files, or renders response bodies. Probe
// failures are reduced to a bounded, credential-free summary before they can
// reach the terminal.
import { Widget } from './widgets.js';
import { T } from './theme.js';
import { truncate } from './text.js';
import { PROTOCOL_LEGACY, PROTOCOL_015, PROTOCOL_030 } from './api.js';
import { cacheExpectation } from './cache-model.js';

const PROBE_TIMEOUT_MS = 5000;
const HISTORY_ENDPOINTS = Object.freeze(['session/events', 'session/page']);
const UPLOAD_CAPABILITIES = Object.freeze({
  legacy: '传统编码上传（能力由 Host 接口探测决定）',
  modernStream: '原始流式上传（API.request 可用）',
  encoded: '编码上传（不支持原始流）',
});

/** Methods used by the diagnostic panel. Every entry is read-only metadata. */
export const COMPAT_PROBES = Object.freeze([
  { id: 'host.describe', label: 'Host 元数据', call: (api, options) => api.call('host.describe', {}, options) },
  { id: 'session.list', label: '会话列表接口', call: (api, options) => api.call('session.list', {}, options) },
  { id: 'workspace.list', label: '工作区接口', call: (api, options) => api.call('workspace.list', {}, options) },
  { id: 'settings.describe', label: '设置描述接口', call: (api, options) => api.call('settings.describe', {}, options) },
  { id: 'llm.models', label: '模型目录接口（仅元数据）', call: (api, options) => api.call('llm.models', {}, options) },
]);

const SENSITIVE_VALUE = /(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]+/gi;
const SENSITIVE_QUERY = /([?&](?:token|access_token|auth|authorization|api[-_]?key|secret|password|cookie)=)[^&\s]+/gi;
const SENSITIVE_OBJECT = /\b(?:headers?|cookies?|credentials?)\s*[:=]\s*[\[{][\s\S]{0,2000}?[\]}]/gi;
const SENSITIVE_FIELD = /\b(?:authorization|cookie|set-cookie|x-api-key|api[-_]?key|access[_-]?token|token|secret|password|credential|headers?)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^,\s}\]]+)/gi;
const SECRET_PREFIX = /\b(?:sk|ghp|gho|glpat|xox[baprs]|AIza)[-_][A-Za-z0-9._-]+\b/g;

/**
 * Return a short, terminal-safe error string with common credential forms
 * removed. This accepts arbitrary thrown values and never exposes their stack.
 */
export function redactDiagnosticError(error) {
  // Error strings are untrusted: even after credential redaction they can
  // contain user paths, session titles, request bodies, or arbitrary secrets.
  // Keep the public error class only; never put raw host text in a report.
  const code = errorCode(error);
  if (Number(error?.status) === 401 || Number(error?.status) === 403 || /auth|permission|forbidden|unauthor/i.test(code)) return '权限不足或认证失败';
  if (Number(error?.status) === 404 || unsupported(error)) return '接口未支持';
  if (['transport', 'timeout', 'network', 'connection', 'offline', 'socket'].some(word => code.toLowerCase().includes(word))) return '网络或连接失败';
  if (error?.name === 'AbortError' || code === 'cancelled') return '请求已取消';
  if (Number.isInteger(error?.status)) return `HTTP ${error.status}（详情已隐藏）`;
  return code === 'error' ? '详情已隐藏' : `${code}（详情已隐藏）`;
}

function errorCode(error) {
  const raw = typeof error?.code === 'string' ? error.code : '';
  // Error codes are intentionally reduced to the gateway's public identifier
  // shape. A hostile adapter must not smuggle a token through `error.code`.
  const known = new Set(['transport', 'timeout', 'network', 'connection', 'offline', 'socket', 'auth', 'permission', 'forbidden', 'unauthorized', 'cancelled', 'gateway/lookup-not-found', 'not-found', 'unsupported', 'method-not-found', 'http', 'error']);
  const code = known.has(raw.toLowerCase()) ? raw.toLowerCase() : '';
  const status = Number.isInteger(error?.status) ? `HTTP ${error.status}` : '';
  return code || status || 'error';
}

export function diagnosticError(error) {
  const code = errorCode(error);
  const message = redactDiagnosticError(error);
  // If a code was also repeated in the message, avoid making the panel noisy.
  return message === code ? code : `${code}: ${message}`;
}

function unsupported(error) {
  return Number(error?.status) === 404
    || ['gateway/lookup-not-found', 'not-found', 'unsupported', 'method-not-found'].includes(error?.code);
}

function category(error) {
  if (unsupported(error)) return 'unsupported';
  const code = errorCode(error).toLowerCase();
  if ([401, 403].includes(Number(error?.status)) || /auth|permission|forbidden|unauthor/.test(code)) return 'permission';
  if (['transport', 'timeout', 'network', 'connection', 'offline', 'socket'].some(word => code.includes(word))) return 'offline';
  if (error?.name === 'AbortError' || code === 'cancelled') return 'cancelled';
  return 'error';
}

function safeCapability(value, allowed) {
  return allowed.includes(value) ? value : '未知';
}

function observedHistoryEndpoint(api) {
  return HISTORY_ENDPOINTS.includes(api?.historyEndpoint) ? api.historyEndpoint : '未知';
}

/** Strictly allow-list a portable report. This deliberately never copies
 * titles, paths, provider/model names, raw errors, or arbitrary Host values. */
export function buildCompatReport(snapshot, app) {
  const api = app?.api;
  const host = api?.current === true ? 'embedded' : api?.current === false ? 'attached' : 'unknown';
  const currentSession = app?.currentSession;
  const session = (app?.sessions ?? []).find(row => row?.sessionId === currentSession);
  const workspace = (app?.workspaceSnapshot?.items ?? app?.workspaceItems ?? [])
    .find(row => (row?.sessionIds ?? []).includes(currentSession));
  const environmentId = workspace?.defaultEnvironmentId;
  const environment = environmentId && app?.workspaceSnapshot?.environments?.find(row => row?.environmentId === environmentId);
  const streamUpload = host === 'embedded' && typeof api?.request === 'function';
  const report = {
    schema: 'dsh-neotui.compat.v1',
    host,
    version: snapshot?.version ?? '未知',
    protocol: snapshot?.protocol ?? '未知',
    connection: api?.authFailed ? 'permission' : api?.connected === true ? 'online' : api?.connected === false ? 'offline' : 'unknown',
    historyEndpoint: observedHistoryEndpoint(api),
    workspace: {
      available: workspace ? true : app?.workspaceSnapshot || app?.workspaceItems ? false : null,
      environment: environment ? 'observed' : environmentId ? 'unavailable' : 'unknown',
      resources: Array.isArray(environment?.resources) ? environment.resources.length : null,
    },
    upload: {
      capability: streamUpload ? 'raw-stream' : host === 'attached' ? 'encoded-or-unknown' : 'unknown',
      streaming: streamUpload ? true : host === 'attached' ? false : null,
      cacheKeyMode: ['auto', 'enabled', 'disabled'].includes(snapshot?.cacheKeyMode) ? snapshot.cacheKeyMode : 'unknown',
    },
    probes: (snapshot?.probes ?? []).map(item => ({
      id: item.id,
      status: item.status === 'ok' ? 'ok' : item.status === 'unsupported' ? 'unsupported'
        : item.status === 'skipped' ? 'unknown' : category(item.error ?? { code: item.category ?? 'error' }),
    })),
  };
  return report;
}

export function serializeCompatReport(snapshot, app) {
  return `${JSON.stringify(buildCompatReport(snapshot, app), null, 2)}\n`;
}

function releaseVersion(value) {
  if (typeof value !== 'string') return null;
  const match = value.trim().replace(/^v/, '').match(/^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/);
  return match?.[1] ?? null;
}

function protocolLabel(protocol) {
  return ({ [PROTOCOL_LEGACY]: 'legacy', [PROTOCOL_015]: '0.1.5', [PROTOCOL_030]: '0.3' })[protocol] ?? protocol ?? '未知';
}

function makeSignal(parent) {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), PROBE_TIMEOUT_MS);
  if (!parent) return { signal: timeout.signal, cleanup: () => clearTimeout(timer) };
  return { signal: AbortSignal.any([parent, timeout.signal]), cleanup: () => clearTimeout(timer) };
}

/**
 * Run the bounded read-only compatibility check. The returned object contains
 * booleans/statuses only; probe values are deliberately discarded.
 */
export async function probeCompat(api, { signal, currentModel } = {}) {
  const result = {
    version: null,
    protocol: protocolLabel(api?.protocol),
    probes: [],
    detectError: null,
    cacheKeyMode: '未知',
  };
  if (!api) {
    result.detectError = '缺少 API 客户端';
    result.probes = COMPAT_PROBES.map(probe => ({ id: probe.id, label: probe.label, status: 'skipped', detail: '缺少 API 客户端' }));
    return result;
  }

  let detected = api.protocol;
  try {
    if (typeof api.detectProtocol === 'function') detected = await api.detectProtocol();
    result.protocol = protocolLabel(detected);
  } catch (error) {
    result.detectError = diagnosticError(error);
    result.protocol = protocolLabel(api.protocol);
  }

  // host.describe is the only response consulted for a version. Do not retain
  // the returned object: modern adapters already reduce it to public metadata.
  for (const probe of COMPAT_PROBES) {
    if (result.detectError && !detected) {
      result.probes.push({ id: probe.id, label: probe.label, status: 'skipped', detail: '协议检测失败' });
      continue;
    }
    const started = Date.now();
    const scoped = makeSignal(signal);
    try {
      const value = await probe.call(api, { signal: scoped.signal });
      if (probe.id === 'host.describe') {
        result.version = releaseVersion(value?.dshVersion ?? value?.runtimeVersion ?? value?.version);
      } else if (probe.id === 'settings.describe' && currentModel?.provider && currentModel?.model) {
        const mode = cacheExpectation(value?.namespaces, currentModel.provider, currentModel.model)?.fields?.promptCacheKeyMode;
        result.cacheKeyMode = ['auto', 'enabled', 'disabled'].includes(mode) ? mode : '未知';
      }
      result.probes.push({ id: probe.id, label: probe.label, status: 'ok', ms: Math.max(0, Date.now() - started) });
    } catch (error) {
      result.probes.push({
        id: probe.id,
        label: probe.label,
        status: category(error) === 'unsupported' ? 'unsupported' : 'error',
        category: category(error),
        ms: Math.max(0, Date.now() - started),
        detail: redactDiagnosticError(error),
      });
    } finally {
      scoped.cleanup();
    }
  }
  return result;
}

function statusText(item) {
  if (item.status === 'ok') return `支持${Number.isFinite(item.ms) ? ` · ${item.ms}ms` : ''}`;
  if (item.status === 'unsupported') return '未支持';
  if (item.status === 'skipped') return `跳过 · ${item.detail ?? '未检测'}`;
  if (item.category === 'permission') return '权限/认证受限';
  if (item.category === 'offline') return '断网/连接失败';
  if (item.category === 'cancelled') return '已取消';
  return '失败（详情隐藏）';
}

export class CompatPanel extends Widget {
  constructor(app) {
    super({ w: app?.screen?.w ?? 0, h: app?.screen?.h ?? 0 });
    this.app = app;
    this.lines = [];
    this.scroll = 0;
    this.loading = false;
    this.closed = false;
    this.snapshot = null;
    this.request = null;
    this.relayout(0, 0, app?.screen?.w ?? 0, app?.screen?.h ?? 0);
  }

  relayout(x, y, w, h) {
    Object.assign(this, { x, y, w, h });
    this.scroll = Math.min(this.scroll, this.maxScroll);
    this.#build();
  }

  get contentHeight() { return Math.max(1, this.h - 4); }
  get maxScroll() { return Math.max(0, this.lines.length - this.contentHeight); }

  dispose() {
    this.closed = true;
    this.request?.abort();
    this.request = null;
    this.lines = [];
  }

  async load() {
    if (this.closed) return;
    this.request?.abort();
    const controller = new AbortController();
    this.request = controller;
    this.loading = true;
    this.snapshot = null;
    this.#build();
    this.app?.redraw?.();
    try {
      const snapshot = await probeCompat(this.app?.api, { signal: controller.signal, currentModel: this.app?.currentModel });
      if (controller.signal.aborted || this.closed || this.request !== controller) return;
      this.snapshot = snapshot;
    } catch (error) {
      if (!controller.signal.aborted && !this.closed && this.request === controller) {
        this.snapshot = { version: null, protocol: protocolLabel(this.app?.api?.protocol), probes: [], detectError: diagnosticError(error) };
      }
    } finally {
      if (this.request === controller) {
        this.request = null;
        this.loading = false;
        this.#build();
        this.app?.redraw?.();
      }
    }
  }

  #build() {
    const lines = [];
    const push = (text, color = 'TXT', header = false) => lines.push({ text: String(text ?? ''), color, header });
    push('只读诊断：仅检查 Host 元数据与 API 可用性，不发送模型请求、不写入 Host。', 'DIM');
    if (this.loading) {
      push('正在检测协议与只读接口…', 'ACCENT');
      this.lines = lines;
      this.scroll = 0;
      return;
    }
    const snapshot = this.snapshot;
    if (!snapshot) {
      push('尚未开始检测 · r 刷新', 'DIM');
      this.lines = lines;
      this.scroll = Math.min(this.scroll, this.maxScroll);
      return;
    }
    push('运行信息', 'ACCENT', true);
    const hostVersion = snapshot.version ?? this.app?.dshVersion ?? '未知';
    const source = this.app?.dshSource ? ` · ${this.app.dshSource}` : '';
    push(`DSH 版本  ${hostVersion}${source}`, 'BOLD');
    push(`协议      ${snapshot.protocol ?? '未知'}`, 'BOLD');
    const api = this.app?.api;
    const connection = api?.authFailed ? '认证失败' : api?.connected ? `已连接${Number.isFinite(api.latencyMs) ? ` · ${api.latencyMs}ms` : ''}` : '未连接或未知';
    push(`连接      ${connection}`, api?.authFailed ? 'WARN' : api?.connected ? 'OK' : 'DIM');
    const channels = api?.connectionState;
    if (channels && typeof channels === 'object') {
      const channelText = (channel) => channel?.connected ? '已连接' : channel?.unsupported ? '不支持' : '未连接';
      push(`通道      实时 ${channelText(channels.mux)} · Host ${channelText(channels.host)}`, 'DIM');
    }
    const report = buildCompatReport(snapshot, this.app);
    push(`历史端点  ${report.historyEndpoint}`, 'DIM');
    push(`工作区环境  ${report.workspace.environment === 'observed' ? '已观察到' : report.workspace.environment === 'unavailable' ? '工作区存在但环境不可用' : '未知'}`, 'DIM');
    push(`文件上传  ${report.upload.capability} · 流式 ${report.upload.streaming === null ? '未知' : report.upload.streaming ? '支持' : '不支持'}`, 'DIM');
    push(`缓存键  ${report.upload.cacheKeyMode}`, 'DIM');
    if (snapshot.detectError) push('协议检测失败（原始详情已隐藏）', 'WARN');
    push('API 功能探测', 'ACCENT', true);
    for (const item of snapshot.probes ?? []) {
      const color = item.status === 'ok' ? 'OK' : item.status === 'unsupported' ? 'WARN' : item.status === 'skipped' ? 'DIM' : 'ERR';
      push(`${item.label}  ${statusText(item)}`, color);
    }
    push('按 c 复制严格脱敏 JSON 报告；不包含原始错误、路径、标题、模型或密钥。', 'DIM');
    this.lines = lines;
    this.scroll = Math.min(this.scroll, this.maxScroll);
  }

  #move(delta) {
    this.scroll = Math.max(0, Math.min(this.maxScroll, this.scroll + delta));
    this.app?.redraw?.();
  }

  onKey(ev) {
    const key = ev?.type === 'text' ? ev.text : ev?.name === 'char' ? ev.key : ev?.name;
    if (key === 'q' || key === 'escape') {
      this.dispose();
      this.app?.closeFullBuffer?.();
      return true;
    }
    if (key === 'r') { void this.load(); return true; }
    if (key === 'c') {
      if (!this.snapshot) { this.app?.toast?.('尚无兼容性报告'); return true; }
      this.app?.copyText?.(serializeCompatReport(this.snapshot, this.app));
      this.app?.toast?.('已复制严格脱敏兼容性报告');
      return true;
    }
    if (key === 'j' || key === 'down') { this.#move(1); return true; }
    if (key === 'k' || key === 'up') { this.#move(-1); return true; }
    if (key === 'pageup' || key === 'pgup') { this.#move(-this.contentHeight); return true; }
    if (key === 'pagedown' || key === 'pgdn') { this.#move(this.contentHeight); return true; }
    if (key === 'home' || key === 'g') { this.scroll = 0; this.app?.redraw?.(); return true; }
    if (key === 'end' || key === 'G') { this.scroll = this.maxScroll; this.app?.redraw?.(); return true; }
    return false;
  }

  onMouse(ev) {
    if (!this.inside(ev?.x, ev?.y)) return false;
    if (ev.kind === 'wheel-up') { this.#move(-3); return true; }
    if (ev.kind === 'wheel-down') { this.#move(3); return true; }
    return false;
  }

  render(screen) {
    if (!screen || this.w < 1 || this.h < 1) return;
    screen.fillRect(this.x, this.y, this.x + this.w - 1, this.y + this.h - 1, ' ', { bg: T.BG });
    const draw = (row, text, color = 'TXT', bg = T.BG, bold = false) => {
      if (row < 0 || row >= this.h) return;
      screen.hline(this.x, this.x + this.w - 1, this.y + row, ' ', { bg });
      screen.text(this.x + 1, this.y + row, truncate(text, Math.max(1, this.w - 2)), { fg: T[color] ?? T.TXT, bg, attrs: bold ? 1 : 0 });
    };
    draw(0, `  兼容性诊断 · /compat · ${this.loading ? '检测中' : '只读'}`, 'ACCENT', T.STATUSBG, true);
    const visible = Math.max(1, this.h - 3);
    for (let i = 0; i < visible; i++) {
      const line = this.lines[this.scroll + i];
      if (line) draw(i + 1, line.text, line.color, line.header ? T.PANEL : T.BG, line.header);
    }
    draw(this.h - 1, this.w < 48 ? ' q 返回  r 刷新  c 复制  ↑↓ 滚动' : ' q/Esc 返回  r 刷新  c 复制报告  ↑↓/PgUp/PgDn 滚动', 'DIM', T.STATUSBG);
  }
}
