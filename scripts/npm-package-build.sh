#!/usr/bin/env bash
set -euo pipefail

out_dir="${1:-dist/npm}"
if [[ "$out_dir" == --help || "$out_dir" == -h ]]; then
  echo 'Usage: scripts/npm-package-build.sh [OUT_DIR]'
  echo 'Build, validate and pack one platform-neutral candidate; no installation or client execution.'
  exit 0
fi
repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"
# A failed build must not leave an earlier candidate marked as validated.
node --input-type=module - "$out_dir" <<'NODE'
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { assertSafeNpmStagingRemoval } from './scripts/npm-staging-paths.mjs';
const outDir = await assertSafeNpmStagingRemoval({ repoRoot: process.cwd(), outDir: process.argv[2] });
await rm(join(outDir, 'check-result.json'), { force: true });
NODE
node scripts/check-docs.mjs
scripts/build-npm-packages.sh "$out_dir"
node scripts/npm-package-check-helpers.mjs staged-package "$out_dir/memorax-code" "packages/npm/memorax-code/shipped-docs.json"
mkdir -p "$out_dir/tarballs"
npm pack "$out_dir/memorax-code" --pack-destination "$out_dir/tarballs" --json > "$out_dir/main-pack.json"
node scripts/validate-npm-pack-json.mjs "$out_dir/main-pack.json"
node --input-type=module - "$out_dir/memorax-code" <<'NODE'
import { assertRequiredNpmPackageFiles } from './scripts/npm-package-layout.mjs';
await assertRequiredNpmPackageFiles(process.argv[2]);
NODE
printf '{"artifactChecks":"PASS"}\n' > "$out_dir/check-result.json"
echo 'npm-package-build: candidate packaging checks passed.'
