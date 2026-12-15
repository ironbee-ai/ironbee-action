'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  resolvePlan,
  resolveMode,
  resolveTarget,
  resolveRepoBinding,
  isNonRoutableHost,
  timeoutFloorMinutes,
  parseHeaders,
  emitSecretHeaderArgs,
  emitHeaderLines,
  resolvePushBase,
  parseBoolean,
  resolveConsoleUrl,
  resolveCollectorUrl,
} = require('../scripts/resolve-plan.js');

/** A configuration that resolves cleanly, so each test changes one thing. */
function input(overrides) {
  return {
    ironbeeApiKey: 'ib-key',
    anthropicApiKey: '',
    claudeCodeOauthToken: '',
    verificationMode: 'auto',
    repositoryPrivate: 'false',
    isFork: 'false',
    // Read on a comment run only: the comment is on a pull request, and the
    // parser matched the command.
    commentOnPullRequest: 'true',
    commandMatched: 'true',
    eventName: 'pull_request',
    prNumber: '42',
    sha: 'a'.repeat(40),
    beforeSha: '',
    baseUsable: 'false',
    appUrl: 'https://shop.example.com',
    appStartCommand: '',
    appPort: '3000',
    fix: 'true',
    ...overrides,
  };
}

// ─── Routability ─────────────────────────────────────────────────────────────
//
// The predicate decides whether a URL is verified directly or tunnelled, so a
// wrong answer either sends the platform at an address it cannot resolve or
// tunnels a deployment that did not need it.

test('routability: loopback and unspecified addresses are not routable', () => {
  for (const host of ['127.0.0.1', '127.0.0.53', '0.0.0.0', '::1', '::', '[::1]']) {
    assert.equal(isNonRoutableHost(host), true, host);
  }
});

test('routability: private IPv4 ranges are not routable', () => {
  for (const host of ['10.0.0.5', '172.16.0.1', '172.31.255.255', '192.168.1.10', '169.254.1.1']) {
    assert.equal(isNonRoutableHost(host), true, host);
  }
});

test('routability: addresses just outside the private ranges are routable', () => {
  for (const host of ['172.15.0.1', '172.32.0.1', '192.169.0.1', '11.0.0.1', '169.253.0.1']) {
    assert.equal(isNonRoutableHost(host), false, host);
  }
});

test('routability: IPv6 link-local and unique-local are not routable', () => {
  for (const host of ['fe80::1', 'fd00::1', 'fc00::1', 'FE80::1']) {
    assert.equal(isNonRoutableHost(host), true, host);
  }
});

test('routability: a global IPv6 address is routable', () => {
  assert.equal(isNonRoutableHost('2606:4700::1111'), false);
});

test('routability: localhost and any .localhost name are not routable', () => {
  for (const host of ['localhost', 'LOCALHOST', 'app.localhost']) {
    assert.equal(isNonRoutableHost(host), true, host);
  }
});

// A container name, a service alias, a bare host — all resolve only inside the
// runner's own network, and the platform is on a different one.
test('routability: a hostname with no dot is not routable', () => {
  for (const host of ['web', 'app-under-test']) {
    assert.equal(isNonRoutableHost(host), true, host);
  }
});

test('routability: an ordinary domain is routable', () => {
  for (const host of ['shop.example.com', 'preview-abc.vercel.app']) {
    assert.equal(isNonRoutableHost(host), false, host);
  }
});

test('routability: an empty host is treated as unreachable', () => {
  assert.equal(isNonRoutableHost(''), true);
  assert.equal(isNonRoutableHost(undefined), true);
});

// ─── The mode ladder ─────────────────────────────────────────────────────────

test('mode: an explicit choice wins over every signal', () => {
  for (const mode of ['local', 'platform']) {
    const resolved = resolveMode({
      verificationMode: mode,
      hasAnthropicCredential: false,
      repositoryPrivate: true,
    });
    assert.equal(resolved.mode, mode);
  }
});

test('mode: a public repository goes to the platform', () => {
  const resolved = resolveMode({
    verificationMode: 'auto',
    hasAnthropicCredential: true,
    repositoryPrivate: false,
  });
  assert.equal(resolved.mode, 'platform');
  assert.match(resolved.reason, /public/);
});

// The one case that cannot be checked for free: a private repository needs the
// GitHub App, so auto prefers the engine it knows can run.
test('mode: a private repository with a credential goes local', () => {
  const resolved = resolveMode({
    verificationMode: 'auto',
    hasAnthropicCredential: true,
    repositoryPrivate: true,
  });
  assert.equal(resolved.mode, 'local');
  assert.match(resolved.reason, /verification_mode: platform/);
});

test('mode: a private repository with no credential goes to the platform anyway', () => {
  const resolved = resolveMode({
    verificationMode: 'auto',
    hasAnthropicCredential: false,
    repositoryPrivate: true,
  });
  assert.equal(resolved.mode, 'platform');
  assert.match(resolved.reason, /only engine/);
});

test('mode: an unknown value is an error, not a silent default', () => {
  const resolved = resolveMode({
    verificationMode: 'cloud',
    hasAnthropicCredential: true,
    repositoryPrivate: false,
  });
  assert.equal(resolved.mode, null);
  assert.match(resolved.error, /auto, local, platform/);
});

test('mode: an OAuth token counts as an Anthropic credential', () => {
  const plan = resolvePlan(input({
    repositoryPrivate: 'true',
    claudeCodeOauthToken: 'oat-token',
  }));
  assert.equal(plan.mode, 'local');
});

// ─── Off github.com ──────────────────────────────────────────────────────────
//
// The platform reads a repository on a GHE.com tenant or a GitHub Enterprise
// Server only through the App registered for that host, never by an anonymous
// clone, so a repository there counts as private whatever its visibility.

const ENTERPRISE_SERVERS = ['https://github.acme.com', 'https://acme.ghe.com'];

test('mode: off github.com a public repository counts as private', () => {
  for (const serverUrl of ENTERPRISE_SERVERS) {
    const host = new URL(serverUrl).hostname;

    const withCredential = resolvePlan(input({ serverUrl, repositoryPrivate: 'false', anthropicApiKey: 'sk-ant' }));
    assert.equal(withCredential.mode, 'local', serverUrl);
    assert.ok(withCredential.modeReason.includes(`on ${host}`), withCredential.modeReason);
    assert.match(withCredential.modeReason, /only through the IronBee GitHub App/);
    assert.match(withCredential.modeReason, /verification_mode: platform/);

    const withoutCredential = resolvePlan(input({ serverUrl, repositoryPrivate: 'false' }));
    assert.equal(withoutCredential.mode, 'platform', serverUrl);
    assert.match(withoutCredential.modeReason, /only engine/);
    assert.doesNotMatch(withoutCredential.modeReason, /public/);
  }
});

// A scheduled run's event carries no repository, and a visibility read that
// failed leaves the answer empty: off github.com that is no longer public.
test('mode: off github.com an empty visibility is private', () => {
  for (const serverUrl of ENTERPRISE_SERVERS) {
    const plan = resolvePlan(input({ serverUrl, eventName: 'schedule', repositoryPrivate: '', anthropicApiKey: 'sk-ant' }));
    assert.equal(plan.mode, 'local', serverUrl);
  }
});

test('mode: off github.com an explicit choice still wins', () => {
  for (const verificationMode of ['local', 'platform']) {
    const plan = resolvePlan(input({ serverUrl: 'https://github.acme.com', verificationMode, anthropicApiKey: 'sk-ant' }));
    assert.equal(plan.mode, verificationMode);
  }
});

// github.com's answers are the ones given before any server URL was read.
test('mode: on github.com the visibility decides, as it always did', () => {
  for (const serverUrl of ['https://github.com', '', undefined]) {
    const cases = [
      [{ repositoryPrivate: 'false', anthropicApiKey: 'sk-ant' }, 'platform'],
      [{ repositoryPrivate: '', eventName: 'schedule', anthropicApiKey: 'sk-ant' }, 'platform'],
      [{ repositoryPrivate: 'true', anthropicApiKey: 'sk-ant' }, 'local'],
      [{ repositoryPrivate: 'true' }, 'platform'],
    ];
    for (const [overrides, mode] of cases) {
      const plan = resolvePlan(input({ serverUrl, ...overrides }));
      const before = resolvePlan(input(overrides));
      assert.equal(plan.mode, mode, `${String(serverUrl)} ${JSON.stringify(overrides)}`);
      assert.equal(plan.modeReason, before.modeReason);
    }
  }
  assert.equal(
    resolvePlan(input({ serverUrl: 'https://github.com', repositoryPrivate: 'true', anthropicApiKey: 'sk-ant' })).modeReason,
    'auto: the repository is private and an Anthropic credential is set — '
      + 'set verification_mode: platform if the IronBee GitHub App covers this repository',
  );
  assert.equal(
    resolvePlan(input({ serverUrl: 'https://github.com', repositoryPrivate: 'true' })).modeReason,
    'auto: the repository is private and no Anthropic credential is set, so the platform is the only engine available',
  );
});

// ─── Targets ─────────────────────────────────────────────────────────────────

test('target: a routable app_url is verified directly', () => {
  const { target, errors } = resolveTarget({ appUrl: 'https://shop.example.com/', appPort: '3000' });
  assert.deepEqual(errors, []);
  assert.equal(target.kind, 'url');
  assert.equal(target.url, 'https://shop.example.com/');
});

test('target: a loopback app_url becomes a tunnel on the URL\'s port', () => {
  const { target } = resolveTarget({ appUrl: 'http://localhost:4000', appPort: '3000' });
  assert.equal(target.kind, 'tunnel');
  assert.equal(target.port, 4000);
});

// Writing http://localhost means "the app", not "port 80" — starting the tunnel
// on 80 fails with a connection refused that points at nothing.
test('target: a portless loopback app_url falls back to app_port and says so', () => {
  const { target, warnings } = resolveTarget({ appUrl: 'http://localhost', appPort: '3000' });
  assert.equal(target.kind, 'tunnel');
  assert.equal(target.port, 3000);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /names no port/);
});

test('target: a start command with a port is a tunnel', () => {
  const { target } = resolveTarget({ appStartCommand: 'npm run dev', appPort: '3000' });
  assert.equal(target.kind, 'tunnel');
  assert.equal(target.port, 3000);
});

// `app_port` carries a default, so "the user set it" and "nobody set it" are
// indistinguishable — refusing the pair would reject a URL written next to a
// default nobody typed. What the user did write is the URL.
test('target: when both name a port the URL wins, with a warning', () => {
  const { target, errors, warnings } = resolveTarget({
    appUrl: 'http://127.0.0.1:4000', appPort: '3001',
  });
  assert.deepEqual(errors, []);
  assert.equal(target.port, 4000);
  assert.match(warnings[0], /4000/);
  assert.match(warnings[0], /3001/);
});

test('target: two ports that agree is fine', () => {
  const { target, errors } = resolveTarget({ appUrl: 'http://localhost:3000', appPort: '3000' });
  assert.deepEqual(errors, []);
  assert.equal(target.port, 3000);
});

test('target: a portless loopback URL with no app_port has nothing to tunnel to', () => {
  const { target, errors } = resolveTarget({ appUrl: 'http://localhost', appPort: '' });
  assert.equal(target, null);
  assert.match(errors[0], /nothing to tunnel to/);
});

test('target: a start command with no app_port has nothing to tunnel to', () => {
  const { target, errors } = resolveTarget({ appStartCommand: 'npm run dev', appPort: '' });
  assert.equal(target, null);
  assert.match(errors[0], /nothing to tunnel to/);
});

test('target: neither input is an error that names both ways forward', () => {
  const { target, errors } = resolveTarget({ appUrl: '', appStartCommand: '', appPort: '3000' });
  assert.equal(target, null);
  assert.match(errors[0], /app_url/);
  assert.match(errors[0], /app_start_command/);
});

test('target: a malformed URL is rejected as one', () => {
  const { target, errors } = resolveTarget({ appUrl: 'not a url', appPort: '3000' });
  assert.equal(target, null);
  assert.match(errors[0], /not a URL/);
});

test('target: a non-http scheme is rejected', () => {
  const { target, errors } = resolveTarget({ appUrl: 'ftp://shop.example.com', appPort: '3000' });
  assert.equal(target, null);
  assert.match(errors[0], /http or https/);
});

test('target: a non-numeric app_port is rejected', () => {
  const { errors } = resolveTarget({ appStartCommand: 'npm run dev', appPort: 'three thousand' });
  assert.match(errors[0], /positive integer/);
});

// ─── Repository binding ──────────────────────────────────────────────────────

test('binding: a pull request binds by number', () => {
  assert.deepEqual(
    resolveRepoBinding({ eventName: 'pull_request', prNumber: '42', sha: 'a'.repeat(40) }),
    ['--pr', '42'],
  );
});

// The comment's own event carries no commit, and `github.sha` on it points at
// the default branch rather than at anything under review — so the number is
// the only honest binding, and it is the same one the pull request itself uses.
test('binding: a comment binds to the pull request it was left on', () => {
  assert.deepEqual(
    resolveRepoBinding({ eventName: 'issue_comment', prNumber: '42', sha: 'a'.repeat(40) }),
    ['--pr', '42'],
  );
});

test('binding: a comment with no pull request number falls back rather than guessing', () => {
  assert.deepEqual(
    resolveRepoBinding({ eventName: 'issue_comment', prNumber: '', sha: 'a'.repeat(40), parentSha: 'c'.repeat(40) }),
    ['--commit', 'a'.repeat(40), '--base', 'c'.repeat(40)],
  );
});

test('binding: a push with a usable base measures from it', () => {
  assert.deepEqual(
    resolveRepoBinding({
      eventName: 'push', sha: 'a'.repeat(40), beforeSha: 'b'.repeat(40), baseUsable: true,
    }),
    ['--commit', 'a'.repeat(40), '--base', 'b'.repeat(40)],
  );
});

// The first push of a branch reports an all-zero SHA, and a force-push can name
// one this checkout does not have. Both are forty hex characters and would pass
// every shape check on the way to failing at the platform's own checkout.
test('binding: a push with an unusable base falls back to the commit parent', () => {
  assert.deepEqual(
    resolveRepoBinding({
      eventName: 'push',
      sha: 'a'.repeat(40),
      beforeSha: '0'.repeat(40),
      baseUsable: false,
      parentSha: 'c'.repeat(40),
    }),
    ['--commit', 'a'.repeat(40), '--base', 'c'.repeat(40)],
  );
});

// Only with nothing left to measure from — a repository's first commit.
test('binding: a push with no usable base and no parent declares no changeset', () => {
  assert.deepEqual(
    resolveRepoBinding({
      eventName: 'push', sha: 'a'.repeat(40), beforeSha: '0'.repeat(40), baseUsable: false, parentSha: '',
    }),
    ['--commit', 'a'.repeat(40), '--no-diff'],
  );
});

// A push can carry several commits and only `before` spans all of them, so the
// parent must never win over a usable base — it would silently narrow the
// changeset to the last commit of the push.
test('binding: a usable base outranks the parent', () => {
  assert.deepEqual(
    resolveRepoBinding({
      eventName: 'push',
      sha: 'a'.repeat(40),
      beforeSha: 'b'.repeat(40),
      baseUsable: true,
      parentSha: 'c'.repeat(40),
    }),
    ['--commit', 'a'.repeat(40), '--base', 'b'.repeat(40)],
  );
});

// A dispatch is nearly always a push being re-run — with fixing off, in local
// mode, after a configuration change — and a run with no changeset answers a
// different question than the one it repeats, invisibly.
test('binding: a manual or scheduled run measures from the commit parent', () => {
  for (const eventName of ['workflow_dispatch', 'schedule']) {
    assert.deepEqual(
      resolveRepoBinding({ eventName, sha: 'a'.repeat(40), parentSha: 'c'.repeat(40) }),
      ['--commit', 'a'.repeat(40), '--base', 'c'.repeat(40)],
    );
  }
});

test('binding: a manual run with no parent still binds the commit', () => {
  assert.deepEqual(
    resolveRepoBinding({ eventName: 'workflow_dispatch', sha: 'a'.repeat(40), parentSha: '' }),
    ['--commit', 'a'.repeat(40), '--no-diff'],
  );
});

// A private repository the App does not cover fails at the agent's front door
// with nothing verified; unbinding it verifies the application instead.
test('binding: turning it off declares no repository at all', () => {
  assert.deepEqual(
    resolveRepoBinding({ bind: false, eventName: 'pull_request', prNumber: '42', sha: 'a'.repeat(40) }),
    ['--no-repo'],
  );
});

test('plan: bind_repository=false reaches the CLI', () => {
  const plan = resolvePlan(input({ bindRepository: 'false' }));
  assert.equal(plan.ok, true);
  assert.ok(plan.cliArgs.includes('--no-repo'));
  assert.equal(plan.cliArgs.includes('--pr'), false);
});

test('plan: bind_repository defaults to binding', () => {
  assert.ok(resolvePlan(input()).cliArgs.includes('--pr'));
});

test('binding: nothing to bind produces no flags', () => {
  assert.deepEqual(resolveRepoBinding({ eventName: 'push', sha: '' }), []);
});

// ─── The whole plan ──────────────────────────────────────────────────────────

test('plan: a public repo with a URL resolves to a platform run', () => {
  const plan = resolvePlan(input());
  assert.equal(plan.ok, true);
  assert.equal(plan.mode, 'platform');
  assert.equal(plan.needsApp, false);
  assert.deepEqual(plan.cliArgs.slice(0, 2), ['--url', 'https://shop.example.com/']);
  assert.ok(plan.cliArgs.includes('--json'));
  assert.deepEqual(plan.cliArgs.slice(-3, -1), ['--pr', '42']);
});

test('plan: a missing IronBee key is an error', () => {
  const plan = resolvePlan(input({ ironbeeApiKey: '' }));
  assert.equal(plan.ok, false);
  assert.match(plan.errors.join(' '), /ironbee_api_key is required/);
});

// A fork PR receives no secrets, so neither engine has a credential. Naming the
// fork is what stops it reading as a workflow that forgot to set its key.
test('plan: a fork pull request is refused by its own cause', () => {
  const plan = resolvePlan(input({ isFork: 'true' }));
  assert.equal(plan.ok, false);
  assert.match(plan.errors.join(' '), /fork/);
});

test('plan: local mode without an Anthropic credential is an error', () => {
  const plan = resolvePlan(input({ verificationMode: 'local' }));
  assert.equal(plan.ok, false);
  assert.match(plan.errors.join(' '), /anthropic_api_key or claude_code_oauth_token/);
});

test('plan: local mode with a credential is fine and starts no CLI run', () => {
  const plan = resolvePlan(input({ verificationMode: 'local', anthropicApiKey: 'sk-ant' }));
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.cliArgs, []);
});

test('plan: a tunnel target asks for the application to be started', () => {
  const plan = resolvePlan(input({ appUrl: '', appStartCommand: 'npm run dev', appPort: '3000' }));
  assert.equal(plan.ok, true);
  assert.equal(plan.needsApp, true);
  assert.deepEqual(plan.cliArgs.slice(0, 2), ['--port', '3000']);
});

// In local mode the agent starts the application itself, from the start command
// in its prompt. Starting it here too would put two of them on one port.
test('plan: local mode never asks the action to start the application', () => {
  const plan = resolvePlan(input({
    verificationMode: 'local',
    anthropicApiKey: 'sk-ant',
    appUrl: 'http://localhost:3000',
    appStartCommand: 'npm run dev',
  }));
  assert.equal(plan.ok, true);
  assert.equal(plan.needsApp, false);
});

test('plan: app_wait_seconds reaches the CLI only when set', () => {
  const withWait = resolvePlan(input({
    appUrl: '', appStartCommand: 'npm run dev', appPort: '3000', appWaitSeconds: '180',
  }));
  assert.ok(withWait.cliArgs.includes('--app-wait'));
  assert.equal(withWait.cliArgs[withWait.cliArgs.indexOf('--app-wait') + 1], '180');

  const withoutWait = resolvePlan(input({ appUrl: '', appStartCommand: 'npm run dev', appPort: '3000' }));
  assert.equal(withoutWait.cliArgs.includes('--app-wait'), false);
});

test('plan: headers are refused for a tunnel target', () => {
  const plan = resolvePlan(input({
    appUrl: '', appStartCommand: 'npm run dev', appPort: '3000', headers: 'X-E2E: 1',
  }));
  assert.equal(plan.ok, false);
  assert.match(plan.errors.join(' '), /deployed URL only/);
});

test('plan: the job timeout reaches the CLI in seconds', () => {
  const plan = resolvePlan(input({ jobTimeoutMinutes: '30' }));
  assert.equal(plan.cliArgs[plan.cliArgs.indexOf('--timeout') + 1], '1800');
});

test('plan: an explicit project overrides the derived one', () => {
  const plan = resolvePlan(input({ project: 'shop' }));
  assert.equal(plan.cliArgs[plan.cliArgs.indexOf('--project') + 1], 'shop');
});

test('plan: the environment reaches the CLI by name', () => {
  const plan = resolvePlan(input({ environment: 'staging' }));
  assert.equal(plan.cliArgs[plan.cliArgs.indexOf('--environment') + 1], 'staging');
});

// No environment means the project-wide variables and secrets alone. The CLI
// must not be handed an empty name — the service would create one called "".
test('plan: no environment sends no --environment', () => {
  const plan = resolvePlan(input({ environment: '' }));
  assert.equal(plan.cliArgs.includes('--environment'), false);
});

// These configure the agent that runs on the runner. In platform mode it does
// not run, so a workflow carrying them is describing something that is not
// happening — and silence would let it keep believing so.
test('plan: local-only inputs warn in platform mode', () => {
  const plan = resolvePlan(input({ model: 'claude-sonnet-5', maxTurns: '50' }));
  assert.equal(plan.ok, true);
  assert.match(plan.warnings.join(' '), /claude_code_model/);
  assert.match(plan.warnings.join(' '), /claude_code_max_turns/);
});

test('plan: local-only inputs are silent in local mode', () => {
  const plan = resolvePlan(input({
    verificationMode: 'local', anthropicApiKey: 'sk-ant', model: 'claude-sonnet-5',
  }));
  assert.deepEqual(plan.warnings, []);
});

// An input with a default is always present, so presence cannot mean "the
// author chose it". Testing presence put every defaulted input in the warning
// on every platform run, which trains the reader to skip the line the one time
// it names something they typed.
test('plan: an input left at its declared default warns about nothing', () => {
  const plan = resolvePlan(input({
    maxTurns: '100',
    browserDevtools: 'true',
    backendDevtools: 'false',
    nodeDevtools: 'false',
    pythonDevtools: 'false',
    terminalDevtools: 'false',
  }));
  assert.equal(plan.mode, 'platform');
  assert.equal(plan.warnings.join(' ').includes('do nothing in platform mode'), false);
});

test('plan: a devtools flag moved off its default warns in platform mode', () => {
  const plan = resolvePlan(input({ pythonDevtools: 'true', terminalDevtools: 'true' }));
  assert.match(plan.warnings.join(' '), /ironbee_python_devtools/);
  assert.match(plan.warnings.join(' '), /ironbee_terminal_devtools/);
});

// The mirror image, and worth the same warning: "I set a job timeout and the
// run ignored it" is exactly as confusing as "I set a model and the run
// ignored it".
test('plan: platform-only inputs warn in local mode', () => {
  const plan = resolvePlan(input({
    verificationMode: 'local',
    anthropicApiKey: 'sk-ant',
    jobTimeoutMinutes: '30',
    project: 'shop',
    headers: 'X-Marker: one',
    bindRepository: 'false',
    appRestartCommand: 'docker compose up -d --build',
    appLogsCommand: 'docker compose logs',
  }));
  assert.equal(plan.ok, true);
  const text = plan.warnings.join(' ');
  assert.match(text, /do nothing in local mode/);
  assert.match(text, /ironbee_job_timeout_minutes/);
  assert.match(text, /ironbee_project/);
  assert.match(text, /app_headers/);
  assert.match(text, /ironbee_bind_repository/);
  assert.match(text, /app_restart_command/);
  assert.match(text, /app_logs_command/);
});

test('plan: platform-only inputs are silent in platform mode', () => {
  const plan = resolvePlan(input({ jobTimeoutMinutes: '30', project: 'shop' }));
  assert.equal(plan.warnings.join(' ').includes('do nothing in local mode'), false);
});

// ─── Booleans ────────────────────────────────────────────────────────────────
//
// An action input has no type — GitHub validates nothing and hands the step a
// string — so an unrecognised one is named here or it is named nowhere.

test('boolean: the accepted spellings all resolve', () => {
  const errors = [];
  for (const yes of ['true', 'TRUE', ' 1 ', 'yes', 'on']) {
    assert.equal(parseBoolean('flag', yes, false, errors), true, yes);
  }
  for (const no of ['false', 'FALSE', '0', 'no', 'off']) {
    assert.equal(parseBoolean('flag', no, true, errors), false, no);
  }
  assert.deepEqual(errors, []);
});

// Empty is the declared default arriving through an expression that resolved to
// nothing, not a value someone chose.
test('boolean: empty takes the declared default without complaining', () => {
  const errors = [];
  assert.equal(parseBoolean('flag', '', true, errors), true);
  assert.equal(parseBoolean('flag', undefined, false, errors), false);
  assert.deepEqual(errors, []);
});

test('boolean: an unrecognised value is named, not read as false', () => {
  const errors = [];
  parseBoolean('fix', 'flase', true, errors);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /fix must be true or false/);
  assert.match(errors[0], /flase/);
  assert.match(errors[0], /yes/);
});

// The failure this exists to stop: fixing silently off on every run, with no
// symptom but a feature that never happens.
test('plan: a mistyped fix fails the run instead of disabling fixing', () => {
  const plan = resolvePlan(input({ anthropicApiKey: 'sk-ant', fix: 'flase' }));
  assert.equal(plan.ok, false);
  assert.match(plan.errors.join(' '), /verification_apply_fix must be true or false/);
});

test('plan: a mistyped boolean is named for every input that takes one', () => {
  const plan = resolvePlan(input({
    bindRepository: 'nope',
    nodeDevtools: 'enable',
    verbose: 'loud',
    excludeFiles: 'sure',
  }));
  assert.equal(plan.ok, false);
  const text = plan.errors.join(' ');
  for (const name of ['ironbee_bind_repository', 'ironbee_node_devtools', 'verbose', 'ironbee_exclude_files']) {
    assert.match(text, new RegExp(name));
  }
});

test('plan: a synonym reaches the decision it configures', () => {
  const off = resolvePlan(input({ verificationMode: 'platform', bindRepository: 'off' }));
  assert.equal(off.cliArgs.includes('--no-repo'), true);
  const on = resolvePlan(input({ verificationMode: 'platform', bindRepository: 'on' }));
  assert.equal(on.cliArgs.includes('--no-repo'), false);
});

// Normalised once here and read back as step outputs, so a step's own `if:`
// cannot apply a narrower vocabulary than the one this file accepts.
test('plan: verbose and exclude_files come back normalised', () => {
  const on = resolvePlan(input({ verbose: 'yes', excludeFiles: 'ON' }));
  assert.equal(on.verbose, true);
  assert.equal(on.excludeFiles, true);

  const off = resolvePlan(input({ verbose: 'NO', excludeFiles: 'off' }));
  assert.equal(off.verbose, false);
  assert.equal(off.excludeFiles, false);

  // Unset lands on each one's own declared default, which they do not share.
  const unset = resolvePlan(input({}));
  assert.equal(unset.verbose, false);
  assert.equal(unset.excludeFiles, true);
});

// Gate-only is a legitimate configuration: the verification still runs and
// still decides the merge. Saying so is what stops it reading as broken.
test('plan: fix without a credential degrades to gate-only with a warning', () => {
  const plan = resolvePlan(input({ fix: 'true' }));
  assert.equal(plan.ok, true);
  assert.equal(plan.canFix, false);
  assert.match(plan.warnings.join(' '), /fix nothing/);
});

test('plan: fix with a credential is allowed in platform mode', () => {
  const plan = resolvePlan(input({ anthropicApiKey: 'sk-ant', repositoryPrivate: 'false' }));
  assert.equal(plan.mode, 'platform');
  assert.equal(plan.canFix, true);
});

test('plan: fix disabled turns the fix round off', () => {
  const plan = resolvePlan(input({ anthropicApiKey: 'sk-ant', fix: 'false' }));
  assert.equal(plan.canFix, false);
});

// ─── The comment command's fix ───────────────────────────────────────────────
//
// Two rules, and they compose in one direction only: the command has to ask,
// and the setting has to allow. A comment can decline a fix the repository
// permits; it cannot permit one the repository declined.

function comment(overrides) {
  return input({ eventName: 'issue_comment', anthropicApiKey: 'sk-ant', ...overrides });
}

test('plan: a comment without --fix verifies only, whatever the setting says', () => {
  assert.equal(resolvePlan(comment({ fix: 'true', commandFix: '' })).canFix, false);
});

test('plan: a comment with --fix fixes when the setting allows it', () => {
  assert.equal(resolvePlan(comment({ fix: 'true', commandFix: 'true' })).canFix, true);
});

// The ceiling. A repository that switched fixing off decided something about
// commits landing on its branches, and a comment is not where that is reversed.
test('plan: --fix cannot turn fixing on where the repository switched it off', () => {
  const plan = resolvePlan(comment({ fix: 'false', commandFix: 'true' }));

  assert.equal(plan.canFix, false);
  assert.equal(plan.ok, true);
  assert.match(plan.warnings.join(' '), /switched off for this repository/);
});

// Silence would leave the author waiting for commits that are never coming.
test('plan: a repository-permitted fix says nothing about a ceiling', () => {
  const plan = resolvePlan(comment({ fix: 'true', commandFix: 'true' }));
  assert.doesNotMatch(plan.warnings.join(' '), /switched off/);
});

// The report carries the refusal, whichever of the two switches made it: the
// setting, or no credential to fix with.
test('plan: a comment\'s --fix that the workflow does not apply is marked for the report', () => {
  const off = resolvePlan(comment({ fix: 'false', commandFix: 'true' }));
  assert.equal(off.canFix, false);
  assert.equal(off.fixRefused, true);

  const noCredential = resolvePlan(comment({
    verificationMode: 'platform', fix: 'true', commandFix: 'true', anthropicApiKey: '',
  }));
  assert.equal(noCredential.ok, true);
  assert.equal(noCredential.canFix, false);
  assert.equal(noCredential.fixRefused, true);
});

test('plan: no refusal to report when the fix applies, or nobody asked for one', () => {
  assert.equal(resolvePlan(comment({ fix: 'true', commandFix: 'true' })).fixRefused, false);
  assert.equal(resolvePlan(comment({ fix: 'false', commandFix: '' })).fixRefused, false);
  assert.equal(resolvePlan(input({ fix: 'false' })).fixRefused, false);
});

// `issue_comment` fires on plain issues too. There is no pull request to
// verify, so nothing runs and no fork answer is asked for.
test('plan: a comment on a plain issue runs nothing, whatever it says', () => {
  for (const commentOnPullRequest of ['false', '']) {
    const plan = resolvePlan(comment({ commentOnPullRequest, isFork: '', commandFix: 'true' }));

    assert.equal(plan.skipped, true, commentOnPullRequest);
    assert.equal(plan.mode, null, commentOnPullRequest);
    assert.match(plan.skipReason, /on an issue, not a pull request/, commentOnPullRequest);
    assert.deepEqual(plan.errors, [], commentOnPullRequest);
  }
});

// A comment run holds the base repository's secrets, so this is the one refusal
// whose reason differs from the `pull_request` one — and saying the wrong one
// would tell an operator the opposite of what is true.
test('plan: a comment on a fork pull request is refused for holding secrets', () => {
  const plan = resolvePlan(comment({ isFork: 'true' }));

  assert.equal(plan.ok, false);
  assert.match(plan.errors.join(' '), /holds this repository's secrets/);
});

// The workflow's filter is a prefix match, so `/ironbee-verify.` reaches the
// action as a comment the parser reads as no command at all. Nothing was asked
// for: no mode, so nothing is started, and no fork answer is needed to say so.
test('plan: a comment that is not the command is skipped, whatever the fork answer', () => {
  for (const isFork of ['', 'false', 'true']) {
    const plan = resolvePlan(comment({ commandMatched: 'false', isFork, commandFix: 'true' }));

    assert.equal(plan.skipped, true, isFork);
    assert.equal(plan.mode, null, isFork);
    assert.equal(plan.canFix, false, isFork);
    assert.deepEqual(plan.errors, [], isFork);
  }
});

test('plan: a comment with no parser answer is skipped too', () => {
  assert.equal(resolvePlan(comment({ commandMatched: '' })).skipped, true);
});

// A comment run holds the secrets, so a missing fork answer is a refusal, not
// a "not a fork": the lookup that gives it is what keeps a fork's code off here.
test('plan: a comment run with no fork answer is refused', () => {
  const plan = resolvePlan(comment({ isFork: '' }));

  assert.equal(plan.ok, false);
  assert.match(plan.errors.join(' '), /could not tell whether this pull request comes from a fork/);
});

// Only the comment event needs the answer spelt out: a push has no fork, and a
// pull request's own payload carries it.
test('plan: an empty fork answer on a push is not a refusal', () => {
  assert.equal(resolvePlan(input({ eventName: 'push', isFork: '' })).ok, true);
});

// ─── A pull request from a fork, verified by claim ───────────────────────────
//
// The run holds no secret, so it proves itself to the platform, which creates
// the job on the repository's own account. Only a `pull_request` run with no
// key, on github.com, with the application started on this runner, and a mode
// that lets the platform run.

/** A fork's `pull_request` run that claims: no key, a tunnel, github.com. */
function forkRun(overrides) {
  return input({
    isFork: 'true',
    ironbeeApiKey: '',
    serverUrl: 'https://github.com',
    appUrl: '',
    appStartCommand: 'npm start',
    appPort: '3000',
    ...overrides,
  });
}

test('claim: a fork\'s pull_request run with no key, on github.com, with a tunnel target claims', () => {
  for (const verificationMode of ['auto', 'platform', '', ' PLATFORM ']) {
    const plan = resolvePlan(forkRun({ verificationMode }));
    assert.equal(plan.ok, true, `${verificationMode}: ${plan.errors.join(' ')}`);
    assert.equal(plan.claim, true, verificationMode);
    assert.equal(plan.mode, 'platform', verificationMode);
    assert.equal(plan.needsApp, true, verificationMode);
    assert.match(plan.modeReason, /fork/);
  }
  // A localhost URL is a tunnel too, and a missing server URL is github.com.
  assert.equal(resolvePlan(forkRun({ appUrl: 'http://localhost:4000' })).claim, true);
  assert.equal(resolvePlan(forkRun({ serverUrl: '' })).claim, true);
});

// Neither the missing key nor the fork is an error on a claim, and the
// repository's visibility and an Anthropic credential do not move it local.
test('claim: skips the missing-key error and the fork error, whatever the visibility', () => {
  for (const repositoryPrivate of ['true', 'false', '']) {
    const plan = resolvePlan(forkRun({ repositoryPrivate, anthropicApiKey: 'sk-ant' }));
    assert.deepEqual(plan.errors, [], repositoryPrivate);
    assert.equal(plan.mode, 'platform', repositoryPrivate);
  }
});

test('claim: the CLI gets the port, the wait, the timeout, the pull request and --json, nothing else', () => {
  const plan = resolvePlan(forkRun({
    appWaitSeconds: '90',
    jobTimeoutMinutes: '20',
    project: 'shop',
    environment: 'staging',
    bindRepository: 'false',
    sha: 'b'.repeat(40),
  }));
  assert.deepEqual(plan.cliArgs, ['--port', '3000', '--app-wait', '90', '--timeout', '1200', '--pr', '42', '--json']);

  assert.deepEqual(resolvePlan(forkRun()).cliArgs, ['--port', '3000', '--pr', '42', '--json']);
});

test('claim: no fix round, whatever the setting and the credential', () => {
  const plan = resolvePlan(forkRun({ fix: 'true', anthropicApiKey: 'sk-ant' }));
  assert.equal(plan.canFix, false);
  assert.equal(plan.fixRefused, false);
  // Not the gate-only warning: the cause is the fork, not a missing credential.
  assert.doesNotMatch(plan.warnings.join(' '), /no Anthropic credential/);
});

// The platform fixes the job: a workflow that set any of these is told they do
// nothing here, by name, and headers are not refused as they are on a tunnel.
test('claim: one warning names each ignored input the workflow set', () => {
  const plan = resolvePlan(forkRun({
    project: 'shop',
    environment: 'staging',
    bindRepository: 'off',
    headers: 'X-E2E: 1',
    secretHeaders: 'X-Bypass: s3cret',
    fix: 'true',
    anthropicApiKey: 'sk-ant',
  }));
  assert.equal(plan.ok, true, plan.errors.join(' '));
  const claimWarnings = plan.warnings.filter((warning) => /do nothing here/.test(warning));
  assert.equal(claimWarnings.length, 1);
  assert.match(claimWarnings[0], /: ironbee_project, ironbee_environment, ironbee_bind_repository, app_headers, app_secret_headers, verification_apply_fix$/);
  assert.equal(plan.cliArgs.some((arg) => /X-E2E|X-Bypass/.test(arg)), false);
});

// Left at their defaults they describe nothing that is being ignored. Fixing
// is on by default and fixes nothing without a credential, so it is named only
// where it would have fixed.
test('claim: inputs at their defaults are not named', () => {
  const plan = resolvePlan(forkRun({ bindRepository: 'true', fix: 'true' }));
  assert.equal(plan.warnings.some((warning) => /do nothing here/.test(warning)), false);
  assert.equal(resolvePlan(forkRun({ bindRepository: 'yes', fix: 'false', anthropicApiKey: 'sk-ant' }))
    .warnings.some((warning) => /do nothing here/.test(warning)), false);
});

test('claim: the plan says claim on a claim alone', () => {
  assert.equal(resolvePlan(input()).claim, false);
  assert.equal(resolvePlan(input({ appUrl: '', appStartCommand: 'npm start' })).claim, false);
  assert.equal(resolvePlan(input({ eventName: 'push', ironbeeApiKey: '' })).claim, false);
});

// Each condition alone keeps today's refusal, and the refusal names what would
// make the run claim.
test('claim: each missing condition keeps the fork refusal, naming what would make it work', () => {
  const cases = [
    [{ eventName: 'pull_request_target' }, /the pull_request event \(this run is pull_request_target\)/],
    [{ eventName: 'push' }, /the pull_request event \(this run is push\)/],
    [{ ironbeeApiKey: 'ib-key' }, /no ironbee_api_key in the run/],
    [{ serverUrl: 'https://github.acme.com' }, /a run on github\.com \(this one is on github\.acme\.com\)/],
    [{ serverUrl: 'https://acme.ghe.com' }, /a run on github\.com \(this one is on acme\.ghe\.com\)/],
    [{ appUrl: 'https://preview.example.com' }, /the application on this runner, reached through the tunnel/],
    [{ appStartCommand: '', appUrl: '' }, /the application on this runner, reached through the tunnel/],
    // Nothing would serve the tunnel: the claim would be made, then the run
    // would fail at the start.
    [{ appStartCommand: '', appUrl: 'http://localhost:4000' }, /app_start_command, so the action starts the application/],
    [{ appStartCommand: '' }, /app_start_command, so the action starts the application/],
    [{ verificationMode: 'local', anthropicApiKey: 'sk-ant' }, /verification_mode auto or platform \(it is local\)/],
  ];
  for (const [overrides, need] of cases) {
    const plan = resolvePlan(forkRun(overrides));
    const text = plan.errors.join(' ');
    assert.equal(plan.claim, false, JSON.stringify(overrides));
    assert.equal(plan.ok, false, JSON.stringify(overrides));
    assert.match(text, /this is a pull request from a fork, which is verified only by a claim/, JSON.stringify(overrides));
    assert.match(text, need, JSON.stringify(overrides));
  }
});

test('claim: the refusal names every condition the run misses at once', () => {
  const plan = resolvePlan(forkRun({ ironbeeApiKey: 'ib-key', serverUrl: 'https://github.acme.com' }));
  assert.match(plan.errors.join(' '), /needs no ironbee_api_key in the run, a run on github\.com \(this one is on github\.acme\.com\)$/);
});

// A comment run holds the repository's secrets: never a claim, and the refusal
// says what does verify a fork's pull request.
test('claim: a comment run on a fork pull request is still refused, never claimed', () => {
  const plan = resolvePlan(comment({ isFork: 'true', ironbeeApiKey: '', appUrl: '', appStartCommand: 'npm start' }));
  assert.equal(plan.ok, false);
  assert.equal(plan.claim, false);
  assert.match(plan.errors.join(' '), /holds this repository's secrets/);
  assert.match(plan.errors.join(' '), /re-run that run instead/);
});

// The claim is for a fork's run alone: a run of the repository's own branch
// with no key is a workflow that forgot its key.
test('claim: a same-repository pull_request run with no key keeps the key error and never claims', () => {
  const plan = resolvePlan(forkRun({ isFork: 'false' }));
  assert.equal(plan.claim, false);
  assert.equal(plan.ok, false);
  assert.match(plan.errors.join(' '), /ironbee_api_key is required/);
  assert.doesNotMatch(plan.errors.join(' '), /fork/);
});

// The pull request's own run is pointed to only where it could claim: on
// github.com, with the application started on the runner.
test('claim: a fork comment run points to the pull request\'s own run only when that run could claim', () => {
  const hint = /re-run that run instead/;
  const onRunner = { isFork: 'true', appUrl: '', appStartCommand: 'npm start', appPort: '3000' };

  assert.match(resolvePlan(comment({ ...onRunner, serverUrl: 'https://github.com' })).errors.join(' '), hint);

  for (const overrides of [
    { serverUrl: 'https://github.acme.com' },
    { serverUrl: 'https://acme.ghe.com' },
    { appStartCommand: '', appUrl: 'https://preview.example.com' },
    { appStartCommand: '', appUrl: 'http://localhost:3000' },
    { verificationMode: 'local' },
  ]) {
    const text = resolvePlan(comment({ ...onRunner, ...overrides })).errors.join(' ');
    assert.match(text, /holds this repository's secrets/, JSON.stringify(overrides));
    assert.doesNotMatch(text, hint, JSON.stringify(overrides));
  }
});

test('claim: the plan output carries it as true or false', () => {
  const { spawnSync } = require('node:child_process');
  const fsx = require('node:fs');
  const pathx = require('node:path');
  const dir = fsx.mkdtempSync(pathx.join(require('node:os').tmpdir(), 'plan-'));
  const output = pathx.join(dir, 'output');
  const run = (env) => {
    fsx.writeFileSync(output, '');
    const result = spawnSync('node', [pathx.join(__dirname, '..', 'scripts', 'resolve-plan.js')], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, EVENT_NAME: 'pull_request', PR_NUMBER: '7', INPUT_APP_START_COMMAND: 'npm start', INPUT_APP_PORT: '3000', SERVER_URL: 'https://github.com', ...env },
    });
    assert.equal(result.status, 0, result.stdout);
    return fsx.readFileSync(output, 'utf8');
  };
  assert.match(run({ IS_FORK: 'true' }), /^claim=true$/m);
  assert.match(run({ IS_FORK: 'false', INPUT_IRONBEE_API_KEY: 'ib-key' }), /^claim=false$/m);
});

// ─── The budget floor ────────────────────────────────────────────────────────

test('floor: the default job timeout produces a floor above the queue wait', () => {
  assert.equal(timeoutFloorMinutes({ jobTimeoutMinutes: '' }), 15 + 60 + 10);
});

// A fix round runs a second verification against the repaired application, and
// counting only the first understated the floor by a whole job timeout — on the
// one path that needs the most.
test('floor: a run that can fix budgets for both verifications', () => {
  assert.equal(timeoutFloorMinutes({ jobTimeoutMinutes: '45', verifications: 1 }), 15 + 45 + 10);
  assert.equal(timeoutFloorMinutes({ jobTimeoutMinutes: '45', verifications: 2 }), 15 + 90 + 10);
});

test('plan: the floor covers the re-verification when one can happen', () => {
  const canFix = resolvePlan(input({
    verificationMode: 'platform',
    anthropicApiKey: 'sk-ant',
    appUrl: '',
    appStartCommand: 'npm start',
    appPort: '4000',
    jobTimeoutMinutes: '45',
  }));
  assert.equal(canFix.needsApp, true);
  assert.equal(canFix.timeoutFloorMinutes, 15 + 90 + 10);

  // A deployed URL is never restarted, so no second verification is possible.
  const deployed = resolvePlan(input({
    verificationMode: 'platform',
    anthropicApiKey: 'sk-ant',
    jobTimeoutMinutes: '45',
  }));
  assert.equal(deployed.needsApp, false);
  assert.equal(deployed.timeoutFloorMinutes, 15 + 45 + 10);
});

test('floor: an explicit job timeout is what the floor is built from', () => {
  assert.equal(timeoutFloorMinutes({ jobTimeoutMinutes: '30' }), 15 + 30 + 10);
});

// The wait for the device, at its bounds: the emulator's boot (300 s) and
// settle (420 s), and the simulator's boot (600 s) and settle (420 s). A boot
// that overlapped a build ends early, and one after a short build does not.
test('floor: a device run adds its device\'s wait at its bounds', () => {
  assert.equal(timeoutFloorMinutes({ jobTimeoutMinutes: '30', deviceMinutes: 12 }), 15 + 30 + 10 + 12);
  const android = resolvePlan(input({ verificationType: 'android', appUrl: '', appPort: '', appPath: 'app-debug.apk', jobTimeoutMinutes: '30' }));
  assert.equal(android.ok, true, android.errors.join(' '));
  assert.equal(android.timeoutFloorMinutes, 15 + 30 + 10 + 12);
  const ios = resolvePlan(input({ verificationType: 'ios', appUrl: '', appPort: '', appPath: 'build/Textream.app', jobTimeoutMinutes: '30' }));
  assert.equal(ios.timeoutFloorMinutes, 15 + 30 + 10 + 17);
});

test('floor: a nonsense timeout falls back rather than producing a nonsense floor', () => {
  assert.equal(timeoutFloorMinutes({ jobTimeoutMinutes: '-5' }), 15 + 60 + 10);
});

// ─── Headers ─────────────────────────────────────────────────────────────────

test('headers: one per line, in the shape the CLI takes', () => {
  assert.deepEqual(parseHeaders('X-E2E: 1\nX-Trace: abc'), ['X-E2E: 1', 'X-Trace: abc']);
});

test('headers: blank lines, comments and lines without a colon are dropped', () => {
  assert.deepEqual(
    parseHeaders('\n  \n# a comment\nnot-a-header\nX-E2E: 1\n'),
    ['X-E2E: 1'],
  );
});

test('headers: nothing configured produces nothing', () => {
  assert.deepEqual(parseHeaders(''), []);
  assert.deepEqual(parseHeaders(undefined), []);
});

test('plan: headers reach the CLI for a URL target', () => {
  const plan = resolvePlan(input({ headers: 'X-E2E: 1' }));
  assert.equal(plan.ok, true);
  assert.equal(plan.cliArgs[plan.cliArgs.indexOf('--header') + 1], 'X-E2E: 1');
});

// A step output is a file on the runner that outlives the step. The secret
// half is emitted on demand instead, straight into the step that runs the
// command — so it must not appear here.
test('plan: secret headers never reach the step output', () => {
  const plan = resolvePlan(input({ headers: 'X-E2E: 1', secretHeaders: 'X-Bypass: the-secret' }));
  assert.equal(plan.ok, true);
  assert.equal(plan.cliArgs[plan.cliArgs.indexOf('--header') + 1], 'X-E2E: 1');
  assert.equal(plan.cliArgs.includes('--secret-header'), false);
  assert.equal(plan.cliArgs.join(' ').includes('the-secret'), false);
});

test('emitSecretHeaderArgs: one flag and value per configured header', () => {
  const written = [];
  const realWrite = process.stdout.write;
  process.env.INPUT_APP_SECRET_HEADERS = 'X-Bypass: the-secret\nX-Token: another';
  process.stdout.write = (chunk) => { written.push(String(chunk)); return true; };
  try {
    emitSecretHeaderArgs();
  } finally {
    process.stdout.write = realWrite;
    delete process.env.INPUT_APP_SECRET_HEADERS;
  }

  assert.deepEqual(written.join('').trim().split('\n'), [
    '--secret-header', 'X-Bypass: the-secret',
    '--secret-header', 'X-Token: another',
  ]);
});

test('emitSecretHeaderArgs: writes nothing when none are configured', () => {
  const written = [];
  const realWrite = process.stdout.write;
  process.stdout.write = (chunk) => { written.push(String(chunk)); return true; };
  try {
    emitSecretHeaderArgs();
  } finally {
    process.stdout.write = realWrite;
  }

  assert.equal(written.join(''), '');
});

// The reachability check sends what the run will send, so a protection bypass
// passes it too — plain and secret alike, in the shape `curl -H @-` reads.
test('emitHeaderLines: every configured header, one per line', () => {
  const written = [];
  const realWrite = process.stdout.write;
  process.env.INPUT_APP_HEADERS = 'X-E2E: 1\n# a comment';
  process.env.INPUT_APP_SECRET_HEADERS = 'x-vercel-protection-bypass: the-secret';
  process.stdout.write = (chunk) => { written.push(String(chunk)); return true; };
  try {
    emitHeaderLines();
  } finally {
    process.stdout.write = realWrite;
    delete process.env.INPUT_APP_HEADERS;
    delete process.env.INPUT_APP_SECRET_HEADERS;
  }

  assert.deepEqual(written.join('').trim().split('\n'), [
    'X-E2E: 1',
    'x-vercel-protection-bypass: the-secret',
  ]);
});

test('emitHeaderLines: writes nothing when none are configured', () => {
  const written = [];
  const realWrite = process.stdout.write;
  process.stdout.write = (chunk) => { written.push(String(chunk)); return true; };
  try {
    emitHeaderLines();
  } finally {
    process.stdout.write = realWrite;
  }

  assert.equal(written.join(''), '');
});

test('plan: secret headers are refused for a tunnel target too', () => {
  const plan = resolvePlan(input({
    appUrl: '', appStartCommand: 'npm run dev', appPort: '3000', secretHeaders: 'X-Bypass: s',
  }));
  assert.equal(plan.ok, false);
  assert.match(plan.errors.join(' '), /deployed URL only/);
});

// ─── The console the report links into ───────────────────────────────────────
//
// The failure this prevents: a workflow that names only its collector — the one
// setting a non-production stage cannot omit — writes its events to that stage
// and builds every report link into production. Each link 404s, and the report
// is what looks broken.

test('console: an explicit host wins over anything derivable', () => {
  assert.equal(
    resolveConsoleUrl({ consoleUrl: 'console.internal', collectorUrl: 'https://collector.service.ironbee.dev' }),
    'console.internal',
  );
});

test('console: an unset host follows the collector to its stage', () => {
  assert.equal(
    resolveConsoleUrl({ consoleUrl: '', collectorUrl: 'https://collector.service.ironbee.dev' }),
    'console.ironbee.dev',
  );
  assert.equal(
    resolveConsoleUrl({ consoleUrl: '  ', collectorUrl: 'https://collector.service.ironbee.us' }),
    'console.ironbee.us',
  );
});

// A collector that is not one of ours says nothing about which console to use,
// and neither does no collector at all.
test('console: an unrecognisable collector falls back to the default host', () => {
  assert.equal(resolveConsoleUrl({ consoleUrl: '', collectorUrl: '' }), 'console.ironbee.ai');
  assert.equal(
    resolveConsoleUrl({ consoleUrl: '', collectorUrl: 'https://collect.example.com' }),
    'console.ironbee.ai',
  );
  assert.equal(
    resolveConsoleUrl({ consoleUrl: '', collectorUrl: 'not a url' }),
    'console.ironbee.ai',
  );
});

test('plan: the derived console host is on the plan', () => {
  const plan = resolvePlan(input({ collectorUrl: 'https://collector.service.ironbee.dev' }));
  assert.equal(plan.consoleUrl, 'console.ironbee.dev');
});

// ─── app_port carries no default ─────────────────────────────────────────────
//
// It used to default to 3000, and the default was indistinguishable from a
// port someone typed — the same defect the unused-input warnings had. Two
// things follow, and both are the point of removing it.

// Before: `app_url: http://localhost:4000` with nobody touching app_port still
// compared 4000 against the default 3000 and warned about a disagreement
// between the user and themselves, on every single run.
test('port: a URL port alone warns about nothing', () => {
  const result = resolveTarget({ appUrl: 'http://localhost:4000', appStartCommand: 'x', appPort: '' });
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.target, { kind: 'tunnel', port: 4000 });
});

// Before: this tunnelled to 3000 silently. An application on any other port
// then failed with a connection refused deep inside the run, where nothing
// points back at the port being wrong.
test('port: a start command with no port is refused up front', () => {
  const result = resolveTarget({ appUrl: '', appStartCommand: 'npm start', appPort: '' });
  assert.equal(result.target, null);
  assert.match(result.errors.join(' '), /app_start_command is set but app_port is not/);
});

test('port: a portless localhost URL is refused up front', () => {
  const result = resolveTarget({ appUrl: 'http://localhost', appStartCommand: '', appPort: '' });
  assert.equal(result.target, null);
  assert.match(result.errors.join(' '), /app_url has no port and app_port is not set/);
});

// The warning now means what it says: both were written, and they disagree.
test('port: a real disagreement still warns, and the URL still wins', () => {
  const result = resolveTarget({ appUrl: 'http://localhost:4000', appStartCommand: '', appPort: '3000' });
  assert.deepEqual(result.target, { kind: 'tunnel', port: 4000 });
  assert.match(result.warnings.join(' '), /app_url names port 4000 and app_port is 3000/);
});

// ─── An empty changeset is the base being wrong ──────────────────────────────
//
// The other half of the re-push loop. When some ref still holds the old tip —
// a fix PR branch opened by an earlier failing run does exactly that — the
// event's base resolves fine and measures a rewrite that changed no content, so
// the diff comes back empty and the run has nothing to review. Detectable, so
// no input has to ask which base was meant.

test('binding: a base that resolves to the same content falls back to the parent', () => {
  assert.deepEqual(
    resolveRepoBinding({
      eventName: 'push',
      sha: 'a'.repeat(40),
      beforeSha: 'b'.repeat(40),
      baseUsable: true,
      baseEmpty: true,
      parentSha: 'c'.repeat(40),
    }),
    ['--commit', 'a'.repeat(40), '--base', 'c'.repeat(40)],
  );
});

// Nothing is traded away by the fallback: the parent is strictly more to review
// than an empty diff. But a base that does say something must still win, or a
// multi-commit push silently narrows to its tip.
test('binding: a base with real content still outranks the parent', () => {
  assert.deepEqual(
    resolveRepoBinding({
      eventName: 'push',
      sha: 'a'.repeat(40),
      beforeSha: 'b'.repeat(40),
      baseUsable: true,
      baseEmpty: false,
      parentSha: 'c'.repeat(40),
    }),
    ['--commit', 'a'.repeat(40), '--base', 'b'.repeat(40)],
  );
});

test('binding: an empty base with no parent declares no changeset', () => {
  assert.deepEqual(
    resolveRepoBinding({
      eventName: 'push',
      sha: 'a'.repeat(40),
      beforeSha: 'b'.repeat(40),
      baseUsable: true,
      baseEmpty: true,
      parentSha: '',
    }),
    ['--commit', 'a'.repeat(40), '--no-diff'],
  );
});

// ─── The base a local run diffs a push against ───────────────────────────────
//
// The same rule the binding uses, so a local run reviews what a platform run
// binds — every commit in the push, not only its tip.

test('push base: the event\'s own base spans the whole push', () => {
  assert.equal(
    resolvePushBase({ beforeSha: 'b'.repeat(40), baseUsable: true, baseEmpty: false, parentSha: 'c'.repeat(40) }),
    'b'.repeat(40),
  );
});

test('push base: an unusable or empty base falls back to the parent', () => {
  assert.equal(
    resolvePushBase({ beforeSha: 'b'.repeat(40), baseUsable: false, baseEmpty: false, parentSha: 'c'.repeat(40) }),
    'c'.repeat(40),
  );
  assert.equal(
    resolvePushBase({ beforeSha: 'b'.repeat(40), baseUsable: true, baseEmpty: true, parentSha: 'c'.repeat(40) }),
    'c'.repeat(40),
  );
});

test('push base: nothing usable is no base', () => {
  assert.equal(resolvePushBase({ beforeSha: '', baseUsable: false, baseEmpty: false, parentSha: '' }), '');
});

test('plan: a local push run carries the push\'s base for its prompt', () => {
  const plan = resolvePlan(input({
    verificationMode: 'local',
    anthropicApiKey: 'sk-ant',
    eventName: 'push',
    beforeSha: 'b'.repeat(40),
    baseUsable: 'true',
    parentSha: 'c'.repeat(40),
  }));

  assert.equal(plan.ok, true);
  assert.equal(plan.diffBase, 'b'.repeat(40));
});

// Repository binding is a platform setting; the local diff does not follow it.
test('plan: the push base does not depend on the repository binding', () => {
  const plan = resolvePlan(input({
    eventName: 'push', bindRepository: 'false', beforeSha: 'b'.repeat(40), baseUsable: 'true',
  }));
  assert.equal(plan.diffBase, 'b'.repeat(40));
});

test('plan: only a push carries a base', () => {
  for (const eventName of ['pull_request', 'issue_comment', 'workflow_dispatch', 'schedule']) {
    const plan = resolvePlan(input({ eventName, beforeSha: 'b'.repeat(40), baseUsable: 'true', parentSha: 'c'.repeat(40) }));
    assert.equal(plan.diffBase, '', eventName);
  }
});

// ─── verification_auto ───────────────────────────────────────────────────────
//
// Off means "verify only when somebody asks". What it cannot mean is "do not
// start": the caller's own steps have run before this action's first one, which
// is why the input is a convenience and the job-level `if:` is the saving.

test('plan: auto off skips a push, with no error and no mode', () => {
  const plan = resolvePlan(input({ eventName: 'push', auto: 'false' }));

  assert.equal(plan.skipped, true);
  assert.equal(plan.ok, true);
  assert.equal(plan.mode, null);
  assert.deepEqual(plan.errors, []);
});

test('plan: auto off skips a pull request too', () => {
  assert.equal(resolvePlan(input({ eventName: 'pull_request', auto: 'false' })).skipped, true);
});

// The two a person asked for by name. A comment carries the command itself, and
// a dispatch is somebody pressing a button — neither is "automatic".
test('plan: auto off still runs a comment command and a manual dispatch', () => {
  for (const eventName of ['issue_comment', 'workflow_dispatch']) {
    const plan = resolvePlan(input({ eventName, auto: 'false' }));
    assert.notEqual(plan.skipped, true, eventName);
    assert.equal(plan.mode, 'platform', eventName);
  }
});

test('plan: auto on is the default and changes nothing', () => {
  assert.notEqual(resolvePlan(input({ eventName: 'push' })).skipped, true);
});

// A run that is not going to happen must not also complain about how it was
// configured: the skip is decided before any credential is required, so a
// repository that switched verification off does not get a red run telling it
// the key it deliberately never set is missing.
test('plan: a skipped run reports no configuration errors', () => {
  const plan = resolvePlan(input({ eventName: 'push', auto: 'false', ironbeeApiKey: '', appUrl: '' }));

  assert.equal(plan.ok, true);
  assert.deepEqual(plan.errors, []);
});

// ─── The collector handed to the application ─────────────────────────────────

test('resolveCollectorUrl: an explicit collector is handed over as named', () => {
  assert.equal(
    resolveCollectorUrl({ collectorUrl: ' https://collector.service.ironbee.dev ' }),
    'https://collector.service.ironbee.dev',
  );
});

test('resolveCollectorUrl: an empty collector resolves to the default stage, not to nothing', () => {
  assert.equal(resolveCollectorUrl({ collectorUrl: '' }), 'https://collector.service.ironbee.ai');
  assert.equal(resolveCollectorUrl({ collectorUrl: undefined }), 'https://collector.service.ironbee.ai');
});

test('plan: the collector the application reports to names the same stage as the console', () => {
  const plan = resolvePlan(input({ collectorUrl: 'https://collector.service.ironbee.dev' }));
  assert.equal(plan.collectorUrl, 'https://collector.service.ironbee.dev');
  assert.equal(plan.consoleUrl, 'console.ironbee.dev');
});

// A claim needs both: a tunnel to reach the application, and the action
// starting it. Each missing one is named alone, so the refusal says exactly
// what to add.
test('claim: the tunnel and the start command are named apart, each only when missing', () => {
  const text = (overrides) => resolvePlan(forkRun(overrides)).errors.join(' ');
  const tunnel = /the application on this runner, reached through the tunnel/;
  const start = /app_start_command, so the action starts the application/;

  const noStart = text({ appStartCommand: '', appUrl: 'http://localhost:4000' });
  assert.match(noStart, start);
  assert.doesNotMatch(noStart, tunnel);

  const deployed = text({ appUrl: 'https://preview.example.com' });
  assert.match(deployed, tunnel);
  assert.doesNotMatch(deployed, start);

  // Refused in the plan, before any proof is made or uploaded.
  const plan = resolvePlan(forkRun({ appStartCommand: '', appUrl: 'http://localhost:4000' }));
  assert.equal(plan.claim, false);
  assert.equal(plan.ok, false);
});

/** One of the plan's header entry points, run as a step runs it. */
function emitted(...args) {
  const { spawnSync } = require('node:child_process');
  const result = spawnSync('node', [require('node:path').join(__dirname, '..', 'scripts', 'resolve-plan.js'), ...args], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      INPUT_APP_HEADERS: 'X-E2E: 1',
      INPUT_APP_SECRET_HEADERS: 'X-Bypass: s3cret',
    },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

// A claim sends no header anywhere: not to the CLI, and not in a probe of the
// application either.
test('claim: neither header entry point emits anything in a claim', () => {
  for (const flag of ['--secret-header-args', '--header-lines']) {
    assert.equal(emitted(flag, '--claim=true'), '', flag);
  }
  assert.equal(emitted('--secret-header-args', '--claim=false'), '--secret-header\nX-Bypass: s3cret\n');
  assert.equal(emitted('--header-lines', '--claim=false'), 'X-E2E: 1\nX-Bypass: s3cret\n');
  // Unset in a step that has no plan output, as the re-verification's.
  assert.equal(emitted('--header-lines', '--claim='), 'X-E2E: 1\nX-Bypass: s3cret\n');
  assert.equal(emitted('--secret-header-args'), '--secret-header\nX-Bypass: s3cret\n');
});

// The probe of a deployed URL is the one place that reads the header lines,
// and a claim never has such a target.
test('claim: a claim is a tunnel target, so the deployed URL\'s probe never runs', () => {
  const plan = resolvePlan(forkRun({ appUrl: 'http://localhost:4000', headers: 'X-E2E: 1' }));
  assert.equal(plan.claim, true);
  assert.equal(plan.target.kind, 'tunnel');
});

// ─── What is verified: a web application or an API ───────────────────────────

const { resolveVerificationType } = require('../scripts/resolve-plan.js');

test('type: web is the default, an empty value included, and the value is read without case', () => {
  assert.equal(resolvePlan(input()).verificationType, 'web');
  assert.equal(resolvePlan(input({ verificationType: '' })).verificationType, 'web');
  assert.equal(resolvePlan(input({ verificationType: 'web' })).verificationType, 'web');
  assert.equal(resolvePlan(input({ verificationType: ' API ' })).verificationType, 'api');
  assert.deepEqual(resolveVerificationType(undefined), { type: 'web', error: null });
});

// An action input has no type: anything else is named, never read as web.
test('type: an unknown value is refused, naming the input and the values it takes', () => {
  for (const value of ['graphql', 'browser', 'web,api']) {
    const plan = resolvePlan(input({ verificationType: value }));
    assert.equal(plan.ok, false, value);
    assert.ok(plan.errors.includes(`verification_type must be one of web, api, ios, android (got '${value}')`), plan.errors.join(' | '));
  }
});

// The CLI's options are the same for both targets, so nothing else moves.
test('type: on the platform an API takes the same CLI arguments as a web application', () => {
  for (const overrides of [
    {},
    { appUrl: '', appStartCommand: 'npm start', appPort: '3000', appWaitSeconds: '90' },
    { headers: 'X-E2E: 1', project: 'shop', environment: 'staging', jobTimeoutMinutes: '20' },
    { eventName: 'push', prNumber: '', sha: 'b'.repeat(40), parentSha: 'c'.repeat(40) },
  ]) {
    const web = resolvePlan(input(overrides));
    const api = resolvePlan(input({ ...overrides, verificationType: 'api' }));
    assert.equal(api.ok, true, api.errors.join(' '));
    assert.equal(api.mode, 'platform');
    assert.equal(api.verificationType, 'api');
    assert.deepEqual(api.cliArgs, web.cliArgs, JSON.stringify(overrides));
    assert.equal(api.needsApp, web.needsApp);
  }
});

// The runner's engine verifies an API with the backend DevTools: it is not
// refused, and a fix round is planned as for a web application.
test('type: the local engine takes an API, fixing included', () => {
  const plan = resolvePlan(input({ verificationMode: 'local', anthropicApiKey: 'sk-ant', verificationType: 'api' }));
  assert.equal(plan.ok, true, plan.errors.join(' '));
  assert.equal(plan.mode, 'local');
  assert.equal(plan.verificationType, 'api');
  assert.equal(plan.canFix, true);
  assert.deepEqual(plan.cliArgs, []);
});

// A fork's claim of an API: the same claim, the word alone differs.
test('type: a fork\'s claim of an API is the same claim', () => {
  const web = resolvePlan(forkRun());
  const api = resolvePlan(forkRun({ verificationType: 'api' }));
  assert.equal(api.claim, true);
  assert.equal(api.ok, true, api.errors.join(' '));
  assert.equal(api.verificationType, 'api');
  assert.deepEqual(api.cliArgs, web.cliArgs);
  assert.deepEqual(api.cliArgs, ['--port', '3000', '--pr', '42', '--json']);
});

test('type: a skipped run resolves none, and complains about none', () => {
  const plan = resolvePlan(input({ auto: 'false', eventName: 'push', verificationType: 'nonsense' }));
  assert.equal(plan.skipped, true);
  assert.equal(plan.verificationType, '');
  assert.deepEqual(plan.errors, []);
});

test('type: the plan output carries it', () => {
  const { spawnSync } = require('node:child_process');
  const fsx = require('node:fs');
  const pathx = require('node:path');
  const output = pathx.join(fsx.mkdtempSync(pathx.join(require('node:os').tmpdir(), 'plan-')), 'output');
  const run = (env) => {
    fsx.writeFileSync(output, '');
    const result = spawnSync('node', [pathx.join(__dirname, '..', 'scripts', 'resolve-plan.js')], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        GITHUB_OUTPUT: output,
        EVENT_NAME: 'pull_request',
        PR_NUMBER: '7',
        INPUT_IRONBEE_API_KEY: 'ib-key',
        INPUT_APP_URL: 'https://shop.example.com',
        ...env,
      },
    });
    return { result, written: fsx.readFileSync(output, 'utf8') };
  };
  assert.match(run({}).written, /^verification_type=web$/m);
  const api = run({ INPUT_VERIFICATION_TYPE: 'api' });
  assert.match(api.written, /^verification_type=api$/m);
  assert.match(api.result.stdout, /^Verifying an API, by calling it$/m);
  const refused = run({ INPUT_VERIFICATION_TYPE: 'soap' });
  assert.equal(refused.result.status, 1);
  assert.match(refused.result.stdout, /^::error::verification_type must be one of web, api, ios, android \(got 'soap'\)$/m);
});

// ─── An iOS application ──────────────────────────────────────────────────────
//
// Built on the runner, installed on a simulator by the CLI, and verified on the
// platform alone: nothing is started, and no fix round follows.

/** A run that verifies an iOS application built at app_path. */
function iosRun(overrides) {
  return input({ verificationType: 'ios', appUrl: '', appPort: '', appPath: 'build/Textream.app', ...overrides });
}

test('ios: a platform run of the built application, its id when given, bound as any run is', () => {
  const plan = resolvePlan(iosRun());
  assert.equal(plan.ok, true, plan.errors.join(' '));
  assert.equal(plan.mode, 'platform');
  assert.equal(plan.verificationType, 'ios');
  assert.deepEqual(plan.target, { kind: 'device', appPath: 'build/Textream.app', appId: '' });
  assert.equal(plan.needsApp, false);
  assert.equal(plan.claim, false);
  assert.deepEqual(plan.cliArgs, ['--app', 'build/Textream.app', '--pr', '42', '--json']);

  const full = resolvePlan(iosRun({
    appId: ' com.example.textream ',
    project: 'textream',
    environment: 'staging',
    jobTimeoutMinutes: '20',
  }));
  assert.deepEqual(full.cliArgs, [
    '--app', 'build/Textream.app', '--app-id', 'com.example.textream',
    '--project', 'textream', '--environment', 'staging', '--timeout', '1200', '--pr', '42', '--json',
  ]);
  assert.deepEqual(resolvePlan(iosRun({ bindRepository: 'false' })).cliArgs, ['--app', 'build/Textream.app', '--no-repo', '--json']);
});

// GITHUB_ACTION_INTEGRATION's auto sends a private repository with a credential
// to the runner, which has no engine for a device.
test('ios: auto is the platform whatever the repository, the host and the credential', () => {
  for (const repositoryPrivate of ['true', 'false', '']) {
    for (const anthropicApiKey of ['', 'sk-ant']) {
      const plan = resolvePlan(iosRun({ repositoryPrivate, anthropicApiKey }));
      assert.equal(plan.ok, true, plan.errors.join(' '));
      assert.equal(plan.mode, 'platform', `${repositoryPrivate}/${anthropicApiKey}`);
      assert.equal(plan.modeReason, 'auto: verification_type ios runs on the IronBee platform only');
    }
  }
  assert.equal(resolvePlan(iosRun({ serverUrl: 'https://github.acme.com', anthropicApiKey: 'sk-ant' })).mode, 'platform');
  const explicit = resolvePlan(iosRun({ verificationMode: 'platform' }));
  assert.equal(explicit.mode, 'platform');
  assert.equal(explicit.modeReason, 'verification_mode: platform');
});

test('ios: verification_mode local is refused, saying why', () => {
  const plan = resolvePlan(iosRun({ verificationMode: 'local', anthropicApiKey: 'sk-ant' }));
  assert.equal(plan.ok, false);
  assert.equal(plan.mode, null);
  assert.deepEqual(plan.errors, ['verification_type ios runs on the IronBee platform only, so verification_mode local is refused: set auto or platform']);
  assert.deepEqual(plan.cliArgs, []);
  // An unknown mode is still named as one.
  assert.match(resolvePlan(iosRun({ verificationMode: 'remote' })).errors.join(' '), /verification_mode must be one of auto, local, platform \(got 'remote'\)/);
});

// The CLI's own rule: the application to install, or the id of one installed.
test('ios: app_path or app_id is needed, and app_id alone installs nothing', () => {
  const idOnly = resolvePlan(iosRun({ appPath: '', appId: 'com.example.textream' }));
  assert.equal(idOnly.ok, true, idOnly.errors.join(' '));
  assert.deepEqual(idOnly.cliArgs, ['--app-id', 'com.example.textream', '--pr', '42', '--json']);

  const neither = resolvePlan(iosRun({ appPath: ' ', appId: '' }));
  assert.equal(neither.ok, false);
  assert.deepEqual(neither.errors, [
    'verification_type ios needs app_path, the application app_build_command builds, or app_id, an application the device already has',
  ]);
});

// A workflow written for another type: refused by name rather than ignored,
// since nothing would start the application or send the headers.
test('ios: the inputs of a web application or an API are refused, each by name', () => {
  const plan = resolvePlan(iosRun({
    appUrl: 'http://localhost:3000',
    appPort: '3000',
    appStartCommand: 'npm start',
    appRestartCommand: 'npm restart',
    appLogsCommand: 'cat app.log',
    appWaitSeconds: '90',
    headers: 'X-E2E: 1',
    secretHeaders: 'X-Bypass: s3cret',
  }));
  assert.equal(plan.ok, false);
  assert.deepEqual(plan.errors, [
    'verification_type ios installs the built application on a device of this runner and starts nothing, so it takes none '
    + 'of the inputs of a web application or an API: app_url, app_port, app_start_command, app_restart_command, '
    + 'app_logs_command, app_wait_seconds, app_headers, app_secret_headers',
  ]);
  assert.deepEqual(resolvePlan(iosRun({ appStartCommand: ' ' })).errors, []);
});

test('type: a web application or an API refuses the device inputs, by name', () => {
  const plan = resolvePlan(input({ appPath: 'build/Textream.app', deviceName: 'iPhone 17' }));
  assert.equal(plan.ok, false);
  assert.deepEqual(plan.errors, ['these inputs apply to verification_type ios or android only: app_path, device_name']);
  assert.equal(resolvePlan(input({ verificationType: 'api', appId: 'com.example.textream' })).ok, false);
  assert.equal(resolvePlan(input({ appPath: '', appId: '', deviceName: '' })).ok, true);
  // The image is Android's alone, and its declared default is no choice.
  const image = resolvePlan(input({ appPath: 'build/Textream.app', deviceImage: 'google_atd' }));
  assert.deepEqual(image.errors, [
    'these inputs apply to verification_type ios or android only: app_path',
    'these inputs apply to verification_type android only: device_image',
  ]);
  assert.equal(resolvePlan(input({ deviceImage: 'google_apis' })).ok, true);
});

// The verification after a fix would need the application built and installed
// again, so none is planned, whatever the credential, and the report says so
// wherever fixing is on.
test('ios: no fix round, whatever the credential, and fixing on is said in the report', () => {
  const withCredential = resolvePlan(iosRun({ fix: 'true', anthropicApiKey: 'sk-ant' }));
  assert.equal(withCredential.ok, true, withCredential.errors.join(' '));
  assert.equal(withCredential.canFix, false);
  assert.equal(withCredential.fixUnsupported, true);
  assert.equal(withCredential.fixRefused, false);
  // One verification, and the simulator's boot and settle at their bounds.
  assert.equal(withCredential.timeoutFloorMinutes, timeoutFloorMinutes({ jobTimeoutMinutes: '', verifications: 1, deviceMinutes: 17 }));

  // No credential would make it fix, so the missing one is not named.
  const without = resolvePlan(iosRun({ fix: 'true' }));
  assert.equal(without.canFix, false);
  assert.equal(without.fixUnsupported, true);
  assert.doesNotMatch(without.warnings.join(' '), /no Anthropic credential/);

  assert.equal(resolvePlan(iosRun({ fix: 'false', anthropicApiKey: 'sk-ant' })).fixUnsupported, false);
  // A web application with the same settings fixes, as before.
  assert.equal(resolvePlan(input({ fix: 'true', anthropicApiKey: 'sk-ant' })).canFix, true);
  assert.equal(resolvePlan(input({ fix: 'true', anthropicApiKey: 'sk-ant' })).fixUnsupported, false);
});

// A comment's --fix on an iOS run is answered with the type's reason; one the
// repository's setting refuses keeps the setting's.
test('ios: a comment\'s --fix is not applied, and the reason is the type\'s while fixing is on', () => {
  const asked = resolvePlan(comment({ verificationType: 'ios', appUrl: '', appPort: '', appPath: 'build/Textream.app', fix: 'true', commandFix: 'true' }));
  assert.equal(asked.ok, true, asked.errors.join(' '));
  assert.deepEqual([asked.canFix, asked.fixRefused, asked.fixUnsupported], [false, true, true]);

  const ceiling = resolvePlan(comment({ verificationType: 'ios', appUrl: '', appPort: '', appPath: 'build/Textream.app', fix: 'false', commandFix: 'true' }));
  assert.deepEqual([ceiling.canFix, ceiling.fixRefused, ceiling.fixUnsupported], [false, true, false]);

  const notAsked = resolvePlan(comment({ verificationType: 'ios', appUrl: '', appPort: '', appPath: 'build/Textream.app', fix: 'true', commandFix: '' }));
  assert.deepEqual([notAsked.canFix, notAsked.fixRefused, notAsked.fixUnsupported], [false, false, false]);
});

/** A fork's `pull_request` run of an iOS application that claims. */
function forkIosRun(overrides) {
  return forkRun({ verificationType: 'ios', appUrl: '', appPort: '', appStartCommand: '', appPath: 'build/Textream.app', ...overrides });
}

// The claim's condition for a device: its own build installed, where a web
// application's is a tunnel and a start command.
test('claim: a fork\'s iOS run claims with app_path, and nothing of a tunnel is asked for', () => {
  const plan = resolvePlan(forkIosRun({ anthropicApiKey: 'sk-ant', repositoryPrivate: 'true' }));
  assert.equal(plan.ok, true, plan.errors.join(' '));
  assert.equal(plan.claim, true);
  assert.equal(plan.mode, 'platform');
  assert.equal(plan.needsApp, false);
  assert.equal(plan.canFix, false);
  // The claim's own warning names the fix setting; the report adds nothing.
  assert.equal(plan.fixUnsupported, false);
  assert.deepEqual(plan.cliArgs, ['--app', 'build/Textream.app', '--pr', '42', '--json']);

  const full = resolvePlan(forkIosRun({ appId: 'com.example.textream', jobTimeoutMinutes: '45', project: 'textream' }));
  assert.equal(full.claim, true);
  assert.deepEqual(full.cliArgs, ['--app', 'build/Textream.app', '--app-id', 'com.example.textream', '--timeout', '2700', '--pr', '42', '--json']);
});

test('claim: a fork\'s iOS run without app_path is refused, naming it and nothing of a tunnel', () => {
  const plan = resolvePlan(forkIosRun({ appPath: '', appId: 'com.example.textream' }));
  assert.equal(plan.claim, false);
  assert.equal(plan.ok, false);
  const text = plan.errors.join(' ');
  assert.match(text, /this is a pull request from a fork, which is verified only by a claim .*that needs app_path, so the run installs the application it builds$/);
  assert.doesNotMatch(text, /tunnel|app_start_command/);

  const cases = [
    [{ eventName: 'push' }, /the pull_request event \(this run is push\)/],
    [{ ironbeeApiKey: 'ib-key' }, /no ironbee_api_key in the run/],
    [{ serverUrl: 'https://acme.ghe.com' }, /a run on github\.com \(this one is on acme\.ghe\.com\)/],
    [{ verificationMode: 'local' }, /verification_mode auto or platform \(it is local\)/],
  ];
  for (const [overrides, need] of cases) {
    const refused = resolvePlan(forkIosRun(overrides));
    assert.equal(refused.claim, false, JSON.stringify(overrides));
    assert.match(refused.errors.join(' '), need, JSON.stringify(overrides));
  }
});

// The pull request's own run would claim, so a fork's comment run points to it.
test('claim: a fork\'s comment run of an iOS application points to the pull request\'s own run', () => {
  const plan = resolvePlan(comment({ verificationType: 'ios', appUrl: '', appPort: '', appPath: 'build/Textream.app', isFork: 'true', ironbeeApiKey: '' }));
  assert.equal(plan.claim, false);
  assert.match(plan.errors.join(' '), /re-run that run instead/);
});

test('ios: the plan output carries the device target and the fix line', () => {
  const { spawnSync } = require('node:child_process');
  const fsx = require('node:fs');
  const pathx = require('node:path');
  const output = pathx.join(fsx.mkdtempSync(pathx.join(require('node:os').tmpdir(), 'plan-')), 'output');
  const result = spawnSync('node', [pathx.join(__dirname, '..', 'scripts', 'resolve-plan.js')], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      GITHUB_OUTPUT: output,
      EVENT_NAME: 'pull_request',
      PR_NUMBER: '7',
      INPUT_IRONBEE_API_KEY: 'ib-key',
      INPUT_ANTHROPIC_API_KEY: 'sk-ant',
      INPUT_VERIFICATION_TYPE: 'ios',
      INPUT_APP_PATH: 'build/Textream.app',
      INPUT_DEVICE_NAME: 'iPhone 17 Pro',
      REPOSITORY_PRIVATE: 'true',
    },
  });
  assert.equal(result.status, 0, result.stdout);
  const written = fsx.readFileSync(output, 'utf8');
  for (const line of ['mode=platform', 'verification_type=ios', 'target_kind=device', 'target_port=', 'needs_app=false',
    'claim=false', 'can_fix=false', 'fix_unsupported=true']) {
    assert.match(written, new RegExp(`^${line}$`, 'm'), line);
  }
  assert.match(written, /^cli_args<<IRONBEE_EOF\n--app\nbuild\/Textream\.app\n--pr\n7\n--json\nIRONBEE_EOF$/m);
  assert.match(result.stdout, /^IronBee verification mode: platform — auto: verification_type ios runs on the IronBee platform only$/m);
  assert.match(result.stdout, /^Target: the application built at build\/Textream\.app, on a device of this runner, through a reverse tunnel$/m);
  assert.match(result.stdout, /^No fix round for verification_type ios: the run reports, and fixes nothing$/m);
});

// ─── An Android application ──────────────────────────────────────────────────
//
// The iOS rules, for an .apk on an Android device: built on the runner,
// installed by the CLI, verified on the platform alone, and never fixed.

/** A run that verifies an Android application built at app_path. */
function androidRun(overrides) {
  return input({ verificationType: 'android', appUrl: '', appPort: '', appPath: 'app/build/outputs/apk/debug/app-debug.apk', ...overrides });
}

const APK = 'app/build/outputs/apk/debug/app-debug.apk';

test('android: a platform run of the built .apk, its package when given, bound as any run is', () => {
  const plan = resolvePlan(androidRun());
  assert.equal(plan.ok, true, plan.errors.join(' '));
  assert.equal(plan.mode, 'platform');
  assert.equal(plan.verificationType, 'android');
  assert.deepEqual(plan.target, { kind: 'device', appPath: APK, appId: '' });
  assert.equal(plan.needsApp, false);
  assert.deepEqual(plan.cliArgs, ['--app', APK, '--pr', '42', '--json']);

  const full = resolvePlan(androidRun({ appId: 'ai.ironbee.trialapp', deviceName: 'emulator-5556', jobTimeoutMinutes: '20' }));
  assert.equal(full.ok, true, full.errors.join(' '));
  assert.deepEqual(full.cliArgs, ['--app', APK, '--app-id', 'ai.ironbee.trialapp', '--timeout', '1200', '--pr', '42', '--json']);
  const idOnly = resolvePlan(androidRun({ appPath: '', appId: 'ai.ironbee.trialapp' }));
  assert.deepEqual(idOnly.cliArgs, ['--app-id', 'ai.ironbee.trialapp', '--pr', '42', '--json']);
  assert.deepEqual(resolvePlan(androidRun({ appPath: '' })).errors, [
    'verification_type android needs app_path, the application app_build_command builds, or app_id, an application the device already has',
  ]);
});

test('android: the platform whatever the repository and the credential, and local refused', () => {
  for (const repositoryPrivate of ['true', 'false']) {
    const plan = resolvePlan(androidRun({ repositoryPrivate, anthropicApiKey: 'sk-ant' }));
    assert.equal(plan.mode, 'platform');
    assert.equal(plan.modeReason, 'auto: verification_type android runs on the IronBee platform only');
  }
  const local = resolvePlan(androidRun({ verificationMode: 'local', anthropicApiKey: 'sk-ant' }));
  assert.equal(local.ok, false);
  assert.deepEqual(local.errors, ['verification_type android runs on the IronBee platform only, so verification_mode local is refused: set auto or platform']);
});

test('android: the inputs of a web application or an API are refused, each by name', () => {
  const plan = resolvePlan(androidRun({ appPort: '8080', appStartCommand: 'npm start', headers: 'X-E2E: 1' }));
  assert.equal(plan.ok, false);
  assert.deepEqual(plan.errors, [
    'verification_type android installs the built application on a device of this runner and starts nothing, so it takes none '
    + 'of the inputs of a web application or an API: app_port, app_start_command, app_headers',
  ]);
});

// A tag on API 34 or a whole package; anything else is named before anything is installed.
test('android: device_image takes a tag or a whole sdkmanager package, and names anything else', () => {
  for (const deviceImage of ['', 'google_atd', 'google_apis', 'google_apis_playstore', 'system-images;android-35;google_apis;x86_64',
    'system-images;android-34;google_atd;arm64-v8a']) {
    const plan = resolvePlan(androidRun({ deviceImage }));
    assert.equal(plan.ok, true, `${deviceImage}: ${plan.errors.join(' ')}`);
  }
  for (const deviceImage of ['Google ATD', 'system-images;android-34;google_atd', 'android-34;google_atd', 'google_atd; rm -rf /']) {
    const plan = resolvePlan(androidRun({ deviceImage }));
    assert.equal(plan.ok, false, deviceImage);
    assert.deepEqual(plan.errors, [
      'device_image must be a system image\'s tag, such as google_apis or google_apis_playstore, or a whole sdkmanager package, '
      + `such as system-images;android-35;google_apis;x86_64 (got '${deviceImage.trim()}')`,
    ]);
  }
  // An iOS run takes no image.
  const ios = resolvePlan(input({ verificationType: 'ios', appUrl: '', appPort: '', appPath: 'build/Textream.app', deviceImage: 'google_atd' }));
  assert.deepEqual(ios.errors, ['these inputs apply to verification_type android only: device_image']);
});

test('android: no fix round, whatever the credential, and fixing on is said in the report', () => {
  const plan = resolvePlan(androidRun({ fix: 'true', anthropicApiKey: 'sk-ant' }));
  assert.equal(plan.canFix, false);
  assert.equal(plan.fixUnsupported, true);
  assert.doesNotMatch(resolvePlan(androidRun({ fix: 'true' })).warnings.join(' '), /no Anthropic credential/);
  assert.equal(resolvePlan(androidRun({ fix: 'false' })).fixUnsupported, false);
  const asked = resolvePlan(comment({ verificationType: 'android', appUrl: '', appPort: '', appPath: APK, fix: 'true', commandFix: 'true' }));
  assert.deepEqual([asked.canFix, asked.fixRefused, asked.fixUnsupported], [false, true, true]);
});

test('claim: a fork\'s Android run claims with an .apk in app_path, and is refused without one', () => {
  const plan = resolvePlan(forkRun({ verificationType: 'android', appUrl: '', appPort: '', appStartCommand: '', appPath: APK }));
  assert.equal(plan.ok, true, plan.errors.join(' '));
  assert.equal(plan.claim, true);
  assert.equal(plan.fixUnsupported, false);
  assert.deepEqual(plan.cliArgs, ['--app', APK, '--pr', '42', '--json']);

  const refused = resolvePlan(forkRun({ verificationType: 'android', appUrl: '', appPort: '', appStartCommand: '', appPath: '', appId: 'ai.ironbee.trialapp' }));
  assert.equal(refused.claim, false);
  assert.match(refused.errors.join(' '), /that needs app_path, so the run installs the application it builds$/);
  assert.doesNotMatch(refused.errors.join(' '), /tunnel|app_start_command/);
});

test('android: the plan output carries the device target', () => {
  const { spawnSync } = require('node:child_process');
  const fsx = require('node:fs');
  const pathx = require('node:path');
  const output = pathx.join(fsx.mkdtempSync(pathx.join(require('node:os').tmpdir(), 'plan-')), 'output');
  const result = spawnSync('node', [pathx.join(__dirname, '..', 'scripts', 'resolve-plan.js')], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      GITHUB_OUTPUT: output,
      EVENT_NAME: 'push',
      COMMIT_SHA: 'b'.repeat(40),
      INPUT_IRONBEE_API_KEY: 'ib-key',
      INPUT_VERIFICATION_TYPE: 'android',
      INPUT_APP_PATH: APK,
      INPUT_DEVICE_IMAGE: 'google_apis',
    },
  });
  assert.equal(result.status, 0, result.stdout);
  const written = fsx.readFileSync(output, 'utf8');
  for (const line of ['mode=platform', 'verification_type=android', 'target_kind=device', 'needs_app=false', 'can_fix=false',
    'fix_unsupported=true']) {
    assert.match(written, new RegExp(`^${line}$`, 'm'), line);
  }
  assert.match(result.stdout, /^Target: the application built at app\/build\/outputs\/apk\/debug\/app-debug\.apk, on a device of this runner, through a reverse tunnel$/m);

  const bad = spawnSync('node', [pathx.join(__dirname, '..', 'scripts', 'resolve-plan.js')], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, EVENT_NAME: 'push', INPUT_IRONBEE_API_KEY: 'ib-key',
      INPUT_VERIFICATION_TYPE: 'android', INPUT_APP_PATH: APK, INPUT_DEVICE_IMAGE: 'pixel' + ' 9' },
  });
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /^::error::device_image must be a system image's tag/m);
});
