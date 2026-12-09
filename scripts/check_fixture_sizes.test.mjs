import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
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
    const ciResult = spawnSync(process.execPath, [script], {
      cwd: join(root, "backend"),
      env: { ...process.env, FIXTURE_ROOT: "tests/fixtures/" },
      encoding: "utf8",
    });
    assert.equal(ciResult.status, 0, ciResult.stderr);

    writeFileSync(join(root, "fixtures", "large.json"), "x".repeat(64 * 1024 + 1));
    execFileSync("git", ["add", "fixtures/large.json"], { cwd: root });
    const result = run("fixtures/");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /large\.json/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("keeps the audit inventory byte count synchronized", () => {
  const reportPath = fileURLToPath(new URL("../docs/agent-text-audit.md", import.meta.url));
  const report = readFileSync(reportPath, "utf8");
  const actualBytes = statSync(reportPath).size;
  const match = report.match(/`docs\/agent-text-audit\.md` \| ([0-9,]+) \|/);
  assert.ok(match, "audit inventory must list its own byte count");
  assert.equal(Number(match[1].replaceAll(",", "")), actualBytes);
});

test("keeps the markdown inventory complete and byte-accurate", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const reportPath = join(root, "docs", "agent-text-audit.md");
  const report = readFileSync(reportPath, "utf8");
  const listed = new Map();
  for (const [, file, bytes] of report.matchAll(/^\| `([^`]+\.md)` \| ([\d,]+) \|/gm)) {
    listed.set(file, Number(bytes.replaceAll(",", "")));
  }
  const discovered = new Map();
  function visit(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const absolute = join(directory, entry.name);
      if (entry.isDirectory()) visit(absolute);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
        const relativePath = relative(root, absolute);
        discovered.set(relativePath, statSync(absolute).size);
      }
    }
  }
  visit(root);

  assert.deepEqual([...listed.keys()].sort(), [...discovered.keys()].sort(), "audit inventory file set differs from repository markdown files");
  for (const [file, bytes] of discovered) {
    assert.equal(listed.get(file), bytes, `incorrect byte count for ${file}`);
  }
});

test("keeps ledger assertions about fixtures and public provenance grounded", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const fixturesRoot = join(root, "backend", "tests", "fixtures");
  const fixtures = readdirSync(fixturesRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(fixtures, ["broken", "page-frame-html", "standard-unencrypted", "wechat4x-main"]);

  const sanitizer = readFileSync(join(root, "backend", "internal", "report", "sanitize.go"), "utf8");
  const sourceBlock = sanitizer.match(/publicArtifactSources = map\[string\]struct\{\}\{([\s\S]*?)\n\t\}/);
  assert.ok(sourceBlock, "public artifact source allowlist is present");
  const sources = [...sourceBlock[1].matchAll(/"([^\"]+)"\s*:/g)].map((match) => match[1]).sort();
  assert.deepEqual(sources, ["fallback", "generated", "inferred", "manifest", "native", "runtime"]);
  const recoverySpec = readFileSync(join(root, "docs", "recovery-report-spec.md"), "utf8");
  const markerSection = recoverySpec.slice(recoverySpec.indexOf("来源标记："));
  const documentedSources = [...markerSection.matchAll(/^- `([^`]+)`/gm)].map((match) => match[1]).sort();
  assert.deepEqual(documentedSources, [...sources, "other"].sort(), "report spec provenance list differs from public vocabulary");
  assert.doesNotMatch(recoverySpec, /native-generated/);
});

test("validates fixture expectation files and declared statuses", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const fixturesRoot = join(root, "backend", "tests", "fixtures");
  const expectedStatuses = new Set(["completed", "partial", "failed"]);
  for (const fixture of readdirSync(fixturesRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory())) {
    const expectedDir = join(fixturesRoot, fixture.name, "expected");
    const assertionsPath = join(expectedDir, "assertions.json");
    const assertions = JSON.parse(readFileSync(assertionsPath, "utf8"));
    assert.ok(expectedStatuses.has(assertions.status), `${fixture.name} has invalid assertion status`);
    if (fixture.name !== "broken") {
      JSON.parse(readFileSync(join(expectedDir, "profile.json"), "utf8"));
      JSON.parse(readFileSync(join(expectedDir, "manifest.json"), "utf8"));
    }
  }
});

test("keeps inline local Markdown links resolvable", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const broken = [];
  function visit(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const absolute = join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(absolute);
        continue;
      }
      if (!entry.name.toLowerCase().endsWith(".md")) continue;
      const content = readFileSync(absolute, "utf8");
      for (const match of content.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
        const target = match[1];
        if (/^(?:[a-z]+:|#)/i.test(target)) continue;
        const pathname = decodeURIComponent(target.split("#", 1)[0]);
        const resolved = join(directory, pathname);
        try {
          statSync(resolved);
        } catch {
          broken.push(`${relative(root, absolute)} -> ${target}`);
        }
      }
    }
  }
  visit(root);
  assert.deepEqual(broken, [], `broken local Markdown links:\n${broken.join("\n")}`);
});
