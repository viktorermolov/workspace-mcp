#!/usr/bin/env bash
# Self-tests for .github/process-paths-allowlist.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CHECKER="$ROOT/.github/process-paths-allowlist.sh"

check_ok() {
  local label="$1"
  shift
  if ! printf '%s\n' "$@" | "$CHECKER"; then
    echo "FAIL: expected allow for: $label" >&2
    exit 1
  fi
  echo "ok: $label"
}

check_fail() {
  local label="$1"
  local needle="$2"
  shift 2
  local out
  set +e
  out="$(printf '%s\n' "$@" | "$CHECKER" 2>&1)"
  local status=$?
  set -e
  if [[ "$status" -eq 0 ]]; then
    echo "FAIL: expected reject for: $label" >&2
    exit 1
  fi
  if [[ "$out" != *"$needle"* ]]; then
    echo "FAIL: reject output for $label missing $needle" >&2
    echo "$out" >&2
    exit 1
  fi
  echo "ok: $label"
}

check_ok 'docs and markdown' 'README.md' 'docs/guide.md' 'docs/decisions/0001.md'
check_ok 'workflow-only process paths' \
  '.github/workflows/issue-link.yml' \
  '.github/process-paths-allowlist.sh' \
  '.github/scripts/check.sh' \
  '.github/ISSUE_TEMPLATE/config.yml'
check_fail 'source file alone' 'src/main.ts' 'src/main.ts'
check_fail 'docs mixed with source' 'src/main.ts' 'CONTRIBUTING.md' '.github/workflows/ci.yml' 'src/main.ts'
check_fail 'test path outside allowlist' 'test/process-paths-allowlist.test.ts' 'test/process-paths-allowlist.test.ts'

echo "All process-paths-allowlist checks passed."
