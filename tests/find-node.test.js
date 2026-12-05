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

const temporary = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

/**
 * A directory of links to the system tools the script uses and nothing else,
 * so a Node.js installed on the machine running these tests is never found.
 */
const TOOLS = (() => {
  const dir = temporary('find-node-tools-');
  for (const name of ['bash', 'uname', 'sort', 'grep', 'head', 'cut', 'awk', 'curl', 'tar', 'gzip', 'xz', 'mktemp', 'mkdir', 'mv', 'rm', 'cat', 'sha256sum', 'shasum', 'openssl', 'perl']) {
    const found = spawnSync('bash', ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim();
    if (found.startsWith('/')) {
      fs.symlinkSync(found, path.join(dir, name));
    }
  }
  return dir;
})();

/** A `node` in `dir` that reports `version`, as the script asks it. */
function nodeStub(dir, version) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'node'), [
    '#!/bin/sh',
    'case "$1" in',
    `  --version) echo "v${version}" ;;`,
    `  -p) echo "${version.split('.')[0]}" ;;`,
    `  *) echo "node ${version}" ;;`,
    'esac',
    '',
  ].join('\n'), { mode: 0o755 });
  return dir;
}

/** A tool cache as actions/setup-node lays it out: `{ version, arch, complete }` each. */
function toolCache(entries) {
  const root = temporary('find-node-cache-');
  for (const { version, arch = ARCH, complete = true } of entries) {
    nodeStub(path.join(root, 'node', version, arch, 'bin'), version);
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
  return pathToFileURL(dir).href;
}

const NOWHERE = pathToFileURL(path.join(os.tmpdir(), 'find-node-no-such-dist')).href;

/** The script, run as the step runs it; what it wrote and printed. */
function find({ jobBin = null, cache = null, distUrl = NOWHERE } = {}) {
  const files = temporary('find-node-files-');
  const runnerTemp = path.join(files, 'runner temp');
  fs.mkdirSync(runnerTemp);
  const output = path.join(files, 'output');
  const githubPath = path.join(files, 'path');
  fs.writeFileSync(output, '');
  fs.writeFileSync(githubPath, '');
  const result = spawnSync(BASH, [SCRIPT, distUrl], {
    encoding: 'utf8',
    env: {
      PATH: [jobBin, TOOLS].filter(Boolean).join(path.delimiter),
      ...(cache ? { RUNNER_TOOL_CACHE: cache } : {}),
      RUNNER_TEMP: runnerTemp,
      GITHUB_OUTPUT: output,
      GITHUB_PATH: githubPath,
    },
  });
  // Whatever happened, nothing went on the job's PATH.
  assert.equal(fs.readFileSync(githubPath, 'utf8'), '');
  const written = fs.readFileSync(output, 'utf8');
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    written,
    bin: written.startsWith('bin=') ? written.slice('bin='.length).replace(/\n$/, '') : null,
    runnerTemp,
  };
}

/** What a found Node.js reports, run for real. */
const versionOf = (bin) => execFileSync(path.join(bin, 'node'), ['--version'], { encoding: 'utf8' }).trim();

test("find node: the job's own Node.js 22 or newer is used, and nothing is looked up past it", () => {
  for (const version of ['22.5.1', '24.0.0']) {
    const result = find({
      jobBin: nodeStub(temporary('find-node-job-'), version),
      cache: toolCache([{ version: '22.11.0' }]),
      distUrl: dist(),
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(result.written, 'bin=\n', version);
    assert.match(result.stdout, new RegExp(`The job's own Node\\.js v${version.replace(/\./g, '\\.')}`));
  }
});

// The cache holds what the runner image or earlier setups left: several
// versions, one still being copied, others for another architecture or major.
test('find node: an older job Node.js is passed over for the newest complete Node.js 22 in the tool cache, used where it is', () => {
  const cache = toolCache([
    { version: '22.3.0' },
    { version: '22.9.0' },
    { version: '22.11.0' },
    { version: '22.12.0', complete: false },
    { version: '22.20.0', arch: OTHER_ARCH },
    { version: '22.13.0-rc.1' },
    { version: '24.1.0' },
    { version: '20.18.0' },
  ]);
  const result = find({ jobBin: nodeStub(temporary('find-node-job-'), '20.18.0'), cache, distUrl: dist() });

  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.bin, path.join(cache, 'node', '22.11.0', ARCH, 'bin'));
  assert.equal(versionOf(result.bin), 'v22.11.0');
  assert.deepEqual(fs.readdirSync(result.runnerTemp), []);
});

test('find node: a job with no Node.js of its own is served from the tool cache too', () => {
  const cache = toolCache([{ version: '22.11.0' }]);
  const result = find({ cache });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.bin, path.join(cache, 'node', '22.11.0', ARCH, 'bin'));
});

test('find node: a cached Node.js that does not run as 22 is passed over', () => {
  const cache = toolCache([{ version: '22.11.0' }, { version: '22.12.0' }]);
  fs.writeFileSync(path.join(cache, 'node', '22.12.0', ARCH, 'bin', 'node'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const result = find({ cache });
  assert.equal(result.bin, path.join(cache, 'node', '22.11.0', ARCH, 'bin'));
});

test('find node: with none cached, the official build is downloaded, checked against its SHA-256, and unpacked under RUNNER_TEMP', () => {
  const result = find({
    jobBin: nodeStub(temporary('find-node-job-'), '20.18.0'),
    cache: toolCache([{ version: '22.12.0', complete: false }, { version: '22.20.0', arch: OTHER_ARCH }]),
    distUrl: dist(),
  });

  assert.equal(result.status, 0, result.stdout + result.stderr);
  const root = path.join(result.runnerTemp, 'ironbee-node');
  assert.equal(result.bin, path.join(root, `node-v22.99.0-${OS}-${ARCH}`, 'bin'));
  assert.equal(versionOf(result.bin), 'v22.99.0');
  // Unpacked beside it and moved in: no download is left behind.
  assert.deepEqual(fs.readdirSync(root), [`node-v22.99.0-${OS}-${ARCH}`]);
});

test('find node: a download that does not match its SHA-256 is not used', () => {
  const result = find({ distUrl: dist({ badSum: true }) });

  assert.equal(result.status, 1);
  assert.equal(result.written, '');
  assert.match(result.stdout, /does not match its SHA-256/);
  assert.match(result.stdout, /::error::This action needs Node\.js 22 or newer/);
  assert.deepEqual(fs.readdirSync(path.join(result.runnerTemp, 'ironbee-node')), []);
});

test('find node: with no Node.js 22 anywhere, the error says what the job can do', () => {
  const none = find();
  assert.equal(none.status, 1);
  assert.equal(none.written, '');
  assert.match(none.stdout, /::error::This action needs Node\.js 22 or newer: the job has no Node\.js of its own, the runner's tool cache has no complete Node\.js 22, and none could be downloaded from nodejs\.org\. Provide one before the action, for example with actions\/setup-node and node-version: 22\./);

  const old = find({ jobBin: nodeStub(temporary('find-node-job-'), '20.18.0'), cache: toolCache([{ version: '20.18.0' }]) });
  assert.equal(old.status, 1);
  assert.match(old.stdout, /the job's own Node\.js is v20\.18\.0/);
});
