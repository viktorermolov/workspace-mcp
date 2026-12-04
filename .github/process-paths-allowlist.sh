#!/usr/bin/env bash
# Docs/process allowlist for "process: " pull requests.
# Reads changed paths from stdin (one per line). Exit 0 when every path is a
# non-product path: *.md, docs/**, or .github/** (including workflows and
# gate/checker scripts). Any product/runtime/source path fails the allowlist.
set -euo pipefail

non_matching=()
while IFS= read -r path || [[ -n "${path:-}" ]]; do
  [[ -z "${path:-}" ]] && continue
  case "$path" in
    *.md|docs|docs/*|.github|.github/*) ;;
    *) non_matching+=("$path") ;;
  esac
done

if ((${#non_matching[@]} > 0)); then
  printf 'Not on the docs/process allowlist (*.md, docs/**, .github/** including workflows and gate/checker scripts):\n' >&2
  printf '  %s\n' "${non_matching[@]}" >&2
  exit 1
fi

exit 0
