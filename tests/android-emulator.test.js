'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  parseDevices,
  chooseDevice,
  emulatorPort,
  systemImageError,
  systemImagePackage,
  runnerArch,
  packageDir,
  freeablePaths,
  emulatorArgs,
  loadOf,
  isSettled,
  isEmulator,
  prepare,
  wait,
  WAIT_BOUND_MINUTES,
} = require('../scripts/android-emulator.js');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'android-emulator.js');
const SDK = '/usr/local/lib/android/sdk';
const ADB = `${SDK}/platform-tools/adb`;
const SDKMANAGER = `${SDK}/cmdline-tools/latest/bin/sdkmanager`;
const AVDMANAGER = `${SDK}/cmdline-tools/latest/bin/avdmanager`;
const IMAGE = 'system-images;android-34;google_apis;x86_64';

function listing(...lines) {
  return ['* daemon not running; starting now at tcp:5037', '* daemon started successfully', 'List of devices attached', ...lines, '', '']
    .join('\n');
}

// ─── Which device ────────────────────────────────────────────────────────────

test('devices: adb\'s list is read, its daemon notes and blank lines left out', () => {
  assert.deepEqual(parseDevices(listing('emulator-5554\tdevice', 'emulator-5556\toffline', 'R58M\tunauthorized')), [
    { serial: 'emulator-5554', state: 'device' },
    { serial: 'emulator-5556', state: 'offline' },
    { serial: 'R58M', state: 'unauthorized' },
  ]);
  assert.deepEqual(parseDevices(listing()), []);
  assert.deepEqual(parseDevices(''), []);
});

test('choice: the single emulator online is used, and none online means the action boots one', () => {
  assert.deepEqual(chooseDevice(parseDevices(listing('emulator-5554\tdevice')), ''), { error: null, serial: 'emulator-5554', online: true });
  assert.deepEqual(chooseDevice([], ' '), { error: null, serial: '', online: false });
  // One still booting, or one adb may not use, is not online.
  assert.equal(chooseDevice(parseDevices(listing('emulator-5554\toffline', 'R58M\tunauthorized')), '').online, false);

  const several = chooseDevice(parseDevices(listing('emulator-5554\tdevice', 'emulator-5556\tdevice')), '');
  assert.equal(several.error, 'several emulators are online (emulator-5554, emulator-5556): name one in device_name');
  assert.deepEqual(chooseDevice(parseDevices(listing('emulator-5554\tdevice', 'emulator-5556\tdevice')), 'emulator-5556'),
    { error: null, serial: 'emulator-5556', online: true });
});

// The CLI's bridge serves an emulator alone: a phone or an `adb connect`
// address online beside it is passed over, and one alone means a boot.
test('choice: only an emulator counts, whatever else is online', () => {
  const beside = parseDevices(listing('R58M\tdevice', 'emulator-5556\tdevice', '192.168.1.5:5555\tdevice'));
  assert.deepEqual(chooseDevice(beside, ''), { error: null, serial: 'emulator-5556', online: true });
  assert.deepEqual(chooseDevice(parseDevices(listing('R58M\tdevice', '192.168.1.5:5555\tdevice')), ''),
    { error: null, serial: '', online: false });
  for (const serial of ['R58M', '192.168.1.5:5555', 'Pixel_6', 'emulator-55']) {
    assert.equal(isEmulator(serial), false, serial);
    assert.equal(chooseDevice(beside, serial).error, `device_name ${serial} is not an emulator's serial, and only an emulator `
      + 'is verified on: name one such as emulator-5554, or leave it empty and the action boots an emulator', serial);
  }
  assert.equal(isEmulator('emulator-5554'), true);
});

// A named emulator is one online already: only those have a serial before the job.
test('choice: a named emulator must be online, and is never booted', () => {
  const missing = chooseDevice(parseDevices(listing('emulator-5554\tdevice')), 'emulator-5560');
  assert.equal(missing.error, 'adb on this runner lists no device emulator-5560, only emulator-5554 (device). device_name names an '
    + 'emulator that is online already, by its serial: leave it empty and the action boots an emulator');
  assert.match(chooseDevice([], 'emulator-5554').error, /lists no device emulator-5554, only none\./);
  assert.equal(chooseDevice(parseDevices(listing('emulator-5554\toffline')), 'emulator-5554').error,
    'the device emulator-5554 is offline, not online: start it before the action and wait until adb lists it as a device');
});

test('port: the first console port no listed emulator holds', () => {
  assert.equal(emulatorPort([]), 5554);
  assert.equal(emulatorPort(parseDevices(listing('emulator-5554\toffline', 'emulator-5556\tdevice', 'R58M\tdevice'))), 5558);
  const full = [];
  for (let port = 5554; port <= 5584; port += 2) {
    full.push({ serial: `emulator-${String(port)}`, state: 'offline' });
  }
  assert.equal(emulatorPort(full), null);
});

// ─── Which image ─────────────────────────────────────────────────────────────

test('image: a tag is on API 34 for the runner\'s architecture, and a whole package is taken as it is', () => {
  assert.deepEqual(systemImagePackage('', 'X64'), { package: IMAGE, error: null });
  assert.deepEqual(systemImagePackage(' google_apis_playstore ', 'X64'),
    { package: 'system-images;android-34;google_apis_playstore;x86_64', error: null });
  assert.deepEqual(systemImagePackage('google_atd', 'arm64'), { package: 'system-images;android-34;google_atd;arm64-v8a', error: null });
  assert.deepEqual(systemImagePackage('system-images;android-35;google_apis;x86_64', 'ARM64'),
    { package: 'system-images;android-35;google_apis;x86_64', error: null });
  assert.match(systemImagePackage('google_atd', 'ARM').error, /the image tag google_atd has no ABI for this runner's architecture \(ARM\)/);
  assert.equal(systemImageError(''), null);
  assert.match(systemImageError('system-images;android-34'), /^device_image must be a system image's tag/);
  assert.equal(systemImagePackage('a b', 'X64').package, '');
});

test('image: the runner\'s architecture, from the runner or else from Node', () => {
  assert.equal(runnerArch({ RUNNER_ARCH: 'ARM64' }, 'x64'), 'ARM64');
  assert.equal(runnerArch({}, 'x64'), 'X64');
  assert.equal(runnerArch({}, 'arm64'), 'ARM64');
  assert.equal(packageDir(SDK, IMAGE), `${SDK}/system-images/android-34/google_apis/x86_64`);
});

// ─── The runner and the emulator ─────────────────────────────────────────────

test('disk: toolchains are removed on a GitHub-hosted runner only, and only those there', () => {
  const all = () => true;
  assert.deepEqual(freeablePaths({ RUNNER_ENVIRONMENT: 'github-hosted' }, all), ['/opt/ghc', '/usr/local/.ghcup', '/opt/hostedtoolcache/CodeQL']);
  assert.deepEqual(freeablePaths({ RUNNER_ENVIRONMENT: 'github-hosted' }, (candidate) => candidate.includes('CodeQL')), ['/opt/hostedtoolcache/CodeQL']);
  assert.deepEqual(freeablePaths({ RUNNER_ENVIRONMENT: 'self-hosted' }, all), []);
  assert.deepEqual(freeablePaths({}, all), []);
  // What the application's build may still need is never on the list.
  for (const kept of [`${SDK}/ndk`, '/usr/share/dotnet']) {
    assert.ok(!freeablePaths({ RUNNER_ENVIRONMENT: 'github-hosted' }, all).includes(kept), kept);
  }
});

test('emulator: the runner\'s cores, 3 GB of memory, a 2 GB data partition, and no window or snapshot', () => {
  assert.deepEqual(emulatorArgs({ port: 5554, cores: 4 }), [
    '-avd', 'ironbee', '-port', '5554', '-no-window', '-no-audio', '-no-boot-anim', '-gpu', 'swiftshader_indirect',
    '-no-snapshot', '-memory', '3072', '-cores', '4', '-partition-size', '2048',
  ]);
  assert.equal(emulatorArgs({ port: 5556, cores: 0 })[13], '1');
});

test('settle: the guest\'s one-minute load, under 3', () => {
  assert.equal(loadOf('2.91 7.40 5.12 3/1287 4410\n'), 2.91);
  assert.equal(loadOf(''), null);
  assert.equal(loadOf('error: closed'), null);
  assert.equal(isSettled(2.99), true);
  assert.equal(isSettled(3), false);
  assert.equal(isSettled(null), false);
  // The boot's 300 s and the settle's 420 s, which the plan's timeout floor adds.
  assert.equal(WAIT_BOUND_MINUTES, 12);
});

// ─── The steps, on a runner the tests stand in for ───────────────────────────

/**
 * A runner: `answers` per command, keyed by the program's base name and its
 * first argument (`adb devices`, `sudo tee`, `sdkmanager emulator`); a list of
 * answers is given out in turn. Every call is noted, and the clock moves only
 * when the step sleeps or a command says it took time, a command killed at its
 * timeout taking that long and answering nothing. /dev/kvm opens once udev has
 * settled, unless `udevWorks` is false.
 */
function fakeSystem({ answers = {}, files = [], unwritable = [], kvmOpen = true, udevWorks = true, platform = 'linux', cores = 2, free = [20, 26] } = {}) {
  const calls = [];
  const appended = [];
  const started = [];
  const made = [];
  const present = new Set([ADB, SDKMANAGER, AVDMANAGER, `${SDK}/emulator`, '/dev/kvm', ...files]);
  let clock = 0;
  let kvm = kvmOpen;
  const frees = [...free];
  const given = {};
  return {
    calls,
    appended,
    started,
    made,
    platform,
    arch: 'x64',
    cores,
    user: () => 'runner',
    run(command, args, options = {}) {
      const base = path.basename(command);
      const call = [base, ...args].join(' ');
      calls.push(options.input === undefined ? call : `${call} <<< ${JSON.stringify(options.input)}`);
      let key = `${base} ${args[0]}`;
      if (base === 'sudo') {
        key = `sudo ${args.filter((arg) => arg !== '-n')[0]}`;
      } else if (args[0] === '-s') {
        // adb with a serial: the command after it, whole.
        key = `${base} ${args.slice(2).join(' ')}`;
      }
      const entry = answers[key];
      let answer = {};
      if (Array.isArray(entry)) {
        const at = given[call] || 0;
        given[call] = at + 1;
        answer = entry[Math.min(at, entry.length - 1)];
      } else if (entry !== undefined) {
        answer = entry;
      }
      if (base === 'sudo' && args.includes('settle') && udevWorks) {
        kvm = true;
      }
      const limit = options.timeoutMs === undefined ? Infinity : options.timeoutMs;
      if ((answer.ms || 0) > limit) {
        clock += limit;
        return { status: null, stdout: '', stderr: '', timedOut: true };
      }
      clock += answer.ms || 0;
      return { status: 0, stdout: '', stderr: '', timedOut: false, ...answer };
    },
    start(command, args, options) {
      started.push({ command, args, env: options.env, logFile: options.logFile });
      return { error: null };
    },
    exists: (candidate) => present.has(candidate),
    accessible: (candidate) => candidate !== '/dev/kvm' || kvm,
    writable: (candidate) => !unwritable.includes(candidate),
    mkdir: (folder) => made.push(folder),
    append: (file, text) => appended.push([file, text]),
    freeBytes: () => (frees.length > 0 ? frees.shift() * 1024 ** 3 : null),
    tail: () => 'emulator: ERROR: x86_64 emulation currently requires hardware acceleration!',
    sleep: (ms) => {
      clock += ms;
    },
    now: () => clock,
  };
}

/** Runs `fn` with the step's output file and the log captured. */
function captured(fn) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'emulator-')), 'output');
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

const HOSTED = {
  ANDROID_HOME: SDK,
  HOME: '/home/runner',
  USER: 'runner',
  RUNNER_ENVIRONMENT: 'github-hosted',
  RUNNER_ARCH: 'X64',
  RUNNER_TEMP: '/home/runner/work/_temp',
};

test('prepare: on a hosted runner with no device, the trial\'s sequence, and the start returns at once', () => {
  const sys = fakeSystem({
    answers: { 'adb devices': { stdout: listing() } },
    files: ['/opt/ghc', '/opt/hostedtoolcache/CodeQL'],
    unwritable: [SDK],
    kvmOpen: false,
  });
  const result = captured(() => prepare({ ...HOSTED, DEVICE_NAME: '', DEVICE_IMAGE: '' }, sys));
  assert.equal(result.ok, true, result.printed);
  assert.deepEqual(sys.calls, [
    'adb devices',
    `sudo -n tee /etc/udev/rules.d/99-kvm4all.rules <<< ${JSON.stringify('KERNEL=="kvm", GROUP="kvm", MODE="0666", OPTIONS+="static_node=kvm"\n')}`,
    'sudo -n udevadm control --reload-rules',
    'sudo -n udevadm trigger --name-match=kvm',
    'sudo -n udevadm settle',
    `sudo -n chown -R runner ${SDK}`,
    'sudo -n rm -rf /opt/ghc /opt/hostedtoolcache/CodeQL',
    `sdkmanager --licenses <<< ${JSON.stringify('y\n'.repeat(32))}`,
    `sdkmanager emulator ${IMAGE}`,
    `avdmanager create avd -n ironbee -k ${IMAGE} -d pixel_6 --force <<< "no\\n"`,
  ]);
  assert.deepEqual(sys.made, ['/home/runner/work/_temp/ironbee-avd']);
  assert.deepEqual(sys.appended, [['/home/runner/work/_temp/ironbee-avd/ironbee.avd/config.ini', 'disk.dataPartition.size=2048M\n']]);
  assert.equal(sys.started.length, 1);
  assert.equal(sys.started[0].command, `${SDK}/emulator/emulator`);
  assert.deepEqual(sys.started[0].args.slice(0, 4), ['-avd', 'ironbee', '-port', '5554']);
  assert.equal(sys.started[0].args[sys.started[0].args.indexOf('-cores') + 1], '2');
  // The emulator and avdmanager look for devices in the same place.
  assert.equal(sys.started[0].env.ANDROID_AVD_HOME, '/home/runner/work/_temp/ironbee-avd');
  assert.equal(sys.started[0].logFile, '/home/runner/work/_temp/ironbee-emulator.log');
  assert.equal(result.outputs, `serial=emulator-5554\nbooted=true\nadb_dir=${SDK}/platform-tools\nlog=/home/runner/work/_temp/ironbee-emulator.log\n`);
  assert.match(result.printed, /^Removed \/opt\/ghc, \/opt\/hostedtoolcache\/CodeQL for room: 20\.0 GB free before, 26\.0 GB after$/m);
  assert.match(result.printed, /^Booting emulator-5554 on system-images;android-34;google_apis;x86_64, with 2 cores and 3072 MB; the build runs meanwhile$/m);
});

test('prepare: an emulator online is used as it is, and nothing is installed, made or changed', () => {
  const sys = fakeSystem({ answers: { 'adb devices': { stdout: listing('emulator-5554\tdevice') } }, kvmOpen: false, unwritable: [SDK] });
  const result = captured(() => prepare({ ...HOSTED, DEVICE_IMAGE: 'not checked here' }, sys));
  assert.equal(result.ok, true, result.printed);
  assert.deepEqual(sys.calls, ['adb devices']);
  assert.deepEqual(sys.started, []);
  assert.equal(result.outputs, `serial=emulator-5554\nbooted=false\nadb_dir=${SDK}/platform-tools\nlog=\n`);
  assert.match(result.printed, /^The emulator emulator-5554 is online already: the action boots none and changes nothing on it$/m);

  // Without an SDK, the adb on PATH, which the CLI finds there too.
  const bare = fakeSystem({ answers: { 'adb devices': { stdout: listing('R58M\tdevice', 'emulator-5556\tdevice', 'emulator-5554\tdevice') } } });
  const named = captured(() => prepare({ DEVICE_NAME: 'emulator-5556', HOME: '/home/me' }, bare));
  assert.equal(named.ok, true, named.printed);
  assert.equal(named.outputs, 'serial=emulator-5556\nbooted=false\nadb_dir=\nlog=\n');
});

// The device is made in the job's own folder, never where the runner keeps its
// own devices, so one of the same name there is not replaced.
test('prepare: what is there already is not done again, and a self-hosted runner keeps its disk and its devices', () => {
  const sys = fakeSystem({
    answers: { 'adb devices': { stdout: listing('emulator-5554\toffline') } },
    files: [`${SDK}/emulator/emulator`, `${SDK}/system-images/android-34/google_apis/x86_64`, '/opt/ghc'],
  });
  const result = captured(() => prepare({ ...HOSTED, RUNNER_ENVIRONMENT: 'self-hosted', ANDROID_AVD_HOME: '/data/avd' }, sys));
  assert.equal(result.ok, true, result.printed);
  assert.deepEqual(sys.calls, ['adb devices', `avdmanager create avd -n ironbee -k ${IMAGE} -d pixel_6 --force <<< "no\\n"`]);
  assert.deepEqual(sys.made, ['/home/runner/work/_temp/ironbee-avd']);
  assert.equal(sys.started[0].env.ANDROID_AVD_HOME, '/home/runner/work/_temp/ironbee-avd');
  assert.deepEqual(sys.appended.map(([file]) => file), ['/home/runner/work/_temp/ironbee-avd/ironbee.avd/config.ini']);
  // The offline one holds 5554, so this one is on the next port.
  assert.match(result.outputs, /^serial=emulator-5556$/m);
  assert.match(result.printed, /^adb lists emulator-5554 \(offline\), no emulator online among them: the action boots one of its own$/m);
  assert.match(result.printed, /^The emulator and system-images;android-34;google_apis;x86_64 are installed already$/m);
});

test('prepare: a broken download is tried again, and three broken ones fail the step', () => {
  const broken = { status: 1, stderr: 'Warning: An error occurred while preparing SDK package Google ATD: Connection reset.' };
  const retried = fakeSystem({ answers: { 'adb devices': { stdout: listing() }, 'sdkmanager emulator': [broken, { status: 0 }] } });
  const result = captured(() => prepare(HOSTED, retried));
  assert.equal(result.ok, true, result.printed);
  assert.equal(retried.calls.filter((call) => call === `sdkmanager emulator ${IMAGE}`).length, 2);
  assert.match(result.printed, /^The download of the emulator or system-images;android-34;google_apis;x86_64 broke \(Warning: An error occurred/m);

  const never = fakeSystem({ answers: { 'adb devices': { stdout: listing() }, 'sdkmanager emulator': broken } });
  const failed = captured(() => prepare(HOSTED, never));
  assert.equal(failed.ok, false);
  assert.equal(never.calls.filter((call) => call === `sdkmanager emulator ${IMAGE}`).length, 3);
  assert.match(failed.printed, /^::error::could not install the emulator and system-images;android-34;google_apis;x86_64 in 3 tries: Warning: An error occurred/m);
  assert.deepEqual(never.started, []);
  assert.equal(failed.outputs, '');
});

test('prepare: each refusal is named before anything is installed, and writes no output', () => {
  const cases = [
    [{ answers: { 'adb devices': { status: 127, stderr: 'adb: command not found' } } }, HOSTED,
      /^::error::adb devices failed: adb: command not found\. An android verification needs adb on the runner/m],
    [{ answers: { 'adb devices': { stdout: listing('emulator-5554\tdevice', 'emulator-5556\tdevice') } } }, HOSTED,
      /^::error::several emulators are online/m],
    [{ answers: { 'adb devices': { stdout: listing('R58M\tdevice') } } }, { ...HOSTED, DEVICE_NAME: 'R58M' },
      /^::error::device_name R58M is not an emulator's serial/m],
    [{ answers: { 'adb devices': { stdout: listing() } }, platform: 'darwin' }, HOSTED,
      /^::error::no Android emulator is online, and the action boots one on a Linux runner only/m],
    [{ answers: { 'adb devices': { stdout: listing() } } }, { ...HOSTED, ANDROID_HOME: '' },
      /^::error::no Android emulator is online, and this runner has no Android SDK to boot one with/m],
    [{ answers: { 'adb devices': { stdout: listing() } } }, { ...HOSTED, RUNNER_ARCH: 'ARM' },
      /^::error::the image tag google_apis has no ABI for this runner's architecture \(ARM\)/m],
  ];
  for (const [system, env, said] of cases) {
    const sys = fakeSystem(system);
    const result = captured(() => prepare(env, sys));
    assert.equal(result.ok, false, String(said));
    assert.match(result.printed, said);
    assert.equal(result.outputs, '');
    assert.ok(sys.calls.every((call) => call.startsWith('adb devices')), sys.calls.join(' | '));
  }
});

test('prepare: a runner without KVM, or one whose sudo refuses, is named', () => {
  const noKvm = fakeSystem({ answers: { 'adb devices': { stdout: listing() } } });
  noKvm.exists = (candidate) => candidate !== '/dev/kvm';
  const missing = captured(() => prepare(HOSTED, noKvm));
  assert.equal(missing.ok, false);
  assert.match(missing.printed, /^::error::this runner has no \/dev\/kvm, and the Android emulator needs it/m);

  const refused = fakeSystem({ answers: { 'adb devices': { stdout: listing() }, 'sudo tee': { status: 1, stderr: 'sudo: a password is required' } }, kvmOpen: false });
  const denied = captured(() => prepare(HOSTED, refused));
  assert.equal(denied.ok, false);
  assert.match(denied.printed, /^::error::could not let this runner's user use \/dev\/kvm \(sudo tee \/etc\/udev\/rules\.d\/99-kvm4all\.rules\): sudo: a password is required$/m);

  // A rule udev never applied leaves /dev/kvm closed: named here, not by an emulator that cannot start.
  const unapplied = fakeSystem({ answers: { 'adb devices': { stdout: listing() } }, kvmOpen: false, udevWorks: false });
  const stillClosed = captured(() => prepare(HOSTED, unapplied));
  assert.equal(stillClosed.ok, false);
  assert.match(stillClosed.printed, /^::error::this runner's user still cannot open \/dev\/kvm after udev's rule for it, and the Android emulator needs it/m);
  assert.equal(unapplied.calls.at(-1), 'sudo -n udevadm settle');
  assert.deepEqual(unapplied.started, []);
  assert.equal(stillClosed.outputs, '');

  // Room that could not be made is said, and the boot goes on.
  const rm = fakeSystem({ answers: { 'adb devices': { stdout: listing() }, 'sudo rm': { status: 1, stderr: 'rm: cannot remove' } }, files: ['/opt/ghc'] });
  const kept = captured(() => prepare(HOSTED, rm));
  assert.equal(kept.ok, true, kept.printed);
  assert.match(kept.printed, /^::warning::could not remove \/opt\/ghc for room: rm: cannot remove$/m);
});

// A self-hosted runner is its owner's and outlives the job: no udev rule and
// no change of ownership there, only what is missing, named.
test('prepare: a self-hosted runner\'s system is never changed, and what it lacks is named', () => {
  const SELF = { ...HOSTED, RUNNER_ENVIRONMENT: 'self-hosted' };
  const closed = fakeSystem({ answers: { 'adb devices': { stdout: listing() } }, kvmOpen: false });
  const kvm = captured(() => prepare(SELF, closed));
  assert.equal(kvm.ok, false);
  assert.match(kvm.printed, /^::error::this runner's user cannot open \/dev\/kvm, which the Android emulator needs, and the action changes no system setting on a self-hosted runner: give the user access to \/dev\/kvm, or start an emulator before the action$/m);
  assert.deepEqual(closed.calls, ['adb devices']);

  // Nothing is installed there, into an SDK it could write into too: what is missing is named.
  for (const unwritable of [[SDK], []]) {
    const lacking = fakeSystem({ answers: { 'adb devices': { stdout: listing() } }, unwritable });
    const sdk = captured(() => prepare(SELF, lacking));
    assert.equal(sdk.ok, false);
    assert.match(sdk.printed, /^::error::this runner's Android SDK at \/usr\/local\/lib\/android\/sdk lacks "emulator" and "system-images;android-34;google_apis;x86_64", and the action installs nothing on a self-hosted runner: install them there with sdkmanager, or start an emulator before the action$/m);
    assert.deepEqual(lacking.calls, ['adb devices']);
    assert.deepEqual(lacking.made, []);
    assert.equal(sdk.outputs, '');
  }
  const imageOnly = fakeSystem({ answers: { 'adb devices': { stdout: listing() } }, files: [`${SDK}/emulator/emulator`] });
  const image = captured(() => prepare(SELF, imageOnly));
  assert.match(image.printed, /lacks "system-images;android-34;google_apis;x86_64", and the action installs nothing on a self-hosted runner: install it there/m);

  // With both installed the SDK is not written, so its owner does not matter.
  const ready = fakeSystem({
    answers: { 'adb devices': { stdout: listing() } },
    unwritable: [SDK],
    files: [`${SDK}/emulator/emulator`, `${SDK}/system-images/android-34/google_apis/x86_64`],
  });
  const kept = captured(() => prepare(SELF, ready));
  assert.equal(kept.ok, true, kept.printed);
  assert.ok(ready.calls.every((call) => !call.startsWith('sudo')), ready.calls.join(' | '));
  assert.match(kept.outputs, /^booted=true$/m);
});

// ─── The wait ────────────────────────────────────────────────────────────────

const WAIT_ENV = { DEVICE_SERIAL: 'emulator-5554', DEVICE_BOOTED: 'true', ADB_DIR: `${SDK}/platform-tools`, EMULATOR_LOG: '/tmp/emulator.log' };

test('wait: an emulator the action started is booted, unlocked, made quiet, and waited for until its load comes down', () => {
  const sys = fakeSystem({
    answers: {
      'adb shell getprop sys.boot_completed': [{ stdout: '\n' }, { stdout: '\n' }, { stdout: '1\n' }],
      'adb shell cat /proc/loadavg': [{ stdout: '14.20 9.10 4.00 5/900 1200\n' }, { stdout: '5.10 8.00 4.20 2/900 1300\n' }, { stdout: '2.40 6.90 4.30 1/900 1400\n' }],
    },
  });
  const result = captured(() => wait(WAIT_ENV, sys));
  assert.equal(result.ok, true, result.printed);
  const shell = (rest) => `adb -s emulator-5554 ${rest}`;
  assert.deepEqual(sys.calls, [
    shell('wait-for-device'),
    shell('shell getprop sys.boot_completed'),
    shell('shell getprop sys.boot_completed'),
    shell('shell getprop sys.boot_completed'),
    shell('shell input keyevent 82'),
    shell('shell settings put global hide_error_dialogs 1'),
    shell('shell settings put global window_animation_scale 0'),
    shell('shell settings put global transition_animation_scale 0'),
    shell('shell settings put global animator_duration_scale 0'),
    shell('shell cat /proc/loadavg'),
    shell('shell cat /proc/loadavg'),
    shell('shell cat /proc/loadavg'),
  ]);
  assert.match(result.printed, /^The emulator emulator-5554 has booted \(waited 2 s for it\) and settled 10 s later \(load 2\.4\)$/m);
});

test('wait: a device online already is waited for only, and nothing is changed on it', () => {
  const sys = fakeSystem({ answers: { 'adb shell getprop sys.boot_completed': { stdout: '1\n' } } });
  const result = captured(() => wait({ ...WAIT_ENV, DEVICE_BOOTED: 'false', ADB_DIR: '' }, sys));
  assert.equal(result.ok, true, result.printed);
  assert.deepEqual(sys.calls, ['adb -s emulator-5554 wait-for-device', 'adb -s emulator-5554 shell getprop sys.boot_completed']);
  assert.match(result.printed, /^The device emulator-5554 has booted \(waited 0 s for it\)$/m);
});

test('wait: a load that never comes down is warned of, and the run goes on', () => {
  const sys = fakeSystem({ answers: { 'adb shell getprop sys.boot_completed': { stdout: '1' }, 'adb shell cat /proc/loadavg': { stdout: '9.00 9.00 9.00 1/1 1' } } });
  const result = captured(() => wait(WAIT_ENV, sys));
  assert.equal(result.ok, true);
  assert.match(result.printed, /^::warning::the emulator's load is still 9 after 420 s: the run goes on, and the system's own dialogs may show in it$/m);
  assert.equal(sys.calls.filter((call) => call.endsWith('cat /proc/loadavg')).length, 84);
});

// Every call gets at most what is left of its stage's bound, so slow calls
// end the wait at the bounds the plan's timeout floor counts, not past them.
test('wait: slow calls never take it past its bounds', () => {
  const slow = { ms: 29_000 };
  const late = fakeSystem({
    answers: {
      // Booted on the tenth look, 270 s in.
      'adb shell getprop sys.boot_completed': [...Array(9).fill({ ...slow, stdout: '' }), { stdout: '1' }],
      'adb shell input keyevent 82': slow,
      'adb shell settings put global hide_error_dialogs 1': slow,
      'adb shell settings put global window_animation_scale 0': slow,
      'adb shell settings put global transition_animation_scale 0': slow,
      'adb shell settings put global animator_duration_scale 0': slow,
      'adb shell cat /proc/loadavg': { ...slow, stdout: '9.00 9.00 9.00 1/1 1' },
      'adb devices': { stdout: listing('emulator-5554\tdevice') },
    },
  });
  const settled = captured(() => wait(WAIT_ENV, late));
  assert.equal(settled.ok, true, settled.printed);
  assert.match(settled.printed, /^::warning::the emulator's load is still/m);
  assert.ok(late.now() <= WAIT_BOUND_MINUTES * 60_000, `${String(late.now())} ms`);
  assert.equal(late.now(), 270_000 + 420_000);

  const never = fakeSystem({ answers: { 'adb shell getprop sys.boot_completed': { ...slow, stdout: '' } } });
  const stuck = captured(() => wait(WAIT_ENV, never));
  assert.equal(stuck.ok, false);
  assert.match(stuck.printed, /^::error::the device emulator-5554 did not finish booting in 300 s$/m);
  assert.equal(never.now(), 300_000);
});

// An emulator whose process ended is no longer listed by adb: nothing is left
// to wait for, and the step says so at once rather than going on.
test('wait: a device adb no longer lists fails the wait at once, with the emulator\'s log', () => {
  const lost = { status: 1, stderr: "adb: device 'emulator-5554' not found" };
  const settling = fakeSystem({
    answers: { 'adb shell getprop sys.boot_completed': { stdout: '1' }, 'adb shell cat /proc/loadavg': lost, 'adb devices': { stdout: listing() } },
  });
  const settled = captured(() => wait(WAIT_ENV, settling));
  assert.equal(settled.ok, false);
  assert.match(settled.printed, /^::error::the device emulator-5554 went away while it settled: adb: device 'emulator-5554' not found$/m);
  assert.match(settled.printed, /^::group::The end of the emulator's log$/m);
  assert.equal(settling.calls.filter((call) => call.endsWith('cat /proc/loadavg')).length, 1);
  assert.ok(settling.now() < 5_000, `${String(settling.now())} ms`);

  const booting = fakeSystem({ answers: { 'adb shell getprop sys.boot_completed': lost, 'adb devices': { stdout: listing() } } });
  const boot = captured(() => wait(WAIT_ENV, booting));
  assert.equal(boot.ok, false);
  assert.match(boot.printed, /^::error::the device emulator-5554 went away while it booted: adb: device 'emulator-5554' not found$/m);
  assert.equal(booting.calls.filter((call) => call.endsWith('getprop sys.boot_completed')).length, 1);

  // Still listed, offline or busy: a failed look is waited past.
  const offline = { status: 1, stderr: 'adb: device offline' };
  const busy = fakeSystem({
    answers: {
      'adb shell getprop sys.boot_completed': [offline, { stdout: '1' }],
      'adb shell cat /proc/loadavg': [offline, { stdout: '2.00 5.00 5.00 1/1 1' }],
      'adb devices': { stdout: listing('emulator-5554\toffline') },
    },
  });
  const waited = captured(() => wait(WAIT_ENV, busy));
  assert.equal(waited.ok, true, waited.printed);
  assert.match(waited.printed, /^The emulator emulator-5554 has booted \(waited 1 s for it\) and settled 5 s later \(load 2\)$/m);
  assert.equal(busy.calls.filter((call) => call === 'adb devices').length, 2);
});

test('wait: a device that never comes up or never finishes booting fails, with the emulator\'s log', () => {
  const down = fakeSystem({ answers: { 'adb wait-for-device': { status: 1, timedOut: true } } });
  const gone = captured(() => wait(WAIT_ENV, down));
  assert.equal(gone.ok, false);
  assert.match(gone.printed, /^::error::the device emulator-5554 did not come up: it did not answer in time$/m);
  assert.match(gone.printed, /^::group::The end of the emulator's log\nemulator: ERROR: x86_64 emulation currently requires hardware acceleration!\n::endgroup::$/m);

  const slow = fakeSystem({ answers: { 'adb shell getprop sys.boot_completed': { stdout: '' } } });
  const stuck = captured(() => wait(WAIT_ENV, slow));
  assert.equal(stuck.ok, false);
  assert.match(stuck.printed, /^::error::the device emulator-5554 did not finish booting in 300 s$/m);

  // Not the action's emulator: there is no log of it to print.
  const theirs = captured(() => wait({ ...WAIT_ENV, DEVICE_BOOTED: 'false' }, fakeSystem({ answers: { 'adb wait-for-device': { status: 1 } } })));
  assert.doesNotMatch(theirs.printed, /emulator's log/);

  const none = fakeSystem({});
  const nothing = captured(() => wait({ DEVICE_SERIAL: '' }, none));
  assert.equal(nothing.ok, false);
  assert.match(nothing.printed, /^::error::no Android device to wait for/m);
  assert.deepEqual(none.calls, []);
});

// ─── The entry points, as the steps run them ─────────────────────────────────

/** A stub `adb` on PATH: it notes every call and answers as an online emulator that has booted. */
function stubAdb() {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'adb-stub-'));
  const calls = path.join(bin, 'calls');
  fs.writeFileSync(path.join(bin, 'adb'), [
    '#!/usr/bin/env bash',
    `printf '%s\\n' "$*" >> '${calls}'`,
    'case "$*" in',
    '  devices) printf "List of devices attached\\nemulator-5554\\tdevice\\n\\n" ;;',
    '  *getprop*) echo 1 ;;',
    'esac',
    '',
  ].join('\n'), { mode: 0o755 });
  return { bin, calls: () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8') : '') };
}

function entry(args, adb, env = {}) {
  const output = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'emulator-out-')), 'output');
  fs.writeFileSync(output, '');
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { PATH: `${adb.bin}${path.delimiter}${process.env.PATH}`, GITHUB_OUTPUT: output, HOME: os.tmpdir(), ...env },
  });
  return { status: result.status, stdout: result.stdout, outputs: fs.readFileSync(output, 'utf8') };
}

test('entry: prepare and wait run adb, write the outputs, and exit 1 on a failure', () => {
  const adb = stubAdb();
  const prepared = entry(['prepare'], adb);
  assert.equal(prepared.status, 0, prepared.stdout);
  assert.equal(prepared.outputs, 'serial=emulator-5554\nbooted=false\nadb_dir=\nlog=\n');
  const waited = entry(['wait'], adb, { DEVICE_SERIAL: 'emulator-5554', DEVICE_BOOTED: 'false' });
  assert.equal(waited.status, 0, waited.stdout);
  assert.equal(adb.calls(), 'devices\n-s emulator-5554 wait-for-device\n-s emulator-5554 shell getprop sys.boot_completed\n');

  assert.equal(entry(['prepare'], adb, { DEVICE_NAME: 'emulator-5560' }).status, 1);
  assert.equal(entry(['reboot'], adb).status, 1);
});
