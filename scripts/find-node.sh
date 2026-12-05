#!/usr/bin/env bash

# The Node.js this action runs on, found without touching the job's PATH:
# actions/setup-node writes its directory there, and every later step of the
# job, the user's own included, would then run on it. In order: the job's own
# `node` when it is new enough, the runner's tool cache, a checked download.
# Writes as step outputs `bin`, that Node.js's directory (empty when the job's
# own is used), `tools`, the prefix the action installs its tools into, and
# `path`, what the action's own steps put first on their PATH.
# A shell script, because the job may have no Node.js at all.

set -u -o pipefail

# The oldest Node.js the action's tools run on, and the major it downloads.
MINIMUM=22.16.0
MAJOR=22
DIST="${1:-https://nodejs.org/dist/latest-v${MAJOR}.x}"

case "$(uname -s)" in
  Linux) OS=linux ;;
  Darwin) OS=darwin ;;
  MINGW* | MSYS* | CYGWIN*) OS=win ;;
  *) OS="" ;;
esac
# The tool cache names an architecture as Node.js does, and so does nodejs.org
# for these two.
case "$(uname -m)" in
  x86_64 | amd64) ARCH=x64 ;;
  aarch64 | arm64) ARCH=arm64 ;;
  *) ARCH="" ;;
esac

# A directory as this shell's PATH takes it: Git Bash on Windows reads none in
# the form the runner names it.
posix_path() {
  if [ "$OS" = win ] && command -v cygpath > /dev/null 2>&1; then
    cygpath -u "$1"
  else
    printf '%s\n' "$1"
  fi
}

# A directory of the action's own: under RUNNER_TEMP, the job's alone, and
# outside a runner one made for this run, since a fixed name in a shared
# temporary directory is one another user could create first and fill.
own_directory() {
  if [ -n "${RUNNER_TEMP:-}" ]; then
    printf '%s\n' "$RUNNER_TEMP/$1"
  else
    mktemp -d "${TMPDIR:-/tmp}/$1.XXXXXX"
  fi
}

# The action's global installs go to a prefix of its own, never the global
# prefix of the job's Node.js, which may not be the runner user's to write.
# npm puts their commands in its bin/, on Windows in the prefix itself.
if ! TOOLS="$(own_directory ironbee-tools)"; then
  echo "::error::could not make a directory for the action's tools"
  exit 1
fi
if [ "$OS" = win ]; then
  TOOLS_BIN="$(posix_path "$TOOLS")"
else
  TOOLS_BIN="$TOOLS/bin"
fi

found() {
  local outputs
  outputs="$(printf 'bin=%s\ntools=%s\npath=%s' "$1" "$TOOLS" "$TOOLS_BIN${1:+:$1}")"
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    printf '%s\n' "$outputs" >> "$GITHUB_OUTPUT"
  else
    printf '%s\n' "$outputs"
  fi
  exit 0
}

# The version `$1` reports when it runs, or nothing.
version_of() {
  "$1" -p 'process.versions.node' 2>/dev/null || true
}

# Whether `$1` is MINIMUM or newer, compared part by part as numbers.
new_enough() {
  local have want i
  IFS=. read -r -a have <<< "$1"
  IFS=. read -r -a want <<< "$MINIMUM"
  if [ "${#have[@]}" -ne 3 ]; then
    return 1
  fi
  for i in 0 1 2; do
    case "${have[$i]}" in
      '' | *[!0-9]*) return 1 ;;
    esac
    if [ "${have[$i]}" -gt "${want[$i]}" ]; then
      return 0
    fi
    if [ "${have[$i]}" -lt "${want[$i]}" ]; then
      return 1
    fi
  done
  return 0
}

JOB_VERSION="$(version_of node)"
if new_enough "$JOB_VERSION"; then
  echo "The job's own Node.js $JOB_VERSION ($(command -v node))"
  found ""
fi

# The tool cache's layout, as actions/setup-node writes it: <version>/<arch>/
# with <version>/<arch>.complete beside it once the copy is whole. The newest
# 22 that qualifies first, else the newest of the lowest major above it.
if [ -n "${RUNNER_TOOL_CACHE:-}" ] && [ -n "$ARCH" ]; then
  CACHE="$(posix_path "$RUNNER_TOOL_CACHE")/node"
  VERSIONS="$(
    for dir in "$CACHE"/*; do
      version="${dir##*/}"
      if [ -f "$dir/$ARCH.complete" ] && new_enough "$version"; then
        echo "$version"
      fi
    done | sort -t. -k1,1n -k2,2nr -k3,3nr
  )"
  for version in $VERSIONS; do
    # Windows keeps node.exe in the architecture's directory, the others in bin/.
    if [ "$OS" = win ]; then
      BIN="$CACHE/$version/$ARCH"
      NODE="$BIN/node.exe"
    else
      BIN="$CACHE/$version/$ARCH/bin"
      NODE="$BIN/node"
    fi
    if [ -x "$NODE" ] && new_enough "$(version_of "$NODE")"; then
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

# A transfer that stalls or crawls fails, and is tried again, rather than
# holding the job until its timeout.
fetch() {
  curl -fsSL --retry 3 --retry-delay 2 --retry-connrefused --retry-max-time 600 \
    --connect-timeout 20 --speed-limit 1024 --speed-time 30 --max-time 300 \
    -o "$2" "$1"
}

# A directory of the action's own, whole or not there at all: the build is
# unpacked beside it and moved in only once it is checked and runs, and only
# then is <name>.complete written beside it, as the tool cache marks a copy.
download() {
  local root work line expected file name actual version
  if [ -z "$OS" ] || [ -z "$ARCH" ] || [ "$OS" = win ]; then
    echo "::warning::this action downloads no Node.js for $(uname -s) on $(uname -m)"
    return 1
  fi
  root="$(own_directory ironbee-node)" || return 1
  # A Node.js an earlier use of the action in this job completed here is used
  # as it is: fetched again, a second download that fails would lose a working
  # one. Only a copy the action marked complete, of the major it downloads, is
  # ever run: anything else here it did not check.
  for version in $(
    for marker in "$root"/node-v"$MAJOR".*-"$OS-$ARCH".complete; do
      version="${marker##*/node-v}"
      version="${version%-"$OS-$ARCH".complete}"
      if [[ "$version" =~ ^$MAJOR\.[0-9]+\.[0-9]+$ ]] && [ -f "$marker" ] && [ -d "${marker%.complete}" ]; then
        echo "$version"
      fi
    done | sort -t. -k1,1nr -k2,2nr -k3,3nr
  ); do
    name="node-v$version-$OS-$ARCH"
    if [ -x "$root/$name/bin/node" ] && new_enough "$(version_of "$root/$name/bin/node")"; then
      echo "Node.js $version that this action downloaded earlier in the job ($root/$name/bin)"
      DOWNLOADED="$root/$name/bin"
      return 0
    fi
  done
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
  # Anything but a SHA-256 is none: no tool, one that failed, or one that
  # printed something else.
  actual="$(sha256_of "$work/$file")"
  if ! [[ "$actual" =~ ^[0-9a-f]{64}$ ]]; then
    echo "::warning::no SHA-256 of $file could be computed (tried sha256sum, shasum and openssl), so it is not used"
    rm -rf "$work"
    return 1
  fi
  if [ "$actual" != "$expected" ]; then
    echo "::warning::$file does not match its SHA-256 in $DIST/SHASUMS256.txt, so it is not used. Expected: $expected. Downloaded: $actual."
    rm -rf "$work"
    return 1
  fi
  if ! tar -xzf "$work/$file" -C "$work" || ! new_enough "$(version_of "$work/$name/bin/node")"; then
    echo "::warning::$file did not unpack into a Node.js $MINIMUM or newer that runs here"
    rm -rf "$work"
    return 1
  fi
  # One already there was not marked complete or does not run, or it would
  # have been used above. Its marker goes first, so none outlives the copy.
  rm -f "${root:?}/$name.complete"
  rm -rf "${root:?}/$name" 2> /dev/null
  # Anything left there, mv would put the new build inside it.
  if [ -e "$root/$name" ] || [ -L "$root/$name" ]; then
    echo "::warning::could not remove the earlier $name from $root, so the download is not moved in"
    rm -rf "$work"
    return 1
  fi
  if ! mv "$work/$name" "$root/$name"; then
    echo "::warning::could not move the unpacked $name into $root"
    rm -rf "$work"
    return 1
  fi
  rm -rf "$work"
  # Marked only once it runs as one that qualifies from where it now is.
  if ! new_enough "$(version_of "$root/$name/bin/node")"; then
    echo "::warning::$name does not run from $root, so it is not used"
    return 1
  fi
  if ! : > "$root/$name.complete"; then
    echo "::warning::could not mark $name complete, so a later use in this job downloads it again"
  fi
  echo "Node.js ${name#node-v} from nodejs.org, checked against its SHA-256 ($root/$name/bin)"
  DOWNLOADED="$root/$name/bin"
}

DOWNLOADED=""
if download; then
  found "$DOWNLOADED"
fi

if [ -n "$JOB_VERSION" ]; then
  JOB_NODE="the job's own Node.js is $JOB_VERSION"
else
  JOB_NODE="the job has no Node.js of its own"
fi
echo "::error::This action needs Node.js $MINIMUM or newer: $JOB_NODE, the runner's tool cache has none, and none could be downloaded from nodejs.org. Provide one before the action, for example with actions/setup-node and node-version: $MAJOR."
exit 1
