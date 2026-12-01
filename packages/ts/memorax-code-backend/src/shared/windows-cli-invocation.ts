import { spawn } from "node:child_process";
import { resolveWindowsNpmInvocation } from "../../../memorax-code-adapter-common/src/windows-cli-invocation.mjs";

export { resolveWindowsNpmInvocation };
export {
  resolveWindowsCliInvocation,
  selectWindowsCommandCandidate,
} from "../../../memorax-code-adapter-common/src/windows-cli-invocation.mjs";

export function runProcessWithWindowsNpm(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolveResult) => {
    let invocation = { command, args };
    try {
      if (command === "npm") {
        invocation = resolveWindowsNpmInvocation(args, options.env);
      }
    } catch (error) {
      resolveResult({
        ok: false,
        stdout: "",
        stderr: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    const child = spawn(invocation.command, invocation.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("error", (error) => {
      resolveResult({ ok: false, stdout, stderr: stderr || error.message });
    });
    child.on("close", (code) => {
      resolveResult({ ok: code === 0, stdout, stderr });
    });
  });
}
