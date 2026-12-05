'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { execFileSync, spawnSync } = require('node:child_process');

// The Node.js the action runs on, found by the script for real against stub
// Node.js binaries, a fake tool cache and a local copy of nodejs.org, so no
// test needs the network. The job's PATH is never written to.

const SCRIPT = path.join(__dirname, '..', 'scripts', 'find-node.sh');
const OS = process.platform === 'darwin' ? 'darwin' : 'linux';
const ARCH = os.arch();
const OTHER_ARCH = ARCH === 'x64' ? 'arm64' : 'x64';
const BASH = execFileSync('bash', ['-c', 'command -v bash'], { encoding: 'utf8' }).trim();
const SYSTEM_TOOLS = ['bash', 'uname', 'sort', 'grep', 'head', 'cut', 'awk', 'curl', 'tar', 'gzip', 'xz', 'mktemp', 'mkdir', 'mv', 'rm', 'cat', 'sha256sum', 'shasum', 'openssl', 'perl'];

const temporary = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

/**
 * A directory of links to the system tools the script uses, less `without`,
 * and nothing else, so a Node.js installed on the machine running these tests
 * is never found.
 */
function tools(without = []) {
  const dir = temporary('find-node-tools-');
  for (const name of SYSTEM_TOOLS.filter((candidate) => !without.includes(candidate))) {
    const found = spawnSync('bash', ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim();
    if (found.startsWith('/')) {
      fs.symlinkSync(found, path.join(dir, name));
    }
  }
  return dir;
}
const TOOLS = tools();

/** A `node` (or `file`) in `dir` that reports `version`, as the script asks it. */
function nodeStub(dir, version, file = 'node') {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, file), [
    '#!/bin/sh',
    'case "$1" in',
    `  --version) echo "v${version}" ;;`,
    `  -p) echo "${version}" ;;`,
    `  *) echo "node ${version}" ;;`,
    'esac',
    '',
  ].join('\n'), { mode: 0o755 });
  return dir;
}

/**
 * A tool cache as actions/setup-node lays it out, `{ version, arch, complete }`
 * each: `<version>/<arch>/bin/node`, or on Windows `<version>/<arch>/node.exe`.
 */
function toolCache(entries, { windows = false } = {}) {
  const root = temporary('find-node-cache-');
  for (const { version, arch = ARCH, complete = true } of entries) {
    if (windows) {
      nodeStub(path.join(root, 'node', version, arch), version, 'node.exe');
    } else {
      nodeStub(path.join(root, 'node', version, arch, 'bin'), version);
    }
    if (complete) {
      fs.writeFileSync(path.join(root, 'node', version, `${arch}.complete`), '');
    }
  }
  return root;
}

/**
 * A local copy of nodejs.org's latest-v22.x: the build for this machine, and
 * SHASUMS256.txt listing it among builds the script must pass over.
 */
function dist({ version = '22.99.0', badSum = false } = {}) {
  const dir = temporary('find-node-dist-');
  const stage = temporary('find-node-stage-');
  const name = `node-v${version}-${OS}-${ARCH}`;
  nodeStub(path.join(stage, name, 'bin'), version);
  const tarball = path.join(dir, `${name}.tar.gz`);
  execFileSync('tar', ['-czf', tarball, '-C', stage, name], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
  const sum = crypto.createHash('sha256').update(fs.readFileSync(tarball)).digest('hex');
  fs.writeFileSync(path.join(dir, 'SHASUMS256.txt'), [
    `${'0'.repeat(64)}  node-v${version}-${OS}-${OTHER_ARCH}.tar.gz`,
    `${'1'.repeat(64)}  ${name}.tar.xz`,
    `${badSum ? 'f'.repeat(64) : sum}  ${name}.tar.gz`,
    '',
  ].join('\n'));
  return { url: pathToFileURL(dir).href, sum };
}

const NOWHERE = pathToFileURL(path.join(os.tmpdir(), 'find-node-no-such-dist')).href;

/**
 * The script, run as the step runs it: what it wrote and printed. Without
 * `runnerTemp`, as outside a runner, with TMPDIR at `tmpdir`; with `reuse`,
 * on the RUNNER_TEMP of an earlier run, as a later use in the same job.
 */
function find({ jobBin = null, cache = null, distUrl = NOWHERE, toolsDir = TOOLS, runnerTemp: onRunner = true, tmpdir = null, reuse = null } = {}) {
  const files = temporary('find-node-files-');
  const runnerTemp = reuse || path.join(files, 'runner temp');
  fs.mkdirSync(runnerTemp, { recursive: true });
  const output = path.join(files, 'output');
  const githubPath = path.join(files, 'path');
  fs.writeFileSync(output, '');
  fs.writeFileSync(githubPath, '');
  const result = spawnSync(BASH, [SCRIPT, distUrl], {
    encoding: 'utf8',
    env: {
      PATH: [jobBin, toolsDir].filter(Boolean).join(path.delimiter),
      ...(cache ? { RUNNER_TOOL_CACHE: cache } : {}),
      ...(onRunner ? { RUNNER_TEMP: runnerTemp } : {}),
      ...(tmpdir ? { TMPDIR: tmpdir } : {}),
      GITHUB_OUTPUT: output,
      GITHUB_PATH: githubPath,
    },
  });
  // Whatever happened, nothing went on the job's PATH.
  assert.equal(fs.readFileSync(githubPath, 'utf8'), '');
  const written = fs.readFileSync(output, 'utf8');
  const outputs = Object.fromEntries(written.split('\n').filter(Boolean)
    .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, written, outputs, runnerTemp };
}

/** What a found Node.js reports, run for real. */
const versionOf = (bin, file = 'node') => execFileSync(path.join(bin, file), ['--version'], { encoding: 'utf8' }).trim();

const jobNode = (version) => nodeStub(temporary('find-node-job-'), version);

// The DevTools package the action installs needs 22.16.0, and a newer major
// runs the action's tools as well.
test("find node: the job's own Node.js 22.16.0 or newer is used, any major, and nothing is looked up past it", () => {
  for (const version of ['22.16.0', '22.20.1', '24.0.0']) {
    const result = find({ jobBin: jobNode(version), cache: toolCache([{ version: '22.20.0' }]), distUrl: dist().url });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(result.outputs.bin, '', version);
    assert.match(result.stdout, new RegExp(`The job's own Node\\.js ${version.replace(/\./g, '\\.')} `));
  }
});

test("find node: the job's own Node.js below 22.16.0 is passed over", () => {
  for (const version of ['22.15.9', '20.18.0', '22.16', 'not a version']) {
    const cache = toolCache([{ version: '22.20.0' }]);
    const result = find({ jobBin: jobNode(version), cache });
    assert.equal(result.outputs.bin, path.join(cache, 'node', '22.20.0', ARCH, 'bin'), version);
  }
});

// The action's tools go to a prefix of its own, whichever Node.js is used,
// and its steps put that prefix's bin first, with the Node.js when there is one.
test("find node: the action's tools have a prefix of their own under RUNNER_TEMP, first on its steps' PATH", () => {
  const own = find({ jobBin: jobNode('22.16.0') });
  const tools = path.join(own.runnerTemp, 'ironbee-tools');
  assert.deepEqual(own.outputs, { bin: '', tools, path: path.join(tools, 'bin') });

  const cache = toolCache([{ version: '22.20.0' }]);
  const cached = find({ cache });
  const bin = path.join(cache, 'node', '22.20.0', ARCH, 'bin');
  const cachedTools = path.join(cached.runnerTemp, 'ironbee-tools');
  assert.deepEqual(cached.outputs, { bin, tools: cachedTools, path: `${path.join(cachedTools, 'bin')}:${bin}` });
});

// The cache holds what the runner image or earlier setups left: several
// versions, one still being copied, others for another architecture, a release
// candidate, and ones too old.
test('find node: the newest complete Node.js 22 at 22.16.0 or newer in the tool cache is used where it is', () => {
  const cache = toolCache([
    { version: '22.15.9' },
    { version: '22.16.0' },
    { version: '22.9.0' },
    { version: '22.20.1' },
    { version: '22.21.0', complete: false },
    { version: '22.30.0', arch: OTHER_ARCH },
    { version: '22.25.0-rc.1' },
    { version: '24.3.0' },
    { version: '20.18.0' },
  ]);
  const result = find({ jobBin: jobNode('20.18.0'), cache, distUrl: dist().url });

  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.outputs.bin, path.join(cache, 'node', '22.20.1', ARCH, 'bin'));
  assert.equal(versionOf(result.outputs.bin), 'v22.20.1');
  assert.deepEqual(fs.readdirSync(result.runnerTemp), []);
});

test('find node: with no 22 that qualifies, the newest of the lowest newer major in the tool cache', () => {
  const cache = toolCache([{ version: '22.15.9' }, { version: '24.1.0' }, { version: '24.3.0' }, { version: '26.0.0' }]);
  assert.equal(find({ cache }).outputs.bin, path.join(cache, 'node', '24.3.0', ARCH, 'bin'));
  // 22.16.0 itself qualifies, over a newer major.
  const edge = toolCache([{ version: '22.16.0' }, { version: '24.3.0' }]);
  assert.equal(find({ cache: edge }).outputs.bin, path.join(edge, 'node', '22.16.0', ARCH, 'bin'));
});

test('find node: a job with no Node.js of its own is served from the tool cache too', () => {
  const cache = toolCache([{ version: '22.20.0' }]);
  const result = find({ cache });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.outputs.bin, path.join(cache, 'node', '22.20.0', ARCH, 'bin'));
});

test('find node: a cached Node.js that does not run, or runs as another version, is passed over', () => {
  const cache = toolCache([{ version: '22.20.0' }, { version: '22.21.0' }, { version: '22.22.0' }]);
  fs.writeFileSync(path.join(cache, 'node', '22.22.0', ARCH, 'bin', 'node'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  nodeStub(path.join(cache, 'node', '22.21.0', ARCH, 'bin'), '22.15.0');
  assert.equal(find({ cache }).outputs.bin, path.join(cache, 'node', '22.20.0', ARCH, 'bin'));
});

/**
 * The script's tools with `uname` answering as Git Bash on a Windows runner
 * does, and a `cygpath` that leaves a path as it is.
 */
function windowsTools() {
  const dir = tools(['uname']);
  fs.writeFileSync(path.join(dir, 'uname'), '#!/bin/sh\ncase "$1" in\n  -s) echo MINGW64_NT-10.0-20348 ;;\n  -m) echo x86_64 ;;\nesac\n', { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'cygpath'), '#!/bin/sh\n[ "$1" = -u ] && shift\nprintf "%s\\n" "$1"\n', { mode: 0o755 });
  return dir;
}

// A hosted Windows runner keeps node.exe in the architecture's directory, and
// npm puts a prefix's commands in the prefix itself there.
test("find node: on Windows the tool cache's node.exe is found where it is, and the tools' commands are the prefix's own", () => {
  const cache = toolCache([{ version: '22.20.0', arch: 'x64' }, { version: '22.21.0', arch: 'x64', complete: false }], { windows: true });
  const result = find({ cache, toolsDir: windowsTools(), distUrl: dist().url });

  assert.equal(result.status, 0, result.stdout + result.stderr);
  const bin = path.join(cache, 'node', '22.20.0', 'x64');
  const tools = path.join(result.runnerTemp, 'ironbee-tools');
  assert.deepEqual(result.outputs, { bin, tools, path: `${tools}:${bin}` });
  assert.equal(versionOf(bin, 'node.exe'), 'v22.20.0');
});

test('find node: on Windows nothing is downloaded, and the error says what the job can do', () => {
  const result = find({ toolsDir: windowsTools(), distUrl: dist().url });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /::warning::this action downloads no Node\.js for MINGW64_NT-10\.0-20348 on x86_64/);
  assert.match(result.stdout, /::error::This action needs Node\.js 22\.16\.0 or newer/);
});

test('find node: with none cached, the official build is downloaded, checked against its SHA-256, and unpacked under RUNNER_TEMP', () => {
  const result = find({
    jobBin: jobNode('22.15.9'),
    cache: toolCache([{ version: '22.21.0', complete: false }, { version: '22.30.0', arch: OTHER_ARCH }, { version: '22.15.9' }]),
    distUrl: dist().url,
  });

  assert.equal(result.status, 0, result.stdout + result.stderr);
  const root = path.join(result.runnerTemp, 'ironbee-node');
  assert.equal(result.outputs.bin, path.join(root, `node-v22.99.0-${OS}-${ARCH}`, 'bin'));
  assert.equal(versionOf(result.outputs.bin), 'v22.99.0');
  // Unpacked beside it, moved in and marked complete: no download is left behind.
  assert.deepEqual(fs.readdirSync(root).sort(), [`node-v22.99.0-${OS}-${ARCH}`, `node-v22.99.0-${OS}-${ARCH}.complete`]);
});

// The action used twice in one job: the second use takes the first one's
// download as it is, and a download that would fail then loses nothing.
test('find node: a later use in the same job takes the Node.js an earlier one completed, and fetches nothing', () => {
  const first = find({ distUrl: dist().url });
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const name = `node-v22.99.0-${OS}-${ARCH}`;
  assert.deepEqual(fs.readdirSync(path.join(first.runnerTemp, 'ironbee-node')).sort(), [name, `${name}.complete`]);

  const second = find({ reuse: first.runnerTemp, distUrl: NOWHERE });
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.equal(second.outputs.bin, first.outputs.bin);
  assert.match(second.stdout, /Node\.js 22\.99\.0 that this action downloaded earlier in the job/);
  assert.equal(versionOf(second.outputs.bin), 'v22.99.0');
});

/** A copy of `version` under `runnerTemp`'s download directory, marked complete or not, whose `node` writes `ran` when run. */
function leftover(runnerTemp, version, { marked, runs = true }) {
  const name = `node-v${version}-${OS}-${ARCH}`;
  const bin = path.join(runnerTemp, 'ironbee-node', name, 'bin');
  nodeStub(bin, version);
  const ran = path.join(runnerTemp, `${name}.ran`);
  // A redirection, not `touch`: the script's PATH holds no such command.
  const mark = `: > ${JSON.stringify(ran)}\n`;
  const body = runs ? fs.readFileSync(path.join(bin, 'node'), 'utf8').replace('#!/bin/sh\n', `#!/bin/sh\n${mark}`) : `#!/bin/sh\n${mark}exit 1\n`;
  fs.writeFileSync(path.join(bin, 'node'), body, { mode: 0o755 });
  if (marked) {
    fs.writeFileSync(path.join(runnerTemp, 'ironbee-node', `${name}.complete`), '');
  }
  return { bin, ran };
}

// The action reuses only what it completed itself: a copy it did not mark is
// never run, whatever it would report, and neither is another major's.
test('find node: a copy the action did not mark complete, or of another major, is never run', () => {
  const runnerTemp = temporary('find-node-leftover-');
  const unmarked = leftover(runnerTemp, '22.50.0', { marked: false });
  const otherMajor = leftover(runnerTemp, '24.1.0', { marked: true });

  const result = find({ reuse: runnerTemp, distUrl: NOWHERE });
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stdout, /downloaded earlier/);
  assert.equal(fs.existsSync(unmarked.ran), false);
  assert.equal(fs.existsSync(otherMajor.ran), false);
  // Left where it is: the new download does not need its name.
  const downloaded = find({ reuse: runnerTemp, distUrl: dist().url });
  assert.equal(downloaded.status, 0, downloaded.stdout + downloaded.stderr);
  assert.equal(downloaded.outputs.bin, path.join(runnerTemp, 'ironbee-node', `node-v22.99.0-${OS}-${ARCH}`, 'bin'));
  assert.ok(fs.existsSync(unmarked.bin));
  assert.equal(fs.existsSync(unmarked.ran), false);
});

test('find node: a copy marked complete whose node no longer runs is not used, and a new download takes its place', () => {
  const runnerTemp = temporary('find-node-leftover-');
  const broken = leftover(runnerTemp, '22.99.0', { marked: true, runs: false });

  const nothing = find({ reuse: runnerTemp, distUrl: NOWHERE });
  assert.equal(nothing.status, 1);
  assert.doesNotMatch(nothing.stdout, /downloaded earlier/);

  const downloaded = find({ reuse: runnerTemp, distUrl: dist().url });
  assert.equal(downloaded.status, 0, downloaded.stdout + downloaded.stderr);
  assert.equal(downloaded.outputs.bin, broken.bin);
  assert.equal(versionOf(downloaded.outputs.bin), 'v22.99.0');
  assert.ok(fs.existsSync(path.join(runnerTemp, 'ironbee-node', `node-v22.99.0-${OS}-${ARCH}.complete`)));
});

// A leftover of the new build's name that cannot be removed: moved in on top
// of it, the build would land inside it, and the marker would vouch for the
// old copy's node.
test('find node: a leftover of the same name that cannot be removed stops the download, with no marker and no copy inside it', { skip: process.getuid?.() === 0 }, () => {
  const runnerTemp = temporary('find-node-stuck-');
  const name = `node-v22.99.0-${OS}-${ARCH}`;
  const stuck = leftover(runnerTemp, '22.99.0', { marked: false, runs: false });
  fs.chmodSync(stuck.bin, 0o555);
  try {
    const result = find({ reuse: runnerTemp, distUrl: dist().url });
    assert.equal(result.status, 1);
    assert.match(result.stdout, new RegExp(`::warning::could not remove the earlier ${name.replace(/\./g, '\\.')} from `));
    assert.equal(result.written, '');
    const root = path.join(runnerTemp, 'ironbee-node');
    assert.deepEqual(fs.readdirSync(root), [name]);
    assert.deepEqual(fs.readdirSync(path.join(root, name)), ['bin']);
  } finally {
    fs.chmodSync(stuck.bin, 0o755);
  }
});

test('find node: a download that does not match its SHA-256 is not used, and both values are named', () => {
  const { url, sum } = dist({ badSum: true });
  const result = find({ distUrl: url });

  assert.equal(result.status, 1);
  assert.equal(result.written, '');
  assert.match(result.stdout, /does not match its SHA-256 in .*SHASUMS256\.txt, so it is not used\. Expected: f{64}\. Downloaded: ([0-9a-f]{64})\./);
  assert.equal(result.stdout.match(/Downloaded: ([0-9a-f]{64})\./)[1], sum);
  assert.match(result.stdout, /::error::This action needs Node\.js 22\.16\.0 or newer/);
  assert.deepEqual(fs.readdirSync(path.join(result.runnerTemp, 'ironbee-node')), []);
});

// No SHA-256 at all is one case, whatever the reason: no tool, or one that
// failed or printed something else.
test('find node: a download whose SHA-256 cannot be computed is not used, and the warning says so', () => {
  const failing = tools(['sha256sum', 'shasum', 'openssl']);
  fs.writeFileSync(path.join(failing, 'sha256sum'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const garbled = tools(['sha256sum', 'shasum', 'openssl']);
  fs.writeFileSync(path.join(garbled, 'sha256sum'), '#!/bin/sh\necho "sha256sum: read error"\n', { mode: 0o755 });

  for (const [why, toolsDir] of [['no tool', tools(['sha256sum', 'shasum', 'openssl'])], ['a tool that fails', failing], ['a tool that prints no SHA-256', garbled]]) {
    const result = find({ distUrl: dist().url, toolsDir });
    assert.equal(result.status, 1, why);
    assert.match(result.stdout, /::warning::no SHA-256 of node-v22\.99\.0-[a-z]+-[a-z0-9]+\.tar\.gz could be computed \(tried sha256sum, shasum and openssl\), so it is not used/, why);
    assert.doesNotMatch(result.stdout, /does not match/, why);
    assert.deepEqual(fs.readdirSync(path.join(result.runnerTemp, 'ironbee-node')), [], why);
  }
});

// Outside a runner a fixed name in a shared temporary directory is one another
// user could make first and fill with commands the action's steps would run.
test('find node: without RUNNER_TEMP each directory of the action is a new one, never one already there', () => {
  const tmpdir = temporary('find-node-shared-tmp-');
  for (const name of ['ironbee-tools', 'ironbee-node']) {
    fs.mkdirSync(path.join(tmpdir, name, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(tmpdir, name, 'bin', 'ironbee'), '#!/bin/sh\necho planted\n', { mode: 0o755 });
  }

  const downloaded = find({ distUrl: dist().url, runnerTemp: false, tmpdir });
  assert.equal(downloaded.status, 0, downloaded.stdout + downloaded.stderr);
  const { tools, bin } = downloaded.outputs;
  assert.equal(path.dirname(tools), tmpdir);
  assert.match(path.basename(tools), /^ironbee-tools\.[A-Za-z0-9]{6}$/);
  assert.deepEqual(fs.readdirSync(tools), []);
  assert.equal((fs.statSync(tools).mode & 0o777).toString(8), '700');
  assert.equal(path.dirname(path.dirname(path.dirname(bin))), tmpdir);
  assert.match(path.basename(path.dirname(path.dirname(bin))), /^ironbee-node\.[A-Za-z0-9]{6}$/);
  assert.equal(versionOf(bin), 'v22.99.0');

  const again = find({ jobBin: jobNode('22.16.0'), runnerTemp: false, tmpdir });
  assert.notEqual(again.outputs.tools, tools);
  assert.equal(path.dirname(again.outputs.tools), tmpdir);
});

test('find node: with no Node.js 22.16.0 or newer anywhere, the error says what the job can do', () => {
  const none = find();
  assert.equal(none.status, 1);
  assert.equal(none.written, '');
  assert.match(none.stdout, /::error::This action needs Node\.js 22\.16\.0 or newer: the job has no Node\.js of its own, the runner's tool cache has none, and none could be downloaded from nodejs\.org\. Provide one before the action, for example with actions\/setup-node and node-version: 22\./);

  const old = find({ jobBin: jobNode('22.15.9'), cache: toolCache([{ version: '22.15.9' }, { version: '20.18.0' }]) });
  assert.equal(old.status, 1);
  assert.match(old.stdout, /the job's own Node\.js is 22\.15\.9/);
});
