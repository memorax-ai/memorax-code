import assert from "node:assert/strict";
import test from "node:test";
import {
  resolveWindowsCliInvocation,
  resolveWindowsNpmInvocation,
  selectWindowsCommandCandidate,
} from "../../dist/shared/windows-cli-invocation.js";

test("Backend Windows command discovery selects safe executable forms", () => {
  assert.equal(
    selectWindowsCommandCandidate(
      "codex",
      "C:\\bin\\codex\r\nC:\\bin\\codex.cmd\r\nC:\\bin\\codex.ps1\r\n",
    ),
    "C:\\bin\\codex.cmd",
  );
  assert.throws(
    () => selectWindowsCommandCandidate(
      "codex",
      "C:\\bin\\codex\r\nC:\\bin\\codex.ps1\r\n",
    ),
    /did not return a safe executable or command shim/,
  );
});

test("Backend resolves a Windows Codex shim through its Node entrypoint", () => {
  const cli = "C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js";
  assert.deepEqual(resolveWindowsCliInvocation("codex", ["app-server", "--stdio"], {
    platform: "win32",
    resolvedCommand: "C:\\npm\\codex.cmd",
    nodePath: "C:\\node.exe",
    env: {},
    existsSync: (candidate) => candidate === cli,
  }), {
    command: "C:\\node.exe",
    args: [cli, "app-server", "--stdio"],
  });
});

for (const [client, entrypoint] of [
  ["codebuddy", "@tencent-ai\\codebuddy-code\\bin\\codebuddy"],
  ["dsh", "@deepseek-ai\\dsh\\lib\\bin.js"],
]) {
  test("Backend resolves the Windows " + client + ".cmd shim through its Node entrypoint", () => {
    const cli = "C:\\npm\\node_modules\\" + entrypoint;
    const args = ["--version"];
    assert.deepEqual(resolveWindowsCliInvocation(client, args, {
      platform: "win32",
      resolvedCommand: "C:\\npm\\" + client + ".cmd",
      nodePath: "C:\\node.exe",
      env: {},
      existsSync: (candidate) => candidate === cli,
    }), { command: "C:\\node.exe", args: [cli, ...args] });
  });
}

test("Backend resolves the bare Windows WorkBuddy script through Node", () => {
  const cli = "C:\\WorkBuddy\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy";
  assert.deepEqual(resolveWindowsCliInvocation("codebuddy", ["--version"], {
    platform: "win32",
    resolvedCommand: cli,
    nodePath: "C:\\node.exe",
    env: {},
    existsSync: (candidate) => candidate === cli,
  }), {
    command: "C:\\node.exe",
    args: [cli, "--version"],
  });
});

test("Backend resolves Windows npm through the current Node executable", () => {
  const npmCli = "C:\\node\\node_modules\\npm\\bin\\npm-cli.js";
  assert.deepEqual(resolveWindowsNpmInvocation(
    ["uninstall", "-g", "@memorax/memorax-code"],
    { npm_execpath: npmCli },
    {
      platform: "win32",
      nodePath: "C:\\node\\node.exe",
      existsSync: (candidate) => candidate === npmCli,
    },
  ), {
    command: "C:\\node\\node.exe",
    args: [npmCli, "uninstall", "-g", "@memorax/memorax-code"],
  });
});

test("Backend Windows npm resolution fails closed without a JavaScript entrypoint", () => {
  assert.throws(
    () => resolveWindowsNpmInvocation(
      ["uninstall", "-g", "@memorax/memorax-code"],
      { npm_execpath: "C:\\node\\npm.cmd" },
      {
        platform: "win32",
        nodePath: "C:\\node\\node.exe",
        existsSync: (candidate) => candidate.endsWith("npm.cmd"),
      },
    ),
    /npm CLI JavaScript entrypoint.*MEMORAX_CODE_NPM_EXEC_PATH.*npm_execpath.*NPM_CLI_JS/,
  );
});

test("Backend skips a relative npm entrypoint even when the file exists", () => {
  const npmCli = "D:\\npm\\npm-cli.js";
  assert.deepEqual(resolveWindowsNpmInvocation(["--version"], {
    MEMORAX_CODE_NPM_EXEC_PATH: "relative\\npm-cli.js",
    npm_execpath: npmCli,
  }, {
    platform: "win32",
    nodePath: "C:\\node.exe",
    existsSync: () => true,
  }), { command: "C:\\node.exe", args: [npmCli, "--version"] });
});
