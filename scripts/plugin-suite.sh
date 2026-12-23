#!/usr/bin/env bash
# Runs the plugin smoke suite and prints one row per test: plugin, status and reason.
# It needs network access the first time (pinned commits are cached), so test-all.sh does not run it.
# Exit code is non-zero only if a test fails.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
# The editor must use the temp config of each test, never the config of this host.
unset WEBNVIM_HOME

json="$(mktemp -t plugin-suite.XXXXXX)"
trap 'rm -f "$json"' EXIT

cd "$root/web"
set +e
PLAYWRIGHT_JSON_OUTPUT_NAME="$json" npx playwright test tests/plugins tests/remote-providers-extra.spec.ts \
  --reporter=json --workers="${PLUGIN_SUITE_WORKERS:-2}" >/dev/null
set -e

node "$root/scripts/plugin-suite-table.mjs" "$json"
