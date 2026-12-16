'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  chooseSimulator, needsBoot, isQuick, servicesToQuiet, quietSimulator, boot, wait, main, WAIT_BOUND_MINUTES,
} = require('../scripts/ios-simulator.js');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'ios-simulator.js');

const RUNTIME = 'com.apple.CoreSimulator.SimRuntime.iOS-';
const TYPE = 'com.apple.CoreSimulator.SimDeviceType.';

function deviceType(name, productFamily = 'iPhone') {
  return { name, identifier: `${TYPE}${name.replace(/[ ()]+/g, '-')}`, productFamily };
}

function runtime(id, version, names, extra = {}) {
  return {
    identifier: `${RUNTIME}${id}`,
    version,
    name: `iOS ${version}`,
    isAvailable: true,
    supportedDeviceTypes: names.map((name) => (name.startsWith('iPad') ? deviceType(name, 'iPad') : deviceType(name))),
    ...extra,
  };
}

function device(udid, name, state = 'Shutdown', typeName = name) {
  return { udid, name, state, isAvailable: true, deviceTypeIdentifier: deviceType(typeName).identifier };
}

/**
 * What `xcrun simctl list -j` answers on a runner with three iOS runtimes: an
 * older one, the newest general one, and a newer one made for the Duo alone,
 * beside an unavailable one and a watchOS one, which are never taken.
 */
function listing(devices = {}) {
  return {
    devicetypes: [],
    runtimes: [
      runtime('18-5', '18.5', ['iPhone 16', 'iPhone 16 Pro', 'iPhone 16e', 'iPad Air 11-inch (M3)']),
      runtime('27-2-iPhone19-4', '27.2', ['iPhone Duo']),
      runtime('26-2', '26.2', ['iPhone 11', 'iPhone 17 Pro', 'iPhone 17', 'iPhone Air', 'iPhone 16e', 'iPad Pro 13-inch (M5)']),
      runtime('27-0', '27.0', ['iPhone 18'], { isAvailable: false }),
      { identifier: 'com.apple.CoreSimulator.SimRuntime.watchOS-11-5', version: '11.5', name: 'watchOS 11.5', isAvailable: true, supportedDeviceTypes: [] },
    ],
    devices,
    pairs: {},
  };
}

// ─── Which simulator ─────────────────────────────────────────────────────────

test('choice: unnamed, the newest plain iPhone of the newest runtime that has one, and not the Duo\'s runtime', () => {
  const choice = chooseSimulator(listing(), '');
  assert.equal(choice.error, null);
  assert.equal(choice.name, 'iPhone 17');
  assert.equal(choice.os, 'iOS 26.2');
  assert.deepEqual(choice.create, { deviceType: `${TYPE}iPhone-17`, runtime: `${RUNTIME}26-2` });
  assert.equal(choice.udid, '');
  assert.equal(choice.state, 'Shutdown');
});

test('choice: a simulator of the chosen model is reused, a booted one first, one of the model\'s name next', () => {
  const devices = {
    [`${RUNTIME}26-2`]: [
      device('A-PRO', 'iPhone 17 Pro'),
      device('B-RENAMED', 'Build phone', 'Shutdown', 'iPhone 17'),
      device('C-PLAIN', 'iPhone 17'),
    ],
  };
  assert.equal(chooseSimulator(listing(devices), '').udid, 'C-PLAIN');
  devices[`${RUNTIME}26-2`][1].state = 'Booted';
  const booted = chooseSimulator(listing(devices), '');
  assert.equal(booted.udid, 'B-RENAMED');
  assert.equal(booted.state, 'Booted');
  assert.equal(booted.create, null);
  // An unavailable one, or one of another runtime, is not reused.
  const elsewhere = {
    [`${RUNTIME}26-2`]: [{ ...device('D-GONE', 'iPhone 17'), isAvailable: false }],
    [`${RUNTIME}18-5`]: [device('E-OLD', 'iPhone 17')],
  };
  assert.notEqual(chooseSimulator(listing(elsewhere), '').create, null);
});

test('choice: named, the newest runtime that offers that simulator', () => {
  const only = chooseSimulator(listing(), 'iPhone 16');
  assert.equal(only.os, 'iOS 18.5');
  assert.deepEqual(only.create, { deviceType: `${TYPE}iPhone-16`, runtime: `${RUNTIME}18-5` });

  const both = chooseSimulator(listing(), ' iPhone 16e ');
  assert.equal(both.os, 'iOS 26.2');
  assert.equal(both.name, 'iPhone 16e');

  // The Duo is offered by its own runtime alone, so naming it takes that one.
  const duo = chooseSimulator(listing(), 'iPhone Duo');
  assert.equal(duo.os, 'iOS 27.2');
  assert.deepEqual(duo.create, { deviceType: `${TYPE}iPhone-Duo`, runtime: `${RUNTIME}27-2-iPhone19-4` });

  const ipad = chooseSimulator(listing(), 'iPad Pro 13-inch (M5)');
  assert.equal(ipad.error, null);
  assert.equal(ipad.os, 'iOS 26.2');
});

// A self-hosted Mac may keep a simulator of its own name.
test('choice: a name no runtime offers may be a simulator\'s own', () => {
  const devices = { [`${RUNTIME}18-5`]: [device('CI-1', 'CI phone', 'Shutdown', 'iPhone 16')] };
  const choice = chooseSimulator(listing(devices), 'CI phone');
  assert.equal(choice.error, null);
  assert.equal(choice.udid, 'CI-1');
  assert.equal(choice.os, 'iOS 18.5');
  assert.equal(choice.create, null);
});

test('choice: an unknown name is refused, with the iPhones the runner offers', () => {
  const choice = chooseSimulator(listing(), 'iPhone 99');
  assert.equal(choice.error,
    'no iOS runtime of this runner\'s Xcode offers a simulator named "iPhone 99", and no simulator has that name. '
    + 'The iPhones it offers: iPhone Duo, iPhone 11, iPhone 17 Pro, iPhone 17, iPhone Air, iPhone 16e, iPhone 16, iPhone 16 Pro');
});

test('choice: a runner with no iOS runtime, or no iPhone, is refused', () => {
  assert.match(chooseSimulator({ runtimes: [] }, '').error, /has no iOS simulator runtime/);
  assert.match(chooseSimulator({}, 'iPhone 17').error, /has no iOS simulator runtime/);
  assert.match(chooseSimulator({ runtimes: [runtime('26-2', '26.2', ['iPad Pro 13-inch (M5)'])] }, '').error,
    /offers an iPhone simulator: name one in device_name/);
});

// With nothing plain anywhere, an iPhone of the newest runtime is still taken.
test('choice: unnamed with no plain iPhone, the highest-numbered iPhone', () => {
  const choice = chooseSimulator({ runtimes: [runtime('26-2', '26.2', ['iPhone Air', 'iPhone 16e', 'iPhone 17 Pro'])] }, '');
  assert.equal(choice.name, 'iPhone 17 Pro');
  const duoOnly = chooseSimulator({ runtimes: [runtime('27-2-iPhone19-4', '27.2', ['iPhone Duo'])] }, '');
  assert.equal(duoOnly.name, 'iPhone Duo');
});

// A runtime's version read from its identifier when the answer leaves it out.
test('choice: a runtime without a version is ordered by its identifier', () => {
  const older = runtime('18-5', '', ['iPhone 16']);
  const newer = runtime('26-2', '', ['iPhone 17']);
  delete older.name;
  const choice = chooseSimulator({ runtimes: [older, newer] }, '');
  assert.equal(choice.name, 'iPhone 17');
  assert.equal(chooseSimulator({ runtimes: [older] }, '').os, 'iOS 18.5');
});

test('choice: a booting simulator is not booted again', () => {
  assert.equal(needsBoot('Shutdown'), true);
  assert.equal(needsBoot('Booted'), false);
  assert.equal(needsBoot('Booting'), false);
});

// ─── The boot and the wait ───────────────────────────────────────────────────

/** A stand-in for `xcrun`: each `simctl <verb>` answers as `answers` says, and every call is kept. */
function fakeXcrun(answers) {
  const calls = [];
  const run = (args) => {
    calls.push(args.join(' '));
    const answer = answers[args[1]] || {};
    return { status: 0, stdout: '', stderr: '', timedOut: false, ...answer };
  };
  return { run, calls };
}

/** Runs `fn` with the step's output file and the log captured. */
function captured(fn) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'simulator-')), 'output');
  fs.writeFileSync(file, '');
  const saved = process.env.GITHUB_OUTPUT;
  const log = console.log;
  const printed = [];
  process.env.GITHUB_OUTPUT = file;
  console.log = (line) => {
    printed.push(String(line));
  };
  try {
    const ok = fn();
    return { ok, printed: printed.join('\n'), outputs: fs.readFileSync(file, 'utf8') };
  } finally {
    console.log = log;
    if (saved === undefined) {
      delete process.env.GITHUB_OUTPUT;
    } else {
      process.env.GITHUB_OUTPUT = saved;
    }
  }
}

test('boot: a simulator of the model is made, its boot started, and the outputs written', () => {
  const xcrun = fakeXcrun({ list: { stdout: JSON.stringify(listing()) }, create: { stdout: 'NEW-UDID\n' } });
  const result = captured(() => boot({ DEVICE_NAME: '' }, xcrun.run));
  assert.equal(result.ok, true);
  assert.deepEqual(xcrun.calls, [
    'simctl list -j',
    `simctl create iPhone 17 ${TYPE}iPhone-17 ${RUNTIME}26-2`,
    'simctl boot NEW-UDID',
  ]);
  assert.equal(result.outputs, 'udid=NEW-UDID\nname=iPhone 17\nos=iOS 26.2\nbooted=true\n');
  assert.match(result.printed, /^Booting the iPhone 17 simulator on iOS 26\.2 \(NEW-UDID\); the build runs meanwhile$/m);
});

test('boot: one already booted is used as it is, and is not shut down at the end', () => {
  const devices = { [`${RUNTIME}26-2`]: [device('KEPT', 'iPhone 17', 'Booted')] };
  const xcrun = fakeXcrun({ list: { stdout: JSON.stringify(listing(devices)) } });
  const result = captured(() => boot({ DEVICE_NAME: 'iPhone 17' }, xcrun.run));
  assert.equal(result.ok, true);
  assert.deepEqual(xcrun.calls, ['simctl list -j']);
  assert.equal(result.outputs, 'udid=KEPT\nname=iPhone 17\nos=iOS 26.2\nbooted=false\n');
});

// Booted, or being booted, by someone else between the list and the boot: used,
// and left running, as one listed so is.
test('boot: a boot refused because it is booted or booting already is no failure', () => {
  for (const state of ['Booted', 'Booting']) {
    const devices = { [`${RUNTIME}26-2`]: [device('RACE', 'iPhone 17')] };
    const xcrun = fakeXcrun({
      list: { stdout: JSON.stringify(listing(devices)) },
      boot: { status: 149, stderr: `An error was encountered processing the command (domain=com.apple.CoreSimulator.SimError, code=405):\nUnable to boot device in current state: ${state}\n` },
    });
    const result = captured(() => boot({}, xcrun.run));
    assert.equal(result.ok, true, state);
    assert.equal(result.outputs, 'udid=RACE\nname=iPhone 17\nos=iOS 26.2\nbooted=false\n', state);
  }

  // A state it is still to be booted from is a failure.
  const shutting = fakeXcrun({
    list: { stdout: JSON.stringify(listing({ [`${RUNTIME}26-2`]: [device('RACE', 'iPhone 17')] })) },
    boot: { status: 149, stderr: 'Unable to boot device in current state: Shutting Down\n' },
  });
  const refused = captured(() => boot({}, shutting.run));
  assert.equal(refused.ok, false);
  assert.match(refused.printed, /^::error::could not boot the iPhone 17 simulator on iOS 26\.2 \(RACE\): Unable to boot device in current state: Shutting Down$/m);
});

test('boot: each failure is named, and writes no output', () => {
  const failures = [
    [{ list: { status: 72, stderr: 'xcrun: error: unable to find utility "simctl"' } },
      /^::error::xcrun simctl list failed: xcrun: error: unable to find utility "simctl"\. An ios verification runs on a macOS runner with Xcode$/m],
    [{ list: { stdout: 'not json' } }, /^::error::xcrun simctl list answered something that is not JSON$/m],
    [{ list: { stdout: JSON.stringify(listing()) }, create: { status: 1, stderr: 'Invalid device type' } },
      /^::error::could not create the iPhone 17 simulator on iOS 26\.2: Invalid device type$/m],
    [{ list: { stdout: JSON.stringify(listing()) }, create: { stdout: 'NEW' }, boot: { status: 1, stderr: 'Unable to boot: disk full' } },
      /^::error::could not boot the iPhone 17 simulator on iOS 26\.2 \(NEW\): Unable to boot: disk full$/m],
    [{ list: { timedOut: true, status: null } }, /^::error::xcrun simctl list failed: it did not answer in time/m],
  ];
  for (const [answers, said] of failures) {
    const result = captured(() => boot({ DEVICE_NAME: '' }, fakeXcrun(answers).run));
    assert.equal(result.ok, false, String(said));
    assert.match(result.printed, said);
    assert.equal(result.outputs, '');
  }
  const unknown = fakeXcrun({ list: { stdout: JSON.stringify(listing()) } });
  const refused = captured(() => boot({ DEVICE_NAME: 'iPhone 99' }, unknown.run));
  assert.equal(refused.ok, false);
  assert.match(refused.printed, /^::error::no iOS runtime of this runner's Xcode offers a simulator named "iPhone 99"/m);
  assert.deepEqual(unknown.calls, ['simctl list -j']);
});

test('wait: waits for the boot to finish, booting one that never started', () => {
  const xcrun = fakeXcrun({});
  const result = captured(() => wait('NEW-UDID', xcrun.run));
  assert.equal(result.ok, true);
  assert.deepEqual(xcrun.calls, ['simctl bootstatus NEW-UDID -b']);
  assert.match(result.printed, /^The simulator NEW-UDID has booted \(waited \d+ s for it\)$/m);

  const failed = captured(() => wait('NEW-UDID', fakeXcrun({ bootstatus: { status: 1, stdout: 'Monitoring boot status for iPhone 17 (NEW-UDID).\n', stderr: 'Device failed to boot\n' } }).run));
  assert.equal(failed.ok, false);
  assert.match(failed.printed, /^::error::the simulator NEW-UDID did not finish booting: Device failed to boot$/m);

  const none = fakeXcrun({});
  const nothing = captured(() => wait('', none.run));
  assert.equal(nothing.ok, false);
  assert.match(nothing.printed, /^::error::no simulator to wait for/m);
  assert.deepEqual(none.calls, []);
});

// ─── The settle ──────────────────────────────────────────────────────────────

const SPAWN = 'simctl spawn NEW-UDID launchctl print system';
const DISPLAYS = /^devicectl device info displays --device NEW-UDID --json-output \S+ironbee-settle-NEW-UDID\.json --quiet$/;

/**
 * An `xcrun` whose every call takes time on a clock that only it and `sleep`
 * move. `rounds` is what each settle round's two probes take, in ms, the last
 * round repeated; a probe given as `null` does not answer in time.
 */
function timedXcrun(rounds) {
  const calls = [];
  let now = 0;
  let probes = 0;
  const run = (args, timeoutMs) => {
    calls.push(args.join(' '));
    if (args[1] === 'bootstatus') {
      now += 4_000;
      return { status: 0, stdout: '', stderr: '', timedOut: false };
    }
    const round = rounds[Math.min(Math.floor(probes / 2), rounds.length - 1)];
    const took = round[probes % 2];
    probes += 1;
    now += took === null ? timeoutMs : took;
    return { status: took === null ? null : 0, stdout: '', stderr: '', timedOut: took === null };
  };
  const clock = {
    now: () => now,
    sleep: (ms) => {
      now += ms;
    },
  };
  return { run, calls, clock };
}

test('settle: a round is quick when its slowest probe took under 2 s', () => {
  assert.equal(isQuick(0), true);
  assert.equal(isQuick(1_999), true);
  assert.equal(isQuick(2_000), false);
  // The boot's 600 s and the settle's 420 s, which the plan's timeout floor adds.
  assert.equal(WAIT_BOUND_MINUTES, 17);
});

test('wait: one the action booted is waited for until three rounds in a row are quick', () => {
  // A quick round in a busy stretch does not count: the slow one after it starts the count again.
  const xcrun = timedXcrun([[1_500, 14_000], [800, 300], [900, null], [400, 300]]);
  const result = captured(() => wait('NEW-UDID', xcrun.run, { booted: true, clock: xcrun.clock }));
  assert.equal(result.ok, true);
  assert.equal(xcrun.calls[0], 'simctl bootstatus NEW-UDID -b');
  const probes = xcrun.calls.slice(1);
  assert.equal(probes.length, 12);
  probes.forEach((call, at) => {
    if (at % 2 === 0) {
      assert.equal(call, SPAWN);
    } else {
      assert.match(call, DISPLAYS);
    }
  });
  // 15.5 s, 1.1 s, 10.9 s and three rounds of 0.7 s, with five pauses of 5 s between them.
  assert.equal(result.printed,
    'The simulator NEW-UDID has booted (waited 4 s for it) and settled 55 s later (its commands took up to 14.0 s meanwhile)');
});

test('wait: a runner at rest settles in three rounds', () => {
  const xcrun = timedXcrun([[600, 300]]);
  const result = captured(() => wait('NEW-UDID', xcrun.run, { booted: true, clock: xcrun.clock }));
  assert.equal(result.ok, true);
  assert.equal(xcrun.calls.length, 1 + 6);
  assert.match(result.printed, /and settled 13 s later \(its commands took up to 0\.6 s meanwhile\)$/);
});

// What a probe answers is not read: an Xcode without the command refuses as fast.
test('wait: a probe that fails fast is a quick one', () => {
  const xcrun = timedXcrun([[600, 300]]);
  const failing = (args, timeoutMs) => ({ ...xcrun.run(args, timeoutMs), ...(args[0] === 'devicectl' ? { status: 64, stderr: 'unknown subcommand' } : {}) });
  const result = captured(() => wait('NEW-UDID', failing, { booted: true, clock: xcrun.clock }));
  assert.equal(result.ok, true);
  assert.equal(xcrun.calls.length, 1 + 6);
});

test('wait: a runner still busy after 420 s goes on with a warning', () => {
  const xcrun = timedXcrun([[1_000, 9_000]]);
  const result = captured(() => wait('NEW-UDID', xcrun.run, { booted: true, clock: xcrun.clock }));
  assert.equal(result.ok, true);
  assert.match(result.printed, /^The simulator NEW-UDID has booted \(waited 4 s for it\)$/m);
  assert.match(result.printed,
    /^::warning::the runner's Xcode commands still took up to 9\.0 s after 420 s: the run goes on, and a call on the device may not answer in time$/m);
  // A round of 10 s and a pause of 5 s, until 420 s have passed.
  assert.equal(xcrun.calls.length, 1 + 2 * 28);
});

// Every probe gets at most what is left of the 420 s, so a slow one ends the
// settle at its bound, which the plan's timeout floor counts, not past it.
test('wait: slow probes never take the settle past its bound', () => {
  const xcrun = timedXcrun([[1_000, null]]);
  const result = captured(() => wait('NEW-UDID', xcrun.run, { booted: true, clock: xcrun.clock }));
  assert.equal(result.ok, true);
  assert.match(result.printed, /^::warning::the runner's Xcode commands still took up to 10\.0 s after 420 s/m);
  // The boot's 4 s, then the settle's 420 s.
  assert.equal(xcrun.clock.now(), 4_000 + 420_000);
});

// A probe cut short at the bound took little time, and is still no quick answer.
test('wait: a probe cut short at the bound is no quick one', () => {
  // Busy rounds for 408.9 s, two quick ones, and a third whose first probe the bound cuts off after 1.1 s.
  const xcrun = timedXcrun([...Array(29).fill([9_100, 0]), [0, 0], [0, 0], [null, 0]]);
  const result = captured(() => wait('NEW-UDID', xcrun.run, { booted: true, clock: xcrun.clock }));
  assert.equal(result.ok, true);
  assert.match(result.printed, /^::warning::the runner's Xcode commands still took up to 9\.1 s after 420 s/m);
  assert.doesNotMatch(result.printed, /settled/);
});

test('wait: one the action did not boot is not waited for further', () => {
  const xcrun = timedXcrun([[9_000, 9_000]]);
  const result = captured(() => wait('NEW-UDID', xcrun.run, { booted: false, clock: xcrun.clock }));
  assert.equal(result.ok, true);
  assert.deepEqual(xcrun.calls, ['simctl bootstatus NEW-UDID -b']);
  assert.equal(result.printed, 'The simulator NEW-UDID has booted (waited 4 s for it)');
});

// ─── The quiet ───────────────────────────────────────────────────────────────

/** What `launchctl list` answers in a simulator: services to stop among ones an application may call. */
const SERVICES = [
  'PID\tStatus\tLabel',
  '-\t0\tcom.apple.searchd',
  '412\t0\tcom.apple.apsd',
  '415\t0\tcom.apple.assistantd',
  '-\t0\tcom.apple.calaccessd',
  '-\t0\tcom.apple.healthd',
  '431\t0\tcom.apple.mediaanalysisd',
  '-\t0\tcom.apple.cloudd',
  '433\t0\tcom.apple.searchd',
  '-\t0\tUIKitApplication:com.apple.Spotlight[6cae][rb-legacy]',
  '',
].join('\n');

const STOPPED = ['com.apple.searchd', 'com.apple.assistantd', 'com.apple.mediaanalysisd'];
const BOOTED = 'simctl bootstatus NEW-UDID';
const LIST_SERVICES = 'simctl spawn NEW-UDID launchctl list';
const STOP_SERVICES = 'xargs -P 4 -n 1 xcrun simctl spawn NEW-UDID launchctl remove';
const SPOTLIGHT_OFF = 'sudo -n mdutil -a -i off';
const STILL = { now: () => 0, sleep: () => {} };

/** A stand-in for the runner's own commands: what is run, what is started, and what the run was given. */
function fakeHost({ stop = {}, start = { error: null } } = {}) {
  const ran = [];
  const started = [];
  const inputs = [];
  return {
    ran,
    started,
    inputs,
    run(command, args, { input } = {}) {
      ran.push([command, ...args].join(' '));
      inputs.push(input);
      return { status: 0, stdout: '', stderr: '', timedOut: false, ...stop };
    },
    start(command, args, logFile) {
      started.push({ command: [command, ...args].join(' '), logFile });
      return start;
    },
  };
}

function quieted(answers, host) {
  const xcrun = fakeXcrun(answers);
  const result = captured(() => quietSimulator('NEW-UDID', xcrun.run, host, STILL));
  return { ...result, calls: xcrun.calls };
}

test('quiet: only the services a verification does not use are named, each once, and none an application may call', () => {
  assert.deepEqual(servicesToQuiet(SERVICES), STOPPED);
  assert.deepEqual(servicesToQuiet(''), []);
  assert.deepEqual(servicesToQuiet(undefined), []);
});

test('quiet: once the simulator has booted its services are stopped, a few at a time', () => {
  const host = fakeHost();
  const result = quieted({ spawn: { stdout: SERVICES } }, host);
  assert.deepEqual(result.calls, [BOOTED, LIST_SERVICES]);
  assert.deepEqual(host.ran, [STOP_SERVICES]);
  assert.deepEqual(host.inputs, [`${STOPPED.join('\n')}\n`]);
  assert.equal(result.printed, 'Stopped 3 of the simulator\'s background services that a verification does not use, in 0 s');
});

test('quiet: a boot, a list or a stop that fails is said, and nothing more is done', () => {
  const unbooted = fakeHost();
  const first = quieted({ bootstatus: { status: 1, stderr: 'Device failed to boot\n' } }, unbooted);
  assert.equal(first.printed, 'The simulator\'s background services stay running: it did not finish booting: Device failed to boot');
  assert.deepEqual(first.calls, [BOOTED]);
  assert.deepEqual(unbooted.ran, []);

  const unlisted = fakeHost();
  const second = quieted({ spawn: { status: 1, stderr: 'no such process\n' } }, unlisted);
  assert.equal(second.printed, 'The simulator\'s background services stay running: launchctl list said no such process');
  assert.deepEqual(unlisted.ran, []);

  const none = fakeHost();
  const third = quieted({ spawn: { stdout: 'PID\tStatus\tLabel\n-\t0\tcom.apple.apsd\n' } }, none);
  assert.equal(third.printed, 'The simulator\'s background services stay running: it has none of those a verification does not use');
  assert.deepEqual(none.ran, []);

  const unstopped = fakeHost({ stop: { status: 123, stderr: 'Could not find service\n' } });
  const fourth = quieted({ spawn: { stdout: SERVICES } }, unstopped);
  assert.equal(fourth.printed, 'Not all 3 of the simulator\'s background services that a verification does not use were stopped, '
    + 'in 0 s: Could not find service');
});

test('quiet: the boot starts it beside the build, for a simulator the action booted, and waits for nothing', () => {
  const listed = { list: { stdout: JSON.stringify(listing()) }, create: { stdout: 'NEW-UDID\n' } };
  const hosted = fakeHost();
  const result = captured(() => boot({ DEVICE_NAME: '', RUNNER_ENVIRONMENT: 'github-hosted', RUNNER_TEMP: '/tmp/runner' },
    fakeXcrun(listed).run, hosted));
  assert.equal(result.ok, true);
  assert.deepEqual(hosted.ran, []);
  assert.deepEqual(hosted.started, [
    { command: SPOTLIGHT_OFF, logFile: '/tmp/runner/ironbee-quiet-simulator.log' },
    { command: `${process.execPath} ${SCRIPT} quiet NEW-UDID`, logFile: '/tmp/runner/ironbee-quiet-simulator.log' },
  ]);
  assert.match(result.printed, /^Turning Spotlight indexing off on this runner, which is thrown away after the job$/m);
  assert.match(result.printed, /^Once it has booted, the simulator's background services that a verification does not use are stopped /m);
  assert.match(result.printed, /IRONBEE_KEEP_SIMULATOR_SERVICES=true keeps them$/m);

  // A self-hosted runner's Spotlight is its own.
  const own = fakeHost();
  const quiet = captured(() => boot({ DEVICE_NAME: '', RUNNER_ENVIRONMENT: 'self-hosted' }, fakeXcrun(listed).run, own));
  assert.deepEqual(own.started.map((one) => one.command), [`${process.execPath} ${SCRIPT} quiet NEW-UDID`]);
  assert.doesNotMatch(quiet.printed, /Spotlight/);

  const kept = fakeHost();
  const asked = captured(() => boot({ DEVICE_NAME: '', IRONBEE_KEEP_SIMULATOR_SERVICES: 'true' }, fakeXcrun(listed).run, kept));
  assert.deepEqual(kept.started, []);
  assert.doesNotMatch(asked.printed, /background services/);

  // One booted before the action is left as it is.
  const devices = { [`${RUNTIME}26-2`]: [device('KEPT', 'iPhone 17', 'Booted')] };
  const others = fakeHost();
  captured(() => boot({ DEVICE_NAME: 'iPhone 17', RUNNER_ENVIRONMENT: 'github-hosted' },
    fakeXcrun({ list: { stdout: JSON.stringify(listing(devices)) } }).run, others));
  assert.deepEqual(others.started.map((one) => one.command), [SPOTLIGHT_OFF]);

  const refusing = fakeHost({ start: { error: 'it did not start' } });
  const refused = captured(() => boot({ DEVICE_NAME: '', RUNNER_ENVIRONMENT: 'github-hosted' }, fakeXcrun(listed).run, refusing));
  assert.equal(refused.ok, true);
  assert.match(refused.printed, /^Spotlight indexing stays on, on this runner: it did not start$/m);
  assert.match(refused.printed, /^The simulator's background services stay running: it did not start$/m);
  assert.match(refused.outputs, /^booted=true$/m);
});

test('quiet: the wait prints what it said, when it said anything', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'quiet-log-'));
  const said = path.join(folder, 'said.log');
  fs.writeFileSync(said, '\tIndexing disabled.\nStopped 3 of the simulator\'s background services\n');
  const xcrun = timedXcrun([[1_000, 1_000]]);
  const result = captured(() => wait('NEW-UDID', xcrun.run, { booted: true, quietLog: said, clock: xcrun.clock }));
  assert.equal(result.ok, true);
  assert.match(result.printed, /^::group::What quieted the runner and the simulator while the application built\nIndexing disabled\.\nStopped 3 of the simulator's background services\n::endgroup::$/m);

  for (const quietLog of [path.join(folder, 'none.log'), null]) {
    const silent = timedXcrun([[1_000, 1_000]]);
    const nothing = captured(() => wait('NEW-UDID', silent.run, { booted: true, quietLog, clock: silent.clock }));
    assert.equal(nothing.ok, true);
    assert.doesNotMatch(nothing.printed, /::group::/);
  }
});

test('quiet: the entry point stops the services, and is no failure when it cannot', () => {
  const host = fakeHost();
  const xcrun = fakeXcrun({ spawn: { stdout: SERVICES } });
  assert.equal(captured(() => main(['quiet', 'NEW-UDID'], {}, xcrun.run, host)).ok, true);
  assert.deepEqual(host.ran, [STOP_SERVICES]);
  const failing = fakeXcrun({ bootstatus: { status: 1, stderr: 'Device failed to boot\n' } });
  assert.equal(captured(() => main(['quiet', 'NEW-UDID'], {}, failing.run, fakeHost())).ok, true);
});

// ─── The entry points, as the steps run them ─────────────────────────────────

/** A stub `xcrun` on PATH: it notes every call, lists `listed`, makes `MADE-UDID`, and fails `failing` with 1. */
function stubXcrun(listed, failing = '') {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'xcrun-stub-'));
  const calls = path.join(bin, 'calls');
  const list = path.join(bin, 'list.json');
  fs.writeFileSync(list, JSON.stringify(listed));
  fs.writeFileSync(path.join(bin, 'xcrun'), [
    '#!/usr/bin/env bash',
    `printf '%s\\n' "$*" >> '${calls}'`,
    `if [ "$2" = '${failing}' ]; then echo "simctl $2 failed" >&2; exit 1; fi`,
    `case "$2" in list) cat '${list}' ;; create) echo MADE-UDID ;; esac`,
    '',
  ].join('\n'), { mode: 0o755 });
  return { bin, calls: () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8') : '') };
}

function entry(args, xcrun, env = {}) {
  const output = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'simulator-out-')), 'output');
  fs.writeFileSync(output, '');
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { PATH: `${xcrun.bin}${path.delimiter}${process.env.PATH}`, GITHUB_OUTPUT: output, ...env },
  });
  return { status: result.status, stdout: result.stdout, outputs: fs.readFileSync(output, 'utf8') };
}

test('entry: boot and wait run simctl, write the outputs, and exit 1 on a failure', () => {
  const xcrun = stubXcrun(listing());
  // The quieting would run beside this test, and its calls land in the list at any time.
  const booted = entry(['boot'], xcrun, { DEVICE_NAME: 'iPhone 16', IRONBEE_KEEP_SIMULATOR_SERVICES: 'true' });
  assert.equal(booted.status, 0, booted.stdout);
  assert.equal(booted.outputs, 'udid=MADE-UDID\nname=iPhone 16\nos=iOS 18.5\nbooted=true\n');
  const waited = entry(['wait', 'MADE-UDID'], xcrun);
  assert.equal(waited.status, 0, waited.stdout);
  assert.equal(xcrun.calls(), [
    'simctl list -j',
    `simctl create iPhone 16 ${TYPE}iPhone-16 ${RUNTIME}18-5`,
    'simctl boot MADE-UDID',
    'simctl bootstatus MADE-UDID -b',
    '',
  ].join('\n'));

  const broken = stubXcrun(listing(), 'bootstatus');
  const refused = entry(['wait', 'MADE-UDID'], broken);
  assert.equal(refused.status, 1);
  assert.match(refused.stdout, /^::error::the simulator MADE-UDID did not finish booting: simctl bootstatus failed$/m);

  assert.equal(entry(['reboot'], xcrun).status, 1);
});
