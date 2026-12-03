#!/usr/bin/env bash
set -euo pipefail

# Parse optional profiles before legacy positional validation or installation.
for argument in "$@"; do
  case "$argument" in
    --*) exec node "$(dirname "${BASH_SOURCE[0]}")/../shared/native-install-runner.mjs" opencode "$@" ;;
  esac
done
if [[ -n "${MEMORAX_ACCEPTANCE_REPORT_PATH:-}" ]]; then
  exec node "$(dirname "${BASH_SOURCE[0]}")/../shared/native-install-runner.mjs" opencode "$@"
fi

if [[ $# -lt 2 || $# -gt 3 || ! "$(uname -s)" =~ ^(Darwin|Linux)$ ]]; then
  echo "Usage (macOS/Linux): bash scripts/ci/opencode/opencode-install-check.sh TARBALL_DIR OPENCODE_VERSION [PREVIOUS_VERSION]" >&2
  exit 1
fi

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
# Capture the evidence location before every command below runs with a cleared environment.
evidence_dir="${MEMORAX_CI_EVIDENCE_DIR:-}"
receipt_dir="${MEMORAX_NATIVE_SUITE_RESULT_DIR:-}"
github_actions="${GITHUB_ACTIONS:-false}"
evidence_tool="$repo_root/scripts/ci/shared/ci-evidence.mjs"
tarball_dir="$(cd "$1" && pwd)"
opencode_version="$2"
previous_version="${3:-0.1.18}"
npm_command="$(command -v npm)"
for version in "$opencode_version" "$previous_version"; do
  [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || {
    echo 'Client and previous package versions must be exact stable versions.' >&2
    exit 1
  }
done
set -- "$tarball_dir"/memorax-memorax-code-*.tgz
if [[ $# -ne 1 || ! -f "$1" ]]; then
  echo 'Expected exactly one MemoraX Code tarball; run make npm-package-build (or make npm-package-check) first.' >&2
  exit 1
fi
tarball="$1"
test_root="$(mktemp -d)"
mkdir -p "$test_root/user" "$test_root/tmp" "$test_root/npm" "$test_root/opencode"
printf 'opencode-install-check\n' > "$test_root/npm/.memorax-code-ci-owned"
active_pid=''

interrupt() {
  trap - INT TERM
  if [[ -n "$active_pid" ]]; then
    kill -s "$1" "$active_pid" 2>/dev/null || true
    wait "$active_pid" || true
  fi
  exit "$2"
}
trap 'interrupt INT 130' INT
trap 'interrupt TERM 143' TERM

isolated() {
  env -i PATH="$PATH" HOME="$test_root/user" \
    MEMORAX_CODE_HOME="$test_root/state" OPENCODE_CONFIG_DIR="$test_root/opencode" \
    MEMORAX_CODE_AUTO_UPDATE=false MEMORAX_CODE_INSTALL_WATCHDOG=0 \
    npm_config_cache="$test_root/npm-cache" MEMORAX_CODE_TEST_NPM_CACHE="$test_root/npm-cache" \
    TMPDIR="$test_root/tmp" "$@" &
  active_pid=$!
  local status=0
  wait "$active_pid" || status=$?
  active_pid=''
  return "$status"
}

# Evidence lives outside the isolated runtime; an unusable location disables it without affecting the suites.
if [[ -n "$evidence_dir" ]] && ! evidence_dir="$(node "$evidence_tool" prepare "$evidence_dir" "$test_root")"; then
  echo 'CI evidence disabled: the evidence directory is unusable.' >&2
  evidence_dir=''
fi
ledger() {
  [[ -z "$evidence_dir" ]] || node "$evidence_tool" ledger "$evidence_dir" "$@" \
    || echo 'CI evidence ledger could not be updated.' >&2
}
# Only the test runners receive the evidence location; npm and product commands do not.
isolated_suite() {
  isolated env MEMORAX_NATIVE_SUITE_RESULT_DIR="$receipt_dir" GITHUB_ACTIONS="$github_actions" MEMORAX_CI_EVIDENCE_DIR="$evidence_dir" "$@"
}
run_suite() {
  local suite="$1" status=0
  shift
  ledger start "$suite"
  "$@" || status=$?
  ledger end "$suite" "$status"
  return "$status"
}
planned_suites=opencode-install-smoke,opencode-native-check,opencode-permissions-check,opencode-server-check,opencode-install-interruption-check
finish() {
  local status=$?
  ledger finalize "$planned_suites"
  if [[ "$status" -ne 0 ]]; then
    echo "The OpenCode functional wrapper stopped with exit $status; its runtime stays on this runner and is not exported. Evidence: ${evidence_dir:-not configured}." >&2
  fi
}
trap finish EXIT
ledger plan "$planned_suites"
ledger phase setup

isolated npm install --global --prefix "$test_root/npm" --no-audit --no-fund \
  "opencode-ai@$opencode_version" "$tarball"
isolated npm install --prefix "$test_root/terminal" --no-audit --no-fund node-pty@1.1.0 @vscode/ripgrep@1.18.0
rg_command="$(isolated node -e 'process.stdout.write(require(process.argv[1]).rgPath)' "$test_root/terminal/node_modules/@vscode/ripgrep")"
PATH="$(dirname "$rg_command"):$PATH"
isolated "$rg_command" --version >/dev/null
isolated "$test_root/npm/bin/memorax-code" --help >/dev/null
actual_version="$(isolated "$test_root/npm/bin/opencode" --version)"
[[ "$actual_version" == "$opencode_version" ]] || {
  echo 'Installed OpenCode version does not match the requested version.' >&2
  exit 1
}
printf 'OpenCode requested: %s; installed: %s\n' "$opencode_version" "$actual_version"

package_root="$test_root/npm/lib/node_modules/@memorax/memorax-code"
opencode="$test_root/npm/bin/opencode"
ledger phase suites
run_suite opencode-install-smoke isolated_suite node "$repo_root/scripts/ci/opencode/opencode-install-smoke.mjs" \
  "$package_root" "$opencode" "$tarball" "$npm_command" "$previous_version" \
  "$test_root/terminal/node_modules/node-pty" "$repo_root/scripts/ci/opencode/opencode-setup-pty.mjs" "$opencode_version"
run_suite opencode-native-check isolated_suite node "$repo_root/scripts/ci/opencode/opencode-native-check.mjs" "$package_root" "$opencode"
run_suite opencode-permissions-check isolated_suite node "$repo_root/scripts/ci/opencode/opencode-permissions-check.mjs" "$package_root" "$opencode"
run_suite opencode-server-check isolated_suite node "$repo_root/scripts/ci/opencode/opencode-server-check.mjs" "$package_root" "$opencode"
run_suite opencode-install-interruption-check isolated_suite node "$repo_root/scripts/ci/opencode/opencode-install-interruption-check.mjs" \
  "$package_root" "$opencode" "$test_root/terminal/node_modules/node-pty"

# Each suite verifies its owned processes have stopped before this runtime is removed.
ledger phase cleanup
rm -rf "$test_root"
