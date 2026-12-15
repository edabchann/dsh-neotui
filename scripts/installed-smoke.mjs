// Executed from the clean consumer's directory, not from the checkout.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { join } from "node:path";
import { launchTui } from "dsh-neotui";

const [, , version, mode] = process.argv;
const require = createRequire(import.meta.url);
assert.equal(typeof launchTui, "function");
assert.equal(require("dsh-neotui/package.json").version, version);
const cli = join(process.cwd(), "node_modules", ".bin", "dsh-neotui");
const output = execFileSync(cli, ["--version"], { encoding: "utf8", timeout: 5000 });
assert.equal(output.trim().replace(/^(dsh-neotui )?v?/, ""), version);

if (mode === "bundle") {
  const runtime = await import("dsh-neotui-app");
  const startup = await import("dsh-neotui-app/startup");
  assert.equal(typeof runtime.apply, "function");
  assert.equal(runtime.name, "tui-runtime");
  assert.equal(require("dsh-neotui-app/package.json").version, version);
  const fromApp = createRequire(require.resolve("dsh-neotui-app"));
  assert.equal(fromApp.resolve("dsh-neotui"), require.resolve("dsh-neotui"));
  const services = new Map([
    ["cmdlineArgs", { get: () => ["--port", "0", "--session", "smoke"] }],
    ["appExit", (code) => assert.fail(`unexpected appExit(${code})`)],
  ]);
  startup.apply({ get: (key) => services.get(key), provide: (key, value) => services.set(key, value) });
  assert.equal(services.get("tuiStartup").session, "smoke");
  assert.equal(services.get("tuiStartup").port, 0);
}
console.log(`${mode} ${version}: installed smoke passed`);
