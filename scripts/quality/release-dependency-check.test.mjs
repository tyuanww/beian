import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const checker = fileURLToPath(new URL("../windows/release-dependency-check.mjs", import.meta.url));

test("release ignores an engine-incompatible optional branch and detects applicable missing packages", t => {
  const root = mkdtempSync(join(tmpdir(), "beian-release-deps-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (relative, data) => {
    const filename = join(root, relative);
    mkdirSync(dirname(filename), { recursive: true });
    writeFileSync(filename, JSON.stringify(data));
  };
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
  const engine = {
    version: "1.0.0",
    dependencies: { runtime: "1.0.0" },
    optionalDependencies: { fallback: "1.0.0", eligible: "1.0.0" },
  };
  const manifest = {
    dependencies: { engine: "1.0.0", required: "1.0.0" },
    devDependencies: { buildTool: "1.0.0" },
    optionalDependencies: { plugin: "1.0.0" },
  };
  write("package.json", manifest);
  write("apps/web/ui/package.json", {});
  write("apps/web/server/package.json", {});
  write("package-lock.json", { packages: {
    "": manifest,
    "node_modules/engine": engine,
    "node_modules/engine/node_modules/runtime": { version: "1.0.0", optional: true },
    "node_modules/fallback": {
      version: "1.0.0",
      optional: true,
      engines: { node: ">=999" },
      dependencies: { child: "1.0.0", runtime: "1.0.0" },
    },
    "node_modules/fallback/node_modules/child": { version: "1.0.0", optional: true },
    "node_modules/runtime": { version: "1.0.0", optional: true },
    "node_modules/plugin": {
      version: "1.0.0",
      optional: true,
      peerDependencies: { peer: "1.0.0", addon: "1.0.0" },
      peerDependenciesMeta: { addon: { optional: true } },
    },
    "node_modules/peer": { version: "1.0.0", optional: true },
    "node_modules/addon": { version: "1.0.0", optional: true },
    "node_modules/eligible": { version: "1.0.0", optional: true, engines: { node: ">=20" } },
    "node_modules/required": { version: "1.0.0" },
    "node_modules/buildTool": { version: "1.0.0", devOptional: true, engines: { node: ">=999" } },
    "node_modules/semver": { version: "1.0.0" },
  } });
  git("init", "-q");
  git("add", "package.json", "package-lock.json", "apps/web/ui/package.json", "apps/web/server/package.json");
  git("-c", "user.name=Release test", "-c", "user.email=release-test@example.invalid", "commit", "-qm", "Fixture");

  const stagedSemver = { version: "1.0.0", main: "index.js" };
  const installed = {
    "node_modules/engine": engine,
    "node_modules/semver": stagedSemver,
    "node_modules/plugin": { version: "1.0.0" },
  };
  write("node_modules/engine/package.json", engine);
  write("node_modules/semver/package.json", stagedSemver);
  write("node_modules/plugin/package.json", installed["node_modules/plugin"]);
  writeFileSync(join(root, "node_modules/semver/index.js"), 'throw new Error("staged semver executed")');
  write("node_modules/.package-lock.json", { packages: installed });
  const rejected = spawnSync(process.execPath, [checker, "installed", root, root, "HEAD"], { encoding: "utf8" });
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /missing:node_modules\/eligible.*missing:node_modules\/required/);
  assert.match(rejected.stderr, /missing:node_modules\/buildTool/);
  assert.match(rejected.stderr, /missing:node_modules\/engine\/node_modules\/runtime/);
  assert.match(rejected.stderr, /missing:node_modules\/peer/);
  assert.doesNotMatch(rejected.stderr, /missing:node_modules\/(runtime|addon)|fallback|staged semver executed/);

  for (const rel of [
    "node_modules/eligible",
    "node_modules/required",
    "node_modules/buildTool",
    "node_modules/engine/node_modules/runtime",
    "node_modules/peer",
  ]) {
    installed[rel] = { version: "1.0.0" };
    write(`${rel}/package.json`, installed[rel]);
  }
  write("node_modules/.package-lock.json", { packages: installed });
  const clean = spawnSync(process.execPath, [checker, "installed", root, root, "HEAD"], { encoding: "utf8" });
  assert.equal(clean.status, 0, clean.stderr);
  assert.match(clean.stdout, /^[0-9a-f]{64}\n$/);
});
