import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = fileURLToPath(new URL("..", import.meta.url));
const composePath = new URL("../deploy/production/docker-compose.yml", import.meta.url);
const dockerfilePath = new URL("../backend/Dockerfile", import.meta.url);
const storageKeys = new Set(["TEMP_DIR", "OUTPUT_DIR", "DIAGNOSTIC_SAMPLES_DIR"]);

function parseComposeServices(text) {
  const services = new Map();
  let inServices = false;
  let current;
  let section;
  for (const line of text.split("\n")) {
    if (/^services:\s*$/.test(line)) {
      inServices = true;
      continue;
    }
    if (inServices && /^\S/.test(line)) break;
    if (!inServices) continue;
    const service = line.match(/^  ([a-zA-Z0-9_-]+):\s*$/);
    if (service) {
      current = { environment: new Map(), volumes: [] };
      services.set(service[1], current);
      section = undefined;
      continue;
    }
    if (!current) continue;
    const child = line.match(/^    ([a-zA-Z0-9_-]+):\s*$/);
    if (child) {
      section = child[1];
      continue;
    }
    const env = line.match(/^      ([A-Z0-9_]+):\s*(.*?)\s*$/);
    if (section === "environment" && env) {
      current.environment.set(env[1], env[2].replace(/^["']|["']$/g, ""));
      continue;
    }
    const volume = line.match(/^      -\s*([^:#]+):(\/[^:]+)(?::[^:]*)?\s*$/);
    if (section === "volumes" && volume) {
      current.volumes.push({ source: volume[1].trim(), target: volume[2].trim() });
    }
  }
  return services;
}

function parseNamedVolumes(text) {
  const names = new Set();
  let inVolumes = false;
  for (const line of text.split("\n")) {
    if (/^volumes:\s*$/.test(line)) {
      inVolumes = true;
      continue;
    }
    if (inVolumes && /^\S/.test(line)) break;
    const name = inVolumes && line.match(/^  ([a-zA-Z0-9_-]+):\s*$/);
    if (name) names.add(name[1]);
  }
  return names;
}

test("every configured persistent storage root is mounted and pre-created", () => {
  const compose = readFileSync(composePath, "utf8");
  const dockerfile = readFileSync(dockerfilePath, "utf8");
  const services = parseComposeServices(compose);
  const namedVolumes = parseNamedVolumes(compose);
  assert.ok(services.size > 0, "production compose must define services");

  const mkdir = dockerfile.match(/^\s*mkdir -p ([^\n&]+)/m);
  assert.ok(mkdir, "Dockerfile must create persistent storage roots");
  const created = new Set(mkdir[1].trim().split(/\s+/));
  assert.match(dockerfile, /chown -R node:node [^\n]*\/data\b/,
    "Dockerfile must give the runtime user ownership of /data");

  for (const [name, service] of services) {
    for (const [key, value] of service.environment) {
      if (!storageKeys.has(key) || !value.startsWith("/")) continue;
      const mount = service.volumes.find((entry) => entry.target === value);
      assert.ok(mount, `${name}.${key}=${value} must have a matching volume mount`);
      assert.ok(namedVolumes.has(mount.source),
        `${name}.${key} source ${mount.source} must be a named volume`);
      assert.ok(created.has(value),
        `Dockerfile must pre-create ${value} for ${name}.${key}`);
    }
  }
});

test("production sample collection is configured on the persistent volume", () => {
  const text = readFileSync(composePath, "utf8");
  const services = parseComposeServices(text);
  for (const name of ["backend", "worker"]) {
    const service = services.get(name);
    assert.ok(service, `missing production service ${name}`);
    assert.equal(service.environment.get("DIAGNOSTIC_SAMPLES_DIR"), "/data/samples");
    assert.ok(service.volumes.some((entry) => entry.target === "/data/samples"),
      `${name} must mount /data/samples`);
  }
  assert.ok(readFileSync(dockerfilePath, "utf8").includes("/data/samples"),
    "Dockerfile must prepare the sample directory before the named volume is mounted");
});
