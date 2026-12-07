import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

function makeRepo() {
  const root = mkdtempSync(join(tmpdir(), "fixture-size-guard-"));
  mkdirSync(join(root, "fixtures"));
  execFileSync("git", ["init", "-q"], { cwd: root });
  return root;
}

test("rejects empty fixture selections and oversized tracked fixtures", () => {
  const root = makeRepo();
  const script = fileURLToPath(new URL("./check_fixture_sizes.mjs", import.meta.url));
  const run = (fixtureRoot) => spawnSync(process.execPath, [script], {
    cwd: root,
    env: { ...process.env, FIXTURE_ROOT: fixtureRoot },
    encoding: "utf8",
  });

  try {
    writeFileSync(join(root, "fixtures", "small.json"), "{}");
    execFileSync("git", ["add", "fixtures/small.json"], { cwd: root });
    assert.equal(run("fixtures/").status, 0);
    assert.equal(run("missing/").status, 1);

    const defaultDir = join(root, "backend", "tests", "fixtures");
    mkdirSync(defaultDir, { recursive: true });
    writeFileSync(join(defaultDir, "sample.json"), "{}");
    execFileSync("git", ["add", "backend/tests/fixtures/sample.json"], { cwd: root });
    const defaultEnv = { ...process.env };
    delete defaultEnv.FIXTURE_ROOT;
    const defaultResult = spawnSync(process.execPath, [script], {
      cwd: root,
      env: defaultEnv,
      encoding: "utf8",
    });
    assert.equal(defaultResult.status, 0, defaultResult.stderr);

    writeFileSync(join(root, "fixtures", "large.json"), "x".repeat(64 * 1024 + 1));
    execFileSync("git", ["add", "fixtures/large.json"], { cwd: root });
    const result = run("fixtures/");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /large\.json/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
