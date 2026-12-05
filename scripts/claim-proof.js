#!/usr/bin/env node

// The proof a fork pull request's run gives the platform with its claim.
//
// Only code inside a workflow run can upload an artifact into it, so a random
// secret whose SHA-256 names an artifact of this run shows the claim comes from
// it. The secret goes to the platform alone: it is masked before anything else
// is printed, kept in a file only this user reads, and never in a step output
// or in the uploaded folder. The artifact's name says nothing about it.

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ARTIFACT_PREFIX = 'ironbee-claim-';

/** 32 random bytes as 64 lowercase hex characters. */
function makeProof(randomBytes) {
  return randomBytes(32).toString('hex');
}

/** `ironbee-claim-` and the lowercase hex SHA-256 of the proof's UTF-8 bytes. */
function artifactNameOf(proof) {
  return `${ARTIFACT_PREFIX}${crypto.createHash('sha256').update(String(proof), 'utf8').digest('hex')}`;
}

function main() {
  const proof = makeProof(crypto.randomBytes);
  // First, so no line the runner prints after this can carry it in the clear.
  process.stdout.write(`::add-mask::${proof}\n`);

  const dir = path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'ironbee-claim');
  const artifactDir = path.join(dir, 'artifact');
  fs.mkdirSync(artifactDir, { recursive: true, mode: 0o700 });

  const proofPath = path.join(dir, 'proof');
  // Removed first: the mode applies only to a file this call creates.
  fs.rmSync(proofPath, { force: true });
  fs.writeFileSync(proofPath, proof, { mode: 0o600 });

  // The upload needs a file, and this one is nothing but its name's carrier.
  fs.writeFileSync(
    path.join(artifactDir, 'ironbee-claim.txt'),
    'This artifact\'s name lets IronBee confirm that a verification claim came from this workflow run.\n',
  );

  const artifactName = artifactNameOf(proof);
  const body = `artifact_name=${artifactName}\nartifact_path=${artifactDir}\nproof_path=${proofPath}\n`;
  const file = process.env.GITHUB_OUTPUT;
  if (file) {
    fs.appendFileSync(file, body);
  } else {
    process.stdout.write(body);
  }
  console.log(`Made the run's proof; its artifact is ${artifactName}`);
}

module.exports = { makeProof, artifactNameOf, ARTIFACT_PREFIX };

if (require.main === module) {
  main();
}
