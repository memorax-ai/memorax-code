import assert from "node:assert/strict";
import test from "node:test";
import {
  managedServiceCommandLine,
  probeProcessCommandLine,
} from "../../../dist/lifecycle/backend/process.js";

const MANAGED_COMMAND = [
  '"C:\\Program Files\\nodejs\\node.exe"',
  '"C:\\package\\memorax-code-backend\\dist\\service-entrypoint.js"',
  "--memorax-code-backend-instance",
  "expected-instance",
].join(" ");

test("process ownership probes honor the remaining lifecycle budget before launching", () => {
  for (const platform of ["darwin", "win32"]) {
    const runtime = {
      platform, env: { SystemRoot: "C:\\Windows" }, timeoutMs: 25,
      spawnSync: (_command, _args, options) => {
        assert.equal(options.timeout, 25);
        return { status: 0, signal: null, stdout: MANAGED_COMMAND };
      },
    };
    assert.equal(probeProcessCommandLine(4242, runtime).status, "ok");
    assert.deepEqual(probeProcessCommandLine(4242, {
      ...runtime, timeoutMs: 0,
      spawnSync: () => assert.fail("an exhausted budget must not launch a process probe"),
    }), { status: "inconclusive", reason: "timeout", timeoutMs: 0, code: "ETIMEDOUT" });
  }
});

test("Windows process command probes use a bounded ten-second budget", () => {
  let invocation;
  const result = probeProcessCommandLine(4242, {
    env: { SystemRoot: "C:\\Windows" },
    platform: "win32",
    spawnSync: (command, args, options) => {
      invocation = { command, args, options };
      return {
        status: 0,
        signal: null,
        stdout: MANAGED_COMMAND,
      };
    },
  });

  assert.deepEqual(result, {
    status: "ok",
    commandLine: MANAGED_COMMAND,
  });
  assert.match(invocation.command, /powershell\.exe$/i);
  assert.equal(invocation.options.timeout, 10_000);
  assert.equal(invocation.options.killSignal, "SIGKILL");
  assert.equal(managedServiceCommandLine(result.commandLine, "expected-instance"), true);
});

test("process command probes preserve inconclusive failure reasons", async (t) => {
  const cases = [
    {
      name: "timeout",
      spawnResult: {
        status: null,
        signal: "SIGKILL",
        stdout: "",
        error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }),
      },
      expected: {
        status: "inconclusive",
        reason: "timeout",
        timeoutMs: 10_000,
        code: "ETIMEDOUT",
        signal: "SIGKILL",
      },
    },
    {
      name: "spawn error",
      spawnResult: {
        status: null,
        signal: null,
        stdout: "",
        error: Object.assign(new Error("missing executable"), { code: "ENOENT" }),
      },
      expected: {
        status: "inconclusive",
        reason: "spawn_error",
        timeoutMs: 10_000,
        code: "ENOENT",
      },
    },
    {
      name: "nonzero exit",
      spawnResult: {
        status: 3,
        signal: null,
        stdout: "",
      },
      expected: {
        status: "inconclusive",
        reason: "nonzero_exit",
        timeoutMs: 10_000,
        exitCode: 3,
      },
    },
    {
      name: "terminated",
      spawnResult: {
        status: null,
        signal: "SIGTERM",
        stdout: "",
      },
      expected: {
        status: "inconclusive",
        reason: "terminated",
        timeoutMs: 10_000,
        signal: "SIGTERM",
      },
    },
    {
      name: "empty output",
      spawnResult: {
        status: 0,
        signal: null,
        stdout: " \r\n",
      },
      expected: {
        status: "not_found",
      },
    },
  ];

  for (const entry of cases) {
    await t.test(entry.name, () => {
      const result = probeProcessCommandLine(4242, {
        env: { SystemRoot: "C:\\Windows" },
        platform: "win32",
        spawnSync: () => entry.spawnResult,
      });
      assert.deepEqual(result, entry.expected);
    });
  }
});

test("Windows process command probes report unavailable PowerShell without spawning", () => {
  let spawned = false;
  const result = probeProcessCommandLine(4242, {
    env: {},
    platform: "win32",
    spawnSync: () => {
      spawned = true;
      throw new Error("must not spawn");
    },
  });

  assert.deepEqual(result, {
    status: "inconclusive",
    reason: "powershell_unavailable",
    timeoutMs: 10_000,
  });
  assert.equal(spawned, false);
});

test("non-Linux POSIX process command probes retain the two-second budget", () => {
  let command;
  let timeout;
  const result = probeProcessCommandLine(4242, {
    platform: "darwin",
    spawnSync: (invokedCommand, _args, options) => {
      command = invokedCommand;
      timeout = options.timeout;
      return {
        status: 0,
        signal: null,
        stdout: "/usr/bin/node /package/memorax-code-backend/dist/service-entrypoint.js --memorax-code-backend-instance expected-instance",
      };
    },
  });

  assert.equal(result.status, "ok");
  assert.equal(command, "ps");
  assert.equal(timeout, 2_000);
});

test("Linux process command probes read the kernel argv without spawning ps", () => {
  let requestedPath;
  let spawned = false;
  const result = probeProcessCommandLine(4242, {
    platform: "linux",
    readFileSync: (path) => {
      requestedPath = path;
      return Buffer.from([
        "/usr/bin/node",
        "/package/memorax-code-backend/dist/service-entrypoint.js",
        "--memorax-code-backend-instance",
        "expected-instance",
        "",
      ].join("\0"));
    },
    spawnSync: () => {
      spawned = true;
      throw new Error("must not spawn");
    },
  });

  assert.deepEqual(result, {
    status: "ok",
    commandLine: "/usr/bin/node /package/memorax-code-backend/dist/service-entrypoint.js --memorax-code-backend-instance expected-instance",
  });
  assert.equal(requestedPath, "/proc/4242/cmdline");
  assert.equal(spawned, false);
  assert.equal(managedServiceCommandLine(result.commandLine, "expected-instance"), true);
});

test("Linux process command probes fail closed when procfs is unavailable", () => {
  const result = probeProcessCommandLine(4242, {
    platform: "linux",
    readFileSync: () => {
      throw Object.assign(new Error("procfs unavailable"), { code: "ENOENT" });
    },
  });

  assert.deepEqual(result, {
    status: "inconclusive",
    reason: "read_error",
    timeoutMs: 2_000,
    code: "ENOENT",
  });
});

test("Linux process command probes reject an empty kernel argv", () => {
  for (const commandLine of [Buffer.alloc(0), Buffer.from("\0")]) {
    const result = probeProcessCommandLine(4242, {
      platform: "linux",
      readFileSync: () => commandLine,
    });

    assert.deepEqual(result, { status: "not_found" });
  }
});
