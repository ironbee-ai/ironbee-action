'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

// The seams between `action.yml` and `scripts/resolve-plan.js`, which no unit
// test can see. Each one has already broken once: a rename left `inputs.model`
// behind in a step that still resolved to an empty string, and a defaulted
// input whose `fallback` did not match its declared default put itself in the
// unused-input warning on every single run.
//
// `action.yml` is read as text rather than parsed. This repository has no
// dependencies and will not grow a YAML parser for four assertions — and the
// shapes below are fixed by the file's own conventions, not guessed.

const ROOT = path.join(__dirname, '..');
const ACTION = fs.readFileSync(path.join(ROOT, 'action.yml'), 'utf8');
const SCRIPT = fs.readFileSync(path.join(ROOT, 'scripts', 'resolve-plan.js'), 'utf8');

/** `name:` at two-space indent between `inputs:` and `outputs:`, with its default. */
function declaredInputs() {
  const block = ACTION.slice(ACTION.indexOf('\ninputs:'), ACTION.indexOf('\noutputs:'));
  const inputs = new Map();
  let current = null;
  for (const line of block.split('\n')) {
    const declaration = line.match(/^ {2}([a-z0-9_]+):\s*$/);
    if (declaration) {
      current = declaration[1];
      inputs.set(current, null);
      continue;
    }
    const value = line.match(/^ {4}default:\s*(.*)$/);
    if (value && current !== null && inputs.get(current) === null) {
      inputs.set(current, value[1].trim().replace(/^'(.*)'$/, '$1'));
    }
  }
  return inputs;
}

const INPUTS = declaredInputs();

test('action.yml: the inputs block parses into something recognisable', () => {
  assert.ok(INPUTS.size > 30, `only ${String(INPUTS.size)} inputs found — the block shape changed`);
  assert.equal(INPUTS.get('verification_mode'), 'auto');
  assert.equal(INPUTS.get('ironbee_api_key'), null, 'a required input declares no default');
});

// A rename that misses one `${{ inputs.x }}` leaves an expression that resolves
// to the empty string. GitHub does not warn, and the step behaves as if nobody
// set the value.
test('action.yml: every referenced input is declared', () => {
  const referenced = new Set(
    [...ACTION.matchAll(/inputs\.([a-z0-9_]+)/g)].map((match) => match[1]),
  );
  const undeclared = [...referenced].filter((name) => !INPUTS.has(name)).sort();
  assert.deepEqual(undeclared, []);
});

test('action.yml: every declared input is referenced somewhere', () => {
  const referenced = new Set(
    [...ACTION.matchAll(/inputs\.([a-z0-9_]+)/g)].map((match) => match[1]),
  );
  const unused = [...INPUTS.keys()].filter((name) => !referenced.has(name)).sort();
  assert.deepEqual(unused, []);
});

// The plan step is the script's whole world: it reads the environment and
// nothing else. An input the step forgets to export reads as unset, which for
// a boolean means "the default" and for a target field means "not configured".
test('action.yml: the plan step exports every variable the script reads', () => {
  const planStep = ACTION.slice(0, ACTION.indexOf('scripts/resolve-plan.js'));
  // Every variable, not only the INPUT_* ones: the step also computes values
  // git has to answer for (the base's usability, the commit's parent), and a
  // new read of that kind was invisible to an INPUT_-only check.
  const exported = new Set([
    ...[...planStep.matchAll(/^\s+([A-Z][A-Z0-9_]+):\s/gm)].map((m) => m[1]),
    // Assigned and exported in the step's own shell rather than declared in env.
    // One `export` may carry several names.
    ...[...planStep.matchAll(/^\s+export ((?:[A-Z][A-Z0-9_]*\s*)+)$/gm)]
      .flatMap((m) => m[1].trim().split(/\s+/)),
  ]);
  // GITHUB_* comes from the runner, not from this step.
  const read = [...SCRIPT.matchAll(/process\.env\.([A-Z][A-Z0-9_]+)/g)]
    .map((m) => m[1])
    .filter((name) => !name.startsWith('GITHUB_'));

  const missing = [...new Set(read)].filter((name) => !exported.has(name)).sort();
  assert.deepEqual(missing, [], 'read by resolve-plan.js, never exported to it');

  const readSet = new Set(read);
  const spareInputs = [...exported]
    .filter((name) => name.startsWith('INPUT_') && !readSet.has(name))
    .sort();
  assert.deepEqual(spareInputs, [], 'exported to resolve-plan.js, never read');
});

/** The tables' entries, read off the source so the test cannot hold a stale copy. */
function tableEntries(name) {
  const start = SCRIPT.indexOf(`const ${name} = [`);
  assert.notEqual(start, -1, `${name} not found`);
  const body = SCRIPT.slice(start, SCRIPT.indexOf('\n];', start));
  return [...body.matchAll(/name: '([a-z0-9_]+)', key: '([A-Za-z0-9]+)', fallback: '([^']*)'/g)]
    .map((match) => ({ name: match[1], key: match[2], fallback: match[3] }));
}

// The whole point of `fallback` is that it equals the declared default, so
// "the author chose this" can be told from "the default arrived". A drifted
// pair names the input in a warning on every run, and a reader who sees the
// line every time stops reading it.
for (const table of ['LOCAL_ONLY_INPUTS', 'PLATFORM_ONLY_INPUTS', 'ADDRESS_TARGET_INPUTS', 'DEVICE_TARGET_INPUTS']) {
  test(`${table}: every entry names a real input, with its declared default`, () => {
    const entries = tableEntries(table);
    assert.ok(entries.length > 0);
    for (const entry of entries) {
      assert.ok(INPUTS.has(entry.name), `${entry.name} is not a declared input`);
      assert.equal(
        entry.fallback,
        INPUTS.get(entry.name) ?? '',
        `${entry.name}: fallback disagrees with the default in action.yml`,
      );
    }
  });
}

// An input this file forgets is one GitHub validates not at all: any string
// reaches the step, and the narrower comparison downstream reads it as false.
test('BOOLEAN_INPUTS: covers exactly the inputs whose default is a boolean', () => {
  const start = SCRIPT.indexOf('const BOOLEAN_INPUTS = [');
  const body = SCRIPT.slice(start, SCRIPT.indexOf('\n];', start));
  const declared = new Set([...body.matchAll(/\['([a-z0-9_]+)',/g)].map((match) => match[1]));

  const booleanByDefault = [...INPUTS.entries()]
    .filter(([, value]) => value === 'true' || value === 'false')
    .map(([name]) => name);

  for (const name of booleanByDefault) {
    assert.ok(declared.has(name), `${name} defaults to a boolean but is never parsed as one`);
  }
  for (const name of declared) {
    assert.ok(INPUTS.has(name), `${name} is parsed as a boolean but is not a declared input`);
  }
});

// The fallback is what an omitted or empty value resolves to, so a drift from
// the declared default means the action does one thing and documents another.
test('BOOLEAN_INPUTS: every fallback equals the declared default', () => {
  const start = SCRIPT.indexOf('const BOOLEAN_INPUTS = [');
  const body = SCRIPT.slice(start, SCRIPT.indexOf('\n];', start));
  const entries = [...body.matchAll(/\['([a-z0-9_]+)', '[A-Za-z0-9]+', (true|false)\]/g)];
  assert.ok(entries.length > 0);
  for (const [, name, fallback] of entries) {
    assert.equal(fallback, INPUTS.get(name), `${name}: fallback disagrees with action.yml`);
  }
});

// Pinned because it is the kind of thing that gets helpfully restored. A port
// default is indistinguishable from a port someone typed, which cost this
// action a spurious "app_url and app_port disagree" warning on every run of a
// workflow that named only its URL — and, worse, silently tunnelled to the
// guess when nobody named a port at all.
test('action.yml: app_port declares no default', () => {
  assert.ok(INPUTS.has('app_port'));
  assert.equal(INPUTS.get('app_port'), '');
});

// Both outcome paths carry the same refusal, and they must keep carrying it.
// The gate was added to the fix PR alone at first, which left a failing
// re-verification pushing its fix onto someone else's branch — the more
// intrusive of the two, guarded by the weaker rule.
test('action.yml: neither outcome path ships a fix the re-verification rejected', () => {
  for (const step of ['Commit the fixes to the pull request branch', 'Create fix PR']) {
    const start = ACTION.indexOf(`- name: ${step}`);
    assert.notEqual(start, -1, `${step} not found`);
    const condition = ACTION.slice(start, ACTION.indexOf('shell:', start));

    assert.match(condition, /steps\.job-reverified\.outputs\.verdict == 'pass'/, step);
    assert.match(condition, /steps\.verdict\.outputs\.status == 'pass'/, step);
    assert.doesNotMatch(condition, /!= 'fail'/, step);
  }
});

// The comment is left out when the platform publishes the run itself, judged
// on the job the report was built from: the re-verified one when it ran. Read
// from the first job alone, a re-verification would be judged by a stale answer.
test('action.yml: the report comment reads the publication of the job the report shows', () => {
  const start = ACTION.indexOf('- name: Post the report on the pull request');
  assert.notEqual(start, -1);
  const step = ACTION.slice(start, ACTION.indexOf('\n    - name:', start + 1));

  assert.match(
    step,
    /PLATFORM_PUBLISHES: \$\{\{ steps\.job-reverified\.outputs\.platform_publishes \|\| steps\.job\.outputs\.platform_publishes \}\}/,
  );
  // Before the first `gh` call, so an older report comment is not updated either.
  const guard = step.indexOf('"$PLATFORM_PUBLISHES" = "true"');
  assert.notEqual(guard, -1);
  assert.ok(guard < step.indexOf('gh api'));
});

// ─── The comment command ─────────────────────────────────────────────────────

// The one line in this file that would be a remote code execution. A comment
// body is text a stranger wrote, and `${{ github.event.comment.body }}` inside
// a `run:` is that text pasted into a shell holding this job's credentials —
// so it may appear as an `env:` value and nowhere else.
test('action.yml: the comment body reaches the parser as an environment value only', () => {
  // Comment lines excluded: this rule is stated in one of them, right above
  // the step it governs.
  const uses = ACTION.split('\n')
    .filter((line) => line.includes('github.event.comment.body') && !line.trim().startsWith('#'));

  assert.equal(uses.length, 1);
  assert.match(uses[0], /^\s*COMMENT_BODY:\s/);
});

// The routing rule for a comment run: it IS a pull request run. Its fixes
// belong on the branch under review, and a second pull request against that
// branch is noise nobody asked for.
test('action.yml: a comment run lands its fixes on the branch, never in a new pull request', () => {
  const commit = ACTION.slice(ACTION.indexOf('- name: Commit the fixes to the pull request branch'));
  assert.match(commit.slice(0, commit.indexOf('shell:')), /github\.event_name == 'issue_comment'/);

  const create = ACTION.slice(ACTION.indexOf('- name: Create fix PR'));
  assert.match(create.slice(0, create.indexOf('shell:')), /github\.event_name != 'issue_comment'/);
});

// A comment event carries an issue, not a pull request, so every place that
// reads the number needs both — and a half-converted one binds the run to
// nothing while looking configured.
test('action.yml: every PR_NUMBER falls back to the comment\'s issue', () => {
  // `PR_NUMBER:` only. The local-mode prompt names the number too, but inside
  // an `if` branch that a comment run never reaches — it has its own.
  const uses = ACTION.split('\n').filter((line) => line.trim().startsWith('PR_NUMBER:'));

  assert.ok(uses.length > 0);
  for (const line of uses) {
    assert.match(line, /github\.event\.issue\.number/, line.trim());
  }
});

// The command's own prompt has to win: a repository that configures a standing
// `verification_prompt` would otherwise silently verify that instead of what
// the comment asked for.
test('action.yml: the command\'s prompt takes precedence over the configured one', () => {
  const uses = ACTION.split('\n').filter((line) => line.includes('USER_PROMPT:'));

  assert.ok(uses.length >= 3);
  for (const line of uses) {
    assert.match(line, /steps\.command\.outputs\.prompt \|\| inputs\.verification_prompt/, line.trim());
  }
});

// The context is what a comment's focus must not take away: every step that
// sends a prompt sends it, read from the input alone.
test('action.yml: every step that sends the prompt sends the context, never the comment\'s', () => {
  const steps = ACTION.split('\n    - name: ').filter((text) => text.includes('USER_PROMPT:'));
  assert.equal(steps.length, 3);
  for (const text of steps) {
    assert.match(text, /\n {8}USER_CONTEXT: \$\{\{ inputs\.verification_context \}\}\n/, text.split('\n')[0]);
  }
  // And the parser, which judges a comment's focus with the context it goes with.
  assert.match(header('Read the comment command'), /\n {8}USER_CONTEXT: \$\{\{ inputs\.verification_context \}\}\n/);
  const uses = ACTION.split('\n').filter((line) => line.includes('USER_CONTEXT:'));
  assert.equal(uses.length, 4);
  for (const line of uses) {
    assert.match(line, /USER_CONTEXT: \$\{\{ inputs\.verification_context \}\}$/, line.trim());
  }
});

// ─── Step bodies ─────────────────────────────────────────────────────────────

/** One step, from its `- name:` to the next step's. */
function step(name) {
  const start = ACTION.indexOf(`- name: ${name}`);
  assert.notEqual(start, -1, `${name} not found`);
  const end = ACTION.indexOf('\n    - name:', start + 1);
  return ACTION.slice(start, end === -1 ? ACTION.length : end);
}

/** The step's `if:` and `env:`, everything above its script. */
function header(name) {
  const body = step(name);
  return body.slice(0, body.indexOf('run: |'));
}

// The fork answer is what keeps a fork's code off a run holding the secrets, so
// it may not hinge on how the parser read the comment: `/ironbee-verify.`
// passes a prefix filter, parses as no command, and used to skip the lookup.
test('action.yml: the fork lookup runs on every pull request comment, whatever the parser said', () => {
  const condition = header('Resolve the pull request behind the comment');

  assert.match(condition, /if: github\.event_name == 'issue_comment' && github\.event\.issue\.pull_request\n/);
  assert.doesNotMatch(condition, /steps\.command\.outputs/);
  assert.match(header('Resolve the verification plan'), /COMMAND_MATCHED: \$\{\{ steps\.command\.outputs\.matched \}\}/);
});

// `head.repo.fork` says the head repository is a fork of another one, which is
// true of every pull request inside a forked repository: read as "from a fork",
// it refused them all.
test('action.yml: a pull request is from a fork when its head repository is not its base', () => {
  assert.doesNotMatch(ACTION, /head\.repo\.fork\b(?!`)/);
  assert.match(
    header('Resolve the verification plan'),
    /IS_FORK: \$\{\{ github\.event_name == 'issue_comment' && steps\.comment-pr\.outputs\.is_fork \|\| \(github\.event\.pull_request && github\.event\.pull_request\.head\.repo\.full_name != github\.event\.pull_request\.base\.repo\.full_name\) \}\}/,
  );
  const commit = header('Commit the fixes to the pull request branch');
  assert.match(
    commit,
    /github\.event\.pull_request\.head\.repo\.full_name == github\.event\.pull_request\.base\.repo\.full_name &&/,
  );
  // A comment event carries no pull request, so the comparison above holds for
  // every comment run: there the lookup's answer is the only guard.
  assert.match(commit, /steps\.comment-pr\.outputs\.is_fork != 'true' &&/);
});

// A plain issue has no pull request: the comment is neither read nor looked up,
// and the plan is told so, which skips the run.
test('action.yml: a comment on a plain issue is not read and not looked up', () => {
  for (const name of ['Read the comment command', 'Resolve the pull request behind the comment']) {
    assert.match(header(name), /&& github\.event\.issue\.pull_request\n/, name);
  }
  assert.match(
    header('Resolve the verification plan'),
    /COMMENT_ON_PULL_REQUEST: \$\{\{ github\.event\.issue\.pull_request && 'true' \|\| 'false' \}\}/,
  );
});

// A comment's --fix the workflow does not apply is said in the report, in both
// shapes, from the plan's own answer.
test('action.yml: the report says when a comment\'s fix is not applied', () => {
  const body = step('Build the verification report');
  const flags = body.match(/\$\{\{ steps\.plan\.outputs\.fix_refused == 'true' && '--fix-off' \|\| '' \}\}/g) || [];
  assert.equal(flags.length, 2);
});

// Fixing off — the setting, or a comment without --fix — has to hold in local
// mode too, where the agent edits the tree itself: neither path may land a fix.
test('action.yml: neither outcome path lands a fix when fixing is off', () => {
  for (const name of ['Commit the fixes to the pull request branch', 'Create fix PR']) {
    assert.match(header(name), /steps\.plan\.outputs\.can_fix == 'true'/, name);
  }
});

test('action.yml: the local prompt asks for fixes only when fixing is on', () => {
  const body = step('Build verification prompt');

  assert.match(body, /CAN_FIX: \$\{\{ steps\.plan\.outputs\.can_fix \}\}/);
  assert.match(body, /do not edit any files/);
  // Every "fix the issues" instruction sits behind the flag.
  assert.doesNotMatch(body, /If verification fails, fix the issues/);
});

// A push can carry several commits; the parent alone reviews only the last.
test('action.yml: a local push run diffs from the plan\'s base, not HEAD~1', () => {
  const body = step('Build verification prompt');

  assert.match(body, /DIFF_BASE: \$\{\{ steps\.plan\.outputs\.diff_base \}\}/);
  assert.doesNotMatch(body, /DIFF_TARGET="HEAD~1"/);
});

// A start command with no URL leaves the agent nothing to open but the port.
test('action.yml: the local prompt names the application\'s port', () => {
  const body = step('Build verification prompt');

  assert.match(body, /APP_PORT: \$\{\{ steps\.plan\.outputs\.target_port \}\}/);
  assert.match(body, /Port the application listens on: \$\{APP_PORT\}/);
});

// In a subdirectory `.git` is not where the step runs.
test('action.yml: the exclude file is located by git, not by a relative path', () => {
  const body = step('Setup IronBee for Claude');

  assert.match(body, /git rev-parse --git-path info\/exclude/);
  assert.doesNotMatch(body, />> \.git\/info\/exclude/);
});

// A start command that serves built output would serve the pre-fix build.
test('action.yml: the default restart rebuilds before it starts', () => {
  const body = step('Re-verify after the fix');
  const restart = body.slice(body.indexOf('kill "$(cat .ironbee/app.pid)"'));

  assert.match(header('Re-verify after the fix'), /APP_BUILD_COMMAND: \$\{\{ inputs\.app_build_command \}\}/);
  const build = restart.indexOf('bash -c "$APP_BUILD_COMMAND"');
  assert.notEqual(build, -1);
  assert.ok(build < restart.indexOf('bash "$APP_START_COMMAND"'));
});

// The run sends its headers, so the check has to: otherwise a protection bypass
// configured for the run is refused here as deployment protection.
test('action.yml: the reachability check sends the run\'s headers, never as arguments', () => {
  const body = step('Check the deployment is reachable');

  assert.match(body, /resolve-plan\.js" --header-lines/);
  assert.match(body, /CURL_ARGS\+=\(-H @-\)/);
  // A redirect would carry the headers to another host, so none is followed.
  assert.doesNotMatch(body, /-L\b|--location/);
});

// The start command's children would otherwise outlive the restart, keep the
// port, and serve the pre-fix code to the re-verification.
test('action.yml: the application started by command leads its own process group, stopped whole', () => {
  const start = step('Start the application');
  assert.match(start, /set -m\n\s+nohup bash -c 'bash -c "\$1"; echo "\$\?" > \.ironbee\/app\.exit' bash "\$APP_START_COMMAND" < \/dev\/null > \.ironbee\/artifacts\/app\.log 2>&1 &\n\s+echo \$! > \.ironbee\/app\.pid\n\s+set \+m/);

  const restart = step('Re-verify after the fix');
  assert.match(restart, /set -m\n\s+nohup bash -c 'bash -c "\$1"; echo "\$\?" > \.ironbee\/app\.exit' bash "\$APP_START_COMMAND" < \/dev\/null >> \.ironbee\/artifacts\/app\.log 2>&1 &/);

  const groupKill = 'kill -- "-$(cat .ironbee/app.pid)" 2>/dev/null || kill "$(cat .ironbee/app.pid)" 2>/dev/null || true';
  for (const name of ['Re-verify after the fix', 'Stop the application']) {
    assert.ok(step(name).includes(groupKill), name);
    // No kill of the process alone, other than as the fallback above.
    assert.doesNotMatch(step(name), /^\s+kill "\$\(cat \.ironbee\/app\.pid\)"/m, name);
  }
});

// What an install or a build left in the tree is not a fix: neither path stages
// anything unless a fix step changed files, and then only the paths it touched.
test('action.yml: neither outcome path stages anything but what the fix touched', () => {
  for (const name of ['Commit the fixes to the pull request branch', 'Create fix PR']) {
    assert.match(
      header(name),
      /\(\(steps\.platform-fix\.outputs\.fixed == 'true' && [^\n]+\) \|\|\n\s+\(steps\.claude-verify\.outputs\.fixed == 'true' && [^\n]+\)\)/,
      name,
    );
    const body = step(name);
    // `git add` only ever names a path: the IronBee setup's, when it is kept.
    assert.doesNotMatch(body, /git add(?! -A -- "\$SETUP_PATH")/, name);
    assert.match(body, /git reset -q \|\| true\n\s+PATH="\$ACTION_PATH" node "\$\{\{ github\.action_path \}\}\/scripts\/fix-paths\.js" stage \.ironbee\/fix-paths/, name);
    // The exclusions still apply on top.
    assert.match(body, /git reset HEAD -- \.ironbee\//, name);
    assert.match(body, /git reset HEAD -- \.mcp\.json \.gitignore \.claude\//, name);
  }
});

// ─── Step scripts, run ───────────────────────────────────────────────────────

/**
 * A piece of a step's script, from `from` up to `to` (or the end), with its
 * expressions replaced by `values` and `after` run behind it, run by bash as
 * GitHub runs it.
 */
function runPiece(name, from, to, values, cwd, env, after = '') {
  const body = step(name);
  const script = body.slice(body.indexOf('run: |'));
  const start = script.indexOf(from);
  assert.notEqual(start, -1, `${from} not in ${name}`);
  const end = to ? script.indexOf(to, start) : script.length;
  assert.notEqual(end, -1, `${to} not in ${name}`);
  const text = script.slice(start, end).replace(/\$\{\{ ([^}]+?) \}\}/g, (match, expression) => {
    assert.ok(expression in values, `no value for ${expression}`);
    return values[expression];
  }) + (after ? `\n${after}\n` : '');
  return execFileSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', text], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

/**
 * A checkout as the local agent leaves it: a stray `stray.log` and the IronBee
 * setup written before the snapshot, then the agent's own install rewriting the
 * lockfile and its build writing an unignored file, and the session's verdicts
 * as `statuses` in the main agent's file, as the CLI writes them. With `edit`,
 * the agent also fixed `app.js`; with `ignoreSetup`, the repository ignores
 * `.mcp.json`.
 */
function localRun(statuses, edit, ignoreSetup) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'action-step-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  git('init', '-q');
  fs.writeFileSync(path.join(dir, '.gitignore'), ignoreSetup ? 'node_modules/\n.mcp.json\n' : 'node_modules/\n');
  fs.writeFileSync(path.join(dir, 'app.js'), 'broken\n');
  fs.writeFileSync(path.join(dir, 'package-lock.json'), '{}\n');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');

  fs.mkdirSync(path.join(dir, '.ironbee', 'sessions', 's1', 'agents', 'main'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'stray.log'), 'left by something before the run\n');
  fs.writeFileSync(path.join(dir, '.mcp.json'), '{}\n');
  fs.mkdirSync(path.join(dir, '.claude'));
  fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), '{}\n');
  fs.appendFileSync(path.join(dir, '.gitignore'), '.ironbee/\n');
  execFileSync('node', [path.join(ROOT, 'scripts', 'fix-paths.js'), 'snapshot', '.ironbee/pre-fix-tree'], { cwd: dir });

  fs.writeFileSync(path.join(dir, 'package-lock.json'), '{"lockfileVersion":3}\n');
  fs.writeFileSync(path.join(dir, 'next-env.d.ts'), '// generated\n');
  if (edit) {
    fs.writeFileSync(path.join(dir, 'app.js'), 'fixed\n');
  }
  fs.writeFileSync(
    path.join(dir, '.ironbee', 'sessions', 's1', 'agents', 'main', 'actions.jsonl'),
    statuses.map((status, index) => JSON.stringify({ type: 'verdict_write', timestamp: 1000 + index, verdict: { status } })).join('\n'),
  );

  const output = path.join(dir, '.ironbee', 'github-output');
  fs.writeFileSync(output, '');
  runPiece(
    'Run Claude Code verification',
    'node "${{ github.action_path }}/scripts/fix-paths.js" changed',
    null,
    { 'github.action_path': ROOT },
    dir,
    { GITHUB_OUTPUT: output },
  );
  return { dir, outputs: fs.readFileSync(output, 'utf8') };
}

/** Where each outcome step stops staging and starts committing. */
const COMMIT_CHECK = {
  'Commit the fixes to the pull request branch': 'if [ -z "$(git diff --cached --name-only)" ]',
  'Create fix PR': 'if [ -n "$(git diff --cached --name-only)" ]',
};

function stagedAfterCommitStep(name, dir, excludeFiles) {
  runPiece(
    name,
    'git reset -q || true',
    COMMIT_CHECK[name],
    { 'github.action_path': ROOT, 'steps.plan.outputs.exclude_files': excludeFiles },
    dir,
    { ACTION_PATH: process.env.PATH },
  );
  return execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: dir, encoding: 'utf8' }).trim().split('\n').filter(Boolean).sort();
}

// The agent's own install and build wrote into the tree, and its first cycle
// passed: nothing was fixed, so nothing is staged.
test('local run: a first cycle that passes over a dirty tree is no fix', () => {
  const { outputs } = localRun(['pass'], false);
  assert.match(outputs, /^fixed=false$/m);
});

// Even an edit is no fix without a failing cycle before it.
test('local run: changed files without a failing cycle are no fix', () => {
  assert.match(localRun(['pass'], true).outputs, /^fixed=false$/m);
});

// A fix that also carries what the agent's install and build wrote is accepted.
test('local run: a fail then a pass with changed files is a fix, carrying the install\'s output', () => {
  const { dir, outputs } = localRun(['fail', 'pass'], true);
  assert.match(outputs, /^fixed=true$/m);
  for (const name of ['Commit the fixes to the pull request branch', 'Create fix PR']) {
    // Lying there before the run and staged by the agent itself: the step's
    // own reset drops it.
    execFileSync('git', ['add', 'stray.log'], { cwd: dir });
    assert.deepEqual(stagedAfterCommitStep(name, dir, 'true'), ['app.js', 'next-env.d.ts', 'package-lock.json'], name);
  }
});

// A setup path the repository ignores is skipped, as a whole-tree add skipped
// it, and the fix is still committed.
test('local run: with exclude_files off an ignored setup path does not cost the fix', () => {
  const { dir } = localRun(['fail', 'pass'], true, true);
  for (const name of ['Commit the fixes to the pull request branch', 'Create fix PR']) {
    assert.deepEqual(
      stagedAfterCommitStep(name, dir, 'false'),
      ['.claude/settings.json', '.gitignore', 'app.js', 'next-env.d.ts', 'package-lock.json'],
      name,
    );
  }
});

// ironbee_exclude_files off commits the IronBee setup with the fix, though it
// was written before the snapshot.
test('local run: with exclude_files off the IronBee setup is staged with the fix', () => {
  const { dir } = localRun(['fail', 'pass'], true);
  for (const name of ['Commit the fixes to the pull request branch', 'Create fix PR']) {
    assert.deepEqual(
      stagedAfterCommitStep(name, dir, 'false'),
      ['.claude/settings.json', '.gitignore', '.mcp.json', 'app.js', 'next-env.d.ts', 'package-lock.json'],
      name,
    );
  }
});

test('action.yml: the setup paths are staged only when exclude_files is off, after the fix\'s', () => {
  for (const name of ['Commit the fixes to the pull request branch', 'Create fix PR']) {
    const body = step(name);
    const stage = body.indexOf('fix-paths.js" stage .ironbee/fix-paths');
    const setup = body.indexOf('if [ "${{ steps.plan.outputs.exclude_files }}" != "true" ]; then\n');
    assert.ok(stage !== -1 && setup > stage, name);
    assert.match(body.slice(setup), /for SETUP_PATH in \.mcp\.json \.gitignore \.claude; do/, name);
  }
});

// The platform's own publication says nothing of fixing: the refusal is posted
// on its own, with the token and the mechanism the malformed-command reply uses.
test('action.yml: a refused --fix is answered on the pull request when the platform publishes', () => {
  const body = step('Post the report on the pull request');
  assert.match(header('Post the report on the pull request'), /FIX_REFUSED: \$\{\{ steps\.plan\.outputs\.fix_refused \}\}/);
  const publishes = body.indexOf('if [ "$PLATFORM_PUBLISHES" = "true" ]; then');
  const refused = body.indexOf('if [ "$FIX_REFUSED" = "true" ]; then', publishes);
  const exit = body.indexOf('exit 0', publishes);
  assert.ok(publishes !== -1 && refused > publishes && refused < exit);
  const answer = body.slice(refused, exit);
  assert.match(answer, /build-report\.js" --fix-off-note --fix-unsupported "\$FIX_UNSUPPORTED_TYPE" > \.ironbee-fix-off\.txt/);
  assert.match(answer, /gh api "repos\/\$\{\{ github\.repository \}\}\/issues\/\$\{PR_NUMBER\}\/comments" \\\n\s+-F "body=@\.ironbee-fix-off\.txt"/);
  assert.match(header('Answer a malformed command'), /GH_TOKEN: \$\{\{ inputs\.github_token \}\}/);
  assert.match(header('Post the report on the pull request'), /GH_TOKEN: \$\{\{ inputs\.github_token \}\}/);
});

// Each fix step measures its own changes from a snapshot taken before it.
test('action.yml: both fix steps snapshot the tree before the fix and list what changed after it', () => {
  for (const name of ['Run Claude Code verification', 'Fix the reported issues']) {
    const body = step(name);
    const snapshot = body.indexOf('fix-paths.js" snapshot .ironbee/pre-fix-tree');
    const agent = body.indexOf('| claude --output-format');
    const changed = body.indexOf('fix-paths.js" changed .ironbee/pre-fix-tree .ironbee/fix-paths');
    assert.ok(snapshot !== -1 && agent !== -1 && changed !== -1, name);
    assert.ok(snapshot < agent && agent < changed, name);
    assert.match(body, /if \[ -s \.ironbee\/fix-paths \](?: && \[ "\$FIX_CYCLE" = "true" \])?; then\n/, name);
    assert.match(body, /echo "fixed=true" >> "\$GITHUB_OUTPUT"/, name);
    // Neither call may fail the step; a broken one leaves a list of nothing.
    assert.match(body, /fix-paths\.js" snapshot \.ironbee\/pre-fix-tree \|\| \{\n\s+echo "::warning::[^\n]+"\n\s+: > \.ironbee\/pre-fix-tree\n\s+\}/, name);
    assert.match(body, /fix-paths\.js" changed \.ironbee\/pre-fix-tree \.ironbee\/fix-paths \|\| \{\n\s+echo "::warning::[^\n]+"\n\s+: > \.ironbee\/fix-paths\n\s+\}/, name);
  }
  assert.doesNotMatch(step('Fix the reported issues'), /git status --porcelain/);
  // In local mode the changed list alone is not a fix: a fix cycle is too, and
  // reading it cannot fail the step.
  assert.match(step('Run Claude Code verification'), /FIX_CYCLE="\$\(node "\$\{\{ github\.action_path \}\}\/scripts\/build-report\.js" --fix-cycle \.ironbee \|\| echo false\)"/);
});

// The CLI keeps sessions outside the project by default, where nothing here
// reads them: every local step that runs it keeps them in .ironbee/.
test('action.yml: the local steps that run the CLI keep its sessions in the working directory', () => {
  for (const name of ['Setup IronBee for Claude', 'Run Claude Code verification']) {
    assert.match(header(name), /\n\s+IRONBEE_RUNTIME_LOCATION: in-project\n/, name);
  }
});

/** A `.ironbee/sessions/s1` as the CLI leaves it: the verdict and the actions in the main agent's directory. */
function sessionTree(status) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-'));
  const agent = path.join(dir, '.ironbee', 'sessions', 's1', 'agents', 'main');
  fs.mkdirSync(agent, { recursive: true });
  fs.mkdirSync(path.join(dir, '.ironbee', 'artifacts'));
  if (status) {
    fs.writeFileSync(path.join(agent, 'verdict.json'), JSON.stringify({ status }));
  }
  fs.writeFileSync(path.join(agent, 'actions.jsonl'), [
    JSON.stringify({ type: 'verdict_write', timestamp: 1, session_id: 's1', verdict: { status: 'fail' } }),
    JSON.stringify({ type: 'verdict_write', timestamp: 2, session_id: 's1', verdict: { status: 'pass' } }),
    JSON.stringify({ type: 'verdict_write', timestamp: 3, session_id: 's1', kind: 'scenario', verdict: { status: 'fail' } }),
  ].join('\n'));
  return dir;
}

function extractVerdict(dir) {
  const output = path.join(dir, 'github-output');
  fs.writeFileSync(output, '');
  runPiece('Extract verdict', 'STATUS="unknown"', null,
    { 'steps.plan.outputs.verbose': 'false', 'github.action_path': ROOT }, dir, { GITHUB_OUTPUT: output });
  return fs.readFileSync(output, 'utf8');
}

// The session is the directory under sessions/, not the agent's below it.
test('local run: the verdict is read from the agent\'s directory, the session from the one above it', () => {
  assert.match(extractVerdict(sessionTree('pass')), /^status=pass\nsession_id=s1\n$/);
});

// Without a verdict file, the last gated verdict in the agents' actions counts;
// a scenario run's does not.
test('local run: without a verdict file the agents\' actions give the verdict', () => {
  assert.match(extractVerdict(sessionTree(null)), /^status=pass\nsession_id=s1\n$/);
});

test('local run: the evidence carries the whole session, its agents included', () => {
  const dir = sessionTree('pass');
  runPiece('Collect session artifacts', 'ARTIFACTS_DIR=".ironbee/artifacts"', null,
    { 'steps.plan.outputs.verbose': 'false' }, dir, { GITHUB_OUTPUT: path.join(dir, 'github-output') });
  for (const file of ['verdict.json', 'actions.jsonl']) {
    assert.ok(fs.existsSync(path.join(dir, '.ironbee', 'artifacts', 'sessions', 's1', 'agents', 'main', file)), file);
  }
});

// The note is a courtesy: a refused post warns, and leaves no note file behind
// for a re-run to find.
test('action.yml: a refused --fix note that cannot be posted warns and leaves nothing behind', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'post-'));
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-stub-'));
  fs.writeFileSync(path.join(bin, 'gh'), '#!/usr/bin/env bash\nexit 1\n', { mode: 0o755 });
  const printed = runPiece('Post the report on the pull request', 'if [ "$PLATFORM_PUBLISHES" = "true" ]; then', '# Updated in place',
    { 'github.action_path': ROOT, 'github.repository': 'ironbee-ai/shop' }, dir,
    { PATH: `${bin}${path.delimiter}${process.env.PATH}`, PLATFORM_PUBLISHES: 'true', FIX_REFUSED: 'true', PR_NUMBER: '7' });
  assert.match(printed, /^::warning::could not post on the pull request that fixing is off in this workflow/m);
  assert.equal(fs.existsSync(path.join(dir, '.ironbee-fix-off.txt')), false);
});

// A redirect is not followed, so its target is named: a sign-in redirect to an
// identity provider, or http to https, is then visible in the log.
test('reachability: a redirect is named, not followed', () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'curl-stub-'));
  const args = path.join(bin, 'args');
  fs.writeFileSync(path.join(bin, 'curl'), [
    '#!/usr/bin/env bash',
    `printf '%s\\n' "$*" > "${args}"`,
    'cat >/dev/null',
    'printf "%s %s" "$STUB_STATUS" "$STUB_REDIRECT"',
  ].join('\n'), { mode: 0o755 });
  const check = (status, redirect) => runPiece(
    'Check the deployment is reachable',
    'HEADER_LINES=""',
    null,
    { 'steps.plan.outputs.mode': 'local', 'github.action_path': ROOT },
    bin,
    { PATH: `${bin}${path.delimiter}${process.env.PATH}`, APP_URL: 'https://preview.example.com', STUB_STATUS: status, STUB_REDIRECT: redirect },
  );

  const redirected = check('302', 'https://idp.example.com/login');
  assert.match(redirected, /^::warning::https:\/\/preview\.example\.com answers 302, redirecting to https:\/\/idp\.example\.com\/login\./m);
  assert.doesNotMatch(fs.readFileSync(args, 'utf8'), /(^| )(-L|--location)( |$)/);
  assert.match(fs.readFileSync(args, 'utf8'), /%\{http_code\} %\{redirect_url\}/);

  const plain = check('200', '');
  assert.match(plain, /^https:\/\/preview\.example\.com answers 200$/m);
  assert.doesNotMatch(plain, /::warning::/);
});

// The service's text reaches the shell as a value, never as script.
test('action.yml: the report carries the failure message through the environment', () => {
  const body = step('Build the verification report');

  assert.match(body, /FAILURE_MESSAGE: \$\{\{ steps\.job\.outputs\.failure_message \}\}/);
  assert.match(body, /--failure-message "\$FAILURE_MESSAGE"/);
  assert.doesNotMatch(body, /run: \|[\s\S]*outputs\.failure_message/);
});

// A scheduled run's event has no repository object, and an empty visibility
// reads as public in `auto` mode.
test('action.yml: the plan asks the API for the visibility the event left out', () => {
  const body = step('Resolve the verification plan');

  assert.match(body, /GH_TOKEN: \$\{\{ inputs\.github_token \}\}/);
  assert.match(body, /if \[ -z "\$REPOSITORY_PRIVATE" \]; then/);
  assert.match(body, /gh api "repos\/\$\{\{ github\.repository \}\}" --jq '\.private'/);
  // Before the script reads it.
  assert.ok(body.indexOf('export REPOSITORY_PRIVATE') < body.indexOf('scripts/resolve-plan.js'));
});

// ─── The GitHub host ─────────────────────────────────────────────────────────
//
// A composite action shares no environment between its steps, so a `gh` step
// that does not name the host calls github.com from a GHE.com tenant or a
// GitHub Enterprise Server, with a token github.com does not take.

/** Every step in order: its name, the text above its script, and its script. */
function allSteps() {
  const body = ACTION.slice(ACTION.indexOf('\n  steps:\n'));
  return body.split('\n    - name: ').slice(1).map((chunk) => {
    // The comments and blank lines below a step belong to the next one.
    const lines = chunk.split('\n');
    while (lines.length > 1 && (lines[lines.length - 1].trim() === '' || lines[lines.length - 1].trim().startsWith('#'))) {
      lines.pop();
    }
    const text = lines.join('\n');
    const run = text.search(/\n\s+run:/);
    return {
      name: lines[0],
      header: run === -1 ? text : text.slice(0, run),
      script: run === -1 ? '' : text.slice(run),
    };
  });
}

const STEPS = allSteps();

/** Whether a script runs `gh` on a line that is not a comment. */
function callsGh(script) {
  return script.split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .some((line) => /(^|[\s;&|(!])gh\s/.test(line));
}

const GH_ENV = [
  'GH_HOST: ${{ steps.github-host.outputs.host }}',
  'GH_TOKEN: ${{ inputs.github_token }}',
  'GH_ENTERPRISE_TOKEN: ${{ inputs.github_token }}',
];

// A floor, so a detector that broke cannot pass the test below by finding nothing.
test('action.yml: the steps that call gh are found', () => {
  assert.ok(STEPS.length > 30, `only ${String(STEPS.length)} steps found — the shape changed`);
  const found = STEPS.filter((s) => callsGh(s.script)).map((s) => s.name);
  for (const name of [
    'Answer a malformed command',
    'Acknowledge the command',
    'Resolve the pull request behind the comment',
    'Resolve the verification plan',
    'Post the report on the pull request',
    'Create fix PR',
    'React with the outcome',
  ]) {
    assert.ok(found.includes(name), name);
  }
});

test('action.yml: every step that calls gh names the host and hands the token as both variables', () => {
  const missing = [];
  for (const s of STEPS.filter((candidate) => callsGh(candidate.script))) {
    const env = s.header.split('\n').map((line) => line.trim());
    for (const line of GH_ENV) {
      if (!env.includes(line)) {
        missing.push(`${s.name}: ${line}`);
      }
    }
  }
  assert.deepEqual(missing, []);
});

test('action.yml: the host is read unconditionally, once Node is found and before any gh step', () => {
  const names = STEPS.map((s) => s.name);
  const at = names.indexOf('Read the GitHub host');
  assert.notEqual(at, -1);
  const { header: hostHeader, script } = STEPS[at];
  assert.match(hostHeader, /\n\s+id: github-host\n/);
  assert.doesNotMatch(hostHeader, /\n\s+if:/);
  assert.match(hostHeader, /\n\s+SERVER_URL: \$\{\{ github\.server_url \}\}$/);
  assert.match(script, /\n\s+node "\$\{\{ github\.action_path \}\}\/scripts\/github-host\.js"/);
  assert.ok(names.indexOf('Find the Node.js the action runs on') < at);
  assert.ok(at < STEPS.findIndex((s) => callsGh(s.script)));
  assert.equal(names.filter((name) => name === 'Read the GitHub host').length, 1);
});

// The plan's own rule: off github.com the repository counts as private.
test('action.yml: the plan step hands the script the server URL', () => {
  assert.match(header('Resolve the verification plan'), /\n\s+SERVER_URL: \$\{\{ github\.server_url \}\}\n/);
});

// github.com resolves every `uses:` when it sets the job up, skipped steps
// included, and refuses v3 of the artifact actions: one v3 reference here fails
// every run there before its first step. The server's v3.2.2 lives in
// ghes/action.yml alone, and this file's v4 uploads are skipped on the server.
test('action.yml: each artifact upload is on v4, skipped on GitHub Enterprise Server', () => {
  const uploads = STEPS.filter((s) => /\n\s+uses: actions\/upload-artifact@/.test(s.header));
  assert.deepEqual(uploads.map((s) => s.name), [
    'Upload the run\'s proof', 'Upload verification evidence', 'Upload the application log',
  ]);
  for (const s of uploads) {
    assert.match(s.header, /\n\s+uses: actions\/upload-artifact@v4\n/, s.name);
    assert.ok(s.header.match(/\n\s+if: (.*)\n/)[1].endsWith(" && steps.github-host.outputs.flavor != 'ghes'"), s.name);
  }
});

test('action.yml: names no v3 action anywhere', () => {
  const offending = ACTION.split('\n')
    .map((line, index) => ({ line, index }))
    .filter(({ line }) => /@v3\b/.test(line))
    .map(({ line, index }) => `line ${String(index + 1)}: ${line.trim()}`);
  assert.deepEqual(offending, []);
});

// The version GitHub Enterprise Server serves answers no address. Quoted, the
// empty value keeps its place among the report's positional arguments, so the
// console and the session still land where the builder reads them.
test('action.yml: the local report takes the artifact address quoted, so none is an empty argument', () => {
  assert.match(
    step('Build the verification report'),
    /\n\s+"\$\{\{ steps\.upload-artifacts\.outputs\.artifact-url \}\}" \\\n\s+"\$\{\{ steps\.plan\.outputs\.console_url \}\}" \\\n/,
  );
});

// ─── Event text never becomes script ─────────────────────────────────────────

/** Every step's `run:` script, block or single-line, with its starting line. */
function runScripts() {
  const lines = ACTION.split('\n');
  const scripts = [];
  for (let index = 0; index < lines.length; index += 1) {
    const match = lines[index].match(/^(\s+)run:\s*(.*)$/);
    if (!match) {
      continue;
    }
    const indent = match[1].length;
    if (match[2] !== '|' && match[2] !== '|-' && match[2] !== '>-') {
      scripts.push({ line: index + 1, text: match[2] });
      continue;
    }
    const body = [];
    let next = index + 1;
    while (next < lines.length
        && (lines[next].trim() === '' || lines[next].match(/^\s*/)[0].length > indent)) {
      body.push(lines[next]);
      next += 1;
    }
    scripts.push({ line: index + 1, text: body.join('\n') });
    index = next - 1;
  }
  return scripts;
}

// A title, a branch name, a comment, a login: text someone outside the
// workflow chose. Pasted into a script by `${{ }}` it is code run with this
// job's secrets, so it reaches a script through `env:` and nowhere else.
const EVENT_TEXT = /github\.event\.|github\.(ref_name|head_ref|base_ref|actor|triggering_actor)\b|steps\.(comment-pr|command)\.outputs\./;

test('action.yml: the scripts were found', () => {
  assert.ok(runScripts().length > 30, `only ${String(runScripts().length)} run scripts found — the shape changed`);
});

test('action.yml: no run script interpolates event-controlled text', () => {
  const offending = [];
  for (const script of runScripts()) {
    for (const expression of script.text.matchAll(/\$\{\{([\s\S]*?)\}\}/g)) {
      if (EVENT_TEXT.test(expression[1])) {
        offending.push(`run: at line ${String(script.line)}: \${{${expression[1]}}}`);
      }
    }
  }
  assert.deepEqual(offending, []);
});

// ─── The history fetch ───────────────────────────────────────────────────────

/**
 * A pull request's checkout, one commit deep as `actions/checkout` leaves it:
 * `feature` left `main` two commits ago, and `main` has since moved 60 on.
 */
function checkoutFarBehindMain(cloneArgs = ['--no-single-branch']) {
  const upstream = fs.mkdtempSync(path.join(os.tmpdir(), 'upstream-'));
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();
  git(upstream, 'init', '-q', '-b', 'main');
  git(upstream, 'commit', '-q', '--allow-empty', '-m', 'fork point');
  const forkPoint = git(upstream, 'rev-parse', 'HEAD');
  git(upstream, 'checkout', '-q', '-b', 'feature');
  git(upstream, 'commit', '-q', '--allow-empty', '-m', 'feature 1');
  git(upstream, 'commit', '-q', '--allow-empty', '-m', 'feature 2');
  git(upstream, 'checkout', '-q', 'main');
  execFileSync('bash', ['-c', 'for i in $(seq 60); do git -c user.name=t -c user.email=t@t commit -q --allow-empty -m "main $i"; done'], { cwd: upstream });
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'checkout-')), 'repo');
  execFileSync('git', ['clone', '-q', '--depth', '1', ...cloneArgs, '--branch', 'feature', `file://${upstream}`, dir]);
  return { dir, forkPoint };
}

/** The history step on a runner of `environment` (`github-hosted`, `self-hosted`, or none). */
function fetchHistory(dir, environment, env = {}) {
  runPiece('Fetch git history for diff', 'FILTERED=false', null, {}, dir, {
    BASE_REF: 'main',
    RUNNER_ENVIRONMENT: environment,
    ...env,
  });
}

const RUNNERS = ['github-hosted', 'self-hosted'];

// A depth of 50 after the unshallow made the checkout shallow again, and a main
// that moved further than that hid the merge base the diff is measured from.
test('fetch: a base branch far ahead of the fork still has its merge base', () => {
  for (const runner of RUNNERS) {
    const { dir, forkPoint } = checkoutFarBehindMain();
    fetchHistory(dir, runner);

    const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
    assert.equal(git('rev-parse', '--is-shallow-repository'), 'false', runner);
    assert.equal(git('merge-base', 'HEAD', 'origin/main'), forkPoint, runner);
  }
});

// A single-branch checkout's refspec covers its own branch alone, so a fetch
// that named no destination left origin/<base> missing.
test('fetch: a single-branch checkout ends with origin/<base>', () => {
  for (const runner of RUNNERS) {
    const { dir, forkPoint } = checkoutFarBehindMain(['--single-branch']);
    fetchHistory(dir, runner);

    const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
    assert.match(git('rev-parse', '--verify', 'refs/remotes/origin/main'), /^[0-9a-f]{40,64}$/, runner);
    assert.equal(git('merge-base', 'HEAD', 'origin/main'), forkPoint, runner);
  }
});

/**
 * A one-commit-deep checkout of `feature`, from an upstream that serves a
 * filtered fetch as GitHub does. `app.txt` changed in every commit. With
 * `partial`, the checkout itself is a partial clone; with `refuse`, the
 * upstream then refuses `blob:none`, as a server that offers filters may.
 */
function checkoutWithContents({ partial = false, refuse = false } = {}) {
  const upstream = fs.mkdtempSync(path.join(os.tmpdir(), 'upstream-'));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: upstream, encoding: 'utf8' }).trim();
  const commit = (text) => {
    fs.writeFileSync(path.join(upstream, 'app.txt'), `${text}\n`);
    git('add', 'app.txt');
    git('commit', '-q', '-m', text);
  };
  git('init', '-q', '-b', 'main');
  git('config', 'uploadpack.allowFilter', 'true');
  git('config', 'uploadpack.allowAnySHA1InWant', 'true');
  commit('fork point');
  const forkPoint = git('rev-parse', 'HEAD');
  git('checkout', '-q', '-b', 'feature');
  commit('feature 1');
  commit('feature 2');
  git('checkout', '-q', 'main');
  commit('main 1');
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'checkout-')), 'repo');
  execFileSync('git', ['clone', '-q', '--depth', '1', ...(partial ? ['--filter=blob:none'] : []), '--no-single-branch', '--branch', 'feature', `file://${upstream}`, dir]);
  if (refuse) {
    git('config', 'uploadpackfilter.blob:none.allow', 'false');
  }
  return { dir, forkPoint, upstream };
}

/** The checkout's own config file, as git keeps it. */
function configOf(dir) {
  return fs.readFileSync(path.join(dir, '.git', 'config'), 'utf8');
}

/** Objects the history lacks, as `?<id>` lines. */
function missingObjects(dir) {
  return execFileSync('git', ['rev-list', '--objects', '--missing=print', 'HEAD', 'origin/main'], { cwd: dir, encoding: 'utf8' })
    .split('\n').filter((line) => line.startsWith('?'));
}

// The whole history of a large repository is hundreds of megabytes of file
// contents the run never reads. On a GitHub-hosted runner the checkout dies
// with the job, so the filter git keeps in its config goes with it.
test('fetch: on a GitHub-hosted runner the history comes without file contents, and a diff fetches the ones it reads', () => {
  const { dir, forkPoint } = checkoutWithContents();
  fetchHistory(dir, 'github-hosted');

  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  assert.equal(git('rev-parse', '--is-shallow-repository'), 'false');
  assert.notDeepEqual(missingObjects(dir), []);
  assert.equal(git('config', '--get', 'remote.origin.partialclonefilter'), 'blob:none');

  // Origin unreachable: the commits and the trees are all here, the contents
  // are not. Every git answers these alike; a porcelain diff of two commits
  // reads the contents on some and not on others.
  const url = git('config', '--get', 'remote.origin.url');
  git('config', 'remote.origin.url', `file://${path.join(os.tmpdir(), 'nowhere-at-all')}`);
  assert.equal(git('merge-base', 'HEAD', 'origin/main'), forkPoint);
  assert.equal(spawnSync('git', ['diff-tree', '--quiet', 'HEAD~2', 'HEAD'], { cwd: dir }).status, 1);
  assert.notEqual(spawnSync('git', ['show', 'HEAD~2:app.txt'], { cwd: dir }).status, 0);
  git('config', 'remote.origin.url', url);

  const diff = git('diff', 'origin/main...HEAD');
  assert.match(diff, /^-fork point$/m);
  assert.match(diff, /^\+feature 2$/m);
});

// A self-hosted runner keeps its checkout for the next workflow, and a filter
// left in its config would make every later fetch there a filtered one.
test('fetch: anywhere but a GitHub-hosted runner the history comes whole, and the config is untouched', () => {
  for (const runner of ['self-hosted', '']) {
    const { dir, forkPoint } = checkoutWithContents();
    const before = configOf(dir);
    fetchHistory(dir, runner);

    const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
    assert.equal(git('rev-parse', '--is-shallow-repository'), 'false', runner);
    assert.equal(git('merge-base', 'HEAD', 'origin/main'), forkPoint, runner);
    assert.deepEqual(missingObjects(dir), [], runner);
    assert.equal(configOf(dir), before, runner);
  }
});

// Git writes the filter into the config before it connects. Left there after a
// refusal, it made the plain fetch and the base fetch filtered too, and both
// failed: the checkout stayed one commit deep.
test('fetch: a filtered fetch that fails leaves no setting behind, and the history still comes whole', () => {
  const { dir, forkPoint } = checkoutWithContents({ refuse: true });
  const before = configOf(dir);
  fetchHistory(dir, 'github-hosted');

  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  assert.equal(configOf(dir), before);
  assert.equal(git('rev-parse', '--is-shallow-repository'), 'false');
  assert.equal(git('merge-base', 'HEAD', 'origin/main'), forkPoint);
  assert.deepEqual(missingObjects(dir), []);
});

// The history came and one ref could not be updated after it: the fetch
// fails, the checkout is whole, and contents are missing. Without the filter
// they could never be fetched, so it stays.
test('fetch: a filtered fetch that brings the history and fails on a ref keeps its filter, and the missing contents still come', () => {
  const { dir, forkPoint, upstream } = checkoutWithContents();
  execFileSync('git', ['branch', 'clash/x', 'main'], { cwd: upstream });
  execFileSync('git', ['update-ref', 'refs/remotes/origin/clash', 'HEAD'], { cwd: dir });
  fetchHistory(dir, 'github-hosted');

  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  assert.equal(git('rev-parse', '--is-shallow-repository'), 'false');
  assert.equal(git('config', '--get', 'remote.origin.promisor'), 'true');
  assert.equal(git('config', '--get', 'remote.origin.partialclonefilter'), 'blob:none');
  assert.notDeepEqual(missingObjects(dir), []);
  assert.equal(git('show', 'HEAD~2:app.txt'), 'fork point');
  assert.equal(git('merge-base', 'HEAD', 'origin/main'), forkPoint);
});

// A job that checked out with a filter of its own needs it: without it, the
// contents it left out could never be fetched. Whatever the fetch does, the
// settings stay as they were.
test('fetch: a checkout that was a partial clone keeps its settings, the fetch succeeding or not', () => {
  for (const [runner, refuse] of [['github-hosted', false], ['self-hosted', false], ['github-hosted', true]]) {
    const { dir } = checkoutWithContents({ partial: true, refuse });
    const before = configOf(dir);
    assert.match(before, /promisor = true/);
    fetchHistory(dir, runner);

    assert.equal(configOf(dir), before, `${runner}${refuse ? ', refused' : ''}`);
  }
});

// A git that predates the filter refuses the option. The history still arrives.
test('fetch: a git without the filter takes the whole history', () => {
  const { dir, forkPoint } = checkoutFarBehindMain();
  const real = execFileSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'old-git-'));
  fs.writeFileSync(path.join(bin, 'git'), [
    '#!/bin/bash',
    'for arg in "$@"; do',
    '  case "$arg" in --filter=*) echo "error: unknown option" >&2; exit 129 ;; esac',
    'done',
    `exec "${real}" "$@"`,
    '',
  ].join('\n'), { mode: 0o755 });
  fetchHistory(dir, 'github-hosted', { PATH: `${bin}${path.delimiter}${process.env.PATH}` });

  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  assert.equal(git('rev-parse', '--is-shallow-repository'), 'false');
  assert.equal(git('merge-base', 'HEAD', 'origin/main'), forkPoint);
});

// ─── A fork's claim ──────────────────────────────────────────────────────────

// Made and uploaded after the plan and the CLI install and before the
// application starts, so the artifact is listed long before the claim.
test('action.yml: the proof is made and uploaded after the CLI install, before the application starts', () => {
  const names = STEPS.map((s) => s.name);
  const made = names.indexOf('Make the run\'s proof');
  const uploaded = names.indexOf('Upload the run\'s proof');
  assert.notEqual(made, -1);
  assert.equal(uploaded, made + 1);
  assert.ok(names.indexOf('Resolve the verification plan') < made);
  assert.ok(names.indexOf('Install IronBee CLI') < made);
  assert.ok(uploaded < names.indexOf('Start the application'));
  assert.ok(uploaded < names.indexOf('Run platform verification'));

  assert.match(STEPS[made].header, /\n\s+id: claim-proof\n\s+if: steps\.plan\.outputs\.claim == 'true'\n/);
  // On the action's own Node.js, as every step that runs node is.
  assert.match(STEPS[made].header, /\n\s+ACTION_BIN: \$\{\{ steps\.node\.outputs\.path \}\}/);
  assert.match(
    STEPS[made].script,
    /run: \|\n\s+export PATH="\$\{ACTION_BIN:\+\$ACTION_BIN:\}\$PATH"\n\s+node "\$\{\{ github\.action_path \}\}\/scripts\/claim-proof\.js"/,
  );
});

// A `run:` step of a composite action has no runtime token, so only a `uses:`
// can upload into the run. One line ending in the generator's off-server test.
test('action.yml: the proof\'s upload is a pinned uses: with a one-day, must-have-a-file artifact', () => {
  const upload = step('Upload the run\'s proof');
  assert.match(upload, /\n\s+id: claim-upload\n/);
  assert.match(upload, /\n {6}if: steps\.plan\.outputs\.claim == 'true' && steps\.github-host\.outputs\.flavor != 'ghes'\n/);
  assert.match(upload, /\n {6}uses: actions\/upload-artifact@v4\n/);
  assert.match(upload, /\n {8}name: \$\{\{ steps\.claim-proof\.outputs\.artifact_name \}\}\n/);
  assert.match(upload, /\n {8}path: \$\{\{ steps\.claim-proof\.outputs\.artifact_path \}\}\n/);
  assert.match(upload, /\n {8}retention-days: 1\n/);
  assert.match(upload, /\n {8}if-no-files-found: error\n/);
  // The proof's own file is never what is uploaded.
  assert.doesNotMatch(upload, /proof_path/);
});

test('action.yml: the claim\'s refusal reaches the reader, the report and the gate, and the gate stays last', () => {
  assert.match(header('Read the verification job'), /\n\s+CLAIM: \$\{\{ steps\.plan\.outputs\.claim \}\}\n/);
  assert.match(step('Build the verification report'), /--claim-refusal "\$\{\{ steps\.job\.outputs\.claim_refusal \}\}" \\\n/);
  const gate = STEPS[STEPS.length - 1];
  assert.equal(gate.name, 'Fail the job when the verification did');
  assert.match(gate.header, /\n\s+CLAIM_REFUSAL: \$\{\{ steps\.job\.outputs\.claim_refusal \}\}/);
});

// The fork run's token cannot comment, and the platform publishes the job.
test('action.yml: a claimed run posts no comment', () => {
  assert.match(
    header('Post the report on the pull request'),
    /\(github\.event_name == 'pull_request' \|\| github\.event_name == 'issue_comment'\) &&\n\s+steps\.plan\.outputs\.claim != 'true'\n/,
  );
});

/**
 * The platform step from its arguments to the CLI, run with a stub `ironbee`
 * that prints its arguments and the proof it found in its environment.
 */
function platformCall(env) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claim-'));
  fs.mkdirSync(path.join(dir, '.ironbee'));
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'ironbee-stub-'));
  fs.writeFileSync(path.join(bin, 'ironbee'), [
    '#!/usr/bin/env bash',
    'printf \'argv=%s\\n\' "$*"',
    'printf \'proof=%s\\n\' "${IRONBEE_CLAIM_PROOF:-}"',
    '',
  ].join('\n'), { mode: 0o755 });
  runPiece('Run platform verification', 'ARGS=()', 'EXIT_CODE=$?', { 'github.action_path': ROOT, 'steps.plan.outputs.target_port': '3000' }, dir, {
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    CLI_ARGS: '--port\n3000\n--pr\n7\n--json',
    USER_PROMPT: '',
    INPUT_APP_SECRET_HEADERS: 'X-Bypass: s3cret',
    VERIFICATION_TYPE: 'web',
    ...env,
  });
  return fs.readFileSync(path.join(dir, '.ironbee', 'raw-output.txt'), 'utf8');
}

// The proof stays out of argv, where the process list shows it, and a claim
// sends no header.
// The probe of a deployed URL reads the header lines under the plan's CLAIM,
// so a claim sends no header there either, should the probe ever run.
test('reachability: a claim sends the probe no header', () => {
  assert.match(header('Check the deployment is reachable'), /\n\s+CLAIM: \$\{\{ steps\.plan\.outputs\.claim \}\}\n/);
  assert.match(header('Run platform verification'), /\n\s+CLAIM: \$\{\{ steps\.plan\.outputs\.claim \}\}\n/);
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'curl-stub-'));
  const sent = path.join(bin, 'sent');
  fs.writeFileSync(path.join(bin, 'curl'), [
    '#!/usr/bin/env bash',
    `{ printf 'args=%s\\n' "$*"; cat; } > "${sent}"`,
    'printf "200 "',
  ].join('\n'), { mode: 0o755 });
  const probe = (claim) => {
    runPiece('Check the deployment is reachable', 'HEADER_LINES=""', null,
      { 'steps.plan.outputs.mode': 'platform', 'github.action_path': ROOT }, bin, {
        PATH: `${bin}${path.delimiter}${process.env.PATH}`,
        APP_URL: 'https://preview.example.com',
        INPUT_APP_HEADERS: 'X-E2E: 1',
        INPUT_APP_SECRET_HEADERS: 'X-Bypass: s3cret',
        CLAIM: claim,
      });
    return fs.readFileSync(sent, 'utf8');
  };
  const claimed = probe('true');
  assert.doesNotMatch(claimed, /-H @-/);
  assert.doesNotMatch(claimed, /X-E2E|X-Bypass/);
  const keyed = probe('false');
  assert.match(keyed, /-H @-/);
  assert.match(keyed, /X-E2E: 1\nX-Bypass: s3cret/);
});

test('platform run: a claim hands the CLI its proof in the environment alone', () => {
  const proofPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'proof-')), 'proof');
  const proof = 'ab'.repeat(32);
  fs.writeFileSync(proofPath, proof, { mode: 0o600 });

  const claimed = platformCall({ CLAIM: 'true', CLAIM_PROOF_PATH: proofPath });
  assert.match(claimed, /^argv=verify run web --port 3000 --pr 7 --json$/m);
  assert.match(claimed, new RegExp(`^proof=${proof}$`, 'm'));

  const keyed = platformCall({ CLAIM: 'false', CLAIM_PROOF_PATH: '' });
  assert.match(keyed, /^argv=verify run web --port 3000 --pr 7 --json --secret-header X-Bypass: s3cret$/m);
  assert.match(keyed, /^proof=$/m);
});

// Whether the push's base is a rewrite of the commit, asked of a history without
// file contents: git compares the trees, and fetches nothing to answer.
test('plan: a rewritten base is told from a changed one by the trees alone, fetching no file contents', () => {
  const { dir } = checkoutWithContents();
  fetchHistory(dir, 'github-hosted');
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, encoding: 'utf8' }).trim();
  const sameTree = git('commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'the same tree, rewritten');
  const missing = missingObjects(dir).length;
  assert.ok(missing > 0);

  const answer = (before) => runPiece(
    'Resolve the verification plan', 'has_commit() {', 'export BASE_USABLE BASE_EMPTY', {}, dir,
    { BEFORE_SHA: before, COMMIT_SHA: sameTree }, 'echo "$BASE_USABLE $BASE_EMPTY"',
  ).trim();
  assert.equal(answer(git('rev-parse', 'HEAD')), 'true true');
  assert.equal(answer(git('rev-parse', 'HEAD~2')), 'true false');
  // A first push and a commit that is gone never reach the comparison.
  assert.equal(answer('0'.repeat(40)), 'false false');
  assert.equal(answer('deadbeef'.repeat(5)), 'false false');
  assert.equal(answer(''), 'false false');

  assert.equal(missingObjects(dir).length, missing);
});

// A force-push leaves its old tip on the server, and one that serves any
// commit by id hands it back. Fetched to answer whether it is here, it would
// count as the base, and the run would review the amend's delta alone.
test('plan: a base a force-push left behind is looked up without fetching it, even from a server that serves it', () => {
  const upstream = fs.mkdtempSync(path.join(os.tmpdir(), 'upstream-'));
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();
  git(upstream, 'init', '-q', '-b', 'main');
  git(upstream, 'config', 'uploadpack.allowFilter', 'true');
  git(upstream, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  for (const text of ['a', 'b']) {
    fs.writeFileSync(path.join(upstream, 'app.txt'), `${text}\n`);
    git(upstream, 'add', 'app.txt');
    git(upstream, 'commit', '-q', '-m', text);
  }
  const orphan = git(upstream, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(upstream, 'app.txt'), 'b, amended\n');
  git(upstream, 'commit', '-q', '-a', '--amend', '-m', 'b, amended');
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'checkout-')), 'repo');
  execFileSync('git', ['clone', '-q', '--depth', '1', `file://${upstream}`, dir]);
  fetchHistory(dir, 'github-hosted');
  const head = git(dir, 'rev-parse', 'HEAD');
  const here = (commit) => spawnSync('git', ['rev-list', '-n', '1', '--missing=print', `${commit}^{commit}`], { cwd: dir }).status === 0;

  const answer = runPiece(
    'Resolve the verification plan', 'has_commit() {', 'export PARENT_SHA', {}, dir,
    { BEFORE_SHA: orphan, COMMIT_SHA: head }, 'echo "$BASE_USABLE $BASE_EMPTY $PARENT_SHA"',
  ).trim();
  assert.equal(answer, `false false ${git(dir, 'rev-parse', 'HEAD~1')}`);
  assert.equal(here(orphan), false);

  // The server does serve it: a lookup that may fetch brings it back.
  assert.equal(spawnSync('git', ['cat-file', '-e', `${orphan}^{commit}`], { cwd: dir }).status, 0);
  assert.equal(here(orphan), true);
});

// ─── The Node.js the action runs on ──────────────────────────────────────────
//
// setup-node writes its directory to the job's PATH, and every later step of
// the job, the user's own included, would run on it. The action's Node.js goes
// first on its own steps' PATH alone, and the application's commands keep the
// job's.

const ACTION_EXPORT = 'export PATH="${ACTION_BIN:+$ACTION_BIN:}$PATH"';
const ACTION_PATH = 'ACTION_PATH="${ACTION_BIN:+$ACTION_BIN:}$PATH"';
const ACTION_BIN_ENV = 'ACTION_BIN: ${{ steps.node.outputs.path }}';
const ACTION_TOOLS_ENV = 'ACTION_TOOLS: ${{ steps.node.outputs.tools }}';

/**
 * Where a script calls one of the action's own tools (`node`, `npm`, `npx`,
 * `ironbee`, `claude`) as a command: each call's line, its offset in the
 * script, and the assignments written before it.
 */
function actionCalls(script) {
  const pattern = /(?:^|[;&|(!]|\brun:|\b(?:then|do|else)\b)[ \t]*((?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s"';&|()]*)[ \t]+)*)(node|npm|npx|ironbee|claude)(?=[ \t)]|$)/gm;
  const calls = [];
  let offset = 0;
  for (const line of script.split('\n')) {
    if (!line.trim().startsWith('#')) {
      for (const match of line.matchAll(pattern)) {
        calls.push({ line: line.trim(), at: offset + match.index, assignments: match[1] });
      }
    }
    offset += line.length + 1;
  }
  return calls;
}

test("action.yml: nothing in the action writes a Node.js to the job's PATH", () => {
  const ghes = fs.readFileSync(path.join(ROOT, 'ghes', 'action.yml'), 'utf8');
  for (const [name, text] of [['action.yml', ACTION], ['ghes/action.yml', ghes]]) {
    assert.doesNotMatch(text, /actions\/setup-node/, name);
    assert.doesNotMatch(text, /GITHUB_PATH/, name);
  }
});

test('action.yml: the Node.js is found once, whatever the run, before any step runs it', () => {
  const names = STEPS.map((s) => s.name);
  const at = names.indexOf('Find the Node.js the action runs on');
  assert.equal(at, names.indexOf('Fetch git history for diff') + 1);
  assert.match(STEPS[at].header, /\n\s+id: node\n/);
  assert.doesNotMatch(STEPS[at].header, /\n\s+if:/);
  assert.match(STEPS[at].script, /run: bash "\$\{\{ github\.action_path \}\}\/scripts\/find-node\.sh"$/);
  assert.ok(at < STEPS.findIndex((s) => actionCalls(s.script).length > 0));
});

// A step that calls one without the action's Node.js first runs it on the
// job's, or finds none: this fails before any such step ships.
test("action.yml: every call of node, npm, npx, ironbee or claude runs with the action's Node.js first", () => {
  const callers = STEPS.filter((s) => actionCalls(s.script).length > 0);
  assert.ok(callers.length >= 20, `only ${String(callers.length)} steps found — the detector broke`);
  const unprotected = [];
  for (const s of callers) {
    if (!s.header.split('\n').map((line) => line.trim()).includes(ACTION_BIN_ENV)) {
      unprotected.push(`${s.name}: no ${ACTION_BIN_ENV}`);
    }
    const exported = s.script.indexOf(ACTION_EXPORT);
    const named = s.script.indexOf(ACTION_PATH);
    for (const call of actionCalls(s.script)) {
      const byExport = exported !== -1 && exported < call.at;
      const byName = named !== -1 && named < call.at && call.assignments.includes('PATH="$ACTION_PATH"');
      if (!byExport && !byName) {
        unprotected.push(`${s.name}: ${call.line}`);
      }
    }
  }
  assert.deepEqual(unprotected, []);
});

test("action.yml: the application's commands keep the job's PATH", () => {
  const runs = /bash -c "\$APP_|bash "\$APP_START_COMMAND"/;
  const runners = STEPS.filter((s) => runs.test(s.script));
  assert.deepEqual(runners.map((s) => s.name), [
    'Build the application for the device', 'Start the application', 'Re-verify after the fix', "Collect the application's own logs",
  ]);
  for (const s of runners) {
    assert.doesNotMatch(s.script, /^\s*export PATH=/m, s.name);
    for (const line of s.script.split('\n').filter((candidate) => runs.test(candidate))) {
      assert.doesNotMatch(line, /PATH=/, `${s.name}: ${line.trim()}`);
    }
  }
});

/** `text` as one single-quoted shell word. */
const quote = (text) => `'${String(text).replace(/'/g, "'\\''")}'`;

/**
 * A job on a Node.js of its own (or none, with `withoutNode`), and the
 * action's Node.js beside it: stub `node`, `npm` and `npx` in each, and in the
 * action's own prefix its `ironbee`, each writing `<whose> <name>` to one log.
 * The action's `node` then runs the real one, so its scripts still run. The
 * job's PATH holds only links to the system tools besides, never a Node.js of
 * the machine running these tests.
 */
function nodeWorld({ withoutNode = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node world '));
  const log = path.join(root, 'calls.log');
  fs.writeFileSync(log, '');
  const stub = (dir, whose, name, rest = '') => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, name), `#!/bin/sh\necho "${whose} ${name}" >> ${quote(log)}\n${rest}`, { mode: 0o755 });
  };
  const jobBin = path.join(root, 'job bin');
  fs.mkdirSync(jobBin);
  if (!withoutNode) {
    for (const name of ['node', 'npm', 'npx']) {
      stub(jobBin, 'job', name);
    }
  }
  const actionBin = path.join(root, 'action bin');
  stub(actionBin, 'action', 'node', `exec ${quote(process.execPath)} "$@"\n`);
  for (const name of ['npm', 'npx']) {
    stub(actionBin, 'action', name);
  }
  const toolsBin = path.join(root, 'runner temp', 'ironbee-tools', 'bin');
  stub(toolsBin, 'action', 'ironbee', 'node -e 0\n');
  const tools = path.join(root, 'tools');
  fs.mkdirSync(tools);
  for (const name of ['bash', 'sh', 'mkdir', 'nohup', 'cat', 'sleep', 'grep', 'rm', 'which', 'git', 'cut']) {
    const found = spawnSync('bash', ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim();
    if (found.startsWith('/')) {
      fs.symlinkSync(found, path.join(tools, name));
    }
  }
  const work = path.join(root, 'checkout');
  fs.mkdirSync(path.join(work, '.ironbee', 'artifacts'), { recursive: true });
  return {
    log,
    work,
    toolsBin,
    // What every step sees: the action never changes it.
    jobPath: [jobBin, tools].join(path.delimiter),
    // A step's runner files, never the ones of the process running these tests.
    env: {
      ACTION_BIN: `${toolsBin}${path.delimiter}${actionBin}`,
      GITHUB_OUTPUT: path.join(root, 'step-output'),
      GITHUB_PATH: path.join(root, 'step-path'),
    },
    calls: () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean),
  };
}

/** Waits for what a backgrounded command writes. */
function waitFor(condition) {
  const until = Date.now() + 10000;
  while (!condition()) {
    if (Date.now() > until) {
      assert.fail('timed out waiting for the background command');
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
}

test("start: the application's commands run on the job's own Node.js", () => {
  const w = nodeWorld();
  runPiece('Start the application', 'mkdir -p .ironbee/artifacts', null, {}, w.work, {
    ...w.env,
    PATH: w.jobPath,
    APP_INSTALL_COMMAND: 'npm ci',
    APP_BUILD_COMMAND: 'npx build',
    APP_START_COMMAND: 'node server.js',
  });
  waitFor(() => w.calls().includes('job node'));
  assert.deepEqual(w.calls(), ['job npm', 'job npx', 'job node']);
});

test("start: a job with no Node.js of its own leaves the application's commands none", () => {
  const w = nodeWorld({ withoutNode: true });
  runPiece('Start the application', 'mkdir -p .ironbee/artifacts', null, {}, w.work, {
    ...w.env,
    PATH: w.jobPath,
    APP_BUILD_COMMAND: `for name in node npm npx; do command -v "$name" || echo "no $name"; done >> ${quote(w.log)}`,
    APP_START_COMMAND: 'true',
  });
  assert.deepEqual(w.calls(), ['no node', 'no npm', 'no npx']);
});

// One step runs both: the restart is the application's, and the CLI with the
// scripts around it are the action's.
test("re-verify: the restart runs on the job's own Node.js, the action's own calls on the action's", () => {
  const w = nodeWorld();
  runPiece('Re-verify after the fix', 'if [ -n "$API_URL_OVERRIDE" ]', null, { 'github.action_path': ROOT, 'steps.plan.outputs.target_port': '3000' }, w.work, {
    ...w.env,
    PATH: w.jobPath,
    API_URL_OVERRIDE: '',
    CLI_ARGS: '--port\n3000',
    INPUT_APP_SECRET_HEADERS: '',
    USER_PROMPT: '',
    APP_RESTART_COMMAND: 'node migrate.js && npm run build',
  });
  assert.deepEqual(w.calls(), [
    'job node', 'job npm', // the restart
    'action node', 'action node', // the secret headers and the re-verification prompt
    'action ironbee', 'action node', // the CLI, and the Node.js it finds
  ]);
});

test("logs: the application's logs command runs on the job's own Node.js", () => {
  const w = nodeWorld();
  runPiece("Collect the application's own logs", 'mkdir -p .ironbee/artifacts', null, {}, w.work, {
    ...w.env,
    PATH: w.jobPath,
    APP_LOGS_COMMAND: 'npm run logs',
  });
  assert.deepEqual(w.calls(), ['job npm']);
});

// Each of the action's own steps finds its Node.js first even where the job
// has one, and the tools it installs run on it.
test("action steps: the action's own calls run on its Node.js, ahead of the job's", () => {
  const w = nodeWorld();
  runPiece('Install IronBee CLI', ACTION_EXPORT, 'id: install-cli', { 'inputs.ironbee_cli_version': '1.2.3' }, w.work, { ...w.env, PATH: w.jobPath });
  runPiece('Fail the job when the verification did', ACTION_EXPORT, null, { 'github.action_path': ROOT }, w.work, {
    ...w.env,
    PATH: w.jobPath,
    MODE: 'local',
    LOCAL_VERDICT: 'pass',
  });
  assert.deepEqual(w.calls(), ['action npm', 'action ironbee', 'action node', 'action node']);
});

// The job's own Node.js new enough: the action names only its tools' prefix,
// and runs on the job's.
test("action steps: with the job's own Node.js the action's steps run on it", () => {
  const w = nodeWorld();
  runPiece('Fail the job when the verification did', ACTION_EXPORT, null, { 'github.action_path': ROOT }, w.work, {
    ...w.env,
    ACTION_BIN: w.toolsBin,
    PATH: w.jobPath,
    MODE: 'local',
    LOCAL_VERDICT: 'pass',
  });
  assert.deepEqual(w.calls(), ['job node']);
});

// The action's global installs go to a prefix of its own, whichever Node.js
// runs them: a job Node.js's own global prefix may be the system's, which the
// runner user cannot write.
test("action.yml: every global install goes to the action's own prefix, and nothing changes where another npm writes", () => {
  const installLines = (script) => script.split('\n').filter((line) => /npm install -g/.test(line) && !line.trim().startsWith('#'));
  const installs = STEPS.filter((s) => installLines(s.script).length > 0);
  assert.deepEqual(installs.map((s) => s.name), ['Install IronBee CLI', 'Install IronBee DevTools', 'Install Claude Code CLI', 'Install Claude Code CLI for the fix round']);
  for (const s of installs) {
    for (const line of installLines(s.script)) {
      assert.match(line, /^\s+npm install -g --prefix "\$ACTION_TOOLS" "@[a-z-]+\/[a-z-]+@\$\{VERSION\}"$/, s.name);
    }
    assert.ok(s.header.split('\n').map((line) => line.trim()).includes(ACTION_TOOLS_ENV), s.name);
  }
  assert.doesNotMatch(ACTION, /npm_config_prefix|NPM_CONFIG_PREFIX/i);
});

/** A package `@ironbee-ai/cli` whose `ironbee` logs its arguments to IRONBEE_FAKE_LOG. */
function fakeCliTarball() {
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-cli-'));
  fs.mkdirSync(path.join(stage, 'package'));
  fs.writeFileSync(path.join(stage, 'package', 'package.json'), JSON.stringify({ name: '@ironbee-ai/cli', version: '9.9.9', bin: { ironbee: 'cli.js' } }));
  fs.writeFileSync(path.join(stage, 'package', 'cli.js'), [
    '#!/usr/bin/env node',
    "require('fs').appendFileSync(process.env.IRONBEE_FAKE_LOG, `ironbee ${process.argv.slice(2).join(' ')}\\n`);",
    "console.log('9.9.9');",
    '',
  ].join('\n'));
  const tarball = path.join(stage, 'cli.tgz');
  execFileSync('tar', ['-czf', tarball, '-C', stage, 'package'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
  return tarball;
}

// Real npm on the job's own Node.js, whose global prefix the runner user cannot
// write: the CLI lands in the action's prefix, a later step of the action runs
// it, and the application's commands do not find it.
test("install: with real npm the IronBee CLI lands in the action's own prefix, which the action's steps find and the application's do not", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'real npm '));
  const jobBin = path.join(root, 'job bin');
  fs.mkdirSync(jobBin);
  fs.symlinkSync(process.execPath, path.join(jobBin, 'node'));
  fs.symlinkSync(fs.realpathSync(execFileSync('bash', ['-c', 'command -v npm'], { encoding: 'utf8' }).trim()), path.join(jobBin, 'npm'));
  const tools = path.join(root, 'tools');
  fs.mkdirSync(tools);
  for (const name of ['bash', 'sh', 'mkdir', 'nohup', 'cat', 'rm', 'which', 'git']) {
    const found = spawnSync('bash', ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim();
    if (found.startsWith('/')) {
      fs.symlinkSync(found, path.join(tools, name));
    }
  }
  const jobPrefix = path.join(root, 'job prefix');
  fs.mkdirSync(jobPrefix, { mode: 0o555 });
  const prefix = path.join(root, 'runner temp', 'ironbee-tools');
  const work = path.join(root, 'checkout');
  fs.mkdirSync(path.join(work, '.ironbee', 'artifacts'), { recursive: true });
  const log = path.join(root, 'fake.log');
  fs.writeFileSync(log, '');
  fs.writeFileSync(path.join(root, 'npmrc'), '');
  const output = path.join(root, 'output');
  fs.writeFileSync(output, '');
  const tarball = fakeCliTarball();
  const env = {
    PATH: [jobBin, tools].join(path.delimiter),
    ACTION_BIN: path.join(prefix, 'bin'),
    ACTION_TOOLS: prefix,
    NPM_CONFIG_PREFIX: jobPrefix,
    npm_config_userconfig: path.join(root, 'npmrc'),
    npm_config_cache: path.join(root, 'npm cache'),
    npm_config_offline: 'true',
    npm_config_update_notifier: 'false',
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    IRONBEE_FAKE_LOG: log,
    GITHUB_OUTPUT: output,
    GITHUB_PATH: path.join(root, 'github-path'),
  };

  // Without the prefix the job's own global prefix refuses it, where permissions hold.
  if (process.getuid() !== 0) {
    const refused = spawnSync(path.join(jobBin, 'npm'), ['install', '-g', `@ironbee-ai/cli@file:${tarball}`], { env, encoding: 'utf8' });
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /EACCES/);
  }

  const printed = runPiece('Install IronBee CLI', ACTION_EXPORT, 'id: install-cli', { 'inputs.ironbee_cli_version': `file:${tarball}` }, work, env);
  assert.match(printed, /Installed @ironbee-ai\/cli version: 9\.9\.9/);
  assert.ok(fs.existsSync(path.join(prefix, 'bin', 'ironbee')));
  assert.ok(fs.readFileSync(output, 'utf8').includes(`ironbee-path=${path.join(prefix, 'bin', 'ironbee')}\n`));
  assert.deepEqual(fs.readdirSync(jobPrefix), []);

  runPiece('Setup IronBee for Claude', ACTION_EXPORT, null, { 'steps.plan.outputs.exclude_files': 'false' }, work, env);
  runPiece('Start the application', 'mkdir -p .ironbee/artifacts', null, {}, work, {
    ...env,
    APP_BUILD_COMMAND: `command -v ironbee >> ${quote(log)} || echo "no ironbee" >> ${quote(log)}`,
    APP_START_COMMAND: 'true',
  });
  assert.deepEqual(fs.readFileSync(log, 'utf8').split('\n').filter(Boolean), ['ironbee --version', 'ironbee install --client claude', 'no ironbee']);
});

/** A checkout with a fix to commit, a remote to push it to, and hooks that run `node`. */
function fixToCommit(w) {
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: w.work, encoding: 'utf8' }).trim();
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-'));
  execFileSync('git', ['init', '-q', '--bare', remote]);
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'github-actions[bot]');
  git('config', 'user.email', 'bot@example.com');
  fs.writeFileSync(path.join(w.work, '.gitignore'), '.ironbee/\n');
  fs.writeFileSync(path.join(w.work, 'app.js'), 'broken\n');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  git('remote', 'add', 'origin', remote);
  fs.writeFileSync(path.join(w.work, 'app.js'), 'fixed\n');
  fs.writeFileSync(path.join(w.work, '.ironbee', 'fix-paths'), 'app.js\0');
  for (const hook of ['pre-commit', 'pre-push']) {
    fs.writeFileSync(path.join(w.work, '.git', 'hooks', hook), '#!/bin/sh\nnode -e 0\n', { mode: 0o755 });
  }
  return { remote, head: git('rev-parse', 'HEAD') };
}

// The repository's own hooks are the application's code: the commit and the
// push run them on the job's PATH, and only the action's own call names its.
test("commit: the repository's own hooks run on the job's Node.js, and the action's own call on its", () => {
  const w = nodeWorld();
  const { remote } = fixToCommit(w);
  runPiece('Commit the fixes to the pull request branch', 'ACTION_PATH=', null, { 'github.action_path': ROOT, 'steps.plan.outputs.exclude_files': 'true' }, w.work, {
    ...w.env,
    PATH: w.jobPath,
    HEAD_REF: 'fix-branch',
  });
  // fix-paths.js, the pre-commit hook, the pre-push hook.
  assert.deepEqual(w.calls(), ['action node', 'job node', 'job node']);
  assert.match(execFileSync('git', ['rev-parse', 'refs/heads/fix-branch'], { cwd: remote, encoding: 'utf8' }), /^[0-9a-f]{40}/);

  const fixPr = nodeWorld();
  const { head } = fixToCommit(fixPr);
  runPiece('Create fix PR', 'ACTION_PATH=', '# Move the fix commits onto their own branch', {
    'github.action_path': ROOT,
    'github.sha': head,
    'steps.plan.outputs.exclude_files': 'true',
  }, fixPr.work, { ...fixPr.env, PATH: fixPr.jobPath, GITHUB_RUN_ID: '1' });
  // fix-paths.js, the pre-commit hook.
  assert.deepEqual(fixPr.calls(), ['action node', 'job node']);
});

// ─── What is verified: a web application or an API ───────────────────────────

// The CLI's target word comes from the plan, which checked it, in both places
// the CLI runs. A literal `web` left in either would verify an API in a browser.
test('action.yml: both CLI calls take the target word from the plan', () => {
  assert.doesNotMatch(ACTION, /verify run web\b/);
  for (const name of ['Run platform verification', 'Re-verify after the fix']) {
    assert.match(header(name), /\n\s+VERIFICATION_TYPE: \$\{\{ steps\.plan\.outputs\.verification_type \}\}\n/, name);
    assert.match(step(name), /ironbee verify run "\$VERIFICATION_TYPE" "\$\{ARGS\[@\]\}"/, name);
  }
  assert.match(header('Resolve the verification plan'), /\n\s+INPUT_VERIFICATION_TYPE: \$\{\{ inputs\.verification_type \}\}\n/);
  assert.equal(INPUTS.get('verification_type'), 'web');
});

test('platform run: the CLI gets the target word, and everything else as before', () => {
  assert.match(platformCall({ CLAIM: 'false', VERIFICATION_TYPE: 'api' }),
    /^argv=verify run api --port 3000 --pr 7 --json --secret-header X-Bypass: s3cret$/m);
  assert.match(platformCall({ CLAIM: 'false', VERIFICATION_TYPE: 'web' }),
    /^argv=verify run web --port 3000 --pr 7 --json --secret-header X-Bypass: s3cret$/m);
});

// A fork's claim of an API: the same word, the proof in the environment alone.
test('platform run: a claim of an API passes the word, and the proof as before', () => {
  const proofPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'proof-')), 'proof');
  fs.writeFileSync(proofPath, 'cd'.repeat(32), { mode: 0o600 });
  const claimed = platformCall({ CLAIM: 'true', CLAIM_PROOF_PATH: proofPath, VERIFICATION_TYPE: 'api' });
  assert.match(claimed, /^argv=verify run api --port 3000 --pr 7 --json$/m);
  assert.match(claimed, new RegExp(`^proof=${'cd'.repeat(32)}$`, 'm'));
});

test('re-verification: the CLI gets the same target word', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reverify-'));
  fs.mkdirSync(path.join(dir, '.ironbee'));
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'ironbee-stub-'));
  fs.writeFileSync(path.join(bin, 'ironbee'), '#!/usr/bin/env bash\nprintf \'argv=%s\\n\' "$*"\n', { mode: 0o755 });
  runPiece('Re-verify after the fix', 'ARGS=()', 'EXIT_CODE=$?', { 'github.action_path': ROOT }, dir, {
    ACTION_PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    CLI_ARGS: '--port\n3000\n--json',
    INPUT_APP_SECRET_HEADERS: '',
    USER_PROMPT: '',
    VERIFICATION_TYPE: 'api',
  });
  assert.match(fs.readFileSync(path.join(dir, '.ironbee', 'raw-output.txt'), 'utf8'), /^argv=verify run api --port 3000 --json$/m);
});

// No browser for an API: its configuration keeps the browser DevTools off, so
// nothing launches one, and the install and its cache are skipped.
test('action.yml: the browser and its cache are installed for a web application alone', () => {
  for (const name of ['Restore Playwright browser cache', 'Install Chromium and system dependencies']) {
    assert.match(header(name), /\n\s+if: steps\.plan\.outputs\.mode == 'local' && steps\.plan\.outputs\.verification_type != 'api'\n/, name);
  }
  // The DevTools themselves serve the backend platform too.
  assert.match(header('Install IronBee DevTools'), /\n\s+if: steps\.plan\.outputs\.mode == 'local'\n/);
});

/** The configuration the local engine writes, for `env`. */
function localConfig(env) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'config-'));
  runPiece('Configure IronBee', 'mkdir -p .ironbee/artifacts', null, {}, dir, {
    BROWSER_DEVTOOLS_ENABLE: 'true',
    BACKEND_DEVTOOLS_ENABLE: 'false',
    NODE_DEVTOOLS_ENABLE: 'true',
    PYTHON_DEVTOOLS_ENABLE: 'false',
    TERMINAL_DEVTOOLS_ENABLE: 'false',
    EXTRA_CONFIG: '',
    IRONBEE_COLLECTOR_URL: '',
    ...env,
  });
  return JSON.parse(fs.readFileSync(path.join(dir, '.ironbee', 'config.json'), 'utf8'));
}

test('local run: an API turns the backend DevTools on and the browser off, last of all', () => {
  const web = localConfig({ VERIFICATION_TYPE: 'web' });
  assert.deepEqual([web.browser.enable, web.backend.enable, web.node.enable], [true, false, true]);

  const api = localConfig({ VERIFICATION_TYPE: 'api' });
  assert.deepEqual([api.browser.enable, api.backend.enable, api.node.enable], [false, true, true]);

  // A setting that turns the browser back on, or the backend off, loses: no
  // browser is installed, and the backend is what calls the API.
  const overridden = localConfig({
    VERIFICATION_TYPE: 'api',
    EXTRA_CONFIG: '{"browser":{"enable":true},"backend":{"enable":false,"additionalVerifyPatterns":["api/**"]}}',
  });
  assert.equal(overridden.browser.enable, false);
  assert.equal(overridden.backend.enable, true);
  assert.deepEqual(overridden.backend.additionalVerifyPatterns, ['api/**']);
});

/** The local prompt for `type`, on a pull request, or on the `event` and `env` given. */
function localPrompt(type, env = {}, event = 'pull_request') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-'));
  const output = path.join(dir, 'output');
  fs.writeFileSync(output, '');
  runPiece('Build verification prompt', 'ARTIFACTS_DIR=', null, {
    'github.event_name': event,
    'github.sha': 'a'.repeat(40),
    'inputs.app_install_command': '',
    'inputs.app_build_command': '',
    'inputs.app_start_command': 'npm start',
    'inputs.app_url': '',
    'steps.plan.outputs.verbose': 'false',
  }, dir, {
    GITHUB_OUTPUT: output,
    PR_NUMBER: '7',
    PR_TITLE: 'a change',
    PR_BASE_REF: 'main',
    CAN_FIX: 'false',
    APP_PORT: '3000',
    USER_PROMPT: '',
    USER_CONTEXT: '',
    DIFF_BASE: '',
    VERIFICATION_TYPE: type,
    ...env,
  });
  // The run's own directory, named alike, so two runs' prompts compare.
  return fs.readFileSync(output, 'utf8').split(dir).join('<dir>');
}

const CONTEXT = 'Sign in as demo@example.com with the password in the login hint.\nPayments are switched off here.';

// One local session verifies, fixes and verifies again, so the context in its
// prompt reaches the re-verification too.
test('local run: the context is its own section, beside a configured prompt or a comment\'s focus', () => {
  const configured = localPrompt('web', { USER_PROMPT: 'Focus on the checkout', USER_CONTEXT: CONTEXT });
  assert.match(configured, new RegExp(`\\n## Environment under test\\n${CONTEXT}\\n\\n## Evidence\\n`));
  assert.match(configured, /\n## Additional Instructions\nFocus on the checkout\n\n## Task\n/);

  const focused = localPrompt('web', { USER_PROMPT: 'check the coupon flow', USER_CONTEXT: CONTEXT }, 'issue_comment');
  assert.match(focused, new RegExp(`\\n## Environment under test\\n${CONTEXT}\\n`));
  assert.match(focused, /\n## Additional Instructions\ncheck the coupon flow\n/);

  const alone = localPrompt('web', { USER_CONTEXT: CONTEXT });
  assert.match(alone, new RegExp(`\\n## Environment under test\\n${CONTEXT}\\n`));
  assert.doesNotMatch(alone, /Additional Instructions/);

  // Trimmed, as the platform's text is.
  assert.equal(localPrompt('web', { USER_CONTEXT: `\n  ${CONTEXT} \n\n` }), alone);
});

test('local run: an empty context adds nothing to the prompt', () => {
  const before = localPrompt('web', { USER_PROMPT: 'Focus on the checkout' });
  for (const USER_CONTEXT of ['', ' \n ']) {
    assert.equal(localPrompt('web', { USER_PROMPT: 'Focus on the checkout', USER_CONTEXT }), before);
  }
  assert.doesNotMatch(before, /Environment under test/);
});

/** The prompt file the platform run hands the CLI, and the arguments that name it. */
function platformPrompt(env) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'platform-prompt-'));
  fs.mkdirSync(path.join(dir, '.ironbee'));
  const args = runPiece(
    'Run platform verification',
    '# Through a file, never a shell word',
    '# The application this action started is watched',
    { 'github.action_path': ROOT },
    dir,
    { USER_PROMPT: '', USER_CONTEXT: '', ...env },
    'printf "args=%s\\n" "${ARGS[*]:-}"',
  );
  const file = path.join(dir, '.ironbee', 'prompt.txt');
  return { args, prompt: fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null };
}

test('platform run: the context goes with the prompt, a comment\'s focus, or alone', () => {
  // A comment's focus reaches the step as USER_PROMPT, in place of the
  // configured prompt; the context reaches it beside either.
  for (const USER_PROMPT of ['Focus on the checkout', 'check the coupon flow']) {
    const run = platformPrompt({ USER_PROMPT, USER_CONTEXT: CONTEXT });
    assert.equal(run.prompt, `${USER_PROMPT}\n\nAbout the environment under test:\n${CONTEXT}\n`);
    assert.equal(run.args, 'args=--prompt-file .ironbee/prompt.txt\n');
  }
  const alone = platformPrompt({ USER_CONTEXT: CONTEXT });
  assert.equal(alone.prompt, `About the environment under test:\n${CONTEXT}\n`);
  assert.equal(alone.args, 'args=--prompt-file .ironbee/prompt.txt\n');
});

test('platform run: an empty context sends the prompt as before, and nothing without one', () => {
  for (const USER_CONTEXT of ['', ' \n ']) {
    const prompted = platformPrompt({ USER_PROMPT: '  Focus on the checkout\n', USER_CONTEXT });
    assert.equal(prompted.prompt, '  Focus on the checkout\n\n');
    assert.equal(prompted.args, 'args=--prompt-file .ironbee/prompt.txt\n');

    const none = platformPrompt({ USER_CONTEXT });
    assert.equal(none.prompt, null);
    assert.equal(none.args, 'args=\n');
  }
});

// The platform would refuse the text at create; the step stops before the CLI,
// naming the context, and hands it no file.
test('platform run: a prompt and context over the platform\'s cap stop the step before the CLI', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'platform-prompt-'));
  fs.mkdirSync(path.join(dir, '.ironbee'));
  assert.throws(
    () => runPiece(
      'Run platform verification',
      '# Through a file, never a shell word',
      '# The application this action started is watched',
      { 'github.action_path': ROOT },
      dir,
      { USER_PROMPT: 'p'.repeat(3500), USER_CONTEXT: CONTEXT.repeat(10) },
      'echo reached the CLI',
    ),
    (error) => /::error::the prompt and verification_context together come to \d+ characters/.test(error.stdout)
      && !error.stdout.includes('reached the CLI'),
  );
  assert.equal(fs.existsSync(path.join(dir, '.ironbee', 'prompt.txt')), false);
});

/** The re-verification's prompt file, after a fix round that wrote `summary`. */
function reverifyPrompt(env, summary) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reverify-prompt-'));
  fs.mkdirSync(path.join(dir, '.ironbee'));
  fs.writeFileSync(path.join(dir, '.ironbee', 'fix-summary.txt'), summary);
  const args = runPiece(
    'Re-verify after the fix',
    '# The caller\'s own prompt and context',
    'set +e',
    { 'github.action_path': ROOT },
    dir,
    { ACTION_PATH: process.env.PATH, USER_PROMPT: '', USER_CONTEXT: '', ...env },
    'printf "args=%s\\n" "${ARGS[*]:-}"',
  );
  const file = path.join(dir, '.ironbee', 'reverify-prompt.txt');
  return { args, prompt: fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null };
}

test('platform run: the re-verification carries the context, then the fix round\'s account', () => {
  const run = reverifyPrompt({ USER_PROMPT: 'check the coupon flow', USER_CONTEXT: CONTEXT }, 'Fixed the discount check.\n');
  assert.match(run.prompt, new RegExp(`^check the coupon flow\\n\\nAbout the environment under test:\\n${CONTEXT}\\n\\nFixes have already been applied`));
  assert.match(run.prompt, /\nFixed the discount check\.\n$/);
  // The script names the file it wrote on its output, before the arguments.
  assert.ok(run.args.endsWith('args=--prompt-file .ironbee/reverify-prompt.txt\n'), run.args);

  const alone = reverifyPrompt({ USER_CONTEXT: CONTEXT }, 'Fixed the discount check.\n');
  assert.match(alone.prompt, new RegExp(`^About the environment under test:\\n${CONTEXT}\\n\\nFixes have already been applied`));

  const plain = reverifyPrompt({ USER_PROMPT: 'check the coupon flow' }, 'Fixed the discount check.\n');
  assert.match(plain.prompt, /^check the coupon flow\n\nFixes have already been applied/);
  assert.doesNotMatch(plain.prompt, /environment under test/);
});

test('local run: an API\'s prompt says it is verified by calling it, and asks for no screenshots', () => {
  const api = localPrompt('api');
  assert.match(api, /## What is verified\nThe application is an API\. Verify it by calling it/);
  assert.match(api, /Save each request you made and the response it got there, one file per call\./);
  assert.doesNotMatch(api, /screenshots|recordings/);

  const web = localPrompt('web');
  assert.doesNotMatch(web, /What is verified|is an API/);
  assert.match(web, /cycle-<N>\/screenshots\/\n.*cycle-<N>\/recordings\/\nExamples:/);
});

/** The reachability check of a deployed URL answering `status`, for `type`, under `mode`, with `env`. */
function probeAnswering(status, type, mode = 'platform', env = {}) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'curl-stub-'));
  fs.writeFileSync(path.join(bin, 'curl'), `#!/usr/bin/env bash\ncat >/dev/null\nprintf "${status} "\n`, { mode: 0o755 });
  return spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', (() => {
    const body = step('Check the deployment is reachable');
    const script = body.slice(body.indexOf('HEADER_LINES=""'));
    return script.replace(/\$\{\{ ([^}]+?) \}\}/g, (match, expression) => ({
      'steps.plan.outputs.mode': mode,
      'github.action_path': ROOT,
    })[expression]);
  })()], {
    cwd: bin,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      APP_URL: 'https://api.example.com',
      CLAIM: 'false',
      VERIFICATION_TYPE: type,
      INPUT_APP_HEADERS: '',
      INPUT_APP_SECRET_HEADERS: '',
      ...env,
    },
  });
}

// An API answering 401 without credentials is the API answering, not a login
// page standing in front of it: said, and the run goes on.
test('reachability: an API that refuses a call without credentials is a warning, a web application\'s a refusal', () => {
  for (const status of ['401', '403']) {
    const api = probeAnswering(status, 'api');
    assert.equal(api.status, 0, status);
    assert.match(api.stdout, new RegExp(`^::warning::https://api\\.example\\.com answers ${status}\\. If the API needs credentials`, 'm'));
    assert.doesNotMatch(api.stdout, /::error::|deployment protection/);

    const web = probeAnswering(status, 'web');
    assert.equal(web.status, 1, status);
    assert.match(web.stdout, /^::error::https:\/\/api\.example\.com answers \d+ — it is behind deployment protection\.$/m);
  }
  assert.match(probeAnswering('200', 'api').stdout, /^https:\/\/api\.example\.com answers 200$/m);
});

// The headers reach the platform's run alone, so each engine is told only what
// works in it: the local agent has its prompt and nothing else.
test('reachability: an API\'s credentials advice follows the engine', () => {
  const platform = probeAnswering('401', 'api', 'platform');
  assert.equal(platform.status, 0);
  assert.match(platform.stdout, /^::warning::https:\/\/api\.example\.com answers 401\. If the API needs credentials, give the platform them in app_secret_headers, or say in verification_context how to obtain them\.$/m);

  const local = probeAnswering('403', 'api', 'local');
  assert.equal(local.status, 0);
  assert.match(local.stdout, /^::warning::https:\/\/api\.example\.com answers 403\. If the API needs credentials, say in verification_context how the agent obtains them\.$/m);
  assert.doesNotMatch(local.stdout, /app_secret_headers|app_headers|platform/);
});

// Headers the request carried were refused already, so pointing at them again
// is no advice. Decided by what was sent: only the platform's check sends them.
test('reachability: an API that refuses the headers given is told to check them', () => {
  const carried = 'with the headers given. Check that the credentials in them are valid for this API, or say in verification_context how to obtain them.';
  for (const headers of [
    { INPUT_APP_SECRET_HEADERS: 'Authorization: Bearer expired' },
    { INPUT_APP_SECRET_HEADERS: 'Authorization: Bearer expired', INPUT_APP_HEADERS: 'X-Tenant: acme' },
  ]) {
    const sent = probeAnswering('401', 'api', 'platform', headers);
    assert.equal(sent.status, 0);
    assert.ok(sent.stdout.includes(`::warning::https://api.example.com answers 401 ${carried}\n`), sent.stdout);
    assert.doesNotMatch(sent.stdout, /give the platform them in app_secret_headers/);
  }

  // None configured, or plain ones alone, which carry no credentials: the
  // platform's advice as before.
  const noCredentials = /^::warning::https:\/\/api\.example\.com answers 403\. If the API needs credentials, give the platform them in app_secret_headers, or say in verification_context how to obtain them\.$/m;
  assert.match(probeAnswering('403', 'api', 'platform').stdout, noCredentials);
  const plainOnly = probeAnswering('403', 'api', 'platform', { INPUT_APP_HEADERS: 'X-Tenant: acme' });
  assert.match(plainOnly.stdout, noCredentials);
  assert.doesNotMatch(plainOnly.stdout, /with the headers given/);

  // Configured, but the local engine's check sends none: the local advice.
  const local = probeAnswering('401', 'api', 'local', { INPUT_APP_SECRET_HEADERS: 'Authorization: Bearer x' });
  assert.match(local.stdout, /^::warning::https:\/\/api\.example\.com answers 401\. If the API needs credentials, say in verification_context how the agent obtains them\.$/m);
  assert.doesNotMatch(local.stdout, /with the headers given/);
});

test('action.yml: the fix round\'s prompt knows what was verified', () => {
  assert.match(header('Fix the reported issues'), /\n\s+VERIFICATION_TYPE: \$\{\{ steps\.plan\.outputs\.verification_type \}\}\n/);
  assert.match(header('Configure IronBee'), /\n\s+VERIFICATION_TYPE: \$\{\{ steps\.plan\.outputs\.verification_type \}\}\n/);
  assert.match(header('Build verification prompt'), /\n\s+VERIFICATION_TYPE: \$\{\{ steps\.plan\.outputs\.verification_type \}\}\n/);
  assert.match(header('Check the deployment is reachable'), /\n\s+VERIFICATION_TYPE: \$\{\{ steps\.plan\.outputs\.verification_type \}\}\n/);
});

// ─── A fix is kept only when the verification after it passed ────────────────

/**
 * Evaluates the subset of the expression language the outcome steps' `if:`
 * use: `always()`, `==`, `!=`, `&&`, `||`, parentheses, single-quoted strings
 * and context paths. A path `values` does not name is the empty string.
 */
function evaluate(expression, values) {
  const tokens = expression.match(/always\(\)|'(?:[^']|'')*'|&&|\|\||==|!=|\(|\)|[A-Za-z_][\w.-]*/g);
  let at = 0;
  const peek = () => tokens[at];
  const take = () => tokens[at++];
  const operand = () => {
    const token = take();
    if (token === 'always()') {
      return true;
    }
    if (token === '(') {
      const value = or();
      assert.equal(take(), ')');
      return value;
    }
    if (token.startsWith("'")) {
      return token.slice(1, -1).replace(/''/g, "'");
    }
    return Object.prototype.hasOwnProperty.call(values, token) ? values[token] : '';
  };
  const comparison = () => {
    const left = operand();
    if (peek() === '==' || peek() === '!=') {
      const operator = take();
      const right = operand();
      // The language compares strings without case.
      const equal = String(left).toLowerCase() === String(right).toLowerCase();
      return operator === '==' ? equal : !equal;
    }
    return left;
  };
  const and = () => {
    let value = comparison();
    while (peek() === '&&') {
      take();
      const right = comparison();
      value = Boolean(value) && Boolean(right);
    }
    return value;
  };
  function or() {
    let value = and();
    while (peek() === '||') {
      take();
      const right = and();
      value = Boolean(value) || Boolean(right);
    }
    return value;
  }
  const result = or();
  assert.equal(at, tokens.length, `unparsed: ${tokens.slice(at).join(' ')}`);
  return Boolean(result);
}

/** A step's `if:` (a folded block), as one expression. */
function conditionOf(name) {
  const text = header(name);
  return text.slice(text.indexOf('if: >-') + 'if: >-'.length, text.indexOf('\n      shell:')).replace(/\s+/g, ' ').trim();
}

test('evaluator: reads the expressions it is used on', () => {
  assert.equal(evaluate("always() && a == 'x' && (b != '' || c == 'y')", { a: 'x', c: 'y' }), true);
  assert.equal(evaluate("a == 'x' && b == 'y' || c == 'z'", { c: 'z' }), true);
  assert.equal(evaluate("a == 'x' && (b == 'y' || c == 'z')", { c: 'z' }), false);
});

/** A run whose fix round ran on `engine`, with what came after it. */
function fixedRun(engine, after, extra = {}) {
  const common = {
    'steps.plan.outputs.mode': engine,
    'steps.plan.outputs.can_fix': 'true',
    'github.event.pull_request.head.repo.full_name': 'acme/shop',
    'github.event.pull_request.base.repo.full_name': 'acme/shop',
  };
  return engine === 'platform'
    ? { ...common, 'steps.platform-fix.outputs.fixed': 'true', 'steps.plan.outputs.needs_app': 'true', 'steps.job-reverified.outputs.verdict': after, ...extra }
    : { ...common, 'steps.claude-verify.outputs.fixed': 'true', 'steps.verdict.outputs.status': after, ...extra };
}

test('outcome: a fix lands only when the verification after it passed, on either engine', () => {
  for (const [name, event] of [['Commit the fixes to the pull request branch', 'pull_request'], ['Create fix PR', 'push']]) {
    const condition = conditionOf(name);
    for (const engine of ['platform', 'local']) {
      assert.equal(evaluate(condition, { ...fixedRun(engine, 'pass'), 'github.event_name': event }), true, `${name} ${engine} pass`);
      for (const after of ['not_applicable', 'fail', 'unknown', '']) {
        assert.equal(evaluate(condition, { ...fixedRun(engine, after), 'github.event_name': event }), false, `${name} ${engine} ${after || 'none'}`);
      }
    }
    // A deployed URL cannot be verified again after the fix: its fix lands as
    // it always did, and the gate reads the first verdict.
    assert.equal(evaluate(condition, {
      ...fixedRun('platform', '', { 'steps.plan.outputs.needs_app': 'false' }), 'github.event_name': event,
    }), true, `${name} deployed URL`);
    // No fix, nothing to land.
    assert.equal(evaluate(condition, {
      ...fixedRun('platform', 'pass', { 'steps.platform-fix.outputs.fixed': 'false' }), 'github.event_name': event,
    }), false, `${name} no fix`);
  }
});

/** What `FIX_APPLIED` evaluates to for `values`. */
function fixApplied(values) {
  const gate = STEPS[STEPS.length - 1];
  const expression = gate.header.match(/FIX_APPLIED: \$\{\{ (.*) \}\}/)[1];
  // `x && 'true' || 'false'` is the language's conditional: a truthy test gives 'true'.
  assert.match(expression, / && 'true' \|\| 'false'$/);
  return evaluate(expression.replace(/ && 'true' \|\| 'false'$/, ''), values) ? 'true' : 'false';
}

test('action.yml: the gate knows whether a fix was applied, counted where fixing is on', () => {
  const gate = STEPS[STEPS.length - 1];
  assert.match(gate.header, /\n\s+FIX_APPLIED: \$\{\{ steps\.plan\.outputs\.can_fix == 'true' && \(steps\.platform-fix\.outputs\.fixed == 'true' \|\| steps\.claude-verify\.outputs\.fixed == 'true'\) && 'true' \|\| 'false' \}\}/);
  assert.equal(fixApplied({ 'steps.plan.outputs.can_fix': 'true', 'steps.platform-fix.outputs.fixed': 'true' }), 'true');
  assert.equal(fixApplied({ 'steps.plan.outputs.can_fix': 'true', 'steps.claude-verify.outputs.fixed': 'true' }), 'true');
  assert.equal(fixApplied({ 'steps.plan.outputs.can_fix': 'true' }), 'false');
  // Verify only: files the local agent changed are no fix, and nothing is kept.
  assert.equal(fixApplied({ 'steps.plan.outputs.can_fix': 'false', 'steps.claude-verify.outputs.fixed': 'true' }), 'false');
  assert.equal(fixApplied({}), 'false');
});

// The gate and the outcome steps must count the same fixes: one the steps would
// keep, had its verification passed, is one the gate counts, and no other.
test('action.yml: FIX_APPLIED and the outcome steps\' guard agree on what a fix is', () => {
  for (const [name, event] of [['Commit the fixes to the pull request branch', 'pull_request'], ['Create fix PR', 'push']]) {
    const condition = conditionOf(name);
    for (const canFix of ['true', 'false']) {
      for (const platformFixed of ['true', 'false']) {
        for (const localFixed of ['true', 'false']) {
          const values = {
            'steps.plan.outputs.mode': 'platform',
            'github.event_name': event,
            'github.event.pull_request.head.repo.full_name': 'acme/shop',
            'github.event.pull_request.base.repo.full_name': 'acme/shop',
            'steps.plan.outputs.needs_app': 'true',
            // Passed, so the steps' keep clause turns on the fix alone.
            'steps.job-reverified.outputs.verdict': 'pass',
            'steps.verdict.outputs.status': 'pass',
            'steps.plan.outputs.can_fix': canFix,
            'steps.platform-fix.outputs.fixed': platformFixed,
            'steps.claude-verify.outputs.fixed': localFixed,
          };
          assert.equal(fixApplied(values), String(evaluate(condition, values)), `${name} ${canFix}/${platformFixed}/${localFixed}`);
        }
      }
    }
  }
});

// Verify only, and the local agent's files changed: its final not_applicable is
// green, and nothing lands.
test('outcome: with fixing off a local not_applicable is green and keeps nothing', () => {
  const values = {
    'steps.plan.outputs.mode': 'local',
    'github.event_name': 'pull_request',
    'github.event.pull_request.head.repo.full_name': 'acme/shop',
    'github.event.pull_request.base.repo.full_name': 'acme/shop',
    'steps.plan.outputs.can_fix': 'false',
    'steps.claude-verify.outputs.fixed': 'true',
    'steps.verdict.outputs.status': 'not_applicable',
  };
  assert.equal(fixApplied(values), 'false');
  const { gateDecision } = require('../scripts/gate.js');
  assert.deepEqual(gateDecision({ mode: 'local', localVerdict: 'not_applicable', fixApplied: fixApplied(values) }), { ok: true, message: null });
  for (const name of ['Commit the fixes to the pull request branch', 'Create fix PR']) {
    assert.equal(evaluate(conditionOf(name), { ...values, 'github.event_name': name === 'Create fix PR' ? 'push' : 'pull_request' }), false, name);
  }
});

// A job link can be the service's answer (the job's public page), so it reaches
// a script as a value, never as script.
test('action.yml: no script splices a job link, and the two steps that take one read it from env', () => {
  assert.deepEqual(STEPS.filter((each) => each.script.includes('outputs.job_url')).map((each) => each.name), []);

  assert.match(header('Fix the reported issues'), /\n\s+JOB_URL: \$\{\{ steps\.job\.outputs\.job_url \}\}\n/);
  assert.match(step('Fix the reported issues'), /"\$PROMPT_FILE" "\$JOB_URL"/);

  const report = header('Build the verification report');
  assert.match(report, /\n\s+JOB_URL: \$\{\{ steps\.job-reverified\.outputs\.job_url \|\| steps\.job\.outputs\.job_url \}\}\n/);
  assert.match(report, /\n\s+EARLIER_JOB_URL: \$\{\{ steps\.job-reverified\.outputs\.job_url && steps\.job\.outputs\.job_url \|\| '' \}\}\n/);
  assert.match(step('Build the verification report'), /--job-url "\$JOB_URL" \\\n\s+--earlier-job-url "\$EARLIER_JOB_URL"/);
});

// ─── An application that dies while starting ─────────────────────────────────

const WATCH = require('../scripts/watch-app.js');

/** A loopback port nothing listens on. */
function closedPort() {
  return Number(execFileSync(process.execPath, ['-e',
    "const s = require('net').createServer().listen(0, '127.0.0.1', () => { console.log(s.address().port); s.close(); });",
  ], { encoding: 'utf8' }).trim());
}

/**
 * A stub `ironbee` that waits for the application: SIGTERM ends it with 2, and
 * left alone it prints a job after `seconds` and exits 0. It notes a SIGTERM.
 * With STUB_APP_STATUS set, the application's start command ends with that
 * status once the stub is waiting, as one that dies while the CLI waits does.
 */
function waitingCli(seconds) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'ironbee-waiting-'));
  fs.writeFileSync(path.join(bin, 'ironbee'), [
    '#!/usr/bin/env bash',
    `trap 'kill "$SLEEPER" 2>/dev/null; echo signalled >> ${quote(path.join(bin, 'notes'))}; exit 2' TERM`,
    `if [ -n "\${STUB_APP_STATUS:-}" ]; then echo "$STUB_APP_STATUS" > ${WATCH.EXIT_FILE}; fi`,
    `sleep ${String(seconds)} > /dev/null 2>&1 &`,
    'SLEEPER=$!',
    'wait "$SLEEPER"',
    'printf \'{"id":"j1"}\\n\'',
    '',
  ].join('\n'), { mode: 0o755 });
  return { bin, notes: () => (fs.existsSync(path.join(bin, 'notes')) ? fs.readFileSync(path.join(bin, 'notes'), 'utf8') : '') };
}

test('action.yml: the start command\'s exit status lands where watch-app.js reads it', () => {
  assert.equal(WATCH.EXIT_FILE, '.ironbee/app.exit');
  assert.equal(WATCH.LOG_FILE, '.ironbee/artifacts/app.log');
  for (const [command, status] of [['echo build failed; exit 3', '3'], ['echo handed off', '0']]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'start-exit-'));
    fs.mkdirSync(path.join(dir, '.ironbee'));
    fs.writeFileSync(path.join(dir, '.ironbee', 'app.exit'), '9\n');
    runPiece('Start the application', 'mkdir -p .ironbee/artifacts', null, {}, dir, { APP_START_COMMAND: command });
    const file = path.join(dir, WATCH.EXIT_FILE);
    waitFor(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8').trim() !== '9' && fs.readFileSync(file, 'utf8').trim() !== '');
    assert.equal(fs.readFileSync(file, 'utf8').trim(), status, command);
    assert.match(fs.readFileSync(path.join(dir, WATCH.LOG_FILE), 'utf8'), /build failed|handed off/);
  }
});

test('action.yml: the CLI runs under watch-app.js only for the application this action started', () => {
  // The port reaches the step's script alone: in an environment it would
  // reach the restarted application too, as a name it may well read.
  for (const name of ['Run platform verification', 'Re-verify after the fix']) {
    assert.doesNotMatch(header(name), /\n\s+[A-Z_]*PORT: /, name);
  }
  assert.match(step('Run platform verification'),
    /WATCH_PORT="\$\{\{ steps\.plan\.outputs\.target_port \}\}"\n\s+set \+e\n\s+if \[ -n "\$WATCH_PORT" \]; then\n\s+node "\$\{\{ github\.action_path \}\}\/scripts\/watch-app\.js" --port "\$WATCH_PORT" --output \.ironbee\/raw-output\.txt \\\n\s+-- ironbee verify run "\$VERIFICATION_TYPE" "\$\{ARGS\[@\]\}"\n\s+else\n\s+ironbee verify run "\$VERIFICATION_TYPE" "\$\{ARGS\[@\]\}" > \.ironbee\/raw-output\.txt\n\s+fi\n\s+EXIT_CODE=\$\?/);
  // The restart is watched only where the action started the application itself.
  const reverify = step('Re-verify after the fix');
  assert.match(reverify, /echo \$! > \.ironbee\/app\.pid\n\s+set \+m\n\s+fi\n(\s+#[^\n]*\n)*\s+WATCH_PORT=''\n\s+if \[ -z "\$APP_RESTART_COMMAND" \]; then\n\s+WATCH_PORT="\$\{\{ steps\.plan\.outputs\.target_port \}\}"\n\s+fi\n/);
  assert.equal(reverify.match(/WATCH_PORT=/g).length, 2);
  assert.match(reverify,
    /if \[ -n "\$WATCH_PORT" \]; then\n\s+PATH="\$ACTION_PATH" node "\$\{\{ github\.action_path \}\}\/scripts\/watch-app\.js" --port "\$WATCH_PORT" --output \.ironbee\/raw-output\.txt \\\n\s+-- ironbee verify run "\$VERIFICATION_TYPE" "\$\{ARGS\[@\]\}"\n\s+else\n\s+PATH="\$ACTION_PATH" ironbee verify run "\$VERIFICATION_TYPE" "\$\{ARGS\[@\]\}" > \.ironbee\/raw-output\.txt\n\s+fi\n\s+EXIT_CODE=\$\?/);
});

/**
 * The platform step from its arguments to the exit code. The start command ends
 * with `status` before the CLI starts, or `later` once it waits.
 */
function watchedPlatformRun({ status, later, log, cliSeconds }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watched-'));
  fs.mkdirSync(path.join(dir, '.ironbee', 'artifacts'), { recursive: true });
  if (status !== undefined) {
    fs.writeFileSync(path.join(dir, WATCH.EXIT_FILE), `${String(status)}\n`);
  }
  fs.writeFileSync(path.join(dir, WATCH.LOG_FILE), log);
  const cli = waitingCli(cliSeconds);
  const started = Date.now();
  const printed = runPiece('Run platform verification', 'ARGS=()', 'EXIT_CODE=$?', {
    'github.action_path': ROOT,
    'steps.plan.outputs.target_port': String(closedPort()),
  }, dir, {
    PATH: `${cli.bin}${path.delimiter}${process.env.PATH}`,
    CLI_ARGS: '--port\n3000\n--json',
    USER_PROMPT: '',
    INPUT_APP_SECRET_HEADERS: '',
    CLAIM: 'false',
    VERIFICATION_TYPE: 'web',
    STUB_APP_STATUS: later === undefined ? '' : String(later),
  }, 'echo "code=$?"');
  return {
    printed,
    seconds: (Date.now() - started) / 1000,
    output: fs.readFileSync(path.join(dir, '.ironbee', 'raw-output.txt'), 'utf8'),
    notes: cli.notes(),
  };
}

test('platform run: an application that exits with an error while the CLI waits ends the wait, its log in the job log', () => {
  const run = watchedPlatformRun({ later: 1, log: 'npm run build\nError: Cannot find module \'./routes\'\n', cliSeconds: 30 });
  assert.ok(run.seconds < 20, `took ${String(run.seconds)}s`);
  assert.match(run.printed, /^::error::the application exited with status 1 before port \d+ accepted a connection, so the run stopped waiting for it\. The last lines of its log \(app\.log\):%0Anpm run build%0AError: Cannot find module '\.\/routes'$/m);
  assert.match(run.printed, /^code=2$/m);
  assert.equal(run.notes, 'signalled\n');
  assert.equal(JSON.parse(run.output).error.message.startsWith('the application exited with status 1 before port'), true);
});

test('platform run: an application already dead when the CLI starts ends the run as soon', () => {
  const run = watchedPlatformRun({ status: 127, log: 'bash: npm-run: command not found\n', cliSeconds: 30 });
  assert.ok(run.seconds < 20, `took ${String(run.seconds)}s`);
  assert.match(run.printed, /^::error::the application exited with status 127 before port \d+ accepted a connection, so the run stopped waiting for it\. The last lines of its log \(app\.log\):%0Abash: npm-run: command not found$/m);
  assert.match(run.printed, /^code=2$/m);
  assert.equal(run.notes, 'signalled\n');
  assert.match(run.output, /^\{"error":\{"message":"the application exited with status 127 /);
});

test('platform run: a start command that handed the application off leaves the wait to the CLI', () => {
  const run = watchedPlatformRun({ later: 0, log: 'Container shop-web-1  Started\n', cliSeconds: 2 });
  assert.doesNotMatch(run.printed, /::error::/);
  assert.match(run.printed, /^code=0$/m);
  assert.equal(run.notes, '');
  assert.equal(run.output, '{"id":"j1"}\n');
});

/** The re-verification from its restart to the exit code, the CLI waiting `cliSeconds`. */
function watchedReverify(env, cliSeconds) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewatched-'));
  fs.mkdirSync(path.join(dir, '.ironbee', 'artifacts'), { recursive: true });
  // What the first start left: an application that has since exited with an error.
  fs.writeFileSync(path.join(dir, WATCH.EXIT_FILE), '1\n');
  const cli = waitingCli(cliSeconds);
  const printed = runPiece('Re-verify after the fix', 'if [ -n "$API_URL_OVERRIDE" ]', 'EXIT_CODE=$?', {
    'github.action_path': ROOT,
    'steps.plan.outputs.target_port': String(closedPort()),
  }, dir, {
    ACTION_BIN: cli.bin,
    API_URL_OVERRIDE: '',
    CLI_ARGS: '--port\n3000\n--json',
    INPUT_APP_SECRET_HEADERS: '',
    USER_PROMPT: '',
    APP_BUILD_COMMAND: '',
    VERIFICATION_TYPE: 'web',
    ...env,
  }, 'echo "code=$?"');
  return { dir, printed, output: fs.readFileSync(path.join(dir, '.ironbee', 'raw-output.txt'), 'utf8'), notes: cli.notes() };
}

test('re-verification: the action\'s own restart is watched as the first start was', () => {
  const run = watchedReverify({ APP_RESTART_COMMAND: '', APP_START_COMMAND: 'sleep 1; echo crashed at boot; exit 4' }, 30);
  assert.match(run.printed, /^::error::the application exited with status 4 before port \d+ accepted a connection, so the run stopped waiting for it\. The last lines of its log \(app\.log\):%0Acrashed at boot$/m);
  assert.match(run.printed, /^code=2$/m);
  assert.equal(run.notes, 'signalled\n');
  assert.match(run.output, /^\{"error":\{"message":"the application exited with status 4 /);
});

// A restart command runs to completion and starts nothing this action watches:
// the status left from the first start says nothing about what it restarted.
test('re-verification: an app_restart_command is not watched', () => {
  const run = watchedReverify({ APP_RESTART_COMMAND: 'echo restarted', APP_START_COMMAND: 'exit 1' }, 2);
  assert.doesNotMatch(run.printed, /::error::/);
  assert.match(run.printed, /^code=0$/m);
  assert.equal(run.notes, '');
  assert.equal(run.output, '{"id":"j1"}\n');
});

// The restarted application sees the job's environment as the first start did:
// a port variable of its own left as it was, and one named as the watch's is
// too, which it would not be were the watch's set before the restart.
test('re-verification: the restarted application gets no port of the action\'s', () => {
  const run = watchedReverify({
    APP_RESTART_COMMAND: '',
    APP_PORT: '8081',
    WATCH_PORT: 'the job\'s own',
    APP_START_COMMAND: 'env > app-env.tmp && mv app-env.tmp app-env.txt; sleep 30',
  }, 2);
  try {
    waitFor(() => fs.existsSync(path.join(run.dir, 'app-env.txt')));
    const seen = fs.readFileSync(path.join(run.dir, 'app-env.txt'), 'utf8');
    assert.match(seen, /^APP_PORT=8081$/m);
    assert.match(seen, /^WATCH_PORT=the job's own$/m);
  } finally {
    spawnSync('bash', ['-c', `kill -- -"$(cat ${quote(path.join(run.dir, '.ironbee', 'app.pid'))})"`]);
  }
});

// ─── An iOS application ──────────────────────────────────────────────────────

// The boot is started first of all and waited for right before the CLI, so the
// CLI install and the build run while the simulator boots.
test('action.yml: the simulator boots right after the plan and is waited for right before the verification', () => {
  const names = STEPS.map((s) => s.name);
  const boot = names.indexOf('Boot the iOS simulator');
  const build = names.indexOf('Build the application for the device');
  const wait = names.indexOf('Wait for the iOS simulator');
  const verify = names.indexOf('Run platform verification');
  assert.equal(boot, names.indexOf('Resolve the verification plan') + 1);
  assert.ok(boot < names.indexOf('Install IronBee CLI'));
  assert.ok(names.indexOf('Install IronBee CLI') < build && build < wait);
  assert.equal(wait, verify - 1);

  assert.match(STEPS[boot].header, /\n\s+id: simulator\n\s+if: steps\.plan\.outputs\.verification_type == 'ios'\n/);
  assert.match(STEPS[boot].header, /\n\s+DEVICE_NAME: \$\{\{ inputs\.device_name \}\}$/);
  assert.match(STEPS[boot].script, /\n\s+node "\$\{\{ github\.action_path \}\}\/scripts\/ios-simulator\.js" boot$/);
  assert.match(STEPS[wait].header, /\n\s+if: steps\.plan\.outputs\.verification_type == 'ios'\n/);
  // Whether the action booted it decides whether the wait goes on until the runner has settled.
  assert.match(STEPS[wait].header,
    /\n\s+DEVICE_UDID: \$\{\{ steps\.simulator\.outputs\.udid \}\}\n\s+DEVICE_BOOTED: \$\{\{ steps\.simulator\.outputs\.booted \}\}$/);
  assert.match(STEPS[wait].script, /\n\s+node "\$\{\{ github\.action_path \}\}\/scripts\/ios-simulator\.js" wait "\$DEVICE_UDID"$/);
  assert.match(STEPS[build].header, /\n\s+if: steps\.plan\.outputs\.target_kind == 'device'\n/);
  // The CLI gets the simulator the boot step chose, or the Android device.
  assert.match(header('Run platform verification'),
    /\n\s+DEVICE_ID: \$\{\{ steps\.simulator\.outputs\.udid \|\| steps\.emulator\.outputs\.serial \}\}\n/);
});

// One the action booted is shut down whatever happened, before the gate; one
// that was running before the job is left as it was.
test('action.yml: a simulator the action booted is shut down at the end, before the gate', () => {
  const names = STEPS.map((s) => s.name);
  const shut = names.indexOf('Shut down the iOS simulator');
  assert.ok(shut > names.indexOf('Run platform verification'));
  assert.ok(shut < names.length - 1);
  assert.match(STEPS[shut].header, /\n\s+if: always\(\) && steps\.simulator\.outputs\.booted == 'true'\n/);
  assert.match(STEPS[shut].script, /xcrun simctl shutdown "\$DEVICE_UDID" \|\| echo "::warning::/);
});

/** The device build step, run with `env`: its status and what it printed. */
function deviceBuild(env) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'device-build-'));
  try {
    const out = runPiece('Build the application for the device', 'if [ -n "$APP_INSTALL_COMMAND" ]', null, {}, dir,
      { APP_INSTALL_COMMAND: '', APP_BUILD_COMMAND: '', APP_PATH: '', APP_FILE: '.app', ...env });
    return { dir, status: 0, out };
  } catch (error) {
    return { dir, status: error.status, out: String(error.stdout) };
  }
}

test('device build: installs, then builds, and starts nothing', () => {
  const run = deviceBuild({
    APP_INSTALL_COMMAND: 'echo installed >> steps.txt',
    APP_BUILD_COMMAND: 'echo built >> steps.txt; mkdir -p "build/My App.app"',
    APP_PATH: 'build/My App.app',
  });
  assert.equal(run.status, 0, run.out);
  assert.equal(fs.readFileSync(path.join(run.dir, 'steps.txt'), 'utf8'), 'installed\nbuilt\n');
  const body = step('Build the application for the device');
  assert.doesNotMatch(body, /nohup|app\.pid|APP_START_COMMAND/);
  // The build is the pull request's code: nothing of IronBee's reaches it.
  assert.doesNotMatch(header('Build the application for the device'), /IRONBEE_|ANTHROPIC|CLAUDE_CODE|ACTION_BIN/);
});

test('device build: a failed build fails the step, and a missing app_path is named', () => {
  assert.equal(deviceBuild({ APP_BUILD_COMMAND: 'exit 65' }).status, 65);
  const missing = deviceBuild({ APP_BUILD_COMMAND: 'true', APP_PATH: 'build/Other.app' });
  assert.equal(missing.status, 1);
  assert.match(missing.out, /^::error::app_path 'build\/Other\.app' is not there after the build: name the \.app app_build_command writes, relative to working_directory$/m);
  // app_id alone: nothing built here is installed, so nothing is checked.
  assert.equal(deviceBuild({}).status, 0);
});

/** The platform step from its arguments to the CLI, with no port to watch, as for a device. */
function devicePlatformCall(env) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'device-call-'));
  fs.mkdirSync(path.join(dir, '.ironbee'));
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'ironbee-stub-'));
  fs.writeFileSync(path.join(bin, 'ironbee'), [
    '#!/usr/bin/env bash',
    'printf \'argv=%s\\n\' "$*"',
    'printf \'proof=%s\\n\' "${IRONBEE_CLAIM_PROOF:-}"',
    '',
  ].join('\n'), { mode: 0o755 });
  runPiece('Run platform verification', 'ARGS=()', 'EXIT_CODE=$?', { 'github.action_path': ROOT, 'steps.plan.outputs.target_port': '' }, dir, {
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    USER_PROMPT: '',
    INPUT_APP_SECRET_HEADERS: '',
    VERIFICATION_TYPE: 'ios',
    ...env,
  });
  return fs.readFileSync(path.join(dir, '.ironbee', 'raw-output.txt'), 'utf8');
}

test('platform run: an iOS application\'s CLI call names the simulator by its udid', () => {
  const keyed = devicePlatformCall({ CLAIM: 'false', CLAIM_PROOF_PATH: '', CLI_ARGS: '--app\nbuild/My App.app\n--pr\n7\n--json', DEVICE_ID: 'SIM-UDID-1' });
  assert.match(keyed, /^argv=verify run ios --app build\/My App\.app --pr 7 --json --device SIM-UDID-1$/m);

  // A fork's claim: the same call, the proof in the environment alone.
  const proofPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'proof-')), 'proof');
  fs.writeFileSync(proofPath, 'ef'.repeat(32), { mode: 0o600 });
  const claimed = devicePlatformCall({ CLAIM: 'true', CLAIM_PROOF_PATH: proofPath, CLI_ARGS: '--app\nbuild/My.app\n--pr\n7\n--json', DEVICE_ID: 'SIM-UDID-1' });
  assert.match(claimed, /^argv=verify run ios --app build\/My\.app --pr 7 --json --device SIM-UDID-1$/m);
  assert.match(claimed, new RegExp(`^proof=${'ef'.repeat(32)}$`, 'm'));

  // No simulator, no --device: a web application's call is as before.
  assert.doesNotMatch(platformCall({ CLAIM: 'false', VERIFICATION_TYPE: 'web' }), /--device/);
});

// The report and its note on the pull request name the type, from the plan.
test('action.yml: the report says when the type has no fix round, read from the plan', () => {
  for (const name of ['Build the verification report', 'Post the report on the pull request']) {
    assert.match(header(name),
      /\n\s+FIX_UNSUPPORTED_TYPE: \$\{\{ steps\.plan\.outputs\.fix_unsupported == 'true' && steps\.plan\.outputs\.verification_type \|\| '' \}\}/, name);
  }
  assert.match(step('Build the verification report'), /--claim-refusal "[^\n]+" \\\n\s+--fix-unsupported "\$FIX_UNSUPPORTED_TYPE" \\\n/);
});

test('report: an iOS job\'s report says that nothing is fixed, and so does the note a refused --fix posts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ios-report-'));
  fs.mkdirSync(path.join(dir, '.ironbee', 'artifacts'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.ironbee', 'artifacts', 'job.json'), JSON.stringify({
    id: 'job-ios',
    status: 'succeeded',
    attempt: 'sess-ios',
    input: { type: 'ios', tunnel: {}, app: { id: 'com.example.textream' }, device: { name: 'iPhone 17', os: 'iOS 26.2' } },
    result: { status: 'fail', summary: 'The script stops scrolling', issues: ['scrolling stops at the page break'] },
  }));
  runPiece('Build the verification report', 'BODY_FILE=', null, {
    'steps.plan.outputs.mode': 'platform',
    'github.action_path': ROOT,
    'steps.install-cli.outputs.ironbee-version': '0.60.0',
    'steps.plan.outputs.console_url': 'console.ironbee.dev',
    'steps.job.outputs.failure_code': '',
    'steps.job.outputs.claim_refusal': '',
    "steps.plan.outputs.fix_refused == 'true' && '--fix-off' || ''": '',
    'steps.upload-artifacts.outputs.artifact-url': '',
    'steps.verdict.outputs.session_id': '',
  }, dir, {
    FAILURE_MESSAGE: '',
    JOB_URL: '',
    EARLIER_JOB_URL: '',
    FIX_UNSUPPORTED_TYPE: 'ios',
    GITHUB_OUTPUT: path.join(dir, 'output'),
    GITHUB_STEP_SUMMARY: path.join(dir, 'summary'),
  });
  const report = fs.readFileSync(path.join(dir, '.ironbee', 'report.md'), 'utf8');
  assert.match(report, /❌ \*\*FAIL\*\*/);
  assert.match(report, /^> ℹ️ Fixes are not applied for `ios` verifications: this run verified and reported, and changed nothing\.$/m);
  assert.match(report, /https:\/\/console\.ironbee\.dev\/sessions\/sess-ios/);
  assert.match(report, /- scrolling stops at the page break/);

  // A comment's --fix when the platform publishes: the one line, the type's.
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-stub-'));
  const posted = path.join(bin, 'posted');
  fs.writeFileSync(path.join(bin, 'gh'), [
    '#!/usr/bin/env bash',
    `for arg in "$@"; do case "$arg" in body=@*) cat "\${arg#body=@}" > ${quote(posted)} ;; esac; done`,
    '',
  ].join('\n'), { mode: 0o755 });
  runPiece('Post the report on the pull request', 'if [ "$PLATFORM_PUBLISHES" = "true" ]; then', '# Updated in place',
    { 'github.action_path': ROOT, 'github.repository': 'ironbee-ai/textream' }, dir,
    { PATH: `${bin}${path.delimiter}${process.env.PATH}`, PLATFORM_PUBLISHES: 'true', FIX_REFUSED: 'true', FIX_UNSUPPORTED_TYPE: 'ios', PR_NUMBER: '7' });
  assert.equal(fs.readFileSync(posted, 'utf8').trim(), '> ℹ️ Fixes are not applied for `ios` verifications: this run verified and reported, and changed nothing.');
});

/** A step's one-line `if:`. */
function lineConditionOf(name) {
  return header(name).match(/\n\s+if: (.*)\n/)[1];
}

// The plan's own answer for an iOS run that fails, with fixing on and a
// credential: the fix round and the verification after it are skipped.
test('outcome: an iOS run that fails runs no fix round and no re-verification, whatever the credential', () => {
  const { resolvePlan } = require('../scripts/resolve-plan.js');
  const outputs = (overrides) => {
    const plan = resolvePlan({
      ironbeeApiKey: 'ib-key', anthropicApiKey: 'sk-ant', fix: 'true', verificationMode: 'auto', repositoryPrivate: 'true',
      isFork: 'false', eventName: 'pull_request', prNumber: '7', ...overrides,
    });
    assert.equal(plan.ok, true, plan.errors.join(' '));
    return {
      'steps.plan.outputs.mode': plan.mode,
      'steps.plan.outputs.can_fix': String(plan.canFix),
      'steps.plan.outputs.needs_app': String(plan.needsApp),
      'steps.job.outputs.verdict': 'fail',
    };
  };
  const ios = outputs({ verificationType: 'ios', appPath: 'build/Textream.app', verificationMode: 'platform' });
  for (const name of ['Install Claude Code CLI for the fix round', 'Fix the reported issues', 'Re-verify after the fix']) {
    assert.equal(evaluate(lineConditionOf(name), ios), false, name);
  }
  // A web application on the runner, with the same settings, fixes.
  const web = outputs({ verificationMode: 'platform', appStartCommand: 'npm start', appPort: '3000' });
  assert.equal(evaluate(lineConditionOf('Fix the reported issues'), web), true);
  assert.equal(evaluate(lineConditionOf('Re-verify after the fix'), { ...web, 'steps.platform-fix.outputs.fixed': 'true' }), true);
  assert.equal(evaluate(lineConditionOf('Re-verify after the fix'), { ...ios, 'steps.platform-fix.outputs.fixed': 'true' }), false);
});

// ─── An Android application ──────────────────────────────────────────────────

// Prepared right after the plan, beside the simulator's boot, and waited for
// right before the verification, so the CLI install and the build run while
// the emulator boots.
test('action.yml: the Android device is prepared right after the plan and waited for right before the verification', () => {
  const names = STEPS.map((s) => s.name);
  const prepare = names.indexOf('Prepare the Android device');
  const build = names.indexOf('Build the application for the device');
  const wait = names.indexOf('Wait for the Android device');
  const verify = names.indexOf('Run platform verification');
  assert.equal(prepare, names.indexOf('Boot the iOS simulator') + 1);
  assert.ok(prepare < names.indexOf('Install IronBee CLI'));
  assert.ok(build < wait);
  // Only the iOS wait, which never runs beside it, stands between.
  assert.equal(wait, verify - 2);
  assert.equal(names[wait + 1], 'Wait for the iOS simulator');

  assert.match(STEPS[prepare].header, /\n\s+id: emulator\n\s+if: steps\.plan\.outputs\.verification_type == 'android'\n/);
  assert.match(STEPS[prepare].header, /\n\s+DEVICE_NAME: \$\{\{ inputs\.device_name \}\}\n\s+DEVICE_IMAGE: \$\{\{ inputs\.device_image \}\}$/);
  assert.match(STEPS[prepare].script, /\n\s+node "\$\{\{ github\.action_path \}\}\/scripts\/android-emulator\.js" prepare$/);
  assert.match(STEPS[wait].header, /\n\s+if: steps\.plan\.outputs\.verification_type == 'android'\n/);
  for (const line of [
    'DEVICE_SERIAL: ${{ steps.emulator.outputs.serial }}',
    'DEVICE_BOOTED: ${{ steps.emulator.outputs.booted }}',
    'ADB_DIR: ${{ steps.emulator.outputs.adb_dir }}',
    'EMULATOR_LOG: ${{ steps.emulator.outputs.log }}',
  ]) {
    assert.ok(STEPS[wait].header.split('\n').map((candidate) => candidate.trim()).includes(line), line);
  }
  assert.match(STEPS[wait].script, /\n\s+node "\$\{\{ github\.action_path \}\}\/scripts\/android-emulator\.js" wait$/);
});

// The CLI talks to the adb server the device step started, with the SDK's own adb.
test('action.yml: the verification puts the device step\'s adb first, after the action\'s Node.js', () => {
  assert.match(header('Run platform verification'), /\n\s+ADB_DIR: \$\{\{ steps\.emulator\.outputs\.adb_dir \}\}\n/);
  const script = step('Run platform verification');
  const own = script.indexOf(ACTION_EXPORT);
  const adb = script.indexOf('if [ -n "$ADB_DIR" ]; then\n          export PATH="$ADB_DIR:$PATH"\n        fi');
  assert.ok(own !== -1 && adb > own && adb < script.indexOf('ironbee verify run'));
});

test('platform run: an Android application\'s CLI call names the device by its serial', () => {
  const keyed = devicePlatformCall({
    CLAIM: 'false', CLAIM_PROOF_PATH: '', VERIFICATION_TYPE: 'android',
    CLI_ARGS: '--app\napp/build/outputs/apk/debug/app-debug.apk\n--app-id\nai.ironbee.trialapp\n--pr\n7\n--json', DEVICE_ID: 'emulator-5554',
  });
  assert.match(keyed, /^argv=verify run android --app app\/build\/outputs\/apk\/debug\/app-debug\.apk --app-id ai\.ironbee\.trialapp --pr 7 --json --device emulator-5554$/m);
});

test('device build: an .apk is a file, and a missing one is named as an .apk', () => {
  const built = deviceBuild({ APP_BUILD_COMMAND: 'mkdir -p out && echo apk > out/app-debug.apk', APP_PATH: 'out/app-debug.apk', APP_FILE: '.apk' });
  assert.equal(built.status, 0, built.out);
  const missing = deviceBuild({ APP_BUILD_COMMAND: 'true', APP_PATH: 'out/app-release.apk', APP_FILE: '.apk' });
  assert.equal(missing.status, 1);
  assert.match(missing.out, /^::error::app_path 'out\/app-release\.apk' is not there after the build: name the \.apk app_build_command writes, relative to working_directory$/m);
  assert.match(header('Build the application for the device'),
    /\n\s+APP_FILE: \$\{\{ steps\.plan\.outputs\.verification_type == 'android' && '\.apk' \|\| '\.app' \}\}\n/);
});

// One the action started is shut down whatever happened, before the gate; a
// device that was online before the job is left as it was.
test('action.yml: an emulator the action started is shut down at the end, before the gate', () => {
  const names = STEPS.map((s) => s.name);
  const shut = names.indexOf('Shut down the Android emulator');
  assert.ok(shut > names.indexOf('Run platform verification'));
  assert.ok(shut < names.length - 1);
  assert.match(STEPS[shut].header, /\n\s+if: always\(\) && steps\.emulator\.outputs\.booted == 'true'\n/);

  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'adb-stub-'));
  const calls = path.join(bin, 'calls');
  fs.writeFileSync(path.join(bin, 'adb'), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> ${quote(calls)}\nexit "\${ADB_EXIT:-0}"\n`, { mode: 0o755 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'emulator-stop-'));
  runPiece('Shut down the Android emulator', '"${ADB_DIR', null, {}, dir, { ADB_DIR: bin, DEVICE_SERIAL: 'emulator-5554' });
  assert.equal(fs.readFileSync(calls, 'utf8'), '-s emulator-5554 emu kill\n');
  const refused = runPiece('Shut down the Android emulator', '"${ADB_DIR', null, {}, dir, { ADB_DIR: bin, DEVICE_SERIAL: 'emulator-5554', ADB_EXIT: '1' });
  assert.match(refused, /^::warning::could not shut down the emulator emulator-5554$/m);
});

test('outcome: an Android run that fails runs no fix round and no re-verification, whatever the credential', () => {
  const { resolvePlan } = require('../scripts/resolve-plan.js');
  const plan = resolvePlan({
    ironbeeApiKey: 'ib-key', anthropicApiKey: 'sk-ant', fix: 'true', verificationMode: 'auto', repositoryPrivate: 'true',
    isFork: 'false', eventName: 'pull_request', prNumber: '7', verificationType: 'android', appPath: 'app-debug.apk',
  });
  assert.equal(plan.ok, true, plan.errors.join(' '));
  const outputs = {
    'steps.plan.outputs.mode': plan.mode,
    'steps.plan.outputs.can_fix': String(plan.canFix),
    'steps.plan.outputs.needs_app': String(plan.needsApp),
    'steps.job.outputs.verdict': 'fail',
    'steps.platform-fix.outputs.fixed': 'true',
  };
  for (const name of ['Install Claude Code CLI for the fix round', 'Fix the reported issues', 'Re-verify after the fix']) {
    assert.equal(evaluate(lineConditionOf(name), outputs), false, name);
  }
});
