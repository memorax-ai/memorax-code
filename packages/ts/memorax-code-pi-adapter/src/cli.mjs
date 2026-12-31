#!/usr/bin/env node
import { resolveBackendConnection } from "../../memorax-code-adapter-common/src/backend-connection.mjs";
import { backendHealthy } from "../../memorax-code-adapter-common/src/hooks/ensure-backend-runner.mjs";
import { defaultMemoraxCodeHome, nonBlankPath } from "./adapter-paths.mjs";
import { readPiAdapterStatus } from "./config.mjs";

const usage = "Usage: memorax-code-pi [status|doctor] [--pi-home DIR] [--memorax-code-home DIR] [--backend-url URL] [--backend-token-env NAME] [--json]";
const lifecycle = "To install or repair Pi, check memorax-code status first. "
  + "Include Pi and every client you want to keep in start --clients. Omitted clients are disabled. "
  + "For Cursor and Pi, run memorax-code start --clients cursor,pi. For Pi alone, run memorax-code start --clients pi. "
  + "Use memorax-code stop --clients pi to disable Pi.";

try {
  const args = process.argv.slice(2);
  const command = args[0] && !args[0].startsWith("-") ? args.shift() : "status";
  if (command === "help" || args.includes("--help")) console.log(usage + "\n" + lifecycle);
  else {
    if (!["status", "doctor"].includes(command)) throw new Error(`Unknown command: ${command}. ${lifecycle}`);
    const values = {};
    let json = false;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === "--json") { json = true; continue; }
      if (!["--pi-home", "--memorax-code-home", "--backend-url", "--backend-token-env"].includes(arg)) throw new Error(`Unknown option: ${arg}`);
      const value = nonBlankPath(args[++i]);
      if (!value || value.startsWith("--")) throw new Error(`${arg} requires a value`);
      values[arg] = value;
    }
    const memoraxCodeHome = values["--memorax-code-home"] ?? defaultMemoraxCodeHome();
    const status = await readPiAdapterStatus({ memoraxCodeHome, piHome: values["--pi-home"] });
    const ready = status.ok && status.installed && status.enabled;
    let result = { ...status, ok: ready };
    if (command === "doctor") {
      const backendUrl = values["--backend-url"];
      if (backendUrl && !/^https?:$/.test(new URL(backendUrl).protocol)) throw new Error("--backend-url requires an HTTP(S) URL");
      const connection = resolveBackendConnection({ memoraxCodeHome, backendUrl });
      if (values["--backend-token-env"]) connection.token = process.env[values["--backend-token-env"]];
      const backend = { ok: await backendHealthy(connection, 5000) };
      result = { action: "doctor", ok: ready && backend.ok, status, backend };
    }
    if (json) console.log(JSON.stringify(result, null, 2));
    else {
      console.log(`${command}: ${result.ok ? "ok" : "needs attention"}\nPi home: ${status.piHome}\nExtension: ${status.piExtension?.status ?? status.reason}\nSkill: ${status.piSkills?.status ?? status.reason}`);
      if (command === "doctor") console.log(`Backend: ${result.backend.ok ? "healthy" : "unreachable"}`);
      if (!ready) console.log(lifecycle);
      else if (!status.runtimeObserved) console.log("Start or reload a Pi session to observe this generation.");
    }
    process.exitCode = result.ok ? 0 : 1;
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
