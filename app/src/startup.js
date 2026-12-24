// startup.js — The TUI profile's command-line provider: parses the
// `dsh --profile dsh-neotui` flag family (--host/--port/--session/--cwd) and its
// --help text, then provides the immutable values as the tuiStartup service.
import { Command } from "commander";
import { parseCmdline } from "@deepseek-ai/dsh-cmdline";
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

/** Stable Cordis plugin name. */
export const name = "tui-startup";
/** Services required before the flags can be resolved. */
export const inject = ["cmdlineArgs"];
/** Service provided by this ordinary plugin and injected by flag-configured rows. */
export const TUI_STARTUP_SERVICE = "tuiStartup";

function tuiCommand() {
  return new Command()
    .name("dsh --profile dsh-neotui")
    .description("Interactive keyboard-first terminal UI for DeepSeek Harness.")
    .helpOption("-h, --help", "show this help")
    .option("--host <host>", "API bind host (default 127.0.0.1)")
    .option("--port <port>", "API listen port; 0 lets the OS pick a free port (default 0)")
    .option("--session <id>", "open this session on start")
    .option("--local-workspace", "allow local Git and editor access to the attached Host workspace")
    .option("--incognito", "do not persist local input history and drafts")
    .option("--plain", "disable mouse and terminal image protocols")
    .option("--no-mouse", "disable terminal mouse input")
    .option("--no-image", "disable Kitty/chafa terminal image previews")
    .option("--cwd <path>", "working directory for sessions created from the TUI")
    .option("--attach <url-or-port>", "use an existing Host for sessions; the local profile must still be compatible")
    .option("--token <token>", "Host token for --attach (prefer DSH_TUI_TOKEN to keep it out of shell history)")
    .addHelpText("after", `
Examples:
  dsh --profile dsh-neotui                          open the TUI on its own host
  dsh --profile dsh-neotui --attach 3080            attach to the web UI's host (side-by-side debugging)
  dsh --profile dsh-neotui --session <id>           resume one session
  dsh --profile dsh-neotui --cwd ~/work             default directory for new sessions
`);
}

export function apply(ctx) {
  const program = tuiCommand();
  program.action(() => {
    const options = program.opts();
    if (options.port !== undefined && (!/^\d+$/.test(options.port) || Number(options.port)>65535)) {
      program.error('error: --port must be an integer in 0..65535');
    }
    if (options.host && !['localhost','127.0.0.1','::1'].includes(options.host)) {
      program.error('error: --host must use loopback; use 127.0.0.1 with an SSH tunnel');
    }
    ctx.provide(TUI_STARTUP_SERVICE, {
      localWorkspace: options.localWorkspace === true,
      incognito: options.incognito === true,
      plain: options.plain === true,
      noMouse: options.mouse === false,
      noImage: options.image === false,
      ...(options.host !== undefined ? { host: options.host } : {}),
      ...(options.port !== undefined ? { port: Number(options.port) } : {}),
      ...(options.session !== undefined ? { session: options.session } : {}),
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(options.attach ? { attach: options.attach, attachHome: mkdtempSync(join(tmpdir(),'dsh-neotui-attach-')) } : {}),
      ...(options.token !== undefined ? { token: options.token } : {}),
    });
  });
  parseCmdline(ctx, program);
}
