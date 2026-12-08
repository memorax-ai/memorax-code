import assert from "node:assert/strict";
import { chmod, copyFile, cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, win32 } from "node:path";
import { tmpdir } from "node:os";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";
import { stageAdapterCommon } from "./support/stage-package-fixture.mjs";

const packageRoot = await mkdtemp(join(tmpdir(), "memorax-codebuddy-resolver-"));
after(() => rm(packageRoot, { recursive: true, force: true }));
const libRoot = join(packageRoot, "lib");
const commonRoot = await stageAdapterCommon(packageRoot);
for (const name of ["resolve-codebuddy-command.mjs", "vscode-extension-command.mjs"]) {
  await copyFile(new URL(`../lib/${name}`, import.meta.url), join(libRoot, name));
}
const {
  defaultCodeBuddyHome,
  defaultWorkBuddyHome,
  resolveCodeBuddyCommand,
  resolveWorkBuddyCommand,
  ensureCodeBuddyCommandEnv,
  ensureWorkBuddyCommandEnv,
} = await import(
  pathToFileURL(join(libRoot, "resolve-codebuddy-command.mjs")).href
);
const common = await import(pathToFileURL(join(commonRoot, "clients", "codebuddy-command.mjs")).href);

test("CodeBuddy resolver honors an explicit command", () => {
  assert.deepEqual(resolveCodeBuddyCommand({
    env: { MEMORAX_CODE_CODEBUDDY_COMMAND: "/custom/codebuddy", PATH: "" },
  }), { command: "/custom/codebuddy", source: "configured" });
  const env = {
    CODEBUDDY_CLI_PATH: "/custom/codebuddy",
    WORKBUDDY_CODEBUDDY_PATH: "/custom/workbuddy",
    PATH: "",
  };
  assert.equal(ensureCodeBuddyCommandEnv({ env }).command, "/custom/codebuddy");
  assert.equal(ensureWorkBuddyCommandEnv({ env }).command, "/custom/workbuddy");
  assert.equal(env.MEMORAX_CODE_CODEBUDDY_COMMAND, "/custom/codebuddy");
  assert.equal(env.MEMORAX_CODE_WORKBUDDY_COMMAND, "/custom/workbuddy");
});

test("WorkBuddy resolver discovers its macOS bundle independently of CodeBuddy CLI", async () => {
  const root = join(packageRoot, "Applications");
  const command = join(root, "WorkBuddy.app", "Contents", "Resources", "app.asar.unpacked", "cli", "bin", "codebuddy");
  await mkdir(join(root, "WorkBuddy.app", "Contents", "Resources", "app.asar.unpacked", "cli", "bin"), { recursive: true });
  await writeFile(command, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await chmod(command, 0o755);
  assert.deepEqual(resolveWorkBuddyCommand({
    env: { PATH: "" },
    homeDir: root,
    applicationRoots: [root],
    platform: "darwin",
  }), { command, source: "app-bundled" });
  assert.equal(resolveCodeBuddyCommand({ env: { PATH: "", WORKBUDDY_CODEBUDDY_PATH: command } }).source, "unavailable");
  const cliRoot = join(packageRoot, "bin");
  await mkdir(cliRoot);
  await writeFile(join(cliRoot, "codebuddy"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  assert.deepEqual(resolveCodeBuddyCommand({ env: { PATH: cliRoot }, platform: "darwin" }), {
    command: join(cliRoot, "codebuddy"), source: "path",
  });
  assert.deepEqual(resolveWorkBuddyCommand({ env: { PATH: cliRoot }, applicationRoots: [root], platform: "darwin" }), {
    command, source: "app-bundled",
  });
});

test("CodeBuddy and WorkBuddy resolvers do not fall back to each other", () => {
  assert.equal(resolveCodeBuddyCommand({
    env: { PATH: "" },
    homeDir: "/nonexistent/memorax-codebuddy-home",
    applicationRoots: ["/nonexistent/Applications"],
    platform: "darwin",
  }).source, "unavailable");
  assert.equal(resolveWorkBuddyCommand({
    env: { MEMORAX_CODE_CODEBUDDY_COMMAND: "/custom/codebuddy", PATH: "" },
    applicationRoots: [],
    windowsRoots: [],
  }).source, "unavailable");
});

test("WorkBuddy resolver finds the Windows bundled script under LocalAppData Programs", () => {
  const root = "C:\\Users\\tester\\AppData\\Local\\Programs\\WorkBuddy";
  const command = `${root}\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy`;
  assert.deepEqual(resolveWorkBuddyCommand({
    env: { PATH: "" },
    platform: "win32",
    windowsRoots: [root],
    pathExists: (candidate) => candidate === command,
  }), { command, source: "app-bundled" });
  assert.equal(resolveCodeBuddyCommand({ env: { PATH: "", WORKBUDDY_CODEBUDDY_PATH: command } }).source, "unavailable");
});

test("CodeBuddy resolver shares home selection with the adapter runtime", () => {
  assert.equal(defaultCodeBuddyHome, common.defaultCodeBuddyHome);
  assert.equal(defaultWorkBuddyHome, common.defaultWorkBuddyHome);
});

test("CodeBuddy resolver loads checkout sources and requires a complete materialized package", async () => {
  const packages = join(packageRoot, "checkout", "packages");
  const lib = join(packages, "npm", "memorax-code", "lib");
  const checkoutCommon = join(packages, "ts", "memorax-code-adapter-common");
  await mkdir(lib, { recursive: true });
  await cp(join(libRoot, "memorax-code-adapter-common"), checkoutCommon, { recursive: true });
  for (const name of ["resolve-codebuddy-command.mjs", "vscode-extension-command.mjs"]) {
    await copyFile(join(libRoot, name), join(lib, name));
  }
  const resolver = pathToFileURL(join(lib, "resolve-codebuddy-command.mjs"));
  const source = await import(pathToFileURL(join(checkoutCommon, "src", "clients", "codebuddy-command.mjs")));
  assert.equal((await import(resolver)).defaultWorkBuddyHome, source.defaultWorkBuddyHome);

  await mkdir(join(lib, "memorax-code-adapter-common"));
  resolver.search = "?incomplete";
  await assert.rejects(import(resolver), { code: "ERR_MODULE_NOT_FOUND" });
});

test("WorkBuddy preserves Windows root and extension order for npm and Hook discovery", () => {
  const local = "C:\\users\\fixture\\local";
  const programs = "C:\\programs";
  const env = { LOCALAPPDATA: local, ProgramFiles: programs, "ProgramFiles(x86)": programs };
  const roots = [
    win32.join(local, "Programs", "WorkBuddy"), win32.join(local, "Programs", "CodeBuddy"),
    win32.join(local, "WorkBuddy"), win32.join(local, "CodeBuddy"),
    win32.join(programs, "WorkBuddy"), win32.join(programs, "CodeBuddy"),
  ];
  const candidates = (roots) => roots.flatMap((root) => ["codebuddy", "codebuddy.exe"].map((name) =>
    win32.join(root, "resources", "app.asar.unpacked", "cli", "bin", name)));
  const seen = [];
  const options = { env, homeDir: local, platform: "win32", pathExists(command, platform) {
    assert.equal(platform, "win32");
    seen.push(command);
    return false;
  } };
  assert.deepEqual(resolveWorkBuddyCommand(options), { command: "codebuddy", source: "unavailable" });
  assert.deepEqual(seen, candidates(roots));
  seen.length = 0;
  assert.throws(() => common.resolveHookCodeBuddyCommand({ ...options, client: "workbuddy" }), /unavailable/);
  assert.deepEqual(seen, candidates([...roots, ...roots.slice(-2)]));
});

test("WorkBuddy resolver discovers Windows versioned layouts in descending numeric order before legacy resources", () => {
  const root = "C:\\Users\\tester\\AppData\\Local\\Programs\\WorkBuddy";
  const versionsDir = `${root}\\versions`;
  const v51210 = `${versionsDir}\\5.12.10\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy`;
  const v5123 = `${versionsDir}\\5.12.3\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy`;
  const legacy = `${root}\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy`;
  const listDirectory = (dir) => (dir === versionsDir ? ["5.9.0", "5.12.3", "5.12.10", "latest", "..", "05.13.0"] : []);

  assert.deepEqual(resolveWorkBuddyCommand({
    env: { PATH: "" },
    platform: "win32",
    windowsRoots: [root],
    listDirectory,
    pathExists: (candidate) => candidate === v5123 || candidate === legacy || candidate === v51210,
  }), { command: v51210, source: "app-bundled" });

  assert.deepEqual(resolveWorkBuddyCommand({
    env: { PATH: "" },
    platform: "win32",
    windowsRoots: [root],
    listDirectory,
    pathExists: (candidate) => candidate === v5123 || candidate === legacy,
  }), { command: v5123, source: "app-bundled" });

  assert.equal(common.isWorkBuddyBundledCommand(v5123), true);
  assert.equal(common.isWorkBuddyBundledCommand(`${v5123}.exe`), true);
  assert.equal(common.isWorkBuddyBundledCommand(legacy), true);
  assert.equal(common.isWorkBuddyBundledCommand(`${versionsDir}\\latest\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy`), false);
  assert.equal(common.isWorkBuddyBundledCommand(`${versionsDir}\\..\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy`), false);
  assert.equal(common.isWorkBuddyBundledCommand(`${versionsDir}\\05.12.3\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy`), false);
});
