import { win32 } from "node:path";
import { stringOption } from "../config-utils.mjs";

export function shellHookCommand(
  marker,
  runtimePath,
  platform = process.platform,
  nodePath = process.execPath,
  powershellPath = defaultWindowsPowerShellPath(),
) {
  if (platform !== "win32") {
    return `${posixShellLiteral(nodePath)} ${posixShellLiteral(runtimePath)} ${marker}`;
  }
  // Encoding keeps quoted paths out of the outer shell command string.
  // Forward the Hook payload through stdin without embedding it in the command.
  const script = [
    "$ErrorActionPreference='Stop'",
    "$utf8=[Text.UTF8Encoding]::new($false)",
    "[Console]::InputEncoding=$utf8",
    "[Console]::OutputEncoding=$utf8",
    "$payload=[Console]::In.ReadToEnd()",
    "$start=[Diagnostics.ProcessStartInfo]::new()",
    `$start.FileName=${powershellLiteral(nodePath)}`,
    `$start.Arguments=${powershellLiteral(`"${runtimePath}" "${marker}"`)}`,
    "$start.UseShellExecute=$false",
    "$start.CreateNoWindow=$true",
    "$start.RedirectStandardInput=$true",
    "$start.RedirectStandardOutput=$true",
    "$start.RedirectStandardError=$true",
    "$start.StandardOutputEncoding=$utf8",
    "$start.StandardErrorEncoding=$utf8",
    "$process=[Diagnostics.Process]::new()",
    "$process.StartInfo=$start",
    "[void]$process.Start()",
    "$stdout=$process.StandardOutput.ReadToEndAsync()",
    "$stderr=$process.StandardError.ReadToEndAsync()",
    "$process.StandardInput.Write($payload)",
    "$process.StandardInput.Close()",
    "$process.WaitForExit()",
    "[Console]::Out.Write($stdout.GetAwaiter().GetResult())",
    "[Console]::Error.Write($stderr.GetAwaiter().GetResult())",
    "exit $process.ExitCode",
  ].join(";");
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return `${windowsExecutableToken(powershellPath)} -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${encoded}`;
}

export function defaultWindowsPowerShellPath(env = process.env) {
  const systemRoot = stringOption(env.SystemRoot)
    ?? stringOption(env.SYSTEMROOT)
    ?? stringOption(env.WINDIR)
    ?? "C:\\Windows";
  return win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

export function managedHookCommand(command, marker) {
  if (command.includes(marker)) return true;
  const encoded = /(?:^|\s)-EncodedCommand\s+([A-Za-z0-9+/]+={0,2})\s*$/.exec(command)?.[1];
  if (!encoded || encoded.length % 4 !== 0) return false;
  try {
    return Buffer.from(encoded, "base64").toString("utf16le").includes(marker);
  } catch {
    return false;
  }
}

function powershellLiteral(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function posixShellLiteral(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function windowsExecutableToken(path) {
  const normalized = String(path).replaceAll("\\", "/");
  return /^[A-Za-z]:\/[^\s"]+$/.test(normalized) ? normalized : "powershell.exe";
}
