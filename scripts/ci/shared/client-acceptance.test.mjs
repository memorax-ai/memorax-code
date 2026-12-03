import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { CHANNELS, MANIFEST, deduplicateMatrix, npmMatrix, macosSerialPlan, pinNodeVersions, readAcceptance, readNodeVersions, runCli, validateAcceptance, validateNodeVersions, validateProvenance, verifyNpm } from "./client-acceptance.mjs";

const SCRIPT = fileURLToPath(new URL("./client-acceptance.mjs", import.meta.url));
const ROOT = new URL("../../../", import.meta.url);
const manifest = JSON.parse(await readFile(MANIFEST, "utf8"));
const workflow = (await readFile(new URL(".github/workflows/macos-codex-install.yml", ROOT), "utf8")).replaceAll("\r\n", "\n");
const NPM = ["codex", "opencode", "claude", "codebuddy"];
const PLATFORMS = ["ubuntu-24.04", "macos-15", "windows-2025"];

async function temporary(t) {
  const root = await mkdtemp(join(tmpdir(), "client-acceptance-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

// A stand-in for `npm view` that answers from dist.json beside it and logs each call; no test reaches the registry.
async function fakeNpm(root, dist) {
  const script = join(root, "npm.mjs");
  await writeFile(script, `import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(new URL("./calls.jsonl", import.meta.url), JSON.stringify(args) + "\\n");
const answer = JSON.parse(readFileSync(new URL("./dist.json", import.meta.url), "utf8"))[args[1]];
if (answer === undefined) process.exit(1);
process.stdout.write(typeof answer === "string" ? answer : JSON.stringify(answer));
`);
  await writeFile(join(root, "dist.json"), JSON.stringify(dist));
  return { npm: [process.execPath, script], calls: async () => (await readFile(join(root, "calls.jsonl"), "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line)) };
}

const recorded = (section) => Object.fromEntries(CHANNELS.map((channel) => [`${section.package}@${section[channel].version}`,
  { "dist.integrity": section[channel].integrity, "dist.shasum": section[channel].shasum }]));

test("the manifest pins a baseline and an accepted release of every native client, each cited by a run that passed it", () => {
  for (const client of [...NPM, "cursor", "workbuddy"]) {
    const section = readAcceptance(client);
    assert.deepEqual(validateAcceptance(client, structuredClone(manifest)), section);
    assert.ok(Object.isFrozen(section) && CHANNELS.every((channel) => Object.isFrozen(section[channel])), client);
  }
  assert.deepEqual(Object.keys(manifest.clients).sort(), [...NPM, "cursor", "workbuddy"].sort());
});

test("PR keeps accepted probe on three OSes and baseline probe on Ubuntu only", () => {
  for (const client of NPM) {
    const section = readAcceptance(client), rows = npmMatrix(client, section).include;
    assert.ok(rows.length >= 3 && rows.length <= 4);
    assert.deepEqual(rows.filter((row) => row.channel.split("+").includes("accepted")).map((row) => [row.os, row.node, row.profile]),
      PLATFORMS.map((os) => [os, "24", "probe"]));
    assert.deepEqual(rows.filter((row) => row.channel.split("+").includes("baseline")).map((row) => [row.os, row.node, row.profile]), [["ubuntu-24.04", "24", "probe"]]);
    assert.ok(rows.every((row) => row.nodeVersion === manifest.node[row.node]));
  }
});
test("release never blocks on latest and retains baseline minimum Node even for identical versions", () => {
  for (const client of NPM) {
    const section = structuredClone(readAcceptance(client)); section.accepted = structuredClone(section.baseline);
    const rows = npmMatrix(client, section, manifest.node, { mode: "release" }).include;
    assert.equal(rows.length, 4);
    assert.ok(rows.every((row) => row.channel !== "latest"));
    assert.deepEqual(rows.filter((row) => row.channel === "baseline").map((row) => [row.os, row.node, row.profile]),
      [["ubuntu-24.04", client === "claude" ? "22" : "20", "probe"]]);
  }
  assert.throws(() => npmMatrix("cursor", {}, manifest.node));
  assert.throws(() => npmMatrix("codex", readAcceptance("codex"), manifest.node, { mode: "invalid" }));
});
test("matrix deduplication requires identical version, source, OS, Node and profile", () => {
  const baseline = { channel: "baseline", os: "ubuntu-24.04", node: "24", profile: "probe", version: "1.2.3", integrity: "sha512-one", shasum: "one" };
  const source = (row) => [row.version, row.package, row.registry, row.integrity, row.shasum];
  assert.equal(deduplicateMatrix([baseline, { ...baseline, channel: "accepted" }], source)[0].channel, "baseline+accepted");
  for (const patch of [{ version: "1.2.4" }, { package: "another-package" }, { registry: "https://another-registry.example" }, { integrity: "sha512-two" }, { shasum: "two" }, { os: "macos-15" }, { node: "20" }, { profile: "full" }]) {
    assert.equal(deduplicateMatrix([baseline, { ...baseline, channel: "accepted", ...patch }], source).length, 2);
  }
});

test("each Node major is pinned to one exact release, and .node-version and the Cursor App images name the pinned releases", async () => {
  const nodes = readNodeVersions();
  assert.ok(Object.isFrozen(nodes));
  assert.deepEqual(nodes, manifest.node);
  assert.deepEqual(validateNodeVersions(manifest), nodes);
  assert.deepEqual(Object.keys(nodes), ["20", "22", "24"]);
  for (const [major, version] of Object.entries(nodes)) assert.match(version, new RegExp(`^${major}\\.\\d+\\.\\d+$`));
  assert.equal(await readFile(new URL(".node-version", ROOT), "utf8"), `${manifest.node["24"]}\n`);
  // The Cursor App Linux container runs the same releases: each base image is the pinned release's tag at a digest.
  const { baseImages } = JSON.parse(await readFile(new URL("scripts/fixtures/cursor-app/provenance.json", ROOT), "utf8"));
  assert.deepEqual(Object.keys(baseImages), ["22", "24"]);
  for (const [major, image] of Object.entries(baseImages)) {
    assert.match(image, new RegExp(`^node:${nodes[major].replaceAll(".", "\\.")}-bookworm@sha256:[a-f0-9]{64}$`), major);
  }
});

// Matrix jobs install their cell's pinned release and every other job the release in .node-version; none checks for a newer
// release or restores a cache.
test("every setup-node installs a pinned Node release", async () => {
  const ci = (await readFile(new URL(".github/workflows/ci.yml", ROOT), "utf8")).replaceAll("\r\n", "\n");
  const pinned = (node) => `        with:\n          ${node}\n          package-manager-cache: false\n`;
  const reusable = await readFile(new URL(".github/workflows/cli-native-probe.yml", ROOT), "utf8");
  for (const source of [workflow, ci, reusable]) {
    const blocks = source.split(/^      - uses: actions\/setup-node@\S+\n/m).slice(1).map((step) => step.match(/^(?: {8}.*\n)*/)[0]);
    assert.ok(blocks.length > 0);
    for (const block of blocks) assert.ok([pinned("node-version: ${{ matrix.nodeVersion }}"), pinned("node-version-file: .node-version")].includes(block));
  }
});

test("a missing, extra or malformed Node pin fails before any lookup, and so does a cell on an unpinned major", async (t) => {
  const root = await temporary(t);
  const cases = [(m) => { delete m.node; }, (m) => { m.node = [m.node["24"]]; }, (m) => { delete m.node["22"]; },
    (m) => { m.node["18"] = "18.20.8"; }, (m) => { m.node["24"] = m.node["22"]; }, (m) => { m.node["24"] = "24"; },
    (m) => { m.node["24"] = `v${m.node["24"]}`; }, (m) => { m.node["24"] = `${m.node["24"]}-rc.1`; }, (m) => { m.node["20"] = 20.2; },
    (m) => { m.node["20"] = [m.node["20"]]; }];
  for (const [index, change] of cases.entries()) {
    const file = join(root, `node-${index}.json`);
    const copy = structuredClone(manifest);
    change(copy);
    await writeFile(file, JSON.stringify(copy));
    assert.throws(() => readNodeVersions(file), { code: "CLIENT_ACCEPTANCE_NODE_INVALID" }, String(index));
    assert.throws(() => validateNodeVersions(copy), { code: "CLIENT_ACCEPTANCE_NODE_INVALID" }, String(index));
  }
  await writeFile(join(root, "null.json"), "null");
  assert.throws(() => readNodeVersions(join(root, "null.json")), { code: "CLIENT_ACCEPTANCE_NODE_INVALID" });
  assert.throws(() => readNodeVersions(join(root, "missing.json")), { code: "CLIENT_ACCEPTANCE_UNREADABLE" });
  // The command reads the pins before the registry lookup: a broken section writes no matrix and asks the registry nothing.
  const lookups = await fakeNpm(await temporary(t), recorded(readAcceptance("codex")));
  const output = join(root, "output");
  await assert.rejects(runCli(["npm-matrix", "codex"], { env: { GITHUB_OUTPUT: output }, npm: lookups.npm, file: join(root, "node-0.json") }),
    { code: "CLIENT_ACCEPTANCE_NODE_INVALID" });
  await assert.rejects(lookups.calls(), { code: "ENOENT" });
  await assert.rejects(readFile(output), { code: "ENOENT" });
  const nodes = readNodeVersions();
  assert.deepEqual(pinNodeVersions([{ os: "macos-15", node: "22" }], nodes), [{ os: "macos-15", node: "22", nodeVersion: nodes["22"] }]);
  for (const node of ["18", undefined, "toString", 24]) {
    assert.throws(() => pinNodeVersions([{ os: "macos-15", node }], nodes), { code: "CLIENT_ACCEPTANCE_NODE_INVALID" }, String(node));
  }
});

test("a missing client, channel or record, an unreadable manifest and an invalid entry all fail", async (t) => {
  const root = await temporary(t);
  const cases = [
    ["codex", "{", "CLIENT_ACCEPTANCE_UNREADABLE"],
    ["codex", (m) => { m.schemaVersion = 1; }, "CLIENT_ACCEPTANCE_INVALID"],
    ["codex", (m) => { delete m.clients.codex; }, "CLIENT_ACCEPTANCE_CLIENT_MISSING"],
    ["toString", () => {}, "CLIENT_ACCEPTANCE_CLIENT_MISSING"],
    ["codex", (m) => { delete m.clients.codex.accepted; }, "CLIENT_ACCEPTANCE_CHANNEL_MISSING"],
    ["cursor", (m) => { m.clients.cursor.baseline = null; }, "CLIENT_ACCEPTANCE_CHANNEL_MISSING"],
    ["workbuddy", (m) => { m.clients.workbuddy.accepted.platforms = {}; }, "CLIENT_ACCEPTANCE_CHANNEL_MISSING"],
    ...[...NPM, "cursor", "workbuddy"].map((client) => [client, (m) => { m.clients[client].unknown = {}; }, "CLIENT_ACCEPTANCE_INVALID"]),
    ...["runs", "gaps"].map((key) => ["codex", (m) => { m[key] = {}; }, "CLIENT_ACCEPTANCE_INVALID"]),
    ["codex", (m) => { m.clients.codex.deferred = []; }, "CLIENT_ACCEPTANCE_INVALID"],
    ["codex", (m) => { m.clients.codex.accepted.acceptance = []; }, "CLIENT_ACCEPTANCE_INVALID"],
    ...["codex", "cursor", "workbuddy"].flatMap((client) => [
      undefined, {}, { candidateSha: "main" }, { candidateSha: ["a".repeat(40)] }, { candidateSha: "a".repeat(40) + "\n" }, { platforms: [] }, { platforms: ["ubuntu-24.04", "ubuntu-24.04"] },
      { platforms: ["unverified"] }, { reportSource: "" }, { reportSource: "run:1/1\nprivate" }, { reportSource: "https://user:secret@example.invalid" }, { unknown: true },
    ].map((patch) => [client, (m) => {
      const entry = client === "workbuddy" ? m.clients[client].accepted.platforms["darwin-arm64"] : m.clients[client].accepted;
      entry.provenance = patch === undefined ? undefined : Object.keys(patch).length ? { ...entry.provenance, ...patch } : {};
    }, "CLIENT_ACCEPTANCE_INVALID"])),
    // npm entries name the exact package, registry, version and integrity.
    ["codex", (m) => { m.clients.codex.accepted.tag = "latest"; }, "CLIENT_ACCEPTANCE_INVALID"],
    ["codex", (m) => { m.clients.codex.package = "@openai/codex-fork"; }, "CLIENT_ACCEPTANCE_INVALID"],
    ["codex", (m) => { m.clients.codex.registry = "https://registry.example.invalid/"; }, "CLIENT_ACCEPTANCE_INVALID"],
    ["codex", (m) => { m.clients.codex.accepted.version = "latest"; }, "CLIENT_ACCEPTANCE_INVALID"],
    ["codex", (m) => { m.clients.codex.accepted.integrity = `sha1-${"A".repeat(27)}=`; }, "CLIENT_ACCEPTANCE_INVALID"],
    ["codex", (m) => { delete m.clients.codex.accepted.shasum; }, "CLIENT_ACCEPTANCE_INVALID"],
    ["codex", (m) => { m.clients.codex.accepted.version = m.clients.codex.baseline.version; }, "CLIENT_ACCEPTANCE_INVALID"],
  ];
  for (const [index, [client, change, code]] of cases.entries()) {
    const file = join(root, `manifest-${index}.json`);
    const copy = structuredClone(manifest);
    if (typeof change === "function") change(copy);
    await writeFile(file, typeof change === "string" ? change : JSON.stringify(copy));
    assert.throws(() => readAcceptance(client, file), { code }, `${index}: ${client}`);
    if (typeof change === "function") assert.throws(() => validateAcceptance(client, copy), { code }, `${index}: ${client}`);
  }
  assert.throws(() => readAcceptance("codex", join(root, "missing.json")), { code: "CLIENT_ACCEPTANCE_UNREADABLE" });
});

test("the registry must serve each pinned npm version with its recorded integrity", async (t) => {
  const section = readAcceptance("codex");
  const matching = await fakeNpm(await temporary(t), recorded(section));
  await verifyNpm(section, { npm: matching.npm });
  assert.deepEqual(await matching.calls(), CHANNELS.map((channel) => ["view", `@openai/codex@${section[channel].version}`,
    "dist.integrity", "dist.shasum", "--json", "--registry=https://registry.npmjs.org/"]));
  const accepted = `@openai/codex@${section.accepted.version}`;
  for (const [answer, code] of [[{ ...recorded(section)[accepted], "dist.shasum": "0".repeat(40) }, "CLIENT_ACCEPTANCE_INTEGRITY_MISMATCH"],
    [{ "dist.shasum": section.accepted.shasum }, "CLIENT_ACCEPTANCE_INTEGRITY_MISMATCH"],
    [undefined, "CLIENT_ACCEPTANCE_LOOKUP_FAILED"], ["not json", "CLIENT_ACCEPTANCE_LOOKUP_FAILED"]]) {
    const { npm } = await fakeNpm(await temporary(t), { ...recorded(section), [accepted]: answer });
    await assert.rejects(verifyNpm(section, { npm }), { code });
  }
});

test("the command writes the pinned matrix and summary only after both versions are verified, and never falls back", async (t) => {
  const root = await temporary(t);
  const section = readAcceptance("opencode");
  const { npm } = await fakeNpm(root, recorded(section));
  const env = { GITHUB_OUTPUT: join(root, "output"), GITHUB_STEP_SUMMARY: join(root, "summary") };
  const matrix = await runCli(["npm-matrix", "opencode"], { env, npm });
  assert.deepEqual(matrix, npmMatrix("opencode", section));
  assert.equal(await readFile(env.GITHUB_OUTPUT, "utf8"), `matrix=${JSON.stringify(matrix)}\n`);
  const summary = await readFile(env.GITHUB_STEP_SUMMARY, "utf8");
  assert.ok(summary.includes(`baseline **${section.baseline.version}**, accepted **${section.accepted.version}**`));
  assert.match(summary, /no latest lookup and no version fallback/);
  // A failed verification writes no matrix, so no native job can start from another version.
  const failed = await temporary(t);
  const mismatched = await fakeNpm(failed, { ...recorded(section),
    [`opencode-ai@${section.accepted.version}`]: { "dist.integrity": section.baseline.integrity, "dist.shasum": section.baseline.shasum } });
  const outputs = { GITHUB_OUTPUT: join(failed, "output"), GITHUB_STEP_SUMMARY: join(failed, "summary") };
  await assert.rejects(runCli(["npm-matrix", "opencode"], { env: outputs, npm: mismatched.npm }), { code: "CLIENT_ACCEPTANCE_INTEGRITY_MISMATCH" });
  for (const file of Object.values(outputs)) await assert.rejects(readFile(file), { code: "ENOENT" });
  for (const args of [[], ["npm-matrix"], ["npm-matrix", "cursor"], ["npm-matrix", "codex", "extra"], ["resolve", "codex"]]) {
    await assert.rejects(runCli(args, { env: {}, npm }), { code: "CLIENT_ACCEPTANCE_ARGUMENTS_INVALID" }, args.join(" "));
  }
  const cli = spawnSync(process.execPath, [SCRIPT, "npm-matrix", "workbuddy"], { encoding: "utf8", timeout: 10_000,
    env: { PATH: process.env.PATH, GITHUB_OUTPUT: join(root, "cli-output") } });
  assert.equal(cli.status, 1);
  assert.equal(cli.stdout, "");
  assert.match(cli.stderr, /^CLIENT_ACCEPTANCE_ARGUMENTS_INVALID: the pinned client inputs were not verified; no latest lookup or fallback\.\n$/);
  await assert.rejects(readFile(join(root, "cli-output")), { code: "ENOENT" });
});


test("non-macOS matrices and the ordered serial plan partition every CLI accepted unit", () => {
  for (const mode of ["pr", "release"]) for (const client of NPM) {
    const section = readAcceptance(client);
    const all = npmMatrix(client, section, manifest.node, { mode }).include;
    const non = npmMatrix(client, section, manifest.node, { mode, osScope: "non-macos" }).include;
    const mac = npmMatrix(client, section, manifest.node, { mode, osScope: "macos" }).include;
    assert.equal(non.length + mac.length, all.length);
    assert.ok(non.every((row) => row.os !== "macos-15")); assert.equal(mac.length, 1);
    assert.deepEqual(macosSerialPlan({ selectedClients: [client], mode }), mac);
    const same = structuredClone(section); same.accepted = structuredClone(same.baseline);
    const merged = npmMatrix(client, same, manifest.node, { mode }).include;
    assert.equal(merged.filter((row) => row.channel === "baseline+accepted").length, 1);
    if (mode === "release") assert.ok(merged.some((row) => row.channel === "baseline" && row.node === (client === "claude" ? "22" : "20")));
  }
  assert.deepEqual(macosSerialPlan({ selectedClients: ["codebuddy", "codex"] }).map((row) => row.client), ["codex", "codebuddy"]);
  assert.throws(() => macosSerialPlan({ selectedClients: ["cursor"] }));
  assert.throws(() => npmMatrix("codex", readAcceptance("codex"), manifest.node, { osScope: "unknown" }));
});

test("Schema v2 enforces embedded provenance without the historical ledger or desktop Cursor pins, and accepts future promotions", async (t) => {
  assert.equal(manifest.schemaVersion, 2);
  assert.deepEqual(Object.keys(manifest).sort(), ["clients", "node", "schemaVersion"]);
  for (const client of NPM) {
    for (const channel of CHANNELS) {
      const provenance = validateProvenance(manifest.clients[client][channel].provenance);
      assert.deepEqual(provenance.platforms, PLATFORMS, `${client}.${channel}`);
    }
  }
  for (const channel of CHANNELS) {
    assert.deepEqual(Object.keys(manifest.clients.cursor[channel].platforms), ["linux-x64"]);
    assert.deepEqual(validateProvenance(manifest.clients.cursor[channel].provenance).platforms, ["ubuntu-24.04"]);
    for (const [platform, os] of [["linux-x64-deb", "ubuntu-24.04"], ["darwin-arm64", "macos-15"], ["win32-x64-user", "windows-2025"]]) {
      assert.deepEqual(validateProvenance(manifest.clients.workbuddy[channel].platforms[platform].provenance).platforms, [os]);
    }
  }
  assert.doesNotMatch(JSON.stringify(manifest), /"(?:runs|gaps|deferred|acceptance)":/);
  // Future promotions update version, integrity, shasum and provenance without breaking Schema v2 contracts.
  const root = await temporary(t);
  const promoted = structuredClone(manifest);
  promoted.clients.codex.accepted = {
    version: "99.0.0",
    integrity: `sha512-${"A".repeat(86)}==`,
    shasum: "c".repeat(40),
    provenance: { candidateSha: "d".repeat(40), platforms: PLATFORMS, reportSource: "run:9876543210/1" },
  };
  const file = join(root, "promoted.json");
  await writeFile(file, JSON.stringify(promoted));
  const accepted = readAcceptance("codex", file).accepted;
  assert.equal(accepted.version, "99.0.0");
  assert.deepEqual(validateProvenance(accepted.provenance).platforms, PLATFORMS);
});

test("Node-only consumers reject retired manifest schema and ledger fields", async (t) => {
  const root = await temporary(t);
  for (const patch of [{ schemaVersion: 1 }, { runs: {} }, { gaps: [] }]) {
    const file = join(root, "manifest.json");
    await writeFile(file, JSON.stringify({ ...manifest, ...patch }));
    assert.throws(() => readNodeVersions(file), { code: "CLIENT_ACCEPTANCE_INVALID" });
  }
});
