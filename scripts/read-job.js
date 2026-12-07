#!/usr/bin/env node

// Turns what `ironbee verify --json` printed into the action's outputs.
//
// Two shapes arrive on that stream and both can accompany a non-zero exit, so
// the exit code cannot tell them apart: a finished job (which has an `id`) and
// a failure that produced no job (which has only `error`). Everything here
// keys on that difference.

'use strict';

const fs = require('fs');

/**
 * The verdict a caller can act on.
 *
 * `unknown` is not a synonym for failure. A job that never reached a verdict —
 * cancelled, timed out, killed before the agent finished — has not failed a
 * check; calling it `fail` would put a verification's name on an
 * infrastructure outcome and send someone looking for a bug that does not
 * exist.
 */
function verdictOf(job) {
  const status = job && job.result && job.result.status;
  return status === 'pass' || status === 'fail' || status === 'not_applicable' ? status : 'unknown';
}

const PUBLIC_URL_MAX_LENGTH = 2048;
// https, a host and an optional port, then a path of URL-safe characters: no
// query, no fragment, nothing a shell, an output line or a Markdown link reads.
const PUBLIC_URL_SHAPE = /^https:\/\/[A-Za-z0-9.-]+(?::[0-9]+)?\/[A-Za-z0-9\-._~/%]*$/;

/**
 * The job's public page (answered when the project shares its verifications),
 * or '' for none. The value lands in step outputs, a Markdown link and the fix
 * prompt, so an answer of any other shape, or one the URL parser would rewrite,
 * counts as none and the session link stands, as with an older API.
 */
function publicUrlOf(job) {
  const value = job ? job.publicUrl : undefined;
  if (typeof value !== 'string' || value.length > PUBLIC_URL_MAX_LENGTH || !PUBLIC_URL_SHAPE.test(value)) {
    return '';
  }
  try {
    return new URL(value).href === value ? value : '';
  } catch {
    return '';
  }
}

/**
 * The job's link, or nothing: its public page when the project shares its
 * verifications, so a reader without a console account can open it, else its
 * console session. The one way the link is built, for the outputs and the report.
 *
 * `attempt` is the run's session id and exists from the first claim, so a job
 * that failed while queued has no session link. Rendering the id alone there
 * is the honest answer; a link to a session that was never created is not. A
 * public page is the exception: a job that has one gets it with no attempt.
 */
function jobUrlOf(job, consoleHost) {
  const publicUrl = publicUrlOf(job);
  if (publicUrl !== '') {
    return publicUrl;
  }
  const attempt = job && typeof job.attempt === 'string' ? job.attempt.trim() : '';
  const host = String(consoleHost || '').trim().replace(/^https?:\/\//, '').replace(/\/+$/, '');
  if (attempt === '' || host === '') {
    return '';
  }
  return `https://${host}/sessions/${encodePathSegment(attempt)}`;
}

/**
 * A path segment for a link that also sits inside a Markdown link: `encodeURIComponent` leaves `! ' ( ) *`,
 * and a `)` would end the link early.
 */
function encodePathSegment(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * Whether the platform publishes this run on the pull request itself.
 *
 * The answer is "is there a publication", never its status: a pending delivery
 * lands seconds after the run ends, and waiting for it would hold the runner
 * for something the action does not act on. An older API leaves the field out,
 * which means the same as null.
 */
function platformPublishes(job) {
  const publication = job && job.publication;
  return Boolean(publication && typeof publication === 'object'
    && typeof publication.provider === 'string' && publication.provider !== '');
}

/**
 * Reads the captured stdout.
 *
 * Anything unparseable is reported as such rather than guessed at: the stream
 * is either our JSON or evidence that something went wrong before the CLI could
 * write any, and inventing a shape for the second case would hide it.
 */
function parseOutput(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (text === '') {
    return { kind: 'empty' };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: 'unparseable', text };
  }
  if (parsed && typeof parsed === 'object' && typeof parsed.id === 'string') {
    return { kind: 'job', job: parsed };
  }
  if (parsed && typeof parsed === 'object' && parsed.error && typeof parsed.error === 'object') {
    return { kind: 'failure', failure: parsed.error };
  }
  return { kind: 'unparseable', text };
}

/**
 * The refusals of a fork's claim that end the run green: the maintainer's
 * settings or the platform said no, not the pull request. Each one's words
 * hold its fixed meaning and nothing more, since a fork run's log is public.
 * `RUN_NOT_VERIFIED`, a broken workflow or a forged claim, is not here.
 */
const CLAIM_REFUSALS = {
  NOT_ENABLED: 'Verification of pull requests from forks is not turned on for this repository. '
    + 'It is turned on per project, in the IronBee console.',
  LIMIT_REACHED: 'This pull request has had as many verifications as a pull request from a fork gets in a day.',
  UNAVAILABLE: 'IronBee could not take on a verification for this pull request now.',
  STALE_RUN: 'This run is not for the pull request\'s latest commit, or the pull request is no longer open. '
    + 'A run for its latest commit makes its own claim.',
};

/**
 * The refused claim's code, lower case, from the CLI's failure envelope
 * (`{ error: { status, code, message } }`), or '' for any other failure. The
 * one place the CLI's shape for a refused claim is read.
 */
function claimRefusalOf(failure) {
  const code = failure && typeof failure.code === 'string' ? failure.code.trim().toUpperCase() : '';
  return Object.prototype.hasOwnProperty.call(CLAIM_REFUSALS, code) ? code.toLowerCase() : '';
}

/**
 * A claimed job that failed with no result for the account's own reasons: the
 * job's token reads those as one error of type `unavailable`, so it is the
 * `unavailable` refusal. Any other ending of a claimed job is the job's own.
 */
function jobRefusalOf(job) {
  if (!job || job.result || !job.error || typeof job.error.type !== 'string'
      || typeof job.status !== 'string' || job.status.trim().toLowerCase() !== 'failed') {
    return '';
  }
  return job.error.type.trim().toUpperCase() === 'UNAVAILABLE' ? 'unavailable' : '';
}

/** The words for a refusal from {@link claimRefusalOf}, or '' for none. */
function claimRefusalWords(refusal) {
  const code = String(refusal == null ? '' : refusal).trim().toUpperCase();
  return Object.prototype.hasOwnProperty.call(CLAIM_REFUSALS, code) ? CLAIM_REFUSALS[code] : '';
}

function summarize(raw, consoleHost, options) {
  const claim = Boolean(options && options.claim);
  const outcome = parseOutput(raw);

  if (outcome.kind === 'job') {
    return {
      verdict: verdictOf(outcome.job),
      jobId: typeof outcome.job.id === 'string' ? outcome.job.id : '',
      jobUrl: jobUrlOf(outcome.job, consoleHost),
      failureCode: '',
      failureMessage: '',
      claimRefusal: claim ? jobRefusalOf(outcome.job) : '',
      platformPublishes: platformPublishes(outcome.job),
      job: outcome.job,
    };
  }
  if (outcome.kind === 'failure') {
    return {
      verdict: 'unknown',
      jobId: '',
      jobUrl: '',
      // The code is what a caller branches on; the message is what a person
      // reads. A failure that never reached the API carries no code, and
      // inventing one here would put a name the service does not know into the
      // field its own answers are matched on.
      failureCode: typeof outcome.failure.code === 'string' ? outcome.failure.code : '',
      failureMessage: typeof outcome.failure.message === 'string' ? outcome.failure.message : '',
      // Only a claimed run can have its claim refused: the same code from any
      // other run is not one.
      claimRefusal: claim ? claimRefusalOf(outcome.failure) : '',
      platformPublishes: false,
      job: null,
    };
  }
  return {
    verdict: 'unknown',
    jobId: '',
    jobUrl: '',
    failureCode: '',
    failureMessage: outcome.kind === 'empty'
      ? 'the verification command produced no output'
      : 'the verification command produced output that is not a job or an error',
    claimRefusal: '',
    platformPublishes: false,
    job: null,
  };
}

function writeOutputs(summary) {
  const body = [
    ['verdict', summary.verdict],
    ['job_id', summary.jobId],
    ['job_url', summary.jobUrl],
    ['failure_code', summary.failureCode],
    // One line: the report shows it inside a one-line banner, and a newline in a
    // `key=value` output would end the value and start another key.
    ['failure_message', String(summary.failureMessage || '').replace(/\s*[\r\n]+\s*/g, ' ').trim()],
    // Never empty: its readers fall back from the re-verified job to the first
    // one with `||`, and an empty value would read the wrong job's answer.
    ['platform_publishes', summary.platformPublishes ? 'true' : 'false'],
    ['claim_refusal', summary.claimRefusal || ''],
  ].map(([key, value]) => `${key}=${value}\n`).join('');

  const file = process.env.GITHUB_OUTPUT;
  if (file) {
    fs.appendFileSync(file, body);
  } else {
    process.stdout.write(body);
  }
}

function main() {
  const [jsonPath, consoleHost] = process.argv.slice(2);
  let raw = '';
  try {
    raw = fs.readFileSync(jsonPath, 'utf8');
  } catch {
    raw = '';
  }

  const summary = summarize(raw, consoleHost, { claim: process.env.CLAIM === 'true' });
  writeOutputs(summary);

  // A notice, not an error: the pull request did nothing wrong, and the gate
  // lets the run through.
  if (summary.claimRefusal !== '') {
    console.log(`::notice::IronBee did not verify this pull request. ${claimRefusalWords(summary.claimRefusal)}`);
    return;
  }
  if (summary.job === null && summary.failureMessage !== '') {
    const code = summary.failureCode === '' ? '' : `${summary.failureCode}: `;
    console.log(`::error::verification did not produce a job — ${code}${summary.failureMessage}`);
  }
}

module.exports = {
  summarize,
  verdictOf,
  jobUrlOf,
  parseOutput,
  platformPublishes,
  writeOutputs,
  claimRefusalOf,
  jobRefusalOf,
  claimRefusalWords,
  CLAIM_REFUSALS,
};

if (require.main === module) {
  main();
}
