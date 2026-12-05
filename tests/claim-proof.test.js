'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { makeProof, artifactNameOf } = require('../scripts/claim-proof.js');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'claim-proof.js');

// The proof a fork's claim carries: a secret only this run knows, whose hash
// names an artifact only this run can upload. What these pin is its shape, the
// name the platform computes the same way, and that the secret is masked first
// and never lands where anything else can read or print it.

test('proof: 32 random bytes as 64 lowercase hex characters', () => {
  const proof = makeProof(crypto.randomBytes);
  assert.match(proof, /^[0-9a-f]{64}$/);
  assert.notEqual(makeProof(crypto.randomBytes), proof);

  const asked = [];
  const fixed = makeProof((size) => {
    asked.push(size);
    return Buffer.alloc(size, 0xab);
  });
  assert.deepEqual(asked, [32]);
  assert.equal(fixed, 'ab'.repeat(32));
});

test('artifact name: ironbee-claim- and the SHA-256 hex of the proof\'s UTF-8 bytes', () => {
  const proof = 'ab'.repeat(32);
  const expected = crypto.createHash('sha256').update(Buffer.from(proof, 'utf8')).digest('hex');
  assert.equal(artifactNameOf(proof), `ironbee-claim-${expected}`);
  assert.match(artifactNameOf(proof), /^ironbee-claim-[0-9a-f]{64}$/);
  assert.notEqual(artifactNameOf(proof), artifactNameOf('cd'.repeat(32)));
  // A known vector, so a change of hash or encoding cannot pass unnoticed.
  assert.equal(
    artifactNameOf('0'.repeat(64)),
    'ironbee-claim-60e05bd1b195af2f94112fa7197a5c88289058840ce7c6df9693756bc6250f55',
  );
});

/** The script run as the step runs it, in a fresh RUNNER_TEMP. */
function runStep() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-temp-'));
  const output = path.join(temp, 'github-output');
  fs.writeFileSync(output, '');
  const result = spawnSync('node', [SCRIPT], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, RUNNER_TEMP: temp, GITHUB_OUTPUT: output },
  });
  assert.equal(result.status, 0, result.stderr);
  const outputs = Object.fromEntries(fs.readFileSync(output, 'utf8').trim().split('\n')
    .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  return { temp, result, outputs };
}

test('step: the mask line is the first thing printed, and the proof is printed nowhere else', () => {
  const { result, outputs } = runStep();
  const lines = result.stdout.split('\n');
  const mask = lines[0].match(/^::add-mask::([0-9a-f]{64})$/);
  assert.ok(mask, lines[0]);
  const proof = mask[1];
  assert.equal(result.stdout.split(proof).length, 2);
  assert.equal(result.stderr.includes(proof), false);
  // The step's outputs name the artifact and the files, never the secret.
  assert.deepEqual(Object.keys(outputs).sort(), ['artifact_name', 'artifact_path', 'proof_path']);
  for (const value of Object.values(outputs)) {
    assert.equal(value.includes(proof), false, value);
  }
  assert.equal(outputs.artifact_name, artifactNameOf(proof));
});

test('step: the proof is written for this user alone, under RUNNER_TEMP', () => {
  const { temp, result, outputs } = runStep();
  const proof = result.stdout.split('\n')[0].slice('::add-mask::'.length);
  assert.equal(outputs.proof_path, path.join(temp, 'ironbee-claim', 'proof'));
  assert.equal(fs.readFileSync(outputs.proof_path, 'utf8'), proof);
  assert.equal(fs.statSync(outputs.proof_path).mode & 0o777, 0o600);
});

// The uploaded folder is public to anyone who can read the run: it holds a
// file to carry the name, and never the proof.
test('step: the artifact folder holds a file, and never the proof', () => {
  const { temp, result, outputs } = runStep();
  const proof = result.stdout.split('\n')[0].slice('::add-mask::'.length);
  assert.equal(outputs.artifact_path, path.join(temp, 'ironbee-claim', 'artifact'));
  const files = fs.readdirSync(outputs.artifact_path);
  assert.ok(files.length > 0);
  for (const name of files) {
    const file = path.join(outputs.artifact_path, name);
    assert.equal(fs.statSync(file).isFile(), true, name);
    assert.equal(fs.readFileSync(file, 'utf8').includes(proof), false, name);
  }
  assert.equal(path.relative(outputs.artifact_path, outputs.proof_path).startsWith('..'), true);
});

// A second use of the action in the same job makes a new proof and replaces
// the old one, still for this user alone.
test('step: a second run replaces the proof and keeps its mode', () => {
  const { temp, result } = runStep();
  const first = result.stdout.split('\n')[0];
  const proofPath = path.join(temp, 'ironbee-claim', 'proof');
  fs.chmodSync(proofPath, 0o644);
  const again = spawnSync('node', [SCRIPT], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, RUNNER_TEMP: temp, GITHUB_OUTPUT: path.join(temp, 'github-output') },
  });
  assert.equal(again.status, 0, again.stderr);
  assert.notEqual(again.stdout.split('\n')[0], first);
  assert.equal(fs.readFileSync(proofPath, 'utf8'), again.stdout.split('\n')[0].slice('::add-mask::'.length));
  assert.equal(fs.statSync(proofPath).mode & 0o777, 0o600);
});

// Without the runner's own temporary directory, a fixed name in the shared one
// could be anyone's: each run makes a new directory only its user can enter.
test('step: without RUNNER_TEMP each run gets a fresh private directory', () => {
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-tmp-'));
  const run = () => {
    const result = spawnSync('node', [SCRIPT], { encoding: 'utf8', env: { PATH: process.env.PATH, TMPDIR: shared } });
    assert.equal(result.status, 0, result.stderr);
    const outputs = Object.fromEntries(result.stdout.trim().split('\n').filter((line) => /^[a-z_]+=/.test(line))
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
    return { proof: result.stdout.split('\n')[0].slice('::add-mask::'.length), outputs };
  };
  const first = run();
  const second = run();
  const firstDir = path.dirname(first.outputs.proof_path);
  const secondDir = path.dirname(second.outputs.proof_path);

  assert.notEqual(firstDir, secondDir);
  for (const [dir, made] of [[firstDir, first], [secondDir, second]]) {
    assert.equal(path.dirname(dir), shared);
    assert.match(path.basename(dir), /^ironbee-claim-/);
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(made.outputs.proof_path).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(made.outputs.proof_path, 'utf8'), made.proof);
    assert.equal(made.outputs.artifact_path, path.join(dir, 'artifact'));
  }
  assert.equal(fs.existsSync(path.join(shared, 'ironbee-claim')), false);
});
