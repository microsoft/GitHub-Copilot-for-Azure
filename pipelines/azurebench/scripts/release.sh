#!/usr/bin/env bash
# Check, then validate or publish a benchmark release in the MSBench Registry.
#
# Usage: release.sh validate|publish
# Run from the repository root, signed in to Azure as the publisher.
# validate checks every task pin in git, then asks the Registry to validate the release.
# publish repeats the offline checks and the Registry validation, then publishes.
# Environment: BENCHMARK, VERSION (auto = 1.0.$BUILD_BUILDID), METADATA, DATASET, PRIVATE (True/False),
#   BACKEND, SOURCE_REPOSITORY, SOURCE_COMMIT. For a combined dataset from
#   combine.ts, also SPLITS_DIR (one --split per <name>.txt) and SOURCES_LOCK.
# Exit codes: 0 success, 1 a check or msbench-cli failed, 2 usage error.
set -euo pipefail

mode="${1:-}"
if [ "$mode" != "validate" ] && [ "$mode" != "publish" ]; then
  echo "Usage: release.sh validate|publish" >&2
  exit 2
fi
for name in BENCHMARK VERSION METADATA DATASET PRIVATE BACKEND SOURCE_REPOSITORY SOURCE_COMMIT; do
  if [ -z "${!name:-}" ]; then
    echo "Missing environment variable $name." >&2
    exit 2
  fi
done

# Registry versions are immutable; the Azure Pipelines build ID never repeats and keeps increasing.
if [ "$VERSION" = "auto" ]; then
  if [ -z "${BUILD_BUILDID:-}" ]; then
    echo "VERSION=auto needs BUILD_BUILDID (set by Azure Pipelines)." >&2
    exit 2
  fi
  VERSION="1.0.$BUILD_BUILDID"
fi
echo "Release: $BENCHMARK@$VERSION"

if [ "$mode" = "validate" ]; then
  npm --prefix scripts run azurebench:check-release -- "$BENCHMARK" "$METADATA" "$DATASET" ${SOURCES_LOCK:+"$SOURCES_LOCK"}
else
  npm --prefix scripts run azurebench:check-release -- --offline "$BENCHMARK" "$METADATA" "$DATASET"
fi

args=(
  --metadata "$METADATA"
  --dataset "$DATASET"
  --source-repository "$SOURCE_REPOSITORY"
  --source-commit "$SOURCE_COMMIT"
  --backend "$BACKEND"
)
if [ -n "${SPLITS_DIR:-}" ]; then
  for file in "$SPLITS_DIR"/*.txt; do
    if [ ! -f "$file" ]; then
      echo "No <split>.txt files in $SPLITS_DIR." >&2
      exit 1
    fi
    args+=(--split "$(basename "$file" .txt)=@$file")
  done
fi
if [ "$PRIVATE" = "True" ]; then
  args+=(--private)
fi
# No --management-mode: changing it needs a Registry mode-admin role, and
# azurebench is already in self mode.
msbench-cli registry add benchmark "$BENCHMARK@$VERSION" "${args[@]}" --validate-only
if [ "$mode" = "publish" ]; then
  msbench-cli registry add benchmark "$BENCHMARK@$VERSION" "${args[@]}"
fi
