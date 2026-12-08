#!/usr/bin/env node

// The text a platform verification runs with: the caller's prompt, which says
// what to check, and `verification_context`, which says what the environment
// under test is like (how to sign in, what is switched off). A comment's focus
// replaces the prompt and never the context, so every run keeps the second.

'use strict';

const fs = require('fs');

/** Sets the context apart from what to check. */
const CONTEXT_HEADER = 'About the environment under test:';

/**
 * The prompt, then the context under its header. Without a context the prompt
 * comes back exactly as given, so a run that sets none sends what it always did.
 */
function buildVerifyPrompt({ userPrompt, userContext }) {
  const prompt = userPrompt == null ? '' : String(userPrompt);
  const context = userContext == null ? '' : String(userContext).trim();
  if (context.length === 0) {
    return prompt;
  }
  const head = prompt.trim();
  return `${head}${head.length > 0 ? '\n\n' : ''}${CONTEXT_HEADER}\n${context}`;
}

function main() {
  const [, , outPath] = process.argv;
  const text = buildVerifyPrompt({
    userPrompt: process.env.USER_PROMPT,
    userContext: process.env.USER_CONTEXT,
  });
  // Nothing to send leaves no file, a stale one included, so the step's size
  // check passes no prompt.
  if (text.length === 0) {
    fs.rmSync(outPath, { force: true });
    return;
  }
  fs.writeFileSync(outPath, `${text}\n`);
}

module.exports = { buildVerifyPrompt, CONTEXT_HEADER };

if (require.main === module) {
  main();
}
