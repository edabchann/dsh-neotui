// Optional terminal integrations. Every value crossing into an escape sequence
// is bounded and stripped of C0/C1 controls before it reaches the terminal.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;

export function terminalText(value, maxLength = 160) {
  return Array.from(String(value ?? "").replace(CONTROL, " ").replace(/\s+/g, " ").trim())
    .slice(0, Math.max(0, maxLength)).join("");
}

function osc(payload) { return `\x1b]${payload}\x07`; }

/** `tmux` explicitly requests DCS passthrough; regular OSC lets tmux handle
 *  pane renaming according to its own allow-rename/terminal-features policy. */
export function titleSequence(title, mode = "osc") {
  const safe = terminalText(title, 120);
  if (!safe || mode === "none") return "";
  const sequence = osc(`2;${safe}`);
  if (mode !== "tmux") return sequence;
  return `\x1bPtmux;${sequence.replaceAll("\x1b", "\x1b\x1b")}\x1b\\`;
}

/** Optional desktop notifications. OSC 9 is the widely supported simple form;
 *  OSC 777 carries title and body for terminals that implement it. */
export function notificationSequence(title, body, mode = "none") {
  const safeTitle = terminalText(title, 80);
  const safeBody = terminalText(body, 180);
  if (!safeBody || mode === "none") return "";
  if (mode === "osc9") return osc(`9;${safeBody}`);
  if (mode === "osc777") return osc(`777;notify;${safeTitle};${safeBody}`);
  if (mode === "bell") return "\x07";
  return "";
}

export function latencyMode(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "unknown";
  if (ms <= 100) return "low";
  if (ms <= 300) return "medium";
  return "high";
}

export function latencyLabel(ms) {
  return ({ unknown: "延迟未知", low: "低延迟", medium: "中延迟", high: "高延迟" })[latencyMode(ms)];
}

/** Tracks one outage at a time and returns a bounded, non-sensitive recovery
 *  summary. This intentionally records no Host URL, token, or session content. */
export class ConnectionHistory {
  constructor(state = "connecting") {
    this.state = state;
    this.everConnected = state === "connected";
    this.outage = null;
    this.last = null;
  }

  update(state, info = {}, now = Date.now()) {
    if (state !== "connected") {
      if (!this.outage && this.everConnected) {
        this.outage = { startedAt: now, attempts: 0 };
      }
      if (this.outage && Number.isFinite(info.attempt)) this.outage.attempts = Math.max(this.outage.attempts, info.attempt);
      this.state = state;
      return null;
    }
    this.state = state;
    this.everConnected = true;
    if (!this.outage) return null;
    const summary = { durationMs: Math.max(0, now - this.outage.startedAt), attempts: this.outage.attempts };
    this.outage = null;
    this.last = summary;
    return summary;
  }
}

export function formatConnectionSummary(summary) {
  if (!summary) return "";
  const seconds = Math.max(0, Math.round(summary.durationMs / 1000));
  const attempts = Math.max(0, Number(summary.attempts) || 0);
  return `连接已恢复 · 断线 ${seconds}s · 重连 ${attempts} 次`;
}
