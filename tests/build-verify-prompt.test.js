'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { buildVerifyPrompt, CONTEXT_HEADER } = require('../scripts/build-verify-prompt.js');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'build-verify-prompt.js');
const CONTEXT = 'Sign in as demo@example.com with the password in the login hint.\nPayments are switched off in this environment.';

test('verify prompt: the context comes after the prompt, under its own header', () => {
  assert.equal(
    buildVerifyPrompt({ userPrompt: 'check the coupon flow', userContext: CONTEXT }),
    `check the coupon flow\n\n${CONTEXT_HEADER}\n${CONTEXT}`,
  );
});

test('verify prompt: with no prompt the context is sent alone', () => {
  for (const userPrompt of ['', undefined, '  \n']) {
    assert.equal(buildVerifyPrompt({ userPrompt, userContext: CONTEXT }), `${CONTEXT_HEADER}\n${CONTEXT}`);
  }
});

// A run that sets no context sends what it sent before the input existed, to
// the character: the prompt is not even trimmed.
test('verify prompt: an empty context leaves the prompt exactly as given', () => {
  for (const userContext of ['', undefined, null, ' \n\t']) {
    assert.equal(buildVerifyPrompt({ userPrompt: '  check the cart\n', userContext }), '  check the cart\n');
    assert.equal(buildVerifyPrompt({ userPrompt: '', userContext }), '');
    assert.equal(buildVerifyPrompt({ userContext }), '');
  }
});

test('verify prompt: the context is trimmed, its inner lines kept', () => {
  assert.equal(
    buildVerifyPrompt({ userPrompt: 'check the cart', userContext: `\n${CONTEXT}\n\n` }),
    `check the cart\n\n${CONTEXT_HEADER}\n${CONTEXT}`,
  );
});

/** The script run as the step runs it, on a file that may already exist. */
function written(env, existing) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-prompt-'));
  const out = path.join(dir, 'prompt.txt');
  if (existing !== undefined) {
    fs.writeFileSync(out, existing);
  }
  execFileSync(process.execPath, [SCRIPT, out], {
    env: { PATH: process.env.PATH, ...env },
  });
  return fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : null;
}

test('verify prompt: the file is the text and a newline, as printf wrote the prompt before', () => {
  assert.equal(written({ USER_PROMPT: 'check the cart' }), 'check the cart\n');
  assert.equal(
    written({ USER_PROMPT: 'check the cart', USER_CONTEXT: CONTEXT }),
    `check the cart\n\n${CONTEXT_HEADER}\n${CONTEXT}\n`,
  );
  assert.equal(written({ USER_CONTEXT: CONTEXT }), `${CONTEXT_HEADER}\n${CONTEXT}\n`);
});

test('verify prompt: nothing to send leaves no file, a stale one removed', () => {
  assert.equal(written({}), null);
  assert.equal(written({ USER_PROMPT: '', USER_CONTEXT: '' }, 'left by an earlier run\n'), null);
});
