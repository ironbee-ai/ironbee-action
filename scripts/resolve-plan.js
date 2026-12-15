#!/usr/bin/env node

// Every decision the action makes before it runs anything.
//
// It lives here rather than in the composite step that consumes it because a
// decision written in YAML-embedded shell cannot be tested: there is no way to
// ask "what would this do for a private repository with no Anthropic key" short
// of pushing a commit and waiting for a runner. Everything below is a pure
// function of its input — no filesystem, no network, no process.exit — so the
// test file can ask exactly that, for every combination.
//
// The shell entry point at the bottom is the only impure part, and it does
// nothing but read the environment, call `resolvePlan`, and write outputs.

'use strict';

const fs = require('fs');
const { githubHost, GITHUB_COM } = require('./github-host');
const { systemImageError, WAIT_BOUND_MINUTES: ANDROID_WAIT_MINUTES } = require('./android-emulator');
const { WAIT_BOUND_MINUTES: IOS_WAIT_MINUTES } = require('./ios-simulator');

/**
 * Hostnames and addresses the platform cannot reach.
 *
 * Mirrors the API's own rule rather than sharing it: this repository has no
 * dependencies and will not grow one for a predicate. The two can drift, and
 * the direction of the drift is safe — a host this calls routable and the API
 * does not is rejected at create time with a clear message, where the reverse
 * (calling a reachable host private) would only ever send a job through the
 * tunnel that could have used a URL.
 */
function isNonRoutableHost(host) {
  if (!host) {
    return true;
  }
  const bare = host.replace(/^\[|\]$/g, '').toLowerCase();

  if (bare === 'localhost' || bare.endsWith('.localhost')) {
    return true;
  }
  // IPv6: loopback, unspecified, link-local (fe80::/10) and unique-local
  // (fc00::/7). Written as prefixes because the alternative is parsing IPv6,
  // and the set of prefixes that matter here is closed.
  if (bare.includes(':')) {
    return bare === '::1' || bare === '::'
      || bare.startsWith('fe8') || bare.startsWith('fe9')
      || bare.startsWith('fea') || bare.startsWith('feb')
      || bare.startsWith('fc') || bare.startsWith('fd');
  }
  const ipv4 = bare.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = ipv4.slice(1).map(Number);
    if (a === 127 || a === 0 || a === 10) {
      return true;
    }
    if (a === 172 && b >= 16 && b <= 31) {
      return true;
    }
    if (a === 192 && b === 168) {
      return true;
    }
    if (a === 169 && b === 254) {
      return true;
    }
    return false;
  }
  // A name with no dot in it resolves only inside whatever network the runner
  // is on — a service alias, a container name, a bare host. The platform is on
  // a different network and would resolve it to nothing, or to something else.
  return !bare.includes('.');
}

function parseUrl(raw) {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

/**
 * The boolean vocabulary, written once.
 *
 * The same synonyms the config step's own `toBool` accepts, deliberately: two
 * spellings of "yes" inside one action is how `ironbee_browser_devtools: on`
 * ends up enabled in the generated config and reported as off in a warning.
 */
const BOOLEAN_TRUE = ['true', '1', 'yes', 'on'];
const BOOLEAN_FALSE = ['false', '0', 'no', 'off'];

/** For values GitHub itself produces, which are never mistyped by a human. */
function truthy(value) {
  return BOOLEAN_TRUE.includes(String(value == null ? '' : value).trim().toLowerCase());
}

/**
 * For values a workflow author typed.
 *
 * An action input has no type — GitHub validates nothing and hands the step a
 * string — so an unrecognised one has to be named here or it is not named
 * anywhere. Silently reading it as false is the failure this exists to stop:
 * `fix: flase` would disable fixing on every run, and the only symptom is a
 * feature that never happens.
 */
function parseBoolean(name, value, fallback, errors) {
  const raw = String(value == null ? '' : value).trim().toLowerCase();
  // Empty is the declared default arriving through an expression that resolved
  // to nothing, not a value someone chose.
  if (raw === '') {
    return fallback;
  }
  if (BOOLEAN_TRUE.includes(raw)) {
    return true;
  }
  if (BOOLEAN_FALSE.includes(raw)) {
    return false;
  }
  errors.push(
    `${name} must be true or false (got '${String(value).trim()}') — `
    + `${BOOLEAN_TRUE.join('/')} and ${BOOLEAN_FALSE.join('/')} are accepted`,
  );
  return fallback;
}

/**
 * Every boolean input, with the default declared in `action.yml`.
 *
 * All of them, not only the ones this file reads: two are consumed directly by
 * a step's own `if:`, and validating them here is what makes a typo fail before
 * anything is installed rather than turn into a step that quietly did not run.
 */
const BOOLEAN_INPUTS = [
  ['verification_auto', 'auto', true],
  ['verification_apply_fix', 'fix', true],
  ['ironbee_bind_repository', 'bindRepository', true],
  ['ironbee_exclude_files', 'excludeFiles', true],
  ['ironbee_browser_devtools', 'browserDevtools', true],
  ['ironbee_backend_devtools', 'backendDevtools', false],
  ['ironbee_node_devtools', 'nodeDevtools', false],
  ['ironbee_python_devtools', 'pythonDevtools', false],
  ['ironbee_terminal_devtools', 'terminalDevtools', false],
  ['verbose', 'verbose', false],
];

function present(value) {
  return String(value == null ? '' : value).trim().length > 0;
}

function positiveInt(value) {
  const n = Number(String(value).trim());
  return Number.isInteger(n) && n > 0 ? n : null;
}

// ─── The mode ladder ─────────────────────────────────────────────────────────

const MODE_AUTO = 'auto';
const MODE_LOCAL = 'local';
const MODE_PLATFORM = 'platform';

/**
 * Picks where the verification runs, and says why in a sentence the step logs.
 *
 * Reads three things, all free: whether the repository is private (the event
 * payload says), the GitHub host the run is on, and whether an Anthropic
 * credential was supplied (the action's own configuration). Nothing is asked of
 * the platform, so the decision costs no round trip and no quota.
 *
 * The asymmetry it turns on: platform mode verifies a PUBLIC repository whether
 * or not the IronBee GitHub App is installed, because the run clones
 * unauthenticated when no installation covers the owner. A private repository
 * is the case that needs the App, and whether the App is there is the one thing
 * that cannot be checked for free — so a private repository goes to the engine
 * this action knows can run, when there is one.
 *
 * Off github.com there is no anonymous clone: the platform reads a repository
 * there only through the App registered for its host, so it counts as private
 * whatever its visibility. A missing `host` is github.com.
 */
function resolveMode({ verificationMode, hasAnthropicCredential, repositoryPrivate, host, deviceType }) {
  const requested = String(verificationMode || MODE_AUTO).trim().toLowerCase();

  if (requested !== MODE_AUTO && requested !== MODE_LOCAL && requested !== MODE_PLATFORM) {
    return {
      mode: null,
      reason: null,
      error: `verification_mode must be one of auto, local, platform (got '${requested}')`,
    };
  }
  // A device type has no local engine: the runner's agent would need the
  // device tools and a fix round this action does not have for it.
  if (present(deviceType)) {
    if (requested === MODE_LOCAL) {
      return {
        mode: null,
        reason: null,
        error: `verification_type ${deviceType} runs on the IronBee platform only, so verification_mode local `
          + 'is refused: set auto or platform',
      };
    }
    return {
      mode: MODE_PLATFORM,
      reason: requested === MODE_PLATFORM
        ? 'verification_mode: platform'
        : `auto: verification_type ${deviceType} runs on the IronBee platform only`,
    };
  }
  if (requested === MODE_LOCAL || requested === MODE_PLATFORM) {
    return { mode: requested, reason: `verification_mode: ${requested}` };
  }
  const offGithubCom = present(host) && String(host).trim().toLowerCase() !== GITHUB_COM;
  if (!repositoryPrivate && !offGithubCom) {
    return {
      mode: MODE_PLATFORM,
      reason: 'auto: the repository is public, so the platform can check it out',
    };
  }
  const why = offGithubCom
    ? `the repository is on ${String(host).trim()}, where the platform reads it only through the IronBee GitHub App,`
    : 'the repository is private';
  if (hasAnthropicCredential) {
    return {
      mode: MODE_LOCAL,
      reason: `auto: ${why} and an Anthropic credential is set — `
        + 'set verification_mode: platform if the IronBee GitHub App covers this repository',
    };
  }
  return {
    mode: MODE_PLATFORM,
    reason: `auto: ${why} and no Anthropic credential is set, `
      + 'so the platform is the only engine available',
  };
}

// ─── What is verified ────────────────────────────────────────────────────────

const TYPE_WEB = 'web';
const TYPE_API = 'api';
const TYPE_IOS = 'ios';
const TYPE_ANDROID = 'android';
const VERIFICATION_TYPES = [TYPE_WEB, TYPE_API, TYPE_IOS, TYPE_ANDROID];

/**
 * The types whose application is installed on a device of this runner rather
 * than reached at an address: built here, started by nothing, verified on the
 * platform only and never fixed.
 */
const DEVICE_TYPES = [TYPE_IOS, TYPE_ANDROID];

/**
 * The minutes a device's wait can add before the verification, at its bounds:
 * its boot's and its settle's, which every call in the wait keeps to.
 */
const DEVICE_WAIT_MINUTES = { [TYPE_IOS]: IOS_WAIT_MINUTES, [TYPE_ANDROID]: ANDROID_WAIT_MINUTES };

function isDeviceType(type) {
  return DEVICE_TYPES.includes(type);
}

/**
 * A web application, verified in a browser, an API, verified by calling it, or
 * an application on a device. The value is the CLI's own target word, so the
 * platform runs the harness for it. Empty is the declared default.
 */
function resolveVerificationType(value) {
  const requested = String(value == null ? '' : value).trim().toLowerCase();
  if (requested === '') {
    return { type: TYPE_WEB, error: null };
  }
  if (VERIFICATION_TYPES.includes(requested)) {
    return { type: requested, error: null };
  }
  return {
    type: null,
    error: `verification_type must be one of ${VERIFICATION_TYPES.join(', ')} (got '${String(value).trim()}')`,
  };
}

// ─── The target ──────────────────────────────────────────────────────────────

/**
 * Decides what gets verified, from the inputs a user already writes.
 *
 * A publicly routable `app_url` is verified directly. Anything else — a
 * loopback URL, or no URL at all with a start command — is an application that
 * exists only on this runner and is reached through the reverse tunnel.
 */
function resolveTarget({ appUrl, appStartCommand, appPort }) {
  const errors = [];
  const warnings = [];
  const declaredPort = present(appPort) ? positiveInt(appPort) : null;

  if (present(appPort) && declaredPort === null) {
    errors.push(`app_port must be a positive integer (got '${String(appPort).trim()}')`);
  }

  if (present(appUrl)) {
    const url = parseUrl(String(appUrl).trim());
    if (url === null) {
      errors.push(`app_url is not a URL: '${String(appUrl).trim()}'`);
      return { target: null, errors, warnings };
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      errors.push(`app_url must be http or https (got '${url.protocol}')`);
      return { target: null, errors, warnings };
    }
    if (!isNonRoutableHost(url.hostname)) {
      return { target: { kind: 'url', url: url.href }, errors, warnings };
    }

    // A tunnel, whose port comes from the URL when the URL names one. When it
    // does not, `app_port` is used rather than the scheme's default: a
    // `http://localhost` written without a port means "the app", not "port 80",
    // and starting the tunnel on 80 fails with a connection refused that points
    // nowhere.
    //
    // The URL wins when both name a port, and a disagreement is a warning
    // rather than an error. `app_port` carries no default, so reaching this
    // line means someone wrote both and they disagree — the URL is the more
    // specific statement, and it is the one that also decides the target.
    const urlPort = url.port === '' ? null : Number(url.port);
    if (urlPort !== null && declaredPort !== null && urlPort !== declaredPort) {
      warnings.push(
        `app_url names port ${String(urlPort)} and app_port is ${String(declaredPort)}; `
        + `tunnelling to ${String(urlPort)}, the one in the URL`,
      );
    }
    const port = urlPort !== null ? urlPort : declaredPort;
    if (port === null) {
      errors.push('app_url has no port and app_port is not set, so there is nothing to tunnel to');
      return { target: null, errors, warnings };
    }
    if (urlPort === null) {
      warnings.push(
        `app_url '${url.href}' names no port; tunnelling to app_port ${String(port)}`,
      );
    }
    return { target: { kind: 'tunnel', port }, errors, warnings };
  }

  if (present(appStartCommand)) {
    if (declaredPort === null) {
      errors.push('app_start_command is set but app_port is not, so there is nothing to tunnel to');
      return { target: null, errors, warnings };
    }
    return { target: { kind: 'tunnel', port: declaredPort }, errors, warnings };
  }

  errors.push(
    'no target: set app_url to a deployed URL, or app_start_command (with app_port) '
    + 'to start the application on this runner and verify it through a tunnel',
  );
  return { target: null, errors, warnings };
}

/** The inputs that describe an application reached at an address, which a device type does not have. */
const ADDRESS_TARGET_INPUTS = [
  { name: 'app_url', key: 'appUrl', fallback: '' },
  { name: 'app_port', key: 'appPort', fallback: '' },
  { name: 'app_start_command', key: 'appStartCommand', fallback: '' },
  { name: 'app_restart_command', key: 'appRestartCommand', fallback: '' },
  { name: 'app_logs_command', key: 'appLogsCommand', fallback: '' },
  { name: 'app_wait_seconds', key: 'appWaitSeconds', fallback: '' },
  { name: 'app_headers', key: 'headers', fallback: '' },
  { name: 'app_secret_headers', key: 'secretHeaders', fallback: '' },
];

/** The inputs that describe an application on a device, which no other type has, each with the types it applies to. */
const DEVICE_TARGET_INPUTS = [
  { name: 'app_path', key: 'appPath', fallback: '', types: DEVICE_TYPES },
  { name: 'app_id', key: 'appId', fallback: '', types: DEVICE_TYPES },
  { name: 'device_name', key: 'deviceName', fallback: '', types: DEVICE_TYPES },
  { name: 'device_image', key: 'deviceImage', fallback: 'google_apis', types: [TYPE_ANDROID] },
];

/**
 * A device type's target: the application `app_path` names, which the CLI
 * installs on the device, or the one `app_id` names, already on it. Nothing
 * is started, so an input that describes an address is refused rather than
 * ignored: a workflow carrying one was written for another type.
 */
function resolveDeviceTarget(input, type) {
  const errors = [];
  const named = ADDRESS_TARGET_INPUTS.filter((entry) => chosen(input, entry)).map((entry) => entry.name);
  if (named.length > 0) {
    errors.push(
      `verification_type ${type} installs the built application on a device of this runner and starts nothing, `
      + `so it takes none of the inputs of a web application or an API: ${named.join(', ')}`,
    );
  }
  const appPath = present(input.appPath) ? String(input.appPath).trim() : '';
  const appId = present(input.appId) ? String(input.appId).trim() : '';
  if (appPath === '' && appId === '') {
    errors.push(
      `verification_type ${type} needs app_path, the application app_build_command builds, `
      + 'or app_id, an application the device already has',
    );
  }
  // Checked here, before anything is installed, though only a boot reads it.
  if (type === TYPE_ANDROID) {
    const imageError = systemImageError(input.deviceImage);
    if (imageError !== null) {
      errors.push(imageError);
    }
  }
  errors.push(...deviceInputErrors(input, type));
  return { target: { kind: 'device', appPath, appId }, errors, warnings: [] };
}

/**
 * The device inputs this type was given and does not take, one refusal for
 * each set of types they apply to.
 */
function deviceInputErrors(input, type) {
  const refused = new Map();
  for (const entry of DEVICE_TARGET_INPUTS) {
    if (!entry.types.includes(type) && chosen(input, entry)) {
      const types = entry.types.join(' or ');
      refused.set(types, [...(refused.get(types) || []), entry.name]);
    }
  }
  return [...refused].map(([types, names]) => `these inputs apply to verification_type ${types} only: ${names.join(', ')}`);
}

/**
 * The CLI's options for the target, the same for a created job and a claimed
 * one. A device's simulator is added by the step that runs the CLI, since it
 * is known only once booted.
 */
function targetArgs(target, input) {
  if (target.kind === 'url') {
    return ['--url', target.url];
  }
  if (target.kind === 'device') {
    const args = [];
    if (target.appPath !== '') {
      args.push('--app', target.appPath);
    }
    if (target.appId !== '') {
      args.push('--app-id', target.appId);
    }
    return args;
  }
  const args = ['--port', String(target.port)];
  if (positiveInt(input.appWaitSeconds) !== null) {
    args.push('--app-wait', String(positiveInt(input.appWaitSeconds)));
  }
  return args;
}

// ─── The collector the verified application reports to ──────────────────────

/** The CLI's own default stage, the one an empty `ironbee_collector_url` means. */
const DEFAULT_COLLECTOR_URL = 'https://collector.service.ironbee.ai';

/**
 * The collector URL handed to the application's own commands, so a service
 * whose OTel collector reads `IRONBEE_COLLECTOR_URL` ships its traces and logs
 * to the stage the verification runs on. An empty input is resolved here rather
 * than passed through: the CLI treats empty as its default stage, but the
 * application has no such fallback and would simply not ship.
 */
function resolveCollectorUrl({ collectorUrl }) {
  if (present(collectorUrl)) {
    return String(collectorUrl).trim();
  }
  return DEFAULT_COLLECTOR_URL;
}

// ─── The console the report links into ───────────────────────────────────────

/** The last resort, matching the CLI's own. */
const DEFAULT_CONSOLE_HOST = 'console.ironbee.ai';

/**
 * Where the report's session links point.
 *
 * Derived from the collector when nobody named one, because the two always name
 * the same stage and only one of them has to be configured for the run to work
 * at all. Without the derivation a workflow that sets only its collector — the
 * one setting a non-production stage cannot omit — gets its events written to
 * that stage and its links built into production, so every link in the report
 * 404s and the report looks like the broken thing.
 *
 * The CLI infers its own service domain from an explicit collector URL the same
 * way. This mirrors that rule rather than sharing it, for the reason
 * `isNonRoutableHost` does: this repository has no dependencies.
 */
function resolveConsoleUrl({ consoleUrl, collectorUrl }) {
  if (present(consoleUrl)) {
    return String(consoleUrl).trim();
  }
  const url = parseUrl(String(collectorUrl == null ? '' : collectorUrl).trim());
  const host = url === null ? '' : url.hostname.toLowerCase();
  if (host.startsWith('collector.service.')) {
    return `console.${host.slice('collector.service.'.length)}`;
  }
  return DEFAULT_CONSOLE_HOST;
}

// ─── The repository binding ──────────────────────────────────────────────────

/**
 * The base a push is measured from, or '' for none.
 *
 * The event's own base first: a push can carry several commits, and only
 * `before` spans all of them. The parent spans the tip alone, so preferring it
 * would silently narrow a multi-commit push to its last commit — a gate that
 * reviews the last change and waves the ones before it through. One rule for
 * both engines, so a local run diffs what a platform run binds.
 */
function resolvePushBase({ beforeSha, baseUsable, baseEmpty, parentSha }) {
  if (baseUsable && !baseEmpty && present(beforeSha)) {
    return String(beforeSha).trim();
  }
  if (present(parentSha)) {
    return String(parentSha).trim();
  }
  return '';
}

/**
 * Binds the run to what changed, from the event rather than from the checkout.
 *
 * The CLI can derive a binding itself and, on a GitHub Actions checkout, is
 * right to decline: a `pull_request` run sits on a merge commit no remote has
 * seen. Deriving would leave the run with no changeset while the prompt asks
 * the agent to read one, so the event's own numbers are passed instead.
 *
 * `baseUsable` is decided by the caller (a lookup of the base SHA in the checkout),
 * because the first push of a branch reports an all-zero SHA and a force-push
 * can report one this checkout does not have — both of which are forty hex
 * characters and pass every shape check on the way to failing at the checkout.
 *
 * `parentSha` is the commit's own first parent, and it is what stands between a
 * base that says nothing and no changeset at all. Two things send a push there,
 * and both are the same loop: re-pushing a rewritten commit. Either the old tip
 * is orphaned and this checkout cannot resolve it (`baseUsable` false), or some
 * other ref still holds it and it resolves to a tree identical to the commit's
 * (`baseEmpty`) — a rewrite that changed no content, where "what this push
 * changed" is honestly nothing and binding it would leave the agent reviewing an
 * application instead of a change.
 *
 * `baseEmpty` is why this needs no input asking which base to use. An empty
 * changeset is not an answer, it is the base being the wrong one, and the parent
 * is strictly more to review rather than less — so nothing is traded away by
 * falling back on it, and nobody has to know to ask.
 */
function resolveRepoBinding({ eventName, prNumber, sha, beforeSha, baseUsable, baseEmpty, parentSha, bind }) {
  // Off means the run verifies the application and nothing else — no changeset,
  // no checkout. The case it exists for is a private repository the IronBee
  // GitHub App does not cover, where binding it fails the run at the agent's
  // front door with nothing verified.
  if (bind === false) {
    return ['--no-repo'];
  }
  // A comment measures the same thing a `pull_request` run does — the whole
  // pull request — and for the same reason takes the number rather than the
  // checkout: the comment's own event carries no commit at all, and `github.sha`
  // on it points at the default branch's tip, not at anything under review.
  if ((eventName === 'pull_request' || eventName === 'issue_comment') && present(prNumber)) {
    return ['--pr', String(prNumber).trim()];
  }
  if (eventName === 'push' && present(sha)) {
    const base = resolvePushBase({ beforeSha, baseUsable, baseEmpty, parentSha });
    if (base !== '') {
      return ['--commit', String(sha).trim(), '--base', base];
    }
    return ['--commit', String(sha).trim(), '--no-diff'];
  }
  // Every other event — a manual dispatch, a schedule — measures from the
  // commit's parent, the same base a push falls back to.
  //
  // It was `--no-diff` on the reasoning that a dispatch is about the branch as
  // it stands rather than about its last commit. That reads well and does not
  // survive contact with why anyone dispatches: re-running the verification on
  // the change that is already there — with fixing off, in local mode, after a
  // configuration change. A run with no changeset answers a different question
  // than the push it is repeating, and the difference is invisible in the
  // report.
  //
  // Nothing is traded for it. Against a branch whose tip is the change, the
  // parent is that change; against one whose tip is unrelated, it is a small
  // recent diff rather than nothing — still more to look at than a run told
  // only "here is a repository".
  if (present(sha) && present(parentSha)) {
    return ['--commit', String(sha).trim(), '--base', String(parentSha).trim()];
  }
  if (present(sha)) {
    return ['--commit', String(sha).trim(), '--no-diff'];
  }
  return [];
}

// ─── Budgets ─────────────────────────────────────────────────────────────────

/** The CLI's own default, mirrored so the floor is computed from real numbers. */
const DEFAULT_QUEUE_WAIT_MINUTES = 15;
/**
 * What a run needs beyond its budgets and a device's wait: the installs (an
 * emulator's and its image's included), the report, the fix round. A margin,
 * not a bound: an install takes what the network gives it.
 */
const OVERHEAD_MINUTES = 10;

/**
 * The `timeout-minutes` this configuration needs.
 *
 * Printed, never enforced: a composite action cannot read the job's own
 * timeout — GitHub exposes it in no context and no environment variable — so
 * the only thing that can be done about the failure mode (the step killed
 * mid-run, the job cancelled, and a platform failure blamed for it) is to say
 * the number up front, where it is visible before the failure rather than after.
 *
 * `verifications` is how many platform jobs the run can hold, not how many it
 * will. A configuration that can fix runs a second one against the repaired
 * application, and counting only the first understated the floor by a whole job
 * timeout — the printed number was below what the run needed, on exactly the
 * path that needs the most.
 */
function timeoutFloorMinutes({ jobTimeoutMinutes, verifications, deviceMinutes }) {
  const job = positiveInt(jobTimeoutMinutes);
  const runs = positiveInt(verifications) ?? 1;
  return DEFAULT_QUEUE_WAIT_MINUTES + runs * (job === null ? 60 : job) + OVERHEAD_MINUTES + (positiveInt(deviceMinutes) ?? 0);
}

// ─── Inputs that describe an agent that is not running ───────────────────────

const LOCAL_ONLY_INPUTS = [
  { name: 'claude_code_model', key: 'model', fallback: '' },
  { name: 'claude_code_max_turns', key: 'maxTurns', fallback: '100' },
  { name: 'claude_code_args', key: 'claudeArgs', fallback: '' },
  { name: 'ironbee_browser_devtools', key: 'browserDevtools', fallback: 'true' },
  { name: 'ironbee_backend_devtools', key: 'backendDevtools', fallback: 'false' },
  { name: 'ironbee_node_devtools', key: 'nodeDevtools', fallback: 'false' },
  { name: 'ironbee_python_devtools', key: 'pythonDevtools', fallback: 'false' },
  { name: 'ironbee_terminal_devtools', key: 'terminalDevtools', fallback: 'false' },
  { name: 'ironbee_extra_config', key: 'extraConfig', fallback: '' },
];

// ─── Inputs that describe a job that is not being created ────────────────────

const PLATFORM_ONLY_INPUTS = [
  { name: 'ironbee_bind_repository', key: 'bindRepository', fallback: 'true' },
  { name: 'ironbee_job_timeout_minutes', key: 'jobTimeoutMinutes', fallback: '' },
  { name: 'ironbee_project', key: 'project', fallback: '' },
  { name: 'ironbee_environment', key: 'environment', fallback: '' },
  { name: 'app_restart_command', key: 'appRestartCommand', fallback: '' },
  { name: 'app_logs_command', key: 'appLogsCommand', fallback: '' },
  { name: 'app_wait_seconds', key: 'appWaitSeconds', fallback: '' },
  { name: 'app_headers', key: 'headers', fallback: '' },
  { name: 'app_secret_headers', key: 'secretHeaders', fallback: '' },
];

/**
 * Whether a workflow author actually chose this value.
 *
 * Compared against the declared default rather than tested for presence,
 * because an input with a default is *always* present: a step reads `'100'` for
 * `claude_code_max_turns` whether the workflow named it or not. Presence alone
 * would put every defaulted input in every warning, which trains the reader to
 * ignore the line the one time it names something they typed.
 */
function chosen(input, entry) {
  const raw = String(input[entry.key] == null ? '' : input[entry.key]).trim();
  return raw.length > 0 && raw.toLowerCase() !== entry.fallback;
}

/**
 * Warns rather than ignoring, in both directions.
 *
 * Each mode runs one engine and reads one half of these inputs. A workflow
 * carrying the other half is describing something that is not happening — and
 * the two halves are worth the same warning, because "I set a job timeout and
 * the run ignored it" is exactly as confusing as "I set a model and the run
 * ignored it".
 */
function unusedInputWarnings(mode, input) {
  const [entries, sentence] = mode === MODE_PLATFORM
    ? [LOCAL_ONLY_INPUTS, 'configure the agent that runs on this runner and do nothing in platform mode']
    : [PLATFORM_ONLY_INPUTS, 'configure the platform verification job and do nothing in local mode'];
  const named = entries.filter((entry) => chosen(input, entry)).map((entry) => entry.name);
  if (named.length === 0) {
    return [];
  }
  return [`these inputs ${sentence}: ${named.join(', ')}`];
}

/**
 * `Name: value` per line, blanks and comments dropped.
 *
 * Lines rather than a JSON object because a workflow author writes these by
 * hand in YAML, where a nested JSON string is a quoting problem and a list of
 * lines is not. The CLI takes the same `Name: value` shape, so nothing is
 * reformatted on the way through.
 */
function parseHeaders(raw) {
  return String(raw == null ? '' : raw)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#') && line.includes(':'));
}

// ─── A pull request from a fork ──────────────────────────────────────────────

/**
 * What a fork pull request's run still lacks to be verified by claim: the run
 * proves itself to the platform, which creates the job on the repository's own
 * account. Empty means it claims. Each entry is said to the workflow's author
 * as what would make it work.
 */
function forkClaimNeeds({ eventName, ironbeeApiKey, serverUrl, target, appStartCommand, appPath, verificationType, verificationMode }) {
  const needs = [];
  if (eventName !== 'pull_request') {
    needs.push(`the pull_request event (this run is ${eventName || 'another event'})`);
  }
  // A run that holds a key holds a secret the fork's code can read, so it is
  // not one the claim was made for.
  if (present(ironbeeApiKey)) {
    needs.push('no ironbee_api_key in the run');
  }
  const { host, flavor } = githubHost(serverUrl);
  if (flavor !== 'github_com') {
    needs.push(`a run on github.com (this one is on ${host})`);
  }
  if (isDeviceType(verificationType)) {
    // Installed from this run's own build, or the claim would verify whatever
    // the device already has rather than the pull request.
    if (!present(appPath)) {
      needs.push('app_path, so the run installs the application it builds');
    }
  } else {
    if (target === null || target.kind !== 'tunnel') {
      needs.push('the application on this runner, reached through the tunnel (app_port and no app_url, or a localhost app_url)');
    }
    // Started by this action, or nothing would serve the tunnel: the claim is
    // made, and the run then fails at the start.
    if (!present(appStartCommand)) {
      needs.push('app_start_command, so the action starts the application');
    }
  }
  const requested = String(verificationMode || MODE_AUTO).trim().toLowerCase();
  if (requested !== MODE_AUTO && requested !== MODE_PLATFORM) {
    needs.push(`verification_mode auto or platform (it is ${requested})`);
  }
  return needs;
}

/**
 * The inputs a claimed job takes nothing from, named when the workflow set
 * them. The platform fixes the job: the repository's own project, no
 * environment, no headers, bound to the pull request, and no fix round.
 */
function claimIgnoredInputs(input, flags, hasAnthropicCredential) {
  const named = [];
  if (present(input.project)) {
    named.push('ironbee_project');
  }
  if (present(input.environment)) {
    named.push('ironbee_environment');
  }
  if (flags.bindRepository === false) {
    named.push('ironbee_bind_repository');
  }
  if (present(input.headers)) {
    named.push('app_headers');
  }
  if (present(input.secretHeaders)) {
    named.push('app_secret_headers');
  }
  // On by default, and without a credential it fixes nothing anyway: named
  // only where it would have fixed.
  if (flags.fix && hasAnthropicCredential) {
    named.push('verification_apply_fix');
  }
  return named;
}

// ─── The plan ────────────────────────────────────────────────────────────────

/**
 * The events `verification_auto` does NOT switch off: someone asked for these
 * ones in as many words. A comment carries the command, and a dispatch is a
 * person pressing a button — "automatic" describes neither.
 */
const EXPLICIT_EVENTS = ['issue_comment', 'workflow_dispatch'];

/**
 * A run that was configured not to happen: no mode, no target, no error.
 *
 * Every step of the action is conditioned on `mode`, so an empty one is what
 * makes the rest of the run a no-op — including the gate, which is why the job
 * ends green rather than on an unverified pass.
 *
 * What this CANNOT do is give back the caller's own steps. A checkout, an image
 * build and a dependency install have already run by the time an action's first
 * step does, and nothing inside one can reach back before it. The `if:` on the
 * job is what costs nothing; this is what makes it optional.
 */
function skippedPlan(skipReason) {
  return {
    ok: true,
    skipped: true,
    skipReason,
    mode: null,
    modeReason: '',
    target: null,
    needsApp: false,
    claim: false,
    verificationType: '',
    canFix: false,
    fixRefused: false,
    fixUnsupported: false,
    verbose: false,
    excludeFiles: false,
    consoleUrl: '',
    collectorUrl: '',
    diffBase: '',
    timeoutFloorMinutes: 0,
    cliArgs: [],
    warnings: [],
    errors: [],
  };
}

function resolvePlan(input) {
  const errors = [];
  const warnings = [];

  // Parsed before anything reads one, so a typo in any of them is named in the
  // same run as every other error rather than one deploy at a time.
  const flags = {};
  for (const [name, key, fallback] of BOOLEAN_INPUTS) {
    flags[key] = parseBoolean(name, input[key], fallback, errors);
  }

  // Before every other check, and before any credential is required: a run that
  // is not going to happen must not also complain about how it was configured.
  //
  // A comment on a plain issue has no pull request to verify, and nothing about
  // it is looked up. Only an explicit answer lets a comment through.
  if (input.eventName === 'issue_comment' && !truthy(input.commentOnPullRequest)) {
    return skippedPlan('this comment is on an issue, not a pull request');
  }
  // A comment the parser did not read as the command asked for nothing. The
  // workflow's own filter is a prefix match, so `/ironbee-verify.` gets this far.
  if (input.eventName === 'issue_comment' && !truthy(input.commandMatched)) {
    return skippedPlan('this comment is not the verification command');
  }
  if (!flags.auto && !EXPLICIT_EVENTS.includes(String(input.eventName || ''))) {
    return skippedPlan(
      `verification_auto is off, and ${input.eventName || 'this event'} is not a run anyone asked for by name`,
    );
  }

  const hasAnthropicCredential = present(input.anthropicApiKey) || present(input.claudeCodeOauthToken);
  const repositoryPrivate = truthy(input.repositoryPrivate);

  // Read first: the target, the mode, the claim and the fix round depend on it.
  const { type: verificationType, error: typeError } = resolveVerificationType(input.verificationType);
  if (typeError) {
    errors.push(typeError);
  }
  const device = isDeviceType(verificationType);

  // Read before the credential checks: whether a fork claims depends on it.
  const { target, errors: targetErrors, warnings: targetWarnings } = device
    ? resolveDeviceTarget(input, verificationType)
    : resolveTarget({
      appUrl: input.appUrl,
      appStartCommand: input.appStartCommand,
      appPort: input.appPort,
    });
  if (!device) {
    targetErrors.push(...deviceInputErrors(input, verificationType));
  }

  // A fork's run holds no secret, so the platform verifies it by claim: the
  // run proves itself, and the job is created on the repository's own account.
  const isFork = truthy(input.isFork);
  const claimInput = {
    serverUrl: input.serverUrl,
    target,
    appStartCommand: input.appStartCommand,
    appPath: input.appPath,
    verificationType,
    verificationMode: input.verificationMode,
  };
  const forkNeeds = isFork
    ? forkClaimNeeds({ ...claimInput, eventName: input.eventName, ironbeeApiKey: input.ironbeeApiKey })
    : [];
  const claim = isFork && forkNeeds.length === 0;

  if (!present(input.ironbeeApiKey) && !claim) {
    errors.push('ironbee_api_key is required');
  }

  // A comment run holds the secrets, so only an explicit "not a fork" lets it
  // through: an empty answer means the lookup never ran.
  const forkAnswer = String(input.isFork == null ? '' : input.isFork).trim().toLowerCase();
  if (input.eventName === 'issue_comment'
      && !BOOLEAN_TRUE.includes(forkAnswer) && !BOOLEAN_FALSE.includes(forkAnswer)) {
    errors.push('could not tell whether this pull request comes from a fork, and a comment run holds '
      + 'this repository\'s secrets — refusing rather than building code of unknown origin');
  }

  // A fork that cannot claim is refused by its own cause, with what would make
  // it work, rather than as an empty key on a workflow that sets one.
  if (isFork && !claim) {
    // Two different reasons, and stating the wrong one would be worse than
    // saying nothing. A `pull_request` run on a fork holds no secret, so only a
    // claim can verify it. A comment run DOES hold them — it is the base
    // repository's own event — which is precisely why the fork's code must not
    // be built and started here.
    if (input.eventName === 'issue_comment') {
      // The pull request's own run differs from this one in its event and its
      // key alone, so it is pointed to only when it could claim.
      const ownRunClaims = forkClaimNeeds({ ...claimInput, eventName: 'pull_request', ironbeeApiKey: '' }).length === 0;
      errors.push('this pull request comes from a fork, and a comment run holds this repository\'s secrets — '
        + 'building and starting a fork\'s code here would hand them to whoever opened it'
        + (ownRunClaims
          ? '; the pull request\'s own pull_request run verifies it without secrets, so re-run that run instead'
          : ''));
    } else {
      errors.push('this is a pull request from a fork, which is verified only by a claim from a run that holds no secret; '
        + `that needs ${forkNeeds.join(', ')}`);
    }
  }

  // Off github.com the repository counts as private, so a scheduled run's
  // visibility read that failed there cannot make it public. Both engines
  // verify a web application or an API, and a device type has the platform alone.
  const resolved = resolveMode({
    verificationMode: input.verificationMode,
    hasAnthropicCredential,
    repositoryPrivate,
    host: githubHost(input.serverUrl).host,
    deviceType: device ? verificationType : '',
  });
  if (resolved.error) {
    errors.push(resolved.error);
  }
  // A claim runs on the platform, the one engine a run without secrets has.
  const mode = claim ? MODE_PLATFORM : resolved.mode;
  const reason = claim
    ? 'a pull request from a fork, whose run holds no secret: the platform verifies it by claim, '
      + 'on the repository\'s own project, when that project verifies pull requests from forks'
    : resolved.reason;

  if (mode === MODE_LOCAL && !hasAnthropicCredential) {
    errors.push('local verification needs anthropic_api_key or claude_code_oauth_token');
  }

  errors.push(...targetErrors);
  warnings.push(...targetWarnings);

  if (mode !== null) {
    warnings.push(...unusedInputWarnings(mode, input));
  }
  if (claim) {
    const ignored = claimIgnoredInputs(input, flags, hasAnthropicCredential);
    if (ignored.length > 0) {
      warnings.push(
        'a pull request from a fork is verified on the repository\'s own project, bound to the pull request, '
        + `with no environment, no headers and no fix round — these inputs do nothing here: ${ignored.join(', ')}`,
      );
    }
  }

  // A tunnel target's traffic reaches the application over a pipe from this
  // runner; nothing in that path could apply a header, so accepting one would
  // store a value that is never sent. A claim sends none, and its warning says so.
  if (mode === MODE_PLATFORM && target !== null && target.kind === 'tunnel' && !claim
      && (present(input.headers) || present(input.secretHeaders))) {
    errors.push('headers apply to a deployed URL only; a tunnel target passes no layer that could add them');
  }

  // On a comment run the command decides, and the setting is a ceiling rather
  // than a default: a repository that turned fixing off has made a decision
  // about commits landing on its branches, and a comment is not the place to
  // reverse it. Off by default the other way too — the person asked for a
  // verification, and a run that also commits is not what they typed.
  const commandFix = truthy(input.commandFix);
  const fix = input.eventName === 'issue_comment' ? flags.fix && commandFix : flags.fix;
  if (input.eventName === 'issue_comment' && commandFix && !flags.fix) {
    warnings.push(
      '--fix was asked for, but fixing is switched off for this repository — '
      + 'the run will verify and report, and fix nothing',
    );
  }
  // Gate-only is a legitimate configuration, not a failure: the verification
  // still runs and still decides the merge. Saying so is what stops it reading
  // as a broken setup. A claimed run never fixes: its token cannot push, and
  // the claim's own warning names the setting.
  //
  // A device type never fixes either, whatever the credential: the
  // verification after a fix would need the application built and installed
  // again, so a fix would be kept without ever having been built. The report
  // says so wherever fixing is on, and no credential would change it, so the
  // missing one is not named.
  const canFix = fix && hasAnthropicCredential && !claim && !device;
  const fixUnsupported = device && fix && !claim;
  if (mode === MODE_PLATFORM && fix && !hasAnthropicCredential && !claim && !device) {
    warnings.push(
      'fix is enabled but no Anthropic credential is set — the run will verify and report, and fix nothing',
    );
  }
  // A comment's --fix that this workflow does not apply, for whichever reason:
  // the report says so, or the author waits for commits that are not coming.
  const fixRefused = input.eventName === 'issue_comment' && commandFix && !canFix;

  // Started by this action only for a platform tunnel run. A deployed URL was
  // started by whoever deployed it, and in local mode the agent starts the
  // application itself from `app_start_command` in its prompt — starting it
  // here too would put two of them on one port.
  const needsApp = mode === MODE_PLATFORM && target !== null && target.kind === 'tunnel';

  const cliArgs = [];
  if (claim) {
    // The platform fixes the job's project, environment, headers and binding,
    // and the CLI refuses those flags in claim mode.
    cliArgs.push(...targetArgs(target, input));
    if (positiveInt(input.jobTimeoutMinutes) !== null) {
      cliArgs.push('--timeout', String(positiveInt(input.jobTimeoutMinutes) * 60));
    }
    if (present(input.prNumber)) {
      cliArgs.push('--pr', String(input.prNumber).trim());
    }
    cliArgs.push('--json');
  } else if (mode === MODE_PLATFORM && target !== null) {
    cliArgs.push(...targetArgs(target, input));
    for (const header of parseHeaders(input.headers)) {
      cliArgs.push('--header', header);
    }
    if (present(input.project)) {
      cliArgs.push('--project', String(input.project).trim());
    }
    if (present(input.environment)) {
      cliArgs.push('--environment', String(input.environment).trim());
    }
    if (positiveInt(input.jobTimeoutMinutes) !== null) {
      cliArgs.push('--timeout', String(positiveInt(input.jobTimeoutMinutes) * 60));
    }
    cliArgs.push(...resolveRepoBinding({
      bind: flags.bindRepository,
      eventName: input.eventName,
      prNumber: input.prNumber,
      sha: input.sha,
      beforeSha: input.beforeSha,
      baseUsable: truthy(input.baseUsable),
      baseEmpty: truthy(input.baseEmpty),
      parentSha: input.parentSha,
    }));
    cliArgs.push('--json');
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    mode,
    modeReason: reason,
    verificationType,
    target,
    cliArgs,
    claim,
    canFix,
    fixRefused,
    fixUnsupported,
    needsApp,
    // Two verifications whenever a fix round can run and there is something to
    // restart: the first, then one against the repaired application.
    // A device run may wait for its device at the wait's bounds. Whether the
    // action boots one is known only on the runner, so every such run counts it.
    timeoutFloorMinutes: timeoutFloorMinutes({
      jobTimeoutMinutes: input.jobTimeoutMinutes,
      verifications: canFix && needsApp ? 2 : 1,
      deviceMinutes: DEVICE_WAIT_MINUTES[verificationType] ?? 0,
    }),
    // Normalised here and read back as step outputs, rather than compared
    // against `'true'` in each step's own `if:`. The comparison is a third
    // boolean vocabulary — narrower than this file's and narrower than the
    // config step's — so `verbose: on` would enable the flag in one place and
    // not the other, with nothing anywhere saying why.
    verbose: flags.verbose,
    excludeFiles: flags.excludeFiles,
    consoleUrl: resolveConsoleUrl({ consoleUrl: input.consoleUrl, collectorUrl: input.collectorUrl }),
    collectorUrl: resolveCollectorUrl({ collectorUrl: input.collectorUrl }),
    // The base a local run's prompt diffs a push against.
    diffBase: input.eventName === 'push'
      ? resolvePushBase({
        beforeSha: input.beforeSha,
        baseUsable: truthy(input.baseUsable),
        baseEmpty: truthy(input.baseEmpty),
        parentSha: input.parentSha,
      })
      : '',
  };
}

// ─── The shell entry point ───────────────────────────────────────────────────

function readInput() {
  return {
    verificationMode: process.env.INPUT_VERIFICATION_MODE,
    verificationType: process.env.INPUT_VERIFICATION_TYPE,
    anthropicApiKey: process.env.INPUT_ANTHROPIC_API_KEY,
    claudeCodeOauthToken: process.env.INPUT_CLAUDE_CODE_OAUTH_TOKEN,
    ironbeeApiKey: process.env.INPUT_IRONBEE_API_KEY,
    repositoryPrivate: process.env.REPOSITORY_PRIVATE,
    serverUrl: process.env.SERVER_URL,
    isFork: process.env.IS_FORK,
    eventName: process.env.EVENT_NAME,
    prNumber: process.env.PR_NUMBER,
    sha: process.env.COMMIT_SHA,
    beforeSha: process.env.BEFORE_SHA,
    baseUsable: process.env.BASE_USABLE,
    baseEmpty: process.env.BASE_EMPTY,
    parentSha: process.env.PARENT_SHA,
    appUrl: process.env.INPUT_APP_URL,
    appStartCommand: process.env.INPUT_APP_START_COMMAND,
    appPort: process.env.INPUT_APP_PORT,
    appRestartCommand: process.env.INPUT_APP_RESTART_COMMAND,
    appLogsCommand: process.env.INPUT_APP_LOGS_COMMAND,
    appWaitSeconds: process.env.INPUT_APP_WAIT_SECONDS,
    appPath: process.env.INPUT_APP_PATH,
    appId: process.env.INPUT_APP_ID,
    deviceName: process.env.INPUT_DEVICE_NAME,
    deviceImage: process.env.INPUT_DEVICE_IMAGE,
    project: process.env.INPUT_IRONBEE_PROJECT,
    environment: process.env.INPUT_IRONBEE_ENVIRONMENT,
    consoleUrl: process.env.INPUT_IRONBEE_CONSOLE_URL,
    collectorUrl: process.env.INPUT_IRONBEE_COLLECTOR_URL,
    bindRepository: process.env.INPUT_IRONBEE_BIND_REPOSITORY,
    jobTimeoutMinutes: process.env.INPUT_IRONBEE_JOB_TIMEOUT_MINUTES,
    headers: process.env.INPUT_APP_HEADERS,
    secretHeaders: process.env.INPUT_APP_SECRET_HEADERS,
    fix: process.env.INPUT_VERIFICATION_APPLY_FIX,
    commandFix: process.env.COMMAND_FIX,
    commandMatched: process.env.COMMAND_MATCHED,
    commentOnPullRequest: process.env.COMMENT_ON_PULL_REQUEST,
    model: process.env.INPUT_CLAUDE_CODE_MODEL,
    maxTurns: process.env.INPUT_CLAUDE_CODE_MAX_TURNS,
    claudeArgs: process.env.INPUT_CLAUDE_CODE_ARGS,
    browserDevtools: process.env.INPUT_IRONBEE_BROWSER_DEVTOOLS,
    backendDevtools: process.env.INPUT_IRONBEE_BACKEND_DEVTOOLS,
    nodeDevtools: process.env.INPUT_IRONBEE_NODE_DEVTOOLS,
    pythonDevtools: process.env.INPUT_IRONBEE_PYTHON_DEVTOOLS,
    terminalDevtools: process.env.INPUT_IRONBEE_TERMINAL_DEVTOOLS,
    excludeFiles: process.env.INPUT_IRONBEE_EXCLUDE_FILES,
    extraConfig: process.env.INPUT_IRONBEE_EXTRA_CONFIG,
    verbose: process.env.INPUT_VERBOSE,
    auto: process.env.INPUT_VERIFICATION_AUTO,
  };
}

/**
 * Multi-line values use the delimiter form. `cli_args` is written one argument
 * per line rather than as a single string: an argument can contain a space (a
 * project name, a URL with one), and re-splitting a joined string in shell is
 * how such a value silently becomes two arguments.
 *
 * `--secret-header` is deliberately NOT in here. A step output is written to a
 * file on the runner and survives the step, and a secret has no business in
 * one — so those arguments are emitted on demand instead, straight into the
 * step that runs the command ({@link emitSecretHeaderArgs}).
 */
function writeOutputs(plan) {
  const outputs = [
    ['mode', plan.mode || ''],
    ['verification_type', plan.verificationType || ''],
    ['target_kind', plan.target ? plan.target.kind : ''],
    ['target_port', plan.target && plan.target.kind === 'tunnel' ? String(plan.target.port) : ''],
    ['needs_app', plan.needsApp ? 'true' : 'false'],
    ['claim', plan.claim ? 'true' : 'false'],
    ['can_fix', plan.canFix ? 'true' : 'false'],
    ['fix_refused', plan.fixRefused ? 'true' : 'false'],
    ['fix_unsupported', plan.fixUnsupported ? 'true' : 'false'],
    ['verbose', plan.verbose ? 'true' : 'false'],
    ['exclude_files', plan.excludeFiles ? 'true' : 'false'],
    ['console_url', plan.consoleUrl],
    ['collector_url', plan.collectorUrl],
    ['diff_base', plan.diffBase],
    ['timeout_floor_minutes', String(plan.timeoutFloorMinutes)],
  ];
  let body = outputs.map(([key, value]) => `${key}=${value}\n`).join('');
  body += `cli_args<<IRONBEE_EOF\n${plan.cliArgs.join('\n')}\nIRONBEE_EOF\n`;

  const file = process.env.GITHUB_OUTPUT;
  if (file) {
    fs.appendFileSync(file, body);
  } else {
    process.stdout.write(body);
  }
}

/**
 * The `--secret-header` arguments, one per line, on stdout.
 *
 * A second entry point rather than part of the plan: this output carries the
 * caller's secret, so it goes directly into the step that consumes it and is
 * never written to a step output, where it would outlive the step in a file on
 * the runner.
 */
function emitSecretHeaderArgs(claim) {
  // A fork's claim sends no header anywhere: the platform fixes the job.
  if (claim) {
    return;
  }
  const lines = [];
  for (const header of parseHeaders(process.env.INPUT_APP_SECRET_HEADERS)) {
    lines.push('--secret-header', header);
  }
  if (lines.length > 0) {
    process.stdout.write(`${lines.join('\n')}\n`);
  }
}

/**
 * Every configured header, plain and secret, one `Name: value` per line on
 * stdout — the shape `curl -H @-` reads. For the reachability check, which has
 * to send what the run will send; never written to a step output, for the
 * reason above.
 */
function emitHeaderLines(claim) {
  // Nor to a probe of the application, for the same reason.
  if (claim) {
    return;
  }
  const lines = [
    ...parseHeaders(process.env.INPUT_APP_HEADERS),
    ...parseHeaders(process.env.INPUT_APP_SECRET_HEADERS),
  ];
  if (lines.length > 0) {
    process.stdout.write(`${lines.join('\n')}\n`);
  }
}

function main() {
  // The step passes the plan's `claim` output as `--claim=<value>`.
  const claim = process.argv.includes('--claim=true');
  if (process.argv.includes('--secret-header-args')) {
    emitSecretHeaderArgs(claim);
    return;
  }
  if (process.argv.includes('--header-lines')) {
    emitHeaderLines(claim);
    return;
  }

  const plan = resolvePlan(readInput());

  if (plan.skipped) {
    console.log(`::notice::IronBee verification skipped — ${plan.skipReason}`);
    writeOutputs(plan);
    return;
  }

  for (const warning of plan.warnings) {
    console.log(`::warning::${warning}`);
  }
  for (const error of plan.errors) {
    console.log(`::error::${error}`);
  }
  if (!plan.ok) {
    process.exitCode = 1;
    return;
  }

  console.log(`IronBee verification mode: ${plan.mode} — ${plan.modeReason}`);
  if (plan.verificationType === TYPE_API) {
    console.log(plan.mode === MODE_LOCAL
      ? 'Verifying an API, by calling it: the backend DevTools are on, the browser DevTools off, and no browser is installed'
      : 'Verifying an API, by calling it');
  }
  if (plan.target.kind === 'url') {
    console.log(`Target: ${plan.target.url}`);
  } else if (plan.target.kind === 'device') {
    const application = plan.target.appPath !== ''
      ? `the application built at ${plan.target.appPath}`
      : `the application ${plan.target.appId}, already on the device`;
    console.log(`Target: ${application}, on a device of this runner, through a reverse tunnel`);
  } else {
    console.log(`Target: the application on port ${String(plan.target.port)}, through a reverse tunnel`);
  }
  if (plan.fixUnsupported) {
    console.log(`No fix round for verification_type ${plan.verificationType}: the run reports, and fixes nothing`);
  }
  console.log(
    `This configuration needs timeout-minutes of at least ${String(plan.timeoutFloorMinutes)} `
    + 'on the job that runs it.',
  );

  writeOutputs(plan);
}

module.exports = {
  resolvePlan,
  parseBoolean,
  resolveConsoleUrl,
  resolveCollectorUrl,
  parseHeaders,
  emitSecretHeaderArgs,
  emitHeaderLines,
  resolveMode,
  resolveVerificationType,
  resolveTarget,
  resolveDeviceTarget,
  isDeviceType,
  DEVICE_TYPES,
  resolveRepoBinding,
  resolvePushBase,
  isNonRoutableHost,
  timeoutFloorMinutes,
  forkClaimNeeds,
};

if (require.main === module) {
  main();
}
