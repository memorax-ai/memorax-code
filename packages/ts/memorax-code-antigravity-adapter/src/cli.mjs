#!/usr/bin/env node
import { resolveBackendConnection } from "../../memorax-code-adapter-common/src/backend-connection.mjs";
import { backendHealthy } from "../../memorax-code-adapter-common/src/hooks/ensure-backend-runner.mjs";
import { defaultMemoraxCodeHome, nonBlankPath } from "./adapter-paths.mjs";
import { readAntigravityAdapterStatus } from "./config.mjs";

const usage = "Usage: memorax-code-antigravity [status|doctor] [--antigravity-home DIR] [--memorax-code-home DIR] [--backend-url URL] [--backend-token-env NAME] [--json]";
const lifecycle = "Use memorax-code start --clients antigravity to install or repair the integration; use memorax-code stop --clients antigravity to disable it.";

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
      if (!["--antigravity-home", "--memorax-code-home", "--backend-url", "--backend-token-env"].includes(arg)) throw new Error(`Unknown option: ${arg}`);
      const value = nonBlankPath(args[++i]);
      if (!value || value.startsWith("--")) throw new Error(`${arg} requires a value`);
      values[arg] = value;
    }
    const memoraxCodeHome = values["--memorax-code-home"] ?? defaultMemoraxCodeHome();
    const status = await readAntigravityAdapterStatus({ memoraxCodeHome, antigravityHome: values["--antigravity-home"] });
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
      console.log(`${command}: ${result.ok ? "ok" : "needs attention"}\nAntigravity home: ${status.antigravityHome}\nPlugin: ${status.antigravityPlugin?.status ?? status.reason} (${status.pluginPath})\nHooks: ${status.antigravityHooks?.status ?? status.reason}`);
      if (command === "doctor") console.log(`Backend: ${result.backend.ok ? "healthy" : "unreachable"}`);
      if (status.reason === "plugin_disabled_in_antigravity") {
        console.log("Enable the MemoraX Code plugin in Antigravity Plugins settings or run `agy plugin enable memorax-code`.");
      } else if (!ready) console.log(lifecycle);
    }
    process.exitCode = result.ok ? 0 : 1;
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
