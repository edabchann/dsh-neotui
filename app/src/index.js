// index.js — tui-runtime: the TUI application row. Waits for the embedded
// webserver's real listening port, then hands stdin/stdout to the terminal UI
// and disposes with the tree.
import { launchTui } from "dsh-neotui";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

/** Stable Cordis plugin name. */
export const name = "tui-runtime";
/** The webserver row binds after activation; DECLARING it as an injection
 *  guarantees it is active before this plugin's apply runs (a bare ctx.get
 *  could race the sibling row's activation — the standalone boot's failure:
 *  "no embedded webserver and no --attach target"). */
export const inject = ["tuiStartup", "webServer"];

function waitForPort(webServer, { timeoutMs = 10000, intervalMs = 25 } = {}) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      const port = webServer.port;
      if (port !== undefined && port !== null) { resolve(port); return; }
      if (Date.now() - t0 > timeoutMs) { reject(new Error("tui-runtime: webserver did not bind within 10s")); return; }
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

function normalizeAttach(raw) {
  if (/^https?:\/\//.test(raw)) return raw.replace(/\/$/, "");
  return `http://127.0.0.1:${raw}`;
}

// Only the profile runs inside the launcher. Its installation may differ from
// both PATH and the dependencies of the directory containing this plugin.
function launcherVersion() {
  let root;
  try { root = dirname(dirname(realpathSync(process.argv[1]))); } catch {}
  for (const dir of [root, process.env.DSH_INSTALL_DIR]) {
    if (!dir) continue;
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
      if (pkg.name === '@deepseek-ai/dsh' && pkg.version) return pkg.version;
    } catch {}
  }
}

export function apply(ctx) {
  const startup = ctx.tuiStartup;
  if (startup.incognito) process.env.DSH_TUI_INCOGNITO = "1";
  const resolveBase = async () => {
    if (startup.attach) return normalizeAttach(startup.attach);
    const webServer = ctx.webServer;
    if (webServer === undefined) throw new Error("tui-runtime: no embedded webserver and no --attach target");
    await waitForPort(webServer);
    return webServer.getOrigin();
  };
  const dispose = launchTui({
    embeddedVersion: startup.attach ? undefined : launcherVersion(),
    resume: startup.session,
    cwd: startup.cwd,
    plain: startup.plain ? true : undefined,
    noMouse: startup.noMouse ? true : undefined,
    noImage: startup.noImage ? true : undefined,
    localHost: !startup.attach || startup.localWorkspace,
    llm: startup.attach ? undefined : { stream: (...args) => ctx.get("llm").stream(...args) },
    token: startup.attach ? startup.token : undefined,
    getBase: resolveBase,
    // The token provider contributes the entry URL asynchronously at boot.
    // Never send a locally minted token to an --attach target.
    getToken: async () => {
      if (startup.attach) return undefined;
      const base = await resolveBase();
      const deadline = Date.now() + 10000;
      do {
        const entries = [];
        ctx.emit(ctx.webServer, "webserver/entry-url", base, entries);
        for (const entry of entries) {
          const url = new URL(entry.url, base);
          if (url.origin === base && url.searchParams.has("token")) return url.searchParams.get("token");
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      } while (Date.now() < deadline);
      throw new Error("tui-runtime: no authenticated Host entry URL; check authentication-token");
    },
  });
  ctx.on("dispose", dispose);
}
