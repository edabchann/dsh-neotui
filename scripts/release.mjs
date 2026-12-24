import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(import.meta.dirname);
const app = join(root, "app");
const manifest = (dir) => JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));

export function checkVersions(client, bundle) {
  assert.equal(client.name, "dsh-neotui");
  assert.equal(bundle.name, "dsh-neotui-app");
  assert.match(client.version, /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/);
  assert.equal(bundle.version, client.version, "release both packages at the same version");
  assert.deepEqual(client.dependencies ?? {}, {}, "the standalone CLI must be dependency-free");
  assert.deepEqual(bundle.dependencies, {
    "dsh-neotui": client.version,
    "@deepseek-ai/dsh-cmdline": "^0.3.0-rc.2 || ^0.4.0-alpha.1",
    "@deepseek-ai/cordis": "~4.2.0 || ~4.2.2-alpha.3",
    commander: "~15.1.0",
  }, "review compatibility before changing the tested dependency set");
  assert.equal(client.engines.node, "^24.22.3 || >=26.13.1");
  assert.deepEqual(bundle.engines, { node: "^24.22.3 || >=26.13.1", dsh: "^0.3.0-rc.2 || ^0.4.0-alpha.1" });
  assert.equal(client.bin[client.name], "bin/dsh-tui.js");
  assert.equal(bundle.dsh.bundle.patch, "./cordis.patch.yml");
}

export function checkFiles(dir, files) {
  // Don't derive the allowlist from `files`: a widened glob must fail closed.
  const expected = ["package.json", "LICENSE", "src/index.js"];
  if (dir === root) {
    expected.push("README.md", "CHANGELOG.md", "bin/dsh-tui.js", "docs/workbench.md", "docs/compatibility.md", "docs/assets/workbench.gif");
    for (const file of readdirSync(join(dir, "src"), { recursive: true })) {
      if (file !== "index.js" && /^(?:[\w-]+\/)*[\w-]+\.m?js$/.test(file)) expected.push(`src/${file}`);
    }
  } else {
    expected.push("cordis.patch.yml", "src/startup.js");
  }
  assert.deepEqual(files.map(({ path }) => path).sort(), expected.sort(), `unexpected npm pack contents in ${dir}`);
}

function pack(dir, dest, env) {
  const pkg = manifest(dir);
  const output = execFileSync("npm", ["pack", "--json", "--offline", "--ignore-scripts", "--pack-destination", dest], {
    cwd: dir, env, encoding: "utf8",
  });
  // npm 10/11 return an array, npm 12 keys the results by package name.
  const result = JSON.parse(output);
  const tar = Array.isArray(result) ? result[0] : result[pkg.name];
  assert.equal(tar.filename, `${pkg.name}-${pkg.version}.tgz`);
  const path = join(dest, tar.filename);
  assert.ok(statSync(path).size > 0, "expected a real tarball");
  checkFiles(dir, tar.files);
  console.log(`${tar.filename}: ${tar.files.length} files, ${tar.size} bytes`);
  return path;
}

function smoke(dest, env, version, tarballs) {
  const clientOnly = tarballs.length === 1;
  const cwd = join(dest, clientOnly ? "client" : "bundle");
  mkdirSync(cwd);
  writeFileSync(join(cwd, "package.json"), '{"private":true}');
  // Supply both unpublished tarballs to npm together. Don't rewrite the
  // bundle's dependency to a file: URL or link a working tree into the test.
  execFileSync("npm", ["install", "--engine-strict", "--ignore-scripts", "--no-audit", "--no-fund",
    "--no-save", "--package-lock=false", ...(clientOnly ? ["--offline"] : []), ...tarballs], { cwd, env, stdio: "inherit" });
  copyFileSync(join(root, "scripts", "installed-smoke.mjs"), join(cwd, "smoke.mjs"));
  execFileSync(process.execPath, ["smoke.mjs", version, clientOnly ? "client" : "bundle"], { cwd, env, stdio: "inherit", timeout: 15000 });
}

function main([mode, ...flags]) {
  const client = manifest(root);
  const bundle = manifest(app);
  checkVersions(client, bundle);
  if (mode === "guard") {
    const pkg = manifest(process.cwd());
    const release = `${pkg.name}@${pkg.version}`;
    if (process.env.DSH_NEOTUI_PUBLISH !== release) {
      throw new Error(`Publication blocked: explicit DSH_NEOTUI_PUBLISH=${release} required`);
    }
    execFileSync("npm", ["run", "test:rc"], { cwd: root, stdio: "inherit" });
    return;
  }
  assert.ok((mode === "check" && !flags.length) || (mode === "install" &&
    (!flags.length || (flags.length === 1 && flags[0] === "--client-only"))), "expected check or install [--client-only]");
  const dest = mkdtempSync(join(tmpdir(), "neotui-release-"));
  try {
    // Use a blank home/cache and no inherited DSH profile, tokens, NODE_PATH,
    // npm prefix, or user npmrc. Only the bundle smoke needs registry access.
    const env = { PATH: process.env.PATH, HOME: dest, DSH_HOME: join(dest, ".dsh"), npm_config_cache: join(dest, "cache") };
    const cli = pack(root, dest, env);
    const plugin = pack(app, dest, env);
    if (mode === "install") {
      smoke(dest, env, client.version, [cli]);
      if (!flags.includes("--client-only")) smoke(dest, env, client.version, [cli, plugin]);
    }
  } finally {
    rmSync(dest, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
