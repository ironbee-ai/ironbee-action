#!/usr/bin/env bash

# The Node.js this action runs on, found without touching the job's PATH:
# actions/setup-node writes its directory there, and every later step of the
# job, the user's own included, would then run on it. In order: the job's own
# `node` when it is new enough, the runner's tool cache, a checked download.
# Writes `bin=<directory>` as a step output, empty when the job's own is used.
# A shell script, because the job may have no Node.js at all.

set -u -o pipefail

MAJOR=22
DIST="${1:-https://nodejs.org/dist/latest-v${MAJOR}.x}"

found() {
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    printf 'bin=%s\n' "$1" >> "$GITHUB_OUTPUT"
  else
    printf 'bin=%s\n' "$1"
  fi
  exit 0
}

# The major version `$1` reports when it runs, or nothing.
major_of() {
  "$1" -p 'process.versions.node.split(".")[0]' 2>/dev/null || true
}

runs_as_major() {
  [ "$(major_of "$1")" = "$MAJOR" ]
}

JOB_MAJOR="$(major_of node)"
if [ "${JOB_MAJOR:-0}" -ge "$MAJOR" ] 2>/dev/null; then
  echo "The job's own Node.js $(node --version 2>/dev/null) ($(command -v node))"
  found ""
fi

case "$(uname -s)" in
  Linux) OS=linux ;;
  Darwin) OS=darwin ;;
  *) OS="" ;;
esac
# The tool cache names an architecture as Node.js does, and so does nodejs.org
# for these two.
case "$(uname -m)" in
  x86_64 | amd64) ARCH=x64 ;;
  aarch64 | arm64) ARCH=arm64 ;;
  *) ARCH="" ;;
esac

# The tool cache's layout, as actions/setup-node writes it: <version>/<arch>/
# with <version>/<arch>.complete beside it once the copy is whole.
if [ -n "${RUNNER_TOOL_CACHE:-}" ] && [ -n "$ARCH" ] && [ -d "$RUNNER_TOOL_CACHE/node" ]; then
  VERSIONS="$(
    for dir in "$RUNNER_TOOL_CACHE/node/$MAJOR".*; do
      version="${dir##*/}"
      if [[ "$version" =~ ^$MAJOR\.[0-9]+\.[0-9]+$ ]] && [ -f "$dir/$ARCH.complete" ]; then
        echo "$version"
      fi
    done | sort -t. -k1,1nr -k2,2nr -k3,3nr
  )"
  for version in $VERSIONS; do
    BIN="$RUNNER_TOOL_CACHE/node/$version/$ARCH/bin"
    if [ -x "$BIN/node" ] && runs_as_major "$BIN/node"; then
      echo "Node.js $version from the runner's tool cache ($BIN)"
      found "$BIN"
    fi
  done
fi

sha256_of() {
  if command -v sha256sum > /dev/null 2>&1; then
    sha256sum "$1" | cut -d ' ' -f 1
  elif command -v shasum > /dev/null 2>&1; then
    shasum -a 256 "$1" | cut -d ' ' -f 1
  elif command -v openssl > /dev/null 2>&1; then
    openssl dgst -sha256 "$1" | awk '{ print $NF }'
  fi
}

fetch() {
  curl -fsSL --retry 3 --retry-delay 2 --retry-connrefused --connect-timeout 20 -o "$2" "$1"
}

# A directory of the action's own, whole or not there at all: the build is
# unpacked beside it and moved in only once it is checked and runs.
download() {
  local root="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/ironbee-node"
  local work line expected file name actual
  if [ -z "$OS" ] || [ -z "$ARCH" ]; then
    echo "::warning::nodejs.org has no Node.js build this action can fetch for $(uname -s) on $(uname -m)"
    return 1
  fi
  mkdir -p "$root" || return 1
  work="$(mktemp -d "$root/download.XXXXXX")" || return 1
  if ! fetch "$DIST/SHASUMS256.txt" "$work/SHASUMS256.txt"; then
    echo "::warning::could not read the list of Node.js $MAJOR builds from $DIST"
    rm -rf "$work"
    return 1
  fi
  line="$(grep -E "^[0-9a-f]{64}  node-v$MAJOR\.[0-9]+\.[0-9]+-$OS-$ARCH\.tar\.gz$" "$work/SHASUMS256.txt" | head -n 1)"
  if [ -z "$line" ]; then
    echo "::warning::$DIST lists no Node.js $MAJOR build for $OS-$ARCH"
    rm -rf "$work"
    return 1
  fi
  expected="${line%% *}"
  file="${line##* }"
  name="${file%.tar.gz}"
  if ! fetch "$DIST/$file" "$work/$file"; then
    echo "::warning::could not download $DIST/$file"
    rm -rf "$work"
    return 1
  fi
  actual="$(sha256_of "$work/$file")"
  if [ "$actual" != "$expected" ]; then
    echo "::warning::$file does not match its SHA-256 in $DIST/SHASUMS256.txt${actual:+ }${actual:-, and no SHA-256 tool was found to check it}; not used"
    rm -rf "$work"
    return 1
  fi
  if ! tar -xzf "$work/$file" -C "$work" || ! runs_as_major "$work/$name/bin/node"; then
    echo "::warning::$file did not unpack into a Node.js $MAJOR that runs here"
    rm -rf "$work"
    return 1
  fi
  rm -rf "${root:?}/$name"
  mv "$work/$name" "$root/$name" || return 1
  rm -rf "$work"
  echo "Node.js ${name#node-v} from nodejs.org, checked against its SHA-256 ($root/$name/bin)"
  DOWNLOADED="$root/$name/bin"
}

DOWNLOADED=""
if download; then
  found "$DOWNLOADED"
fi

if [ -n "$JOB_MAJOR" ]; then
  JOB_NODE="the job's own Node.js is $(node --version 2>/dev/null)"
else
  JOB_NODE="the job has no Node.js of its own"
fi
echo "::error::This action needs Node.js $MAJOR or newer: $JOB_NODE, the runner's tool cache has no complete Node.js $MAJOR, and none could be downloaded from nodejs.org. Provide one before the action, for example with actions/setup-node and node-version: $MAJOR."
exit 1
