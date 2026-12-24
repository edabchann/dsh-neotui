import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { checkFiles, checkVersions } from "../scripts/release.mjs";

const root = dirname(import.meta.dirname);
const app = join(root, "app");
const client = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const bundle = JSON.parse(readFileSync(join(app, "package.json"), "utf8"));

test("release versions, host compatibility and runtime dependencies stay in sync", () => {
  checkVersions(client, bundle);
  assert.throws(() => checkVersions(client, { ...bundle, version: "99.0.0" }), /same version/);
  for (const [name, range] of Object.entries(bundle.dependencies)) {
    const dependencies = { ...bundle.dependencies, [name]: name === client.name ? `^${range}` : "*" };
    assert.throws(() => checkVersions(client, { ...bundle, dependencies }), /tested dependency set/);
  }
});

test("bundle explicitly supports the tested DSH 0.3 and 0.4 prereleases", () => {
  assert.equal(bundle.engines.dsh, "^0.3.0-rc.2 || ^0.4.0-alpha.1");
  assert.equal(client.engines.node, "^24.22.3 || >=26.13.1");
  assert.equal(bundle.dependencies["@deepseek-ai/dsh-cmdline"], "^0.3.0-rc.2 || ^0.4.0-alpha.1");
  assert.equal(bundle.dependencies["@deepseek-ai/cordis"], "~4.2.0 || ~4.2.2-alpha.3");
});

test("bundle tarball rejects leaked local state and missing startup files", () => {
  const files = ["package.json", "LICENSE", "src/index.js", "src/startup.js", "cordis.patch.yml"].map((path) => ({ path }));
  checkFiles(app, files);
  assert.throws(() => checkFiles(app, [...files, { path: ".testhome/settings.yaml" }]), /unexpected npm pack/);
  assert.throws(() => checkFiles(app, files.slice(0, -1)), /unexpected npm pack/);
});

test("both prepublishOnly hooks reject missing or mismatched confirmation without publishing", () => {
  for (const [cwd, pkg] of [[root, client], [app, bundle]]) {
    const [cmd, script, ...args] = pkg.scripts.prepublishOnly.split(" ");
    assert.equal(cmd, "node");
    assert.deepEqual(args, ["guard"]);
    for (const confirmation of ["", `${pkg.name}@0.0.0`, `other@${pkg.version}`]) {
      const run = spawnSync(process.execPath, [script, ...args], {
        cwd, env: { DSH_NEOTUI_PUBLISH: confirmation }, encoding: "utf8", timeout: 5000,
      });
      assert.equal(run.status, 1);
      assert.ok(run.stderr.includes(`Publication blocked: explicit DSH_NEOTUI_PUBLISH=${pkg.name}@${pkg.version}`), run.stderr);
    }
  }
});
