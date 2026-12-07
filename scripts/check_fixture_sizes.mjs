#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";

const MAX_FIXTURE_BYTES = 64 * 1024;
const fixtureRoot = process.env.FIXTURE_ROOT ?? "backend/tests/fixtures/";
const files = execFileSync("git", ["ls-files", "-z", fixtureRoot], { encoding: "utf8" })
  .split("\0")
  .filter(Boolean);

if (files.length === 0) {
  console.error(`no tracked fixtures found under ${fixtureRoot}`);
  process.exit(1);
}

const oversized = files
  .map((path) => ({ path, size: statSync(path).size }))
  .filter(({ size }) => size > MAX_FIXTURE_BYTES);

if (oversized.length > 0) {
  for (const { path, size } of oversized) {
    console.error(`${path}: ${size} bytes exceeds ${MAX_FIXTURE_BYTES}`);
  }
  process.exit(1);
}
