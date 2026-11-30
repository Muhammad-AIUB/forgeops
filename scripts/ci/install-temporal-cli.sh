#!/usr/bin/env bash
# CI helper: installs a pinned Temporal CLI (the same version as local development, docs/LOCAL_DEVELOPMENT.md)
# from the official temporalio/cli GitHub release and puts it on PATH.
# The CLI provides the ephemeral dev server used by the API integration tests and the full-stack CI job.
#
# Only the release archive is cached (TEMPORAL_CLI_CACHE_DIR). Its SHA-256 is verified on EVERY run,
# including cache hits, and the binary is extracted fresh, so a tampered cache entry fails the job.
# Linux x86_64 GitHub-hosted runners only.
set -euo pipefail

VERSION="1.10.1"
SHA256="4c1500e2ce2d4de136e5fe8852d9b7f82eb62f19b6b383b3e0c040519a9d20b1"
ARCHIVE="temporal_cli_${VERSION}_linux_amd64.tar.gz"
CACHE_DIR="${TEMPORAL_CLI_CACHE_DIR:-$HOME/.temporal-cli-archive}"
BIN_DIR="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/temporal-cli-${VERSION}"

mkdir -p "${CACHE_DIR}"
if [ ! -f "${CACHE_DIR}/${ARCHIVE}" ]; then
  curl -fsSL --retry 3 -o "${CACHE_DIR}/${ARCHIVE}.part" \
    "https://github.com/temporalio/cli/releases/download/v${VERSION}/${ARCHIVE}"
  mv "${CACHE_DIR}/${ARCHIVE}.part" "${CACHE_DIR}/${ARCHIVE}"
fi

if ! echo "${SHA256}  ${CACHE_DIR}/${ARCHIVE}" | sha256sum --check --strict --status -; then
  rm -f "${CACHE_DIR}/${ARCHIVE}"
  echo "Temporal CLI archive failed SHA-256 verification" >&2
  exit 1
fi

rm -rf "${BIN_DIR}"
mkdir -p "${BIN_DIR}"
tar -xzf "${CACHE_DIR}/${ARCHIVE}" -C "${BIN_DIR}"
if [ ! -x "${BIN_DIR}/temporal" ]; then
  echo "Temporal CLI binary not found in the release archive" >&2
  exit 1
fi

"${BIN_DIR}/temporal" --version
if [ -n "${GITHUB_PATH:-}" ]; then echo "${BIN_DIR}" >> "${GITHUB_PATH}"; fi
if [ -n "${GITHUB_ENV:-}" ]; then echo "TEMPORAL_CLI_PATH=${BIN_DIR}/temporal" >> "${GITHUB_ENV}"; fi
