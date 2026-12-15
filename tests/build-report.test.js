'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { buildPlatformReport, formatBadge, consoleHost, renderSummary } = require('../scripts/build-report.js');

const OPTIONS = { ironbeeVersion: '1.0.0', consoleUrl: 'console.ironbee.dev' };

function job(overrides) {
  return { id: 'job-1', status: 'succeeded', attempt: 'sess-1', ...overrides };
}

test('a passing job renders the badge and the console link', () => {
  const report = buildPlatformReport(job({ result: { status: 'pass', checks: ['the cart totals'] } }), OPTIONS);

  assert.match(report, /IronBee Verification Report/);
  assert.match(report, /✅ \*\*PASS\*\*/);
  assert.match(report, /https:\/\/console\.ironbee\.dev\/sessions\/sess-1/);
  assert.match(report, /- the cart totals/);
});

test('a failing job renders issues and fixes', () => {
  const report = buildPlatformReport(job({
    result: {
      status: 'fail',
      summary: 'the promo flow is broken',
      checks: ['applied a promo code'],
      issues: ['the total ignores it'],
      fixes: ['recompute the total'],
    },
  }), OPTIONS);

  assert.match(report, /❌ \*\*FAIL\*\*/);
  assert.match(report, /the promo flow is broken/);
  assert.match(report, /\*\*Issues:\*\*/);
  assert.match(report, /- the total ignores it/);
  assert.match(report, /- recompute the total/);
});

// The run that produced this verdict verifies and does not edit code, so the
// field holds remedies it recommends. A plain "Fixes" reads as "these were
// applied", on a report whose whole point is that the issues above remain.
test('the platform report calls them suggested, because nothing was applied', () => {
  const report = buildPlatformReport(job({
    result: { status: 'fail', issues: ['the total ignores it'], fixes: ['recompute the total'] },
  }), OPTIONS);

  assert.match(report, /\*\*Suggested fixes:\*\*/);
  assert.equal(/\*\*Fixes:\*\*/.test(report), false);
});

test('a not_applicable verdict is not dressed up as a pass', () => {
  const report = buildPlatformReport(job({ result: { status: 'not_applicable' } }), OPTIONS);

  assert.equal(report.includes('✅'), false);
  assert.match(report, /NOT_APPLICABLE/);
});

// A job that ended without a verdict is a different thing from one that failed
// its checks, and the report has to say which happened.
test('a job with no verdict says so, with the error that caused it', () => {
  const report = buildPlatformReport(job({
    status: 'failed',
    error: { type: 'deadline_exceeded', message: 'the run ran out of time' },
  }), OPTIONS);

  assert.match(report, /No verdict/);
  assert.match(report, /deadline_exceeded/);
  assert.match(report, /the run ran out of time/);
});

// The one failure a reader can act on from here, and the fix is a permission
// grant they have no way to guess at.
test('a checkout failure carries the recovery hint', () => {
  const report = buildPlatformReport(job({
    status: 'failed',
    error: { type: 'agent_error', message: 'repo checkout failed: authentication required' },
  }), OPTIONS);

  assert.match(report, /Install the IronBee GitHub App/);
  // The input's real name: a hint naming one the action does not declare is
  // silently ignored when copied into a workflow.
  assert.match(report, /`ironbee_bind_repository: false`/);
});

test('an unrelated failure carries no hint', () => {
  const report = buildPlatformReport(job({
    status: 'failed',
    error: { type: 'agent_error', message: 'the agent exited' },
  }), OPTIONS);

  assert.equal(report.includes('Install the IronBee GitHub App'), false);
});

test('no job at all renders the failure instead of an empty verdict', () => {
  const report = buildPlatformReport(null, {
    ...OPTIONS,
    failureCode: 'CONCURRENT_LIMIT_EXCEEDED',
    failureMessage: 'too many verification jobs in flight',
  });

  assert.match(report, /No verification ran/);
  assert.match(report, /CONCURRENT_LIMIT_EXCEEDED/);
  assert.match(report, /too many verification jobs in flight/);
  assert.equal(report.includes('Job `'), false);
});

test('no job and no message still says what happened', () => {
  const report = buildPlatformReport(null, OPTIONS);

  assert.match(report, /did not produce a job/);
});

test('the job id is in the footer when there is one', () => {
  const report = buildPlatformReport(job({ result: { status: 'pass' } }), OPTIONS);

  assert.match(report, /Job `job-1`/);
});

test('a job that never claimed an attempt renders without a link', () => {
  const report = buildPlatformReport(job({ attempt: undefined, result: { status: 'pass' } }), OPTIONS);

  assert.equal(report.includes('View the verification'), false);
  assert.match(report, /Job `job-1`/);
});

test('an explicit job url wins over the one built from the attempt', () => {
  const report = buildPlatformReport(job({ result: { status: 'pass' } }), {
    ...OPTIONS,
    jobUrl: 'https://console.example.com/sessions/other',
  });

  assert.match(report, /https:\/\/console\.example\.com\/sessions\/other/);
});

const PUBLIC = 'https://console.ironbee.dev/share/verifications/job-1';

test('a shared job links its public page when no job url was given', () => {
  const report = buildPlatformReport(job({ result: { status: 'pass' }, publicUrl: PUBLIC }), OPTIONS);

  assert.match(report, /🔗 \*\*\[View the verification\]\(https:\/\/console\.ironbee\.dev\/share\/verifications\/job-1\)\*\*/);
  assert.equal(report.includes('/sessions/'), false);
});

test('an empty public page reads as none, and the session is linked', () => {
  const report = buildPlatformReport(job({ result: { status: 'pass' }, publicUrl: '' }), OPTIONS);

  assert.match(report, /\(https:\/\/console\.ironbee\.dev\/sessions\/sess-1\)/);
});

// The link is rendered into Markdown: an answer of any other shape is no public
// page, and the session is linked instead.
test('a public page of any other shape is not linked, and the session is', () => {
  const unsafe = [
    `${PUBLIC}\nverdict=pass`, 'javascript:alert(1)', 'http://console.ironbee.dev/share/verifications/job-1',
    `${PUBLIC}"`, `${PUBLIC}$(id)`, `${PUBLIC}\`id\``, `${PUBLIC} x`, `${PUBLIC})`, `${PUBLIC}?x=1`,
    `${PUBLIC}#top`, `${PUBLIC}/${'a'.repeat(3000)}`,
  ];
  for (const publicUrl of unsafe) {
    const report = buildPlatformReport(job({ result: { status: 'pass' }, publicUrl }), OPTIONS);

    assert.match(report, /🔗 \*\*\[View the verification\]\(https:\/\/console\.ironbee\.dev\/sessions\/sess-1\)\*\*/, publicUrl);
    assert.equal(report.includes('/share/'), false, publicUrl);
  }
});

// The one way the link is built: the report takes the outputs' link, so an attempt off the id shape links nowhere.
test('a session link follows the outputs\' rule', () => {
  const ok = buildPlatformReport(job({ result: { status: 'pass' }, attempt: ' sess-2 ' }), OPTIONS);
  assert.ok(ok.includes('🔗 **[View the verification](https://console.ironbee.dev/sessions/sess-2)**'));
  const off = buildPlatformReport(job({ result: { status: 'pass' }, attempt: 'a b/c' }), OPTIONS);
  assert.equal(off.includes('/sessions/'), false);
});

test('a well-formed public page with an encoded id is linked', () => {
  const encoded = 'https://console.ironbee.ai/share/verifications/schedule%3Aabc%3A2026';
  const report = buildPlatformReport(job({ result: { status: 'pass' }, publicUrl: encoded }), OPTIONS);

  assert.ok(report.includes(`🔗 **[View the verification](${encoded})**`));
});

test('a refusal marker is surfaced rather than hidden behind the verdict', () => {
  const report = buildPlatformReport(job({
    result: { status: 'pass', refused: true, reasonCode: 'narrowed_by_prompt' },
  }), OPTIONS);

  assert.match(report, /declined or narrowed/);
  assert.match(report, /narrowed_by_prompt/);
});

// ─── Shared with the local report ────────────────────────────────────────────

test('the badge is the same function both reports use', () => {
  assert.match(formatBadge('pass', 1), /✅ \*\*PASS\*\*/);
  assert.match(formatBadge('fail', 3), /❌ \*\*FAIL\*\* \(3 cycles\)/);
  assert.match(formatBadge('unknown', 1), /⚠️ \*\*UNKNOWN\*\*/);
});

test('the console host is normalised the same way for both', () => {
  assert.equal(consoleHost('https://console.ironbee.dev/'), 'console.ironbee.dev');
  assert.equal(consoleHost(''), '');
});

// ─── The summary a model sometimes escapes ───────────────────────────────────
//
// Seen live: a verdict whose summary carried the two-character sequences
// instead of the characters. Rendered as-is that is a whole document on one
// line, with visible backslashes, in a pull-request comment.

test('a summary with escaped newlines is repaired', () => {
  assert.equal(renderSummary('**A**\\n- one\\n- two'), '**A**\n- one\n- two');
});

test('escaped quotes and backslashes are repaired with them', () => {
  assert.equal(renderSummary('say \\"hi\\"\\nand \\\\ too'), 'say "hi"\nand \\ too');
});

// A summary that already has newlines is left exactly as it is, so a
// legitimate `\n` inside a code sample survives.
test('a summary with real newlines is left alone', () => {
  const original = '**A**\n- a literal \\n inside a code sample';
  assert.equal(renderSummary(original), original);
});

test('a summary with neither is left alone', () => {
  assert.equal(renderSummary('one line, nothing to repair'), 'one line, nothing to repair');
});

test('the repair reaches the rendered report', () => {
  const report = buildPlatformReport(
    job({ result: { status: 'fail', summary: '**Found**\\n- the total is wrong' } }),
    OPTIONS,
  );

  assert.match(report, /\*\*Found\*\*\n- the total is wrong/);
});

// A fix round runs a second verification and the badge belongs to that one, so
// linking only it drops the session that found the issues — the one carrying
// the failing checks, the screenshots and the traces.
test('both sessions are linked when a fix round ran', () => {
  const report = buildPlatformReport(job({ result: { status: 'pass', checks: ['the order completes'] } }), {
    ...OPTIONS,
    jobUrl: 'https://console.example/sessions/second',
    earlierJobUrl: 'https://console.example/sessions/first',
  });

  assert.match(report, /\(https:\/\/console\.example\/sessions\/second\)/);
  assert.match(report, /↳ \[the verification before the fix\]\(https:\/\/console\.example\/sessions\/first\)/);
  assert.equal(report.includes('[session]'), false);
});

test('a run with no fix round links one session and says nothing more', () => {
  const report = buildPlatformReport(job({ result: { status: 'pass', checks: ['the order completes'] } }), {
    ...OPTIONS,
    jobUrl: 'https://console.example/sessions/only',
    earlierJobUrl: '',
  });

  assert.equal(report.includes('the verification before the fix'), false);
});

// Guards the expression that feeds it: when no re-verification ran, both step
// outputs hold the same URL, and repeating it would read as two sessions.
test('an earlier link identical to the current one is not repeated', () => {
  const report = buildPlatformReport(job({ result: { status: 'pass', checks: ['ok'] } }), {
    ...OPTIONS,
    jobUrl: 'https://console.example/sessions/same',
    earlierJobUrl: 'https://console.example/sessions/same',
  });

  assert.equal(report.includes('the verification before the fix'), false);
});

// ─── A comment's --fix this workflow does not apply ──────────────────────────

const REPORT_SCRIPT = require('node:path').join(__dirname, '..', 'scripts', 'build-report.js');

function runReport(args) {
  return require('node:child_process').execFileSync('node', [REPORT_SCRIPT, ...args], { encoding: 'utf8' });
}

test('fix off: the platform report says so under the badge, once', () => {
  const report = buildPlatformReport(job({ result: { status: 'fail', issues: ['the total ignores it'] } }), {
    ...OPTIONS,
    fixOff: true,
  });

  const lines = report.split('\n');
  const note = lines.findIndex((line) => line.includes('fixing is off in this workflow'));
  assert.notEqual(note, -1);
  assert.ok(note > lines.findIndex((line) => line.includes('**FAIL**')));
  assert.equal(report.split('fixing is off in this workflow').length, 2);
});

test('fix off: a report without it says nothing of the kind', () => {
  const report = buildPlatformReport(job({ result: { status: 'pass', checks: ['ok'] } }), OPTIONS);
  assert.equal(report.includes('fixing is off'), false);
});

// The local shape takes positional arguments; the flag is not read as one of them.
test('fix off: the local report takes the flag after its positional arguments', () => {
  const dir = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'report-'));
  const report = runReport([dir, '1.2.3', '', 'console.ironbee.dev', 'sess-1', '--fix-off']);

  assert.match(report, /fixing is off in this workflow/);
  assert.match(report, /v1\.2\.3\*/);
  assert.match(report, /https:\/\/console\.ironbee\.dev\/sessions\/sess-1/);
  assert.equal(runReport([dir, '1.2.3']).includes('fixing is off'), false);
});

// GitHub Enterprise Server's artifact version answers no address: the report
// carries no download link there, and every other part stays.
test('local report: no artifact address, no download link', () => {
  const dir = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'report-'));
  const without = runReport([dir, '1.2.3', '', 'console.ironbee.dev', 'sess-1']);
  assert.equal(without.includes('Download Verification Artifacts'), false);
  assert.match(without, /https:\/\/console\.ironbee\.dev\/sessions\/sess-1/);
  assert.match(without, /v1\.2\.3\*/);

  const address = 'https://github.com/acme/shop/actions/runs/1/artifacts/2';
  const withAddress = runReport([dir, '1.2.3', address, 'console.ironbee.dev', 'sess-1']);
  assert.ok(withAddress.includes(`[Download Verification Artifacts](${address})`));
});

test('fix off: the platform command line reads the flag wherever it sits', () => {
  const report = runReport(['--job', '/nonexistent/job.json', '--fix-off', '--version', '1.2.3']);
  assert.match(report, /fixing is off in this workflow/);
  assert.match(report, /No verification ran/);
});

// ─── The fix cycle a local run's commit needs ────────────────────────────────

const { parseVerdicts, hadFixCycle, FIX_OFF_NOTE } = require('../scripts/build-report.js');

/**
 * A `.ironbee` with one session whose verdicts are `statuses`, in order, in the
 * main agent's file as the CLI writes them (`agents/main/actions.jsonl`), or in
 * the session-level file an older CLI wrote when `layout` is `legacy`. A status
 * may be `{ status, kind, agent, timestamp }`.
 */
function sessions(statuses, layout) {
  const fsx = require('node:fs');
  const pathx = require('node:path');
  const dir = fsx.mkdtempSync(pathx.join(require('node:os').tmpdir(), 'cycles-'));
  const files = new Map();
  statuses.forEach((entry, index) => {
    const spec = typeof entry === 'string' ? { status: entry } : entry;
    const file = layout === 'legacy'
      ? pathx.join(dir, 'sessions', 's1', 'actions.jsonl')
      : pathx.join(dir, 'sessions', 's1', 'agents', spec.agent || 'main', 'actions.jsonl');
    const event = { type: 'verdict_write', timestamp: spec.timestamp || 1000 + index, verdict: { status: spec.status } };
    if (spec.kind) {
      event.kind = spec.kind;
    }
    files.set(file, [...(files.get(file) || ['{"type":"tool_call","timestamp":1}']), JSON.stringify(event)]);
  });
  fsx.mkdirSync(pathx.join(dir, 'sessions', 's1', 'agents', 'main'), { recursive: true });
  for (const [file, lines] of files) {
    fsx.mkdirSync(pathx.dirname(file), { recursive: true });
    fsx.writeFileSync(file, `${lines.join('\n')}\n`);
  }
  return dir;
}

test('fix cycle: a failing verdict before the last one is one', () => {
  assert.equal(hadFixCycle(parseVerdicts(sessions(['fail', 'pass']))), true);
  assert.equal(hadFixCycle(parseVerdicts(sessions(['fail', 'fail', 'pass']))), true);
});

// A first cycle that passes fixed nothing; a lone fail never verified a fix.
// The session-level file an older CLI wrote is read too.
test('fix cycle: the legacy session-level file is read as well', () => {
  assert.equal(hadFixCycle(parseVerdicts(sessions(['fail', 'pass'], 'legacy'))), true);
  assert.equal(hadFixCycle(parseVerdicts(sessions(['pass'], 'legacy'))), false);
});

// A scenario run's verdict is for visibility: its fail is no failure a fix answered.
test('fix cycle: a scenario run\'s fail is not one', () => {
  assert.equal(hadFixCycle(parseVerdicts(sessions([{ status: 'fail', kind: 'scenario' }, 'pass']))), false);
  assert.equal(parseVerdicts(sessions([{ status: 'fail', kind: 'scenario' }, 'pass'])).length, 1);
});

// Each agent writes its own file; the verdicts are read in time order across them.
test('fix cycle: the agents\' files are merged by timestamp', () => {
  const failThenPass = sessions([{ status: 'pass', agent: 'main', timestamp: 2000 }, { status: 'fail', agent: 'verifier', timestamp: 1000 }]);
  assert.deepEqual(parseVerdicts(failThenPass).map((cycle) => cycle.verdict.status), ['fail', 'pass']);
  assert.equal(hadFixCycle(parseVerdicts(failThenPass)), true);

  const passThenFail = sessions([{ status: 'fail', agent: 'main', timestamp: 2000 }, { status: 'pass', agent: 'verifier', timestamp: 1000 }]);
  assert.equal(hadFixCycle(parseVerdicts(passThenFail)), false);
});

test('fix cycle: a pass alone, a fail alone or no verdict is none', () => {
  assert.equal(hadFixCycle(parseVerdicts(sessions(['pass']))), false);
  assert.equal(hadFixCycle(parseVerdicts(sessions(['pass', 'pass']))), false);
  assert.equal(hadFixCycle(parseVerdicts(sessions(['fail']))), false);
  assert.equal(hadFixCycle(parseVerdicts(sessions([]))), false);
});

test('last verdict: the command line names the last verdict and its session', () => {
  const script = require('node:path').join(__dirname, '..', 'scripts', 'build-report.js');
  const last = (dir) => require('node:child_process').execFileSync('node', [script, '--last-verdict', dir], { encoding: 'utf8' }).trim();
  assert.equal(last(sessions(['fail', 'pass', { status: 'fail', kind: 'scenario' }])), 'pass|s1');
  assert.equal(last('/nonexistent'), '');
});

test('fix cycle: the command line answers true or false', () => {
  assert.equal(runReport(['--fix-cycle', sessions(['fail', 'pass'])]).trim(), 'true');
  assert.equal(runReport(['--fix-cycle', sessions(['pass'])]).trim(), 'false');
  assert.equal(runReport(['--fix-cycle', '/nonexistent']).trim(), 'false');
});

test('fix off: the note alone is the line the report carries', () => {
  assert.equal(runReport(['--fix-off-note']).trim(), FIX_OFF_NOTE);
});

// ─── A verification type with no fix round ───────────────────────────────────

const { fixUnsupportedNote } = require('../scripts/build-report.js');

const IOS_NOTE = '> ℹ️ Fixes are not applied for `ios` verifications: this run changed nothing.';

test('fix unsupported: the type\'s line under the badge, in place of the fix-off one', () => {
  const report = buildPlatformReport(job({ result: { status: 'fail', issues: ['the script does not scroll'] } }), {
    ...OPTIONS,
    fixUnsupported: 'ios',
    fixOff: true,
  });
  const lines = report.split('\n');
  const note = lines.indexOf(IOS_NOTE);
  assert.notEqual(note, -1);
  assert.ok(note > lines.findIndex((line) => line.includes('**FAIL**')));
  assert.equal(report.split(IOS_NOTE).length, 2);
  assert.equal(report.includes('fixing is off in this workflow'), false);
});

// The plan passes a type's plain word or nothing; anything else is no line.
test('fix unsupported: nothing, or anything but a plain word, adds no line', () => {
  for (const value of ['', undefined, null, 'IOS', 'ios`; echo', 'i os']) {
    assert.equal(fixUnsupportedNote(value), '', String(value));
    const report = buildPlatformReport(job({ result: { status: 'pass', checks: ['ok'] } }), { ...OPTIONS, fixUnsupported: value });
    assert.equal(report.includes('Fixes are not applied'), false, String(value));
  }
  assert.equal(fixUnsupportedNote('ios'), IOS_NOTE);
});

// A run with no job, or a job with no verdict, verified nothing: the notes say
// what is true of it too, and are still there for whoever waits for a fix.
test('fix notes: a run without a verdict is not said to have verified', () => {
  const reports = [
    buildPlatformReport(null, { ...OPTIONS, fixUnsupported: 'ios', failureMessage: 'the platform did not answer' }),
    buildPlatformReport(job({ result: null, error: { type: 'repo_checkout_failed', message: 'repo checkout failed' } }), { ...OPTIONS, fixUnsupported: 'android' }),
    buildPlatformReport(null, { ...OPTIONS, fixOff: true }),
  ];
  for (const report of reports) {
    assert.match(report, /No verification ran|No verdict/);
    assert.match(report, /this run changed nothing\.$/m);
    assert.doesNotMatch(report, /verified and reported/);
  }
  assert.ok(reports[1].includes('Fixes are not applied for `android` verifications'));
  assert.ok(reports[2].includes(FIX_OFF_NOTE));
});

test('fix unsupported: the command line takes the type, empty meaning none', () => {
  const report = runReport(['--job', '/nonexistent/job.json', '--fix-unsupported', 'ios', '--fix-off', '--version', '1.2.3']);
  assert.ok(report.includes(IOS_NOTE));
  assert.equal(report.includes('fixing is off in this workflow'), false);

  const none = runReport(['--job', '/nonexistent/job.json', '--fix-unsupported', '', '--fix-off', '--version', '1.2.3']);
  assert.equal(none.includes('Fixes are not applied'), false);
  assert.ok(none.includes(FIX_OFF_NOTE));

  assert.equal(runReport(['--fix-off-note', '--fix-unsupported', 'ios']).trim(), IOS_NOTE);
  assert.equal(runReport(['--fix-off-note', '--fix-unsupported', '']).trim(), FIX_OFF_NOTE);
});

// An iOS job has no address: the report reads its result, its session and its
// id, as for any platform job.
test('an iOS job reports as any platform job', () => {
  const report = buildPlatformReport(job({
    input: { type: 'ios', tunnel: {}, app: { id: 'com.example.textream' }, device: { name: 'iPhone 17', os: 'iOS 26.2' } },
    result: { status: 'fail', summary: 'The script stops scrolling after the first page', issues: ['scrolling stops at the page break'] },
  }), { ...OPTIONS, fixUnsupported: 'ios' });
  assert.match(report, /https:\/\/console\.ironbee\.dev\/sessions\/sess-1/);
  assert.match(report, /❌ \*\*FAIL\*\*/);
  assert.match(report, /The script stops scrolling after the first page/);
  assert.match(report, /- scrolling stops at the page break/);
  assert.match(report, /Job `job-1`/);
  assert.ok(report.includes(IOS_NOTE));
});

// ─── A fork's refused claim ──────────────────────────────────────────────────

const { claimRefusalWords } = require('../scripts/read-job.js');

// Nothing went wrong and nothing was verified: a neutral note in the refusal's
// own words, with no badge, no failure banner and no job.
test('claim refusal: each code renders a neutral note in its own words', () => {
  for (const code of ['not_enabled', 'limit_reached', 'unavailable', 'stale_run']) {
    const report = buildPlatformReport(null, {
      ...OPTIONS,
      failureCode: code.toUpperCase(),
      failureMessage: 'the API\'s own message',
      claimRefusal: code,
    });
    assert.match(report, /IronBee Verification Report/, code);
    assert.ok(report.includes(`> ℹ️ **Not verified.** ${claimRefusalWords(code)}`), code);
    assert.equal(report.includes('⚠️'), false, code);
    assert.equal(report.includes('UNKNOWN'), false, code);
    assert.equal(report.includes('No verification ran'), false, code);
    assert.equal(report.includes('the API\'s own message'), false, code);
    assert.equal(report.includes('Job `'), false, code);
  }
});

test('claim refusal: an empty or unknown one leaves the failure report as it was', () => {
  for (const claimRefusal of ['', 'run_not_verified']) {
    const report = buildPlatformReport(null, { ...OPTIONS, failureCode: 'RUN_NOT_VERIFIED', failureMessage: 'not this run', claimRefusal });
    assert.match(report, /No verification ran/, claimRefusal);
    assert.match(report, /RUN_NOT_VERIFIED/, claimRefusal);
    assert.equal(report.includes('Not verified.'), false, claimRefusal);
  }
});

test('claim refusal: a job is reported as a job, whatever the flag says', () => {
  const report = buildPlatformReport(job({ result: { status: 'fail', issues: ['broken'] } }), { ...OPTIONS, claimRefusal: 'stale_run' });
  assert.match(report, /❌ \*\*FAIL\*\*/);
  assert.equal(report.includes('Not verified.'), false);
});

test('claim refusal: the command line takes it, empty included', () => {
  const refused = runReport(['--job', '/nonexistent/job.json', '--version', '1.2.3', '--claim-refusal', 'not_enabled']);
  assert.ok(refused.includes(claimRefusalWords('not_enabled')));
  const none = runReport(['--job', '/nonexistent/job.json', '--version', '1.2.3', '--claim-refusal', '', '--failure-code', 'X']);
  assert.match(none, /No verification ran/);
});

// A claimed job that ended for the account's own reasons has a body and no
// result: the same neutral note, and the job's error is not shown.
test('claim refusal: a job with no result renders the note, and without the flag the banner as before', () => {
  const ended = job({ status: 'failed', error: { type: 'unavailable', message: null } });
  const report = buildPlatformReport(ended, { ...OPTIONS, claimRefusal: 'unavailable' });
  assert.ok(report.includes(`> ℹ️ **Not verified.** ${claimRefusalWords('unavailable')}`));
  assert.equal(report.includes('No verdict'), false);
  assert.equal(report.includes('⚠️'), false);

  const unflagged = buildPlatformReport(ended, OPTIONS);
  assert.match(unflagged, /No verdict/);
  assert.match(unflagged, /`unavailable`/);
  assert.equal(unflagged.includes('Not verified.'), false);
});

// A refusal read from a job that exists keeps what every report of a job
// carries: its console link and its id. One with no job has neither.
test('claim refusal: a job\'s note keeps its link and id, a refusal with no job has neither', () => {
  const ended = job({ status: 'failed', error: { type: 'unavailable', message: null } });
  const report = buildPlatformReport(ended, { ...OPTIONS, claimRefusal: 'unavailable' });
  assert.match(report, /🔗 \*\*\[View the verification\]\(https:\/\/console\.ironbee\.dev\/sessions\/sess-1\)\*\*/);
  assert.match(report, /Job `job-1` · /);
  assert.ok(report.indexOf('View the verification') < report.indexOf('Not verified.'));

  const linked = buildPlatformReport(ended, { ...OPTIONS, claimRefusal: 'unavailable', jobUrl: 'https://console.example/sessions/x' });
  assert.match(linked, /\(https:\/\/console\.example\/sessions\/x\)/);

  const noJob = buildPlatformReport(null, { ...OPTIONS, claimRefusal: 'not_enabled', jobUrl: 'https://console.example/sessions/x' });
  assert.equal(noJob.includes('View the verification'), false);
  assert.equal(noJob.includes('Job `'), false);
  assert.match(noJob, /Not verified\./);
});

// ─── A verdict that verified nothing ─────────────────────────────────────────

const { NOT_APPLICABLE_NOTE } = require('../scripts/build-report.js');

// It passes the gate, so the report has to say in words what the badge does
// not: nothing was verified, and why.
test('not applicable: the platform report says nothing was verified, and why', () => {
  const report = buildPlatformReport(job({
    result: { status: 'not_applicable', reason: ['the application did not start: the database it needs was unreachable'] },
  }), OPTIONS);
  const lines = report.split('\n');
  const badge = lines.findIndex((line) => line.includes('**NOT_APPLICABLE**'));
  assert.notEqual(badge, -1);
  assert.equal(lines[badge + 2], NOT_APPLICABLE_NOTE);
  assert.match(NOT_APPLICABLE_NOTE, /Nothing was verified/);
  assert.match(report, /\*\*Why:\*\*\n- the application did not start: the database it needs was unreachable/);
});

test('not applicable: no note and no reason under any other verdict', () => {
  for (const status of ['pass', 'fail']) {
    const report = buildPlatformReport(job({ result: { status, reason: ['a reason'], issues: ['x'] } }), OPTIONS);
    assert.equal(report.includes('Nothing was verified'), false, status);
    assert.equal(report.includes('**Why:**'), false, status);
  }
});

test('not applicable: the local report says so too, with the verdict\'s reason', () => {
  const dir = sessions([]);
  const fsx = require('node:fs');
  const pathx = require('node:path');
  const file = pathx.join(dir, 'sessions', 's1', 'agents', 'main', 'actions.jsonl');
  fsx.writeFileSync(file, `${JSON.stringify({
    type: 'verdict_write', timestamp: 1, verdict: { status: 'not_applicable', reason: 'a type-only change: nothing runs differently' },
  })}\n`);
  const report = runReport([dir, '1.2.3']);
  assert.ok(report.includes(NOT_APPLICABLE_NOTE));
  assert.match(report, /\*\*Why:\*\*\n- a type-only change: nothing runs differently/);
  assert.equal(runReport([sessions(['pass']), '1.2.3']).includes('Nothing was verified'), false);
});
