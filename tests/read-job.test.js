'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  summarize, verdictOf, jobUrlOf, parseOutput, platformPublishes, writeOutputs,
  claimRefusalOf, claimRefusalWords, CLAIM_REFUSALS,
} = require('../scripts/read-job.js');

const HOST = 'console.ironbee.dev';

function job(overrides) {
  return {
    id: 'job-1',
    name: 'shop preview',
    status: 'succeeded',
    attempt: 'sess-1',
    ...overrides,
  };
}

// ─── Telling the two shapes apart ────────────────────────────────────────────
//
// Both land on stdout and both can accompany a non-zero exit, so the exit code
// cannot separate them. Only the presence of `id` can.

test('parse: a job body is recognised by its id', () => {
  const parsed = parseOutput(JSON.stringify(job()));
  assert.equal(parsed.kind, 'job');
  assert.equal(parsed.job.id, 'job-1');
});

test('parse: a failure envelope is recognised by its error', () => {
  const parsed = parseOutput(JSON.stringify({ error: { code: 'QUOTA_EXCEEDED', message: 'full' } }));
  assert.equal(parsed.kind, 'failure');
  assert.equal(parsed.failure.code, 'QUOTA_EXCEEDED');
});

test('parse: empty output is its own case, not a failure with no message', () => {
  assert.equal(parseOutput('').kind, 'empty');
  assert.equal(parseOutput('   \n').kind, 'empty');
  assert.equal(parseOutput(undefined).kind, 'empty');
});

// Unparseable output is evidence that something went wrong before the CLI could
// write any, and guessing a shape for it would hide that.
test('parse: anything else is unparseable rather than guessed at', () => {
  assert.equal(parseOutput('not json').kind, 'unparseable');
  assert.equal(parseOutput('{"nothing":"useful"}').kind, 'unparseable');
  assert.equal(parseOutput('[1,2,3]').kind, 'unparseable');
  assert.equal(parseOutput('null').kind, 'unparseable');
});

// ─── The verdict ─────────────────────────────────────────────────────────────

test('verdict: each real verdict passes through', () => {
  for (const status of ['pass', 'fail', 'not_applicable']) {
    assert.equal(verdictOf(job({ result: { status } })), status);
  }
});

// A job that never reached a verdict has not failed a check. Calling it `fail`
// would put a verification's name on an infrastructure outcome.
test('verdict: a job with no result is unknown, not fail', () => {
  assert.equal(verdictOf(job({ status: 'failed', error: { type: 'deadline_exceeded' } })), 'unknown');
  assert.equal(verdictOf(job({ status: 'cancelled' })), 'unknown');
});

test('verdict: an unrecognised status is unknown', () => {
  assert.equal(verdictOf(job({ result: { status: 'weird' } })), 'unknown');
});

test('verdict: no job at all is unknown', () => {
  assert.equal(verdictOf(null), 'unknown');
  assert.equal(verdictOf(undefined), 'unknown');
});

// ─── The console link ────────────────────────────────────────────────────────

test('link: built from the attempt and the configured host', () => {
  assert.equal(jobUrlOf(job(), HOST), 'https://console.ironbee.dev/sessions/sess-1');
});

test('link: the host may carry a scheme or a trailing slash', () => {
  for (const host of ['https://console.ironbee.dev', 'console.ironbee.dev/', 'https://console.ironbee.dev/']) {
    assert.equal(jobUrlOf(job(), host), 'https://console.ironbee.dev/sessions/sess-1');
  }
});

// A job that failed while queued never claimed an attempt. A link to a session
// that was never created is worse than no link.
test('link: no attempt means no link', () => {
  assert.equal(jobUrlOf(job({ attempt: undefined }), HOST), '');
  assert.equal(jobUrlOf(job({ attempt: '' }), HOST), '');
});

test('link: no configured host means no link', () => {
  assert.equal(jobUrlOf(job(), ''), '');
  assert.equal(jobUrlOf(job(), undefined), '');
});

test('link: an attempt off the API\'s id shape gives no link', () => {
  for (const attempt of ['a b/c', '..', '.', "a)b(c!d'e*f", '\ud800', 'x'.repeat(129), '-lead']) {
    assert.equal(jobUrlOf(job({ attempt }), HOST), '', JSON.stringify(attempt));
  }
  assert.equal(jobUrlOf(job({ attempt: '667dc5f7-b1c1-4a77-a937-12f8d66f8dc4' }), HOST),
    'https://console.ironbee.dev/sessions/667dc5f7-b1c1-4a77-a937-12f8d66f8dc4');
});

const PUBLIC = 'https://console.ironbee.dev/share/verifications/job-1';

// A project that shares its verifications gets the job's public page, which a
// reader without a console account can open.
test('link: the job\'s public page when it has one', () => {
  assert.equal(jobUrlOf(job({ publicUrl: PUBLIC }), HOST), PUBLIC);
  assert.equal(jobUrlOf(job({ publicUrl: PUBLIC, attempt: undefined }), ''), PUBLIC);
});

// An older API leaves the field out, and the link is the session as before.
test('link: an empty or missing public page reads as none', () => {
  for (const publicUrl of [undefined, null, '', 42]) {
    assert.equal(jobUrlOf(job({ publicUrl }), HOST), 'https://console.ironbee.dev/sessions/sess-1');
  }
  assert.equal(jobUrlOf(job({ publicUrl: '', attempt: undefined }), HOST), '');
});

const SESSION_LINK = 'https://console.ironbee.dev/sessions/sess-1';

// The link lands in step outputs, a Markdown link and the fix prompt: an
// answer of any other shape is no public page, and the session link stands.
const UNSAFE_PUBLIC_URLS = [
  ['a newline', `${PUBLIC}\nverdict=pass`],
  ['a javascript: address', 'javascript:alert(1)'],
  ['plain http', 'http://console.ironbee.dev/share/verifications/job-1'],
  ['an embedded quote', `${PUBLIC}"; echo owned; "`],
  ['a command substitution', `${PUBLIC}$(id)`],
  ['a backtick', `${PUBLIC}\`id\``],
  ['a space', `${PUBLIC} x`],
  ['a closing parenthesis', `${PUBLIC})`],
  ['a query string', `${PUBLIC}?x=1`],
  ['a fragment', `${PUBLIC}#top`],
  ['3,000 characters', `${PUBLIC}/${'a'.repeat(3000)}`],
  ['a host the URL parser rewrites', 'https://CONSOLE.ironbee.dev/share/verifications/job-1'],
  ['a path the URL parser rewrites', 'https://console.ironbee.dev/share/../verifications/job-1'],
];

test('link: a public page of any other shape reads as none', () => {
  for (const [what, publicUrl] of UNSAFE_PUBLIC_URLS) {
    assert.equal(jobUrlOf(job({ publicUrl }), HOST), SESSION_LINK, what);
  }
});

test('link: a well-formed public page with an encoded id is taken', () => {
  const encoded = 'https://console.ironbee.ai/share/verifications/schedule%3Aabc%3A2026';
  assert.equal(jobUrlOf(job({ publicUrl: encoded }), HOST), encoded);
});

test('outputs: a public page carrying a newline adds no output of its own', () => {
  const body = job({ result: { status: 'fail' }, publicUrl: `${PUBLIC}\nverdict=pass` });
  const written = writtenOutputs(summarize(JSON.stringify(body), HOST));

  assert.match(written, /^job_url=https:\/\/console\.ironbee\.dev\/sessions\/sess-1$/m);
  assert.match(written, /^verdict=fail$/m);
  assert.doesNotMatch(written, /^verdict=pass$/m);
});

// ─── The summary the outputs are built from ──────────────────────────────────

test('summary: a passing job carries its verdict, id and link', () => {
  const summary = summarize(JSON.stringify(job({ result: { status: 'pass' } })), HOST);
  assert.deepEqual(
    { verdict: summary.verdict, jobId: summary.jobId, jobUrl: summary.jobUrl, failureCode: summary.failureCode },
    {
      verdict: 'pass',
      jobId: 'job-1',
      jobUrl: 'https://console.ironbee.dev/sessions/sess-1',
      failureCode: '',
    },
  );
});

test('summary: a failing job is reported as a verdict, not as an error', () => {
  const summary = summarize(JSON.stringify(job({ result: { status: 'fail', issues: ['x'] } })), HOST);
  assert.equal(summary.verdict, 'fail');
  assert.equal(summary.failureMessage, '');
  assert.notEqual(summary.job, null);
});

test('summary: a shared job\'s link is its public page', () => {
  const summary = summarize(JSON.stringify(job({ result: { status: 'pass' }, publicUrl: PUBLIC })), HOST);
  assert.equal(summary.jobUrl, PUBLIC);
});

test('summary: a job that never claimed an attempt has an id and no link', () => {
  const summary = summarize(JSON.stringify(job({ attempt: undefined, status: 'failed' })), HOST);
  assert.equal(summary.jobId, 'job-1');
  assert.equal(summary.jobUrl, '');
});

test('summary: a failure envelope carries the code a caller branches on', () => {
  const summary = summarize(
    JSON.stringify({ error: { status: 429, code: 'CONCURRENT_LIMIT_EXCEEDED', message: 'too many' } }),
    HOST,
  );
  assert.equal(summary.verdict, 'unknown');
  assert.equal(summary.jobId, '');
  assert.equal(summary.failureCode, 'CONCURRENT_LIMIT_EXCEEDED');
  assert.equal(summary.failureMessage, 'too many');
  assert.equal(summary.job, null);
});

// A failure that never reached the API has no code, and the summary must not
// invent one — the field is matched against the service's own answers.
test('summary: a failure with no code reports the message alone', () => {
  const summary = summarize(JSON.stringify({ error: { message: '--url and --port are alternatives' } }), HOST);
  assert.equal(summary.failureCode, '');
  assert.equal(summary.failureMessage, '--url and --port are alternatives');
});

test('summary: empty output is reported as such rather than as a verdict', () => {
  const summary = summarize('', HOST);
  assert.equal(summary.verdict, 'unknown');
  assert.equal(summary.jobId, '');
  assert.match(summary.failureMessage, /no output/);
});

test('summary: unparseable output says so', () => {
  const summary = summarize('<html>504 Gateway Timeout</html>', HOST);
  assert.equal(summary.verdict, 'unknown');
  assert.match(summary.failureMessage, /not a job or an error/);
});

// ─── Whether the platform publishes the run itself ───────────────────────────
//
// Only the presence of a publication counts. An older API leaves the field out,
// which reads like null; a pending status is still a publication.

test('publication: no publication key is false', () => {
  assert.equal(summarize(JSON.stringify(job()), HOST).platformPublishes, false);
});

test('publication: null is false', () => {
  assert.equal(summarize(JSON.stringify(job({ publication: null })), HOST).platformPublishes, false);
});

test('publication: a pending publication is true', () => {
  const body = job({ publication: { provider: 'github', status: 'pending' } });
  assert.equal(summarize(JSON.stringify(body), HOST).platformPublishes, true);
});

test('publication: an object without a provider is false', () => {
  assert.equal(platformPublishes(job({ publication: {} })), false);
  assert.equal(platformPublishes(job({ publication: { provider: '' } })), false);
  assert.equal(platformPublishes(job({ publication: 'github' })), false);
});

test('publication: no job is false', () => {
  assert.equal(summarize(JSON.stringify({ error: { message: 'x' } }), HOST).platformPublishes, false);
  assert.equal(summarize('', HOST).platformPublishes, false);
});

// ─── The written outputs ─────────────────────────────────────────────────────

function writtenOutputs(summary) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'read-job-'));
  const file = path.join(dir, 'output');
  const previous = process.env.GITHUB_OUTPUT;
  process.env.GITHUB_OUTPUT = file;
  try {
    writeOutputs(summary);
    return fs.readFileSync(file, 'utf8');
  } finally {
    if (previous === undefined) {
      delete process.env.GITHUB_OUTPUT;
    } else {
      process.env.GITHUB_OUTPUT = previous;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Never empty: the report step falls back from the re-verified job to the first
// with `||`, and an empty value would read the other job's answer.
test('outputs: platform_publishes is written as true or false', () => {
  const published = job({ publication: { provider: 'gitlab', status: 'succeeded' } });
  assert.match(writtenOutputs(summarize(JSON.stringify(published), HOST)), /^platform_publishes=true$/m);
  assert.match(writtenOutputs(summarize(JSON.stringify(job()), HOST)), /^platform_publishes=false$/m);
  assert.match(writtenOutputs(summarize('', HOST)), /^platform_publishes=false$/m);
});

// The report's banner shows the message beside the code. Written on one line:
// a newline in a `key=value` output ends the value, and the text after it would
// be read as another output.
test('outputs: the failure message is written, flattened to one line', () => {
  const failure = JSON.stringify({
    error: { code: 'CONCURRENT_LIMIT_EXCEEDED', message: 'too many jobs in flight\nverdict=pass' },
  });
  const written = writtenOutputs(summarize(failure, HOST));

  assert.match(written, /^failure_message=too many jobs in flight verdict=pass$/m);
  assert.doesNotMatch(written, /^verdict=pass$/m);
});

test('outputs: a job writes an empty failure message', () => {
  assert.match(writtenOutputs(summarize(JSON.stringify(job()), HOST)), /^failure_message=$/m);
});

// ─── A fork's refused claim ──────────────────────────────────────────────────
//
// The CLI reports a refused claim as its failure envelope, the API's code in
// `error.code`. Four refusals are the maintainer's settings or the platform's
// state and end green with a notice; any other code stays an error.

const REFUSED = ['NOT_ENABLED', 'LIMIT_REACHED', 'UNAVAILABLE', 'STALE_RUN'];

/** The CLI's `--json` failure envelope for a refused claim. */
function refusal(code, status) {
  return JSON.stringify({ error: { status, code, message: 'a fixed message' } });
}

test('claim refusal: the four codes map to themselves in lower case, in claim mode', () => {
  for (const code of REFUSED) {
    const summary = summarize(refusal(code, 403), HOST, { claim: true });
    assert.equal(summary.claimRefusal, code.toLowerCase(), code);
    assert.equal(summary.verdict, 'unknown', code);
    assert.equal(summary.job, null, code);
  }
});

test('claim refusal: any other code is none, RUN_NOT_VERIFIED and BAD_REQUEST included', () => {
  for (const code of ['RUN_NOT_VERIFIED', 'BAD_REQUEST', 'ROUTE_NOT_FOUND', 'UNAUTHORIZED', '', undefined]) {
    assert.equal(summarize(refusal(code, 403), HOST, { claim: true }).claimRefusal, '', String(code));
  }
  assert.equal(summarize(JSON.stringify({ error: { message: 'no network' } }), HOST, { claim: true }).claimRefusal, '');
});

// The same code from a run made with a key is that run's own failure.
test('claim refusal: nothing maps outside claim mode', () => {
  for (const code of REFUSED) {
    assert.equal(summarize(refusal(code, 403), HOST).claimRefusal, '', code);
    assert.equal(summarize(refusal(code, 403), HOST, { claim: false }).claimRefusal, '', code);
  }
});

test('claim refusal: a job, empty output and unparseable output are none', () => {
  const finished = JSON.stringify(job({ result: { status: 'fail' } }));
  assert.equal(summarize(finished, HOST, { claim: true }).claimRefusal, '');
  assert.equal(summarize(finished, HOST, { claim: true }).verdict, 'fail');
  assert.equal(summarize('', HOST, { claim: true }).claimRefusal, '');
  assert.equal(summarize('<html>', HOST, { claim: true }).claimRefusal, '');
});

// The one reader of the CLI's shape: the code, whatever its case, and nothing
// else in the envelope.
test('claim refusal: read from the code alone', () => {
  assert.equal(claimRefusalOf({ code: 'NOT_ENABLED' }), 'not_enabled');
  assert.equal(claimRefusalOf({ code: ' stale_run ' }), 'stale_run');
  assert.equal(claimRefusalOf({ status: 429, message: 'LIMIT_REACHED' }), '');
  assert.equal(claimRefusalOf({ code: 'TO_STRING' }), '');
  assert.equal(claimRefusalOf({ code: 'constructor' }), '');
  assert.equal(claimRefusalOf(null), '');
  assert.equal(claimRefusalOf({ code: 42 }), '');
});

// A fork run's log is public: the words are fixed, one per refusal, and say
// nothing the code itself does not.
test('claim refusal: each has its own fixed words, and nothing else has any', () => {
  assert.deepEqual(Object.keys(CLAIM_REFUSALS).sort(), [...REFUSED].sort());
  const words = REFUSED.map((code) => claimRefusalWords(code.toLowerCase()));
  for (const text of words) {
    assert.ok(text.length > 0);
    assert.doesNotMatch(text, /credit|plan|concurren|archiv|account/i);
  }
  assert.equal(new Set(words).size, REFUSED.length);
  assert.equal(claimRefusalWords('run_not_verified'), '');
  assert.equal(claimRefusalWords(''), '');
});

test('outputs: claim_refusal is written, empty when there is none', () => {
  assert.match(writtenOutputs(summarize(refusal('STALE_RUN', 409), HOST, { claim: true })), /^claim_refusal=stale_run$/m);
  assert.match(writtenOutputs(summarize(refusal('RUN_NOT_VERIFIED', 403), HOST, { claim: true })), /^claim_refusal=$/m);
  assert.match(writtenOutputs(summarize(JSON.stringify(job()), HOST)), /^claim_refusal=$/m);
});

/** The step as it runs: the CLI's output in a file, CLAIM in the environment. */
function runReader(raw, claim) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'read-job-'));
  const file = path.join(dir, 'job.json');
  fs.writeFileSync(file, raw);
  const output = path.join(dir, 'output');
  fs.writeFileSync(output, '');
  const printed = require('node:child_process').execFileSync(
    'node', [path.join(__dirname, '..', 'scripts', 'read-job.js'), file, HOST],
    { encoding: 'utf8', env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, CLAIM: claim } },
  );
  return { printed, outputs: fs.readFileSync(output, 'utf8') };
}

test('step: a refused claim is a notice in plain words, not an error', () => {
  for (const code of REFUSED) {
    const { printed, outputs } = runReader(refusal(code, 403), 'true');
    assert.match(printed, /^::notice::IronBee did not verify this pull request\. /m, code);
    assert.ok(printed.includes(claimRefusalWords(code)), code);
    assert.doesNotMatch(printed, /::error::/, code);
    // The API's own message is not repeated: the action's words are the fixed ones.
    assert.doesNotMatch(printed, /a fixed message/, code);
    assert.match(outputs, new RegExp(`^claim_refusal=${code.toLowerCase()}$`, 'm'), code);
  }
});

test('step: a claim the run could not prove stays an error', () => {
  const { printed, outputs } = runReader(refusal('RUN_NOT_VERIFIED', 403), 'true');
  assert.match(printed, /^::error::verification did not produce a job — RUN_NOT_VERIFIED: a fixed message$/m);
  assert.doesNotMatch(printed, /::notice::/);
  assert.match(outputs, /^claim_refusal=$/m);

  const keyed = runReader(refusal('NOT_ENABLED', 403), 'false');
  assert.match(keyed.printed, /^::error::/m);
  assert.match(keyed.outputs, /^claim_refusal=$/m);
});

// ─── A claimed job that ended for the account's own reasons ──────────────────
//
// The job's token reads those reasons (credits, a custom model's key) as one
// error of type `unavailable`, so a claimed job with no result and that error
// is the `unavailable` refusal. Outside claim mode nothing changes.

const { jobRefusalOf } = require('../scripts/read-job.js');

function unavailableJob(type) {
  return job({ status: 'failed', error: { type, message: null } });
}

test('job refusal: a claimed job with no result and an unavailable error is the unavailable refusal', () => {
  for (const type of ['unavailable', 'UNAVAILABLE', ' Unavailable ']) {
    const summary = summarize(JSON.stringify(unavailableJob(type)), HOST, { claim: true });
    assert.equal(summary.claimRefusal, 'unavailable', type);
    assert.equal(summary.verdict, 'unknown', type);
    assert.equal(summary.jobId, 'job-1', type);
  }
});

test('job refusal: any other error, a job with a result, or no claim is none', () => {
  for (const type of ['deadline_exceeded', 'agent_error', 'credits_exhausted', '', undefined]) {
    assert.equal(summarize(JSON.stringify(unavailableJob(type)), HOST, { claim: true }).claimRefusal, '', String(type));
  }
  const withResult = job({ result: { status: 'fail' }, error: { type: 'unavailable' } });
  assert.equal(summarize(JSON.stringify(withResult), HOST, { claim: true }).claimRefusal, '');
  assert.equal(summarize(JSON.stringify(job({ status: 'failed' })), HOST, { claim: true }).claimRefusal, '');
  assert.equal(summarize(JSON.stringify(unavailableJob('unavailable')), HOST).claimRefusal, '');
  assert.equal(summarize(JSON.stringify(unavailableJob('unavailable')), HOST, { claim: false }).claimRefusal, '');
  assert.equal(jobRefusalOf(null), '');
  assert.equal(jobRefusalOf(job({ error: { type: 42 } })), '');
});

test('step: a claimed job ended for the account\'s own reasons is the unavailable notice, and green', () => {
  const { printed, outputs } = runReader(JSON.stringify(unavailableJob('unavailable')), 'true');
  assert.match(printed, /^::notice::IronBee did not verify this pull request\. /m);
  assert.ok(printed.includes(claimRefusalWords('unavailable')));
  assert.doesNotMatch(printed, /::error::/);
  // The gate passes on this output.
  assert.match(outputs, /^claim_refusal=unavailable$/m);
  assert.match(outputs, /^verdict=unknown$/m);
});

test('step: the same job outside claim mode is read as before', () => {
  const { printed, outputs } = runReader(JSON.stringify(unavailableJob('unavailable')), 'false');
  assert.doesNotMatch(printed, /::notice::/);
  assert.match(outputs, /^claim_refusal=$/m);
  assert.match(outputs, /^verdict=unknown$/m);
  assert.match(outputs, /^job_id=job-1$/m);
});

// Only a job that really failed that way reads as not verified: a job still
// running, cancelled or succeeded with the same error is the job's own.
test('job refusal: needs the failed status, compared without case', () => {
  for (const status of ['failed', 'FAILED', ' Failed ']) {
    const body = job({ status, error: { type: 'unavailable', message: null } });
    assert.equal(summarize(JSON.stringify(body), HOST, { claim: true }).claimRefusal, 'unavailable', status);
  }
  for (const status of ['running', 'queued', 'cancelled', 'succeeded', '', undefined]) {
    const body = job({ status, error: { type: 'unavailable', message: null } });
    assert.equal(summarize(JSON.stringify(body), HOST, { claim: true }).claimRefusal, '', String(status));
  }
});

// The job exists, so its id and its console link are written as for any job.
test('outputs: a job-level refusal keeps the job\'s id and link', () => {
  const written = writtenOutputs(summarize(JSON.stringify(unavailableJob('unavailable')), HOST, { claim: true }));
  assert.match(written, /^claim_refusal=unavailable$/m);
  assert.match(written, /^job_id=job-1$/m);
  assert.match(written, /^job_url=https:\/\/console\.ironbee\.dev\/sessions\/sess-1$/m);
  // A refusal with no job has neither.
  const refused = writtenOutputs(summarize(refusal('NOT_ENABLED', 403), HOST, { claim: true }));
  assert.match(refused, /^job_id=$/m);
  assert.match(refused, /^job_url=$/m);
});
