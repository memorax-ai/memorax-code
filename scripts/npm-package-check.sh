#!/usr/bin/env bash
set -euo pipefail

unset \
  MEMORAX_CODE_HOME \
  CODEX_HOME \
  DSH_HOME \
  CLAUDE_CONFIG_DIR \
  CLAUDE_HOME \
  OPENCODE_CONFIG_DIR \
  CODEBUDDY_HOME \
  CODEBUDDY_CONFIG_DIR \
  WORKBUDDY_HOME \
  WORKBUDDY_CONFIG_DIR \
  TRAE_CN_HOME \
  TRAE_HOME \
  CURSOR_HOME \
  QODER_CONFIG_DIR \
  QODER_CLI_HOME \
  QODER_CONFIG_DIR_NAME \
  PI_CODING_AGENT_DIR PI_CODING_AGENT PI_SESSION_ID PI_SESSION_FILE AI_AGENT MEMORAX_CODE_PI_COMMAND \
  ANTIGRAVITY_CONFIG_DIR \
  ANTIGRAVITY_CONVERSATION_ID \
  GEMINI_CLI_HOME

out_dir="${1:-dist/npm}"

usage() {
  cat <<USAGE
Usage: scripts/npm-package-check.sh [OUT_DIR]

Build the platform-neutral npm package staging directory, pack it into a .tgz file,
install it into a temporary npm global prefix, and verify installed commands.
USAGE
}

if [[ "${out_dir:-}" == "--help" || "${out_dir:-}" == "-h" ]]; then
  usage
  exit 0
fi

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"

# Never reuse an earlier artifact-validation result after an interrupted check.
rm -f "$out_dir/check-result.json"

scripts/npm-package-build.sh "$out_dir"
# This entrypoint retains its stronger installed-package completion contract.
rm -f "$out_dir/check-result.json"
set +e
(
  set -e
  unset GIT_INDEX_FILE
  isolated_test_home="$(mktemp -d)"
  trap 'rm -rf "$isolated_test_home"' EXIT
  HOME="$isolated_test_home" \
  MEMORAX_CODE_HOME="$isolated_test_home/.memorax-code" \
  CODEX_HOME="$isolated_test_home/.codex" \
  DSH_HOME="$isolated_test_home/.dsh" \
  CLAUDE_CONFIG_DIR="$isolated_test_home/.claude" \
  CLAUDE_HOME="$isolated_test_home/.claude" \
  OPENCODE_CONFIG_DIR="$isolated_test_home/.config/opencode" \
  CODEBUDDY_HOME="$isolated_test_home/.codebuddy" \
  WORKBUDDY_HOME="$isolated_test_home/.workbuddy" \
  TRAE_CN_HOME="$isolated_test_home/.trae-cn" \
  CURSOR_HOME="$isolated_test_home/.cursor" \
  QODER_CONFIG_DIR="$isolated_test_home/.qoder" \
  ANTIGRAVITY_CONFIG_DIR="$isolated_test_home/.gemini/config" \
  PI_CODING_AGENT_DIR="$isolated_test_home/.pi/agent" \
  MEMORAX_CODE_PI_COMMAND="$isolated_test_home/unused-pi-command" \
  GEMINI_CLI_HOME="$isolated_test_home" \
    make test-npm-package
)
npm_tests_status=$?
set -e
# Keep validating the actual artifact after a contract regression, while
# preserving that failure as the final exit status.
if [[ "$npm_tests_status" -ne 0 ]]; then
  node scripts/check-local-trace-only.mjs
fi

# Keep the live registry from replacing the staged future release during smoke tests.
export MEMORAX_CODE_AUTO_UPDATE=false

package_version="$(node -e 'const fs = require("fs"); const pkg = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); console.log(pkg.version);' "$out_dir/memorax-code/package.json")"

check_required_files() {
  node --input-type=module - "$1" <<'NODE_REQUIRED_FILES'
import { assertRequiredNpmPackageFiles } from "./scripts/npm-package-layout.mjs";
await assertRequiredNpmPackageFiles(process.argv[2]);
NODE_REQUIRED_FILES
}
check_required_files "$out_dir/memorax-code"

node scripts/npm-package-check-helpers.mjs staged-package "$out_dir/memorax-code" "packages/npm/memorax-code/shipped-docs.json"

tarball_dir="$out_dir/tarballs"
mkdir -p "$tarball_dir"

main_pack_json="$out_dir/main-pack.json"
node scripts/validate-npm-pack-json.mjs "$main_pack_json"
main_tgz="$tarball_dir/$(node -e 'const fs=require("fs"); const value=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); process.stdout.write(value[0].filename)' "$main_pack_json")"

prefix=""
home_dir=""
tarball_extract=""
codex_smoke_started=0
claude_smoke_started=0
package_install_started=0
package_install_port=""
cleanup() {
  if [[ "$package_install_started" == "1" \
    && -n "$package_install_port" \
    && -n "$prefix" \
    && -n "$home_dir" \
    && -x "$prefix/bin/memorax-code" ]]; then
    HOME="$home_dir" \
    MEMORAX_CODE_HOME="$home_dir/.memorax-code" \
    MEMORAX_CODE_BACKEND_PORT="$package_install_port" \
      "$prefix/bin/memorax-code" stop \
        --home "$home_dir/.memorax-code" \
        --port "$package_install_port" \
        --clients none \
        --json >/dev/null 2>&1 || true
  fi
  if [[ "$claude_smoke_started" == "1" \
    && -n "${claude_home:-}" \
    && -n "${claude_memorax_code_home:-}" \
    && -n "${claude_port:-}" \
    && -n "$prefix" \
    && -x "$prefix/bin/memorax-code" ]]; then
    CLAUDE_CONFIG_DIR="$claude_home" \
    MEMORAX_CODE_BACKEND_PORT="$claude_port" \
      "$prefix/bin/memorax-code" stop \
        --home "$claude_memorax_code_home" \
        --port "$claude_port" \
        --clients claude \
        --json >/dev/null 2>&1 || true
  fi
  if [[ "$codex_smoke_started" == "1" \
    && -n "${codex_home:-}" \
    && -n "${codex_memorax_code_home:-}" \
    && -n "${codex_port:-}" \
    && -n "$prefix" \
    && -x "$prefix/bin/memorax-code" ]]; then
    CODEX_HOME="$codex_home" \
    MEMORAX_CODE_BACKEND_PORT="$codex_port" \
      "$prefix/bin/memorax-code" stop \
        --home "$codex_memorax_code_home" \
        --port "$codex_port" \
        --codex-home "$codex_home" \
        --clients codex \
        --json >/dev/null 2>&1 || true
  fi
  rm -rf "${prefix:-}" "${home_dir:-}" "${tarball_extract:-}"
}
trap cleanup EXIT

prefix="$(mktemp -d)"
home_dir="$(mktemp -d)"
tarball_extract="$(mktemp -d)"

tar -xzf "$main_tgz" -C "$tarball_extract"
if find "$tarball_extract" -type l -print -quit | grep -q .; then
  echo "npm-package-check: packed tarball contains a symbolic link" >&2
  exit 1
fi

export HOME="$home_dir"
export MEMORAX_CODE_HOME="$home_dir/.memorax-code"
export CODEX_HOME="$home_dir/.codex-memorax-code-package-check"
export DSH_HOME="$home_dir/.dsh-memorax-code-package-check"
export CLAUDE_CONFIG_DIR="$home_dir/.claude-memorax-code-package-check"
export CLAUDE_HOME="$CLAUDE_CONFIG_DIR"
export OPENCODE_CONFIG_DIR="$home_dir/.config/opencode-memorax-code-package-check"
export CODEBUDDY_HOME="$home_dir/.codebuddy-memorax-code-package-check"
export WORKBUDDY_HOME="$home_dir/.workbuddy-memorax-code-package-check"
export TRAE_CN_HOME="$home_dir/.trae-cn-memorax-code-package-check"
export CURSOR_HOME="$home_dir/.cursor-memorax-code-package-check"
export QODER_CONFIG_DIR="$home_dir/.qoder-memorax-code-package-check"
export PI_CODING_AGENT_DIR="$home_dir/.pi/agent"
export MEMORAX_CODE_PI_COMMAND="$home_dir/unused-pi-command"
export ANTIGRAVITY_CONFIG_DIR="$home_dir/.gemini/config"
export GEMINI_CLI_HOME="$home_dir"
package_install_port="$(node scripts/npm-package-check-helpers.mjs free-port)"
export MEMORAX_CODE_BACKEND_PORT="$package_install_port"

npm install -g --prefix "$prefix" "$main_tgz" --silent

for unexpected in \
  "$MEMORAX_CODE_HOME" \
  "$CODEX_HOME" \
  "$DSH_HOME" \
  "$CLAUDE_CONFIG_DIR" \
  "$OPENCODE_CONFIG_DIR" \
  "$CODEBUDDY_HOME" \
  "$WORKBUDDY_HOME" \
  "$TRAE_CN_HOME" \
  "$CURSOR_HOME" \
  "$QODER_CONFIG_DIR" \
  "$PI_CODING_AGENT_DIR" \
  "$ANTIGRAVITY_CONFIG_DIR" \
  "$MEMORAX_CODE_HOME/config.toml" \
  "$MEMORAX_CODE_HOME/runtime/setup/setup-completion.json" \
  "$MEMORAX_CODE_HOME/runtime/install/package-transition.json" \
  "$MEMORAX_CODE_HOME/runtime/backend/backend.pid.json" \
  "$HOME/.agents/plugins/marketplace.json" \
  "$CODEX_HOME/.memorax-code/plugins/memorax-code-codex-adapter"
do
  if [[ -e "$unexpected" ]]; then
    echo "npm-package-check: fresh package install created setup state: $unexpected" >&2
    exit 1
  fi
done

# Upgrading a configured but stopped installation must reconcile optional
# defaults even though no Backend restoration or foreground setup runs.
legacy_stopped_home="$home_dir/legacy-stopped"
node --input-type=module - "$legacy_stopped_home" <<'NODE_LEGACY_CONFIG'
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const home = process.argv[2];
mkdirSync(home, { mode: 0o700 });
writeFileSync(join(home, "config.toml"), [
  "# Existing user choices must survive npm replacement.",
  "[memorax]", 'api_key = "fixture-existing-key"', 'user_id = "fixture-user"',
  "[memory.writeback]", "enabled = false",
  "[custom]", 'label = "preserved"', "",
].join("\r\n"), { mode: 0o600 });
NODE_LEGACY_CONFIG
cp "$legacy_stopped_home/config.toml" "$home_dir/legacy-stopped-before.toml"
MEMORAX_CODE_HOME="$legacy_stopped_home" npm install -g --prefix "$prefix" "$main_tgz" --silent
node --input-type=module - "$prefix" "$legacy_stopped_home" "$home_dir/legacy-stopped-before.toml" <<'NODE_LEGACY_VERIFY'
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
const [prefix, home, beforePath] = process.argv.slice(2);
const require = createRequire(join(prefix, "lib/node_modules/@memorax/memorax-code/package.json"));
const { parse } = require("smol-toml");
const before = readFileSync(beforePath, "utf8");
const after = readFileSync(join(home, "config.toml"), "utf8");
assert.ok(after.startsWith(before));
assert.doesNotMatch(after, /(?<!\r)\n/);
const expected = parse(before);
expected.jev = parse('enabled = false\napi_key = ""\n');
assert.deepEqual(parse(after), expected);
assert.deepEqual(readdirSync(home), ["config.toml"]);
assert.equal(statSync(join(home, "config.toml")).mode & 0o777, 0o600);
NODE_LEGACY_VERIFY

if "$prefix/bin/memorax-code" >"$home_dir/before-setup.stdout" 2>"$home_dir/before-setup.stderr"; then
  echo "npm-package-check: no-argument CLI unexpectedly accepted incomplete setup" >&2
  exit 1
fi
grep -Fq 'setup has not been completed' "$home_dir/before-setup.stderr"

package_install_root="$prefix/lib/node_modules/@memorax/memorax-code"
cmp LICENSE "$package_install_root/LICENSE"
node scripts/npm-package-check-helpers.mjs installed-docs "$package_install_root/docs" "packages/npm/memorax-code/shipped-docs.json"

check_required_files "$package_install_root"
node scripts/ci/cursor/cursor-npm-package-smoke.mjs "$package_install_root"
node scripts/ci/qoder/qoder-npm-package-smoke.mjs "$package_install_root"
node scripts/ci/antigravity/antigravity-npm-package-smoke.mjs "$package_install_root"
node scripts/ci/pi/pi-npm-package-smoke.mjs "$package_install_root"

node --input-type=module -e '
  const lifecycle = await import(new URL("./lib/dsh-plugin-install.mjs", `file://${process.argv[1]}/`).href);
  for (const name of ["collectDshAdapterStatus", "discoverDshProfiles", "withDshPluginLifecycleLock"]) {
    if (typeof lifecycle[name] !== "function") throw new Error(`missing DSH lifecycle export: ${name}`);
  }
' "$package_install_root"

package_install_started=1
printf '%s\n' 'package-check-user' 'package-check-key' | \
  MEMORAX_CODE_SETUP_ASSUME_INTERACTIVE=1 \
  MEMORAX_CODE_SKIP_CODEX_PLUGIN_INSTALL=1 \
  MEMORAX_CODE_SKIP_CLAUDE_ADAPTER_INSTALL=1 \
  MEMORAX_CODE_SKIP_OPENCODE_ADAPTER_INSTALL=1 \
  MEMORAX_CODE_SKIP_CODEBUDDY_ADAPTER_INSTALL=1 \
  MEMORAX_CODE_SKIP_WORKBUDDY_ADAPTER_INSTALL=1 \
  MEMORAX_CODE_SKIP_TRAE_ADAPTER_INSTALL=1 \
  MEMORAX_CODE_SKIP_QODER_ADAPTER_INSTALL=1 \
  MEMORAX_CODE_SKIP_ANTIGRAVITY_ADAPTER_INSTALL=1 \
  MEMORAX_CODE_SKIP_PI_ADAPTER_INSTALL=1 \
  MEMORAX_CODE_SKIP_CURSOR_ADAPTER_INSTALL=1 \
  "$prefix/bin/memorax-code" setup --existing-account \
    >"$home_dir/setup.stdout" 2>"$home_dir/setup.stderr"
node --input-type=module - "$MEMORAX_CODE_HOME/config.toml" <<'NODE_DISABLE_DSH'
import { readFileSync, writeFileSync } from "node:fs";

const path = process.argv[2];
const source = readFileSync(path, "utf8");
const updated = source.replace(/^dsh = true\b.*$/m, "dsh = false # Disabled for the stopped-reinstall package check.");
if (updated === source) throw new Error("package check could not disable DSH in generated config");
writeFileSync(path, updated, { mode: 0o600 });
NODE_DISABLE_DSH

node scripts/npm-package-check-helpers.mjs setup "$home_dir" "$CODEX_HOME" "$package_version"

cp "$MEMORAX_CODE_HOME/config.toml" "$home_dir/legacy-config-before-migration.toml"
rm "$MEMORAX_CODE_HOME/runtime/setup/setup-completion.json"
MEMORAX_CODE_SETUP_ASSUME_INTERACTIVE=1 \
MEMORAX_CODE_SKIP_CODEX_PLUGIN_INSTALL=1 \
MEMORAX_CODE_SKIP_CLAUDE_ADAPTER_INSTALL=1 \
MEMORAX_CODE_SKIP_OPENCODE_ADAPTER_INSTALL=1 \
MEMORAX_CODE_SKIP_CODEBUDDY_ADAPTER_INSTALL=1 \
MEMORAX_CODE_SKIP_WORKBUDDY_ADAPTER_INSTALL=1 \
MEMORAX_CODE_SKIP_TRAE_ADAPTER_INSTALL=1 \
MEMORAX_CODE_SKIP_QODER_ADAPTER_INSTALL=1 \
MEMORAX_CODE_SKIP_ANTIGRAVITY_ADAPTER_INSTALL=1 \
MEMORAX_CODE_SKIP_PI_ADAPTER_INSTALL=1 \
MEMORAX_CODE_SKIP_CURSOR_ADAPTER_INSTALL=1 \
"$prefix/bin/memorax-code" >/dev/null 2>&1
cmp "$home_dir/legacy-config-before-migration.toml" "$MEMORAX_CODE_HOME/config.toml"
test -f "$MEMORAX_CODE_HOME/runtime/setup/setup-completion.json"

"$prefix/bin/memorax-code" >/dev/null

cp "$MEMORAX_CODE_HOME/runtime/setup/setup-completion.json" "$home_dir/setup-completion-before-update.json"
running_update_pid="$(node -e 'const fs = require("fs"); const state = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); if (!Number.isSafeInteger(state.pid) || state.pid <= 0) process.exit(1); process.stdout.write(String(state.pid));' "$MEMORAX_CODE_HOME/runtime/backend/backend.pid.json")"
npm install -g --prefix "$prefix" "$main_tgz" --silent
cmp "$home_dir/setup-completion-before-update.json" "$MEMORAX_CODE_HOME/runtime/setup/setup-completion.json"
test -f "$MEMORAX_CODE_HOME/runtime/backend/backend.pid.json"
test ! -e "$MEMORAX_CODE_HOME/runtime/install/package-transition.json"
node scripts/npm-package-check-helpers.mjs running-update "$MEMORAX_CODE_HOME/runtime/backend/backend.pid.json" "$running_update_pid"
"$prefix/bin/memorax-code" status \
  --home "$MEMORAX_CODE_HOME" \
  --port "$package_install_port" \
  --clients none \
  --json >/dev/null

stopped_reinstall_pid="$(node -e 'const fs = require("fs"); const state = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); if (!Number.isSafeInteger(state.pid) || state.pid <= 0) process.exit(1); process.stdout.write(String(state.pid));' "$MEMORAX_CODE_HOME/runtime/backend/backend.pid.json")"
"$prefix/bin/memorax-code" stop \
  --home "$MEMORAX_CODE_HOME" \
  --port "$package_install_port" \
  --clients none \
  --json >/dev/null
package_install_started=0
npm install -g --prefix "$prefix" "$main_tgz" --silent
test ! -e "$MEMORAX_CODE_HOME/runtime/backend/backend.pid.json"
test ! -e "$MEMORAX_CODE_HOME/runtime/install/package-transition.json"
node scripts/npm-package-check-helpers.mjs stopped-reinstall "$stopped_reinstall_pid"
node --input-type=module - "$package_install_port" <<'NODE_STOPPED_REINSTALL_PORT'
import { createServer } from "node:net";

const port = Number(process.argv[2]);
const server = createServer();
server.once("error", (error) => {
  console.error(`npm-package-check: stopped reinstall left Backend port ${port} unavailable: ${error.message}`);
  process.exit(1);
});
server.listen(port, "127.0.0.1", () => {
  server.close((error) => process.exit(error ? 1 : 0));
});
NODE_STOPPED_REINSTALL_PORT

"$prefix/bin/memorax-code" --help >/dev/null
test "$("$prefix/bin/memorax-code" --version)" = "memorax-code $package_version"
if [[ "$package_version" == *-* ]]; then
  default_update_channel="preview"
else
  default_update_channel="latest"
fi
test "$("$prefix/bin/memorax-code" update --dry-run)" = "npm install -g @memorax/memorax-code@${default_update_channel}"
"$prefix/bin/memorax-code" update --preview --dry-run | grep -qx 'npm install -g @memorax/memorax-code@preview'
"$prefix/bin/memorax-code" update --latest --dry-run | grep -qx 'npm install -g @memorax/memorax-code@latest'
test "$("$prefix/bin/memorax-code" update --force --dry-run)" = "npm install -g @memorax/memorax-code@${default_update_channel} --force"
"$prefix/bin/memorax-code" update --latest --force --dry-run | grep -qx 'npm install -g @memorax/memorax-code@latest --force'
if "$prefix/bin/memorax-code" update --preview --latest --dry-run >"$home_dir/memorax-code-update-conflict.txt" 2>&1; then
  echo "npm-package-check: conflicting update channels unexpectedly succeeded" >&2
  exit 1
fi
grep -q -- '--preview and --latest cannot be used together' "$home_dir/memorax-code-update-conflict.txt"
update_cwd_root="$home_dir/memorax-code-update-cwd"
mkdir -p "$update_cwd_root/gone" "$update_cwd_root/bin"
cat > "$update_cwd_root/bin/npm" <<'EOF_NPM_STUB'
#!/usr/bin/env bash
printf '%s\n' "$PWD" > "$MEMORAX_CODE_UPDATE_TEST_CWD_FILE"
printf '%s\n' "$*" > "$MEMORAX_CODE_UPDATE_TEST_ARGS_FILE"
printf '%s\n' "${MEMORAX_CODE_HOME:-}" > "$MEMORAX_CODE_UPDATE_TEST_HOME_FILE"
EOF_NPM_STUB
chmod +x "$update_cwd_root/bin/npm"
update_memorax_code_home="$update_cwd_root/custom memorax-code home"
(
  cd "$update_cwd_root/gone"
  rmdir "$update_cwd_root/gone"
  PATH="$update_cwd_root/bin:$PATH" \
  MEMORAX_CODE_HOME="$update_cwd_root/wrong-home" \
  MEMORAX_CODE_UPDATE_TEST_CWD_FILE="$update_cwd_root/cwd.txt" \
  MEMORAX_CODE_UPDATE_TEST_ARGS_FILE="$update_cwd_root/args.txt" \
  MEMORAX_CODE_UPDATE_TEST_HOME_FILE="$update_cwd_root/home.txt" \
    "$prefix/bin/memorax-code" update --home "$update_memorax_code_home" >/dev/null
)
grep -qx "$home_dir" "$update_cwd_root/cwd.txt"
grep -Fqx "install -g @memorax/memorax-code@${default_update_channel}" "$update_cwd_root/args.txt"
grep -Fqx "$update_memorax_code_home" "$update_cwd_root/home.txt"
"$prefix/bin/memorax-code-backend" --help >/dev/null
"$prefix/bin/memorax-cli" --help >/dev/null
test "$("$prefix/bin/memorax-cli" --version)" = "memorax-cli $package_version"
MEMORAX_CODE_HOME="$home_dir/.memorax-code-cli-check" \
MEMORAX_CODE_MEMORAX_ENDPOINT="https://platform.memorax.net" \
MEMORAX_CODE_MEMORAX_API_KEY="package-check-key" \
MEMORAX_CODE_MEMORAX_USER_ID="package-check-user" \
  "$prefix/bin/memorax-cli" status --json --config-only > "$home_dir/memorax-cli-status.json"
node -e '
  const report = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
  if (report.ok !== true || report.action !== "memory.status" || report.provider !== "memory.memorax") process.exit(1);
  if (report.config?.baseUrl !== "https://platform.memoraxai.com") process.exit(1);
' "$home_dir/memorax-cli-status.json"
node scripts/memory-cli-npm-package-e2e.mjs "$package_install_root"
node scripts/lifecycle-cli-npm-package-e2e.mjs "$package_install_root"
node scripts/setup-cli-npm-package-e2e.mjs "$package_install_root"
"$prefix/bin/memorax-code-codex" --help >/dev/null
"$prefix/bin/memorax-code-claude" --help >/dev/null
"$prefix/bin/memorax-code-opencode" --help >/dev/null

# Simulate only the native CLI; the installed package still drives lifecycle and artifact checks.
claude_cli_fixture="$(node --input-type=module - "$home_dir/claude-cli-fixture" <<'JS_CLAUDE_FIXTURE'
import { prepareClaudePluginCli } from "./packages/ts/memorax-code-backend/test/lifecycle/support/backend-service-fixtures.mjs";
console.log(JSON.stringify(await prepareClaudePluginCli(process.argv[2])));
JS_CLAUDE_FIXTURE
)"
export MEMORAX_CODE_CLAUDE_COMMAND="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).claudeCommand)' "$claude_cli_fixture")"
export FAKE_CLAUDE_PLUGIN_CALLS="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).callsPath)' "$claude_cli_fixture")"

claude_home="$home_dir/.claude-memorax-code-package-check"
claude_memorax_code_home="$home_dir/.memorax-code-claude-package-check"
claude_port="$(node scripts/npm-package-check-helpers.mjs free-port)"
mkdir -p "$claude_home" "$claude_memorax_code_home"
node -e 'require("node:fs").writeFileSync(process.argv[1], JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com", ANTHROPIC_API_KEY: "memorax-code-package-check-key" } }, null, 2) + "\n")' "$claude_home/settings.json"
claude_smoke_started=1
CLAUDE_CONFIG_DIR="$claude_home" \
MEMORAX_CODE_BACKEND_PORT="$claude_port" \
  "$prefix/bin/memorax-code" start \
    --home "$claude_memorax_code_home" \
    --port "$claude_port" \
    --clients claude \
    --json > "$home_dir/claude-start.json"

CLAUDE_CONFIG_DIR="$claude_home" \
MEMORAX_CODE_BACKEND_PORT="$claude_port" \
  "$prefix/bin/memorax-code-claude" status \
    --memorax-code-home "$claude_memorax_code_home" \
    --claude-home "$claude_home" \
    --json > "$home_dir/claude-status.json"

node scripts/npm-package-check-helpers.mjs claude "$home_dir" "$claude_home" "$claude_memorax_code_home" "$claude_port"

CLAUDE_CONFIG_DIR="$claude_home" MEMORAX_CODE_BACKEND_PORT="$claude_port" "$prefix/bin/memorax-code" stop --home "$claude_memorax_code_home" --port "$claude_port" --clients claude --json >/dev/null
claude_smoke_started=0
unset MEMORAX_CODE_CLAUDE_COMMAND FAKE_CLAUDE_PLUGIN_CALLS

codex_home="$home_dir/.codex-memorax-code-package-check"
CODEX_HOME="$codex_home" "$prefix/bin/memorax-code" codex-plugin install --json > "$home_dir/codex-plugin-install.json"
node scripts/npm-package-check-helpers.mjs codex-install "$home_dir" "$codex_home"

codex_staged_plugin_root="$codex_home/.memorax-code/plugins/memorax-code-codex-adapter"
codex_active_plugin_root="$codex_home/plugins/cache/memorax-code/memorax-code-codex-adapter/package-smoke"
mkdir -p "$(dirname "$codex_active_plugin_root")"
cp -R "$codex_staged_plugin_root" "$codex_active_plugin_root"

codex_memorax_code_home="$home_dir/.memorax-code-codex-hooks-package-check"
codex_port="$(node scripts/npm-package-check-helpers.mjs free-port)"
node scripts/npm-package-check-helpers.mjs write-codex-configs "$codex_home" "$codex_memorax_code_home"

codex_smoke_started=1
for attempt in first second; do
  CODEX_HOME="$codex_home" \
  MEMORAX_CODE_BACKEND_PORT="$codex_port" \
    "$prefix/bin/memorax-code" start \
      --home "$codex_memorax_code_home" \
      --port "$codex_port" \
      --codex-home "$codex_home" \
      --clients codex \
      --json > "$home_dir/codex-$attempt-start.json"
done

MEMORAX_CODE_HOME="$codex_memorax_code_home" \
CODEX_HOME="$codex_home" \
MEMORAX_CODE_BACKEND_PORT="$codex_port" \
  npm install -g --prefix "$prefix" "$main_tgz" --force --silent

node scripts/npm-package-check-helpers.mjs codex-active "$home_dir" "$codex_home" "$codex_memorax_code_home"

CODEX_HOME="$codex_home" \
MEMORAX_CODE_BACKEND_PORT="$codex_port" \
  "$prefix/bin/memorax-code" stop \
    --home "$codex_memorax_code_home" \
    --port "$codex_port" \
    --codex-home "$codex_home" \
    --clients codex \
    --json >/dev/null
codex_smoke_started=0

node scripts/npm-package-check-helpers.mjs codex-unchanged "$codex_home"

if [[ "${MEMORAX_CODE_DSH_E2E:-}" == "1" ]]; then
  MEMORAX_CODE_DSH_E2E_MEMORAX_TARBALL="$main_tgz" \
    node scripts/dsh-npm-package-e2e.mjs
fi

printf '{"artifactChecks":"PASS","npmTestsExitCode":%s}\n' "$npm_tests_status" > "$out_dir/check-result.json"
printf 'npm-package-check: artifact checks passed; npm test exit status: %s\n' "$npm_tests_status"
exit "$npm_tests_status"
