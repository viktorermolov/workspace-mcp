#!/usr/bin/env bash
# Docs/process allowlist for "process: " pull requests.
# Reads changed paths from stdin (one per line). Exit 0 when every path matches
# *.md, docs/**, or a non-executable .github file (not workflows or gate/checker
# scripts); otherwise print the outsiders and exit 1.
set -euo pipefail

path_allowed() {
  local path="$1"
  case "$path" in
    *.md) return 0 ;;
    docs|docs/*) return 0 ;;
    .github/workflows|.github/workflows/*) return 1 ;;
    .github/scripts|.github/scripts/*) return 1 ;;
    .github)
      return 0
      ;;
    .github/*)
      case "$path" in
        *.sh) return 1 ;;
        *) return 0 ;;
      esac
      ;;
    *) return 1 ;;
  esac
}

non_matching=()
while IFS= read -r path || [[ -n "${path:-}" ]]; do
  [[ -z "${path:-}" ]] && continue
  if ! path_allowed "$path"; then
    non_matching+=("$path")
  fi
done

if ((${#non_matching[@]} > 0)); then
  printf 'Not on the docs/process allowlist (*.md, docs/**, non-executable .github files; not workflows or gate/checker scripts):\n' >&2
  printf '  %s\n' "${non_matching[@]}" >&2
  exit 1
fi

exit 0
