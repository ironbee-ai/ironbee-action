#!/usr/bin/env node

// The Android emulator an `android` run verifies on: one already online, or
// one this action makes and starts before the build and waits for after it,
// so the build runs while the emulator boots. On a GitHub-hosted runner it
// changes what the emulator needs of the system and installs the emulator and
// the image, and on a self-hosted one it changes and installs nothing and names
// what is missing. The device it makes is in the job's own temporary folder,
// where no device of the runner's is and which the runner empties after the job.
//
// Which device, which image and the emulator's flags are pure functions of
// what `adb devices` answers and of the runner, so the test file asks them
// without an SDK. The entry points at the bottom run the commands through a
// system the tests replace, and write the step's outputs.
//
//   node android-emulator.js prepare   use the emulator online, or install, create and start one
//   node android-emulator.js wait      wait until it has booted, and settled when this action started it

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const AVD_NAME = 'ironbee';
const AVD_FOLDER = 'ironbee-avd';
const DEVICE_PROFILE = 'pixel_6';
// Not google_atd, the image made for automated tests: its screen is not
// recorded, so a run's recording would hold almost nothing.
const DEFAULT_IMAGE_TAG = 'google_apis';
const DEFAULT_API_LEVEL = 34;
const DATA_PARTITION_MB = 2048;
const MEMORY_MB = 3072;
// The console ports adb looks at for an emulator, each serial `emulator-<port>`.
const FIRST_PORT = 5554;
const LAST_PORT = 5584;
// The guest's one-minute load under which its own processes answer in time.
const SETTLED_LOAD = 3;
const ONLINE = 'device';
// An emulator's serial, the only kind the CLI's bridge serves: not a phone,
// and not an `adb connect` address.
const EMULATOR_SERIAL = /^emulator-\d{4,5}$/;

/** The ABI of the image a tag names, by the runner's architecture. */
const ABIS = { X64: 'x86_64', ARM64: 'arm64-v8a' };

const IMAGE_TAG = /^[a-z][a-z0-9_]*$/;
const IMAGE_PACKAGE = /^system-images;android-[A-Za-z0-9._-]+;[a-z][a-z0-9_]*;[a-z0-9_-]+$/;

// Toolchains an Android build never uses, removed on a GitHub-hosted runner
// for the room the emulator needs. Not the NDK or .NET: the application's
// build runs after this step, and native code or a .NET app may need them.
const FREEABLE = ['/opt/ghc', '/usr/local/.ghcup', '/opt/hostedtoolcache/CodeQL'];

const KVM = '/dev/kvm';
const KVM_RULE_FILE = '/etc/udev/rules.d/99-kvm4all.rules';
const KVM_RULE = 'KERNEL=="kvm", GROUP="kvm", MODE="0666", OPTIONS+="static_node=kvm"\n';

const ANDROID_SETTINGS = [
  ['hide_error_dialogs', '1'],
  ['window_animation_scale', '0'],
  ['transition_animation_scale', '0'],
  ['animator_duration_scale', '0'],
];

const LIST_TIMEOUT_MS = 30_000;
const SUDO_TIMEOUT_MS = 600_000;
const LICENSES_TIMEOUT_MS = 120_000;
const INSTALL_TIMEOUT_MS = 900_000;
const INSTALL_ATTEMPTS = 3;
const INSTALL_PAUSE_MS = 5_000;
const CREATE_TIMEOUT_MS = 120_000;
const PROBE_TIMEOUT_MS = 30_000;
const DEVICE_WAIT_MS = 180_000;
const BOOT_WAIT_MS = 300_000;
const BOOT_POLL_MS = 1_000;
const SETTLE_WAIT_MS = 420_000;
const SETTLE_POLL_MS = 5_000;
/** The most the wait can take before the verification: the boot's bound, then the settle's, which every call keeps to. */
const WAIT_BOUND_MINUTES = Math.ceil((BOOT_WAIT_MS + SETTLE_WAIT_MS) / 60_000);

/** `adb devices`' answer as `{ serial, state }` entries, its daemon notes left out. */
function parseDevices(text) {
  const devices = [];
  for (const line of String(text || '').split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('*') || trimmed.startsWith('List of devices')) {
      continue;
    }
    const [serial, state] = trimmed.split(/\s+/);
    if (serial && state) {
      devices.push({ serial, state });
    }
  }
  return devices;
}

function isEmulator(serial) {
  return EMULATOR_SERIAL.test(serial);
}

/**
 * The emulator to verify on: the one `device_name` names by its serial, else
 * the single one online. No emulator online means this action boots one,
 * whatever else is online. A named one is never booted here, since only an
 * emulator already online has a serial.
 *
 * @returns {{ error: string|null, serial: string, online: boolean }}
 */
function chooseDevice(devices, deviceName) {
  const wanted = String(deviceName == null ? '' : deviceName).trim();
  if (wanted !== '') {
    if (!isEmulator(wanted)) {
      return {
        error: `device_name ${wanted} is not an emulator's serial, and only an emulator is verified on: name one `
          + 'such as emulator-5554, or leave it empty and the action boots an emulator',
        serial: '',
        online: false,
      };
    }
    const named = devices.find((device) => device.serial === wanted);
    if (!named) {
      const listing = devices.length === 0
        ? 'none'
        : devices.map((device) => `${device.serial} (${device.state})`).join(', ');
      return {
        error: `adb on this runner lists no device ${wanted}, only ${listing}. device_name names an emulator that is `
          + 'online already, by its serial: leave it empty and the action boots an emulator',
        serial: '',
        online: false,
      };
    }
    if (named.state !== ONLINE) {
      return {
        error: `the device ${wanted} is ${named.state}, not online: start it before the action and wait until adb `
          + 'lists it as a device',
        serial: '',
        online: false,
      };
    }
    return { error: null, serial: wanted, online: true };
  }
  const online = devices.filter((device) => device.state === ONLINE && isEmulator(device.serial));
  if (online.length > 1) {
    return {
      error: `several emulators are online (${online.map((device) => device.serial).join(', ')}): name one in device_name`,
      serial: '',
      online: false,
    };
  }
  if (online.length === 1) {
    return { error: null, serial: online[0].serial, online: true };
  }
  return { error: null, serial: '', online: false };
}

/** The first console port no listed emulator holds, or null when every one is held. */
function emulatorPort(devices) {
  const taken = new Set(devices.map((device) => device.serial));
  for (let port = FIRST_PORT; port <= LAST_PORT; port += 2) {
    if (!taken.has(`emulator-${String(port)}`)) {
      return port;
    }
  }
  return null;
}

function imageValue(value) {
  const trimmed = String(value == null ? '' : value).trim();
  return trimmed === '' ? DEFAULT_IMAGE_TAG : trimmed;
}

/** Why `device_image` cannot name an image, or null: a tag, or a whole sdkmanager package. */
function systemImageError(value) {
  const wanted = imageValue(value);
  if (IMAGE_TAG.test(wanted) || IMAGE_PACKAGE.test(wanted)) {
    return null;
  }
  return `device_image must be a system image's tag, such as ${DEFAULT_IMAGE_TAG} or google_apis_playstore, or a whole `
    + `sdkmanager package, such as system-images;android-35;google_apis;x86_64 (got '${wanted}')`;
}

/**
 * The sdkmanager package `device_image` names. A tag is on API 34, for the
 * runner's own architecture, since an emulator runs its own ABI fast.
 *
 * @returns {{ package: string, error: string|null }}
 */
function systemImagePackage(value, arch) {
  const error = systemImageError(value);
  if (error !== null) {
    return { package: '', error };
  }
  const wanted = imageValue(value);
  if (IMAGE_PACKAGE.test(wanted)) {
    return { package: wanted, error: null };
  }
  const abi = ABIS[String(arch || '').toUpperCase()];
  if (!abi) {
    return {
      package: '',
      error: `the image tag ${wanted} has no ABI for this runner's architecture (${String(arch)}): name a whole package in device_image`,
    };
  }
  return { package: `system-images;android-${String(DEFAULT_API_LEVEL)};${wanted};${abi}`, error: null };
}

/** The runner's architecture as GitHub names it, from Node's when the runner says nothing. */
function runnerArch(env, nodeArch) {
  if (env.RUNNER_ARCH) {
    return String(env.RUNNER_ARCH).toUpperCase();
  }
  return { x64: 'X64', arm64: 'ARM64' }[nodeArch] || String(nodeArch || '').toUpperCase();
}

/** Where sdkmanager installs a package: its path, one folder per `;` part. */
function packageDir(sdk, pkg) {
  return path.join(sdk, ...pkg.split(';'));
}

/** The paths to remove for room, on a GitHub-hosted runner only: a self-hosted one is its owner's. */
function freeablePaths(env, exists) {
  if (!githubHosted(env)) {
    return [];
  }
  return FREEABLE.filter((candidate) => exists(candidate));
}

/** The emulator's flags: the runner's cores, a fixed memory and a small data partition, and no window. */
function emulatorArgs({ port, cores }) {
  return [
    '-avd', AVD_NAME,
    '-port', String(port),
    '-no-window', '-no-audio', '-no-boot-anim',
    '-gpu', 'swiftshader_indirect',
    '-no-snapshot',
    '-memory', String(MEMORY_MB),
    '-cores', String(Math.max(1, cores || 1)),
    '-partition-size', String(DATA_PARTITION_MB),
  ];
}

/** The first field of `/proc/loadavg`, or null for an answer that has none. */
function loadOf(text) {
  const first = String(text || '').trim().split(/\s+/)[0];
  const load = Number(first);
  return first !== '' && Number.isFinite(load) ? load : null;
}

function isSettled(load) {
  return load !== null && load < SETTLED_LOAD;
}

function bootCompleted(text) {
  return String(text || '').trim() === '1';
}

function gigabytes(bytes) {
  return bytes === null ? 'unknown' : `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

// ─── The shell entry points ──────────────────────────────────────────────────

/** The last line a failed command said, its error stream first. */
function complaint(result) {
  if (result.timedOut) {
    return 'it did not answer in time';
  }
  for (const stream of [result.stderr, result.stdout]) {
    const lines = String(stream || '').split('\n').map((line) => line.trim()).filter((line) => line !== '');
    if (lines.length > 0) {
      return lines[lines.length - 1];
    }
  }
  return `exit ${String(result.status)}`;
}

function writeOutputs(outputs) {
  const body = Object.entries(outputs).map(([key, value]) => `${key}=${value}\n`).join('');
  const file = process.env.GITHUB_OUTPUT;
  if (file) {
    fs.appendFileSync(file, body);
  } else {
    process.stdout.write(body);
  }
}

function sdkRoot(env) {
  return String(env.ANDROID_HOME || env.ANDROID_SDK_ROOT || '').trim();
}

/** The SDK's adb when it has one, so every step talks to the same adb server, else the one on PATH. */
function adbOf(sdk, exists) {
  const own = sdk === '' ? '' : path.join(sdk, 'platform-tools', 'adb');
  return own !== '' && exists(own) ? own : 'adb';
}

function fail(message) {
  console.log(`::error::${message}`);
  return false;
}

/** The emulator's own log, for a boot that went wrong. */
function printLogTail(sys, logFile) {
  const tail = logFile ? sys.tail(logFile, 40) : '';
  if (tail !== '') {
    console.log('::group::The end of the emulator\'s log');
    console.log(tail);
    console.log('::endgroup::');
  }
}

/** Whether the runner is GitHub's, thrown away after the job: the only one whose system the action changes. */
function githubHosted(env) {
  return env.RUNNER_ENVIRONMENT === 'github-hosted';
}

/** Lets the runner's user open /dev/kvm, by udev's rule, when it cannot yet. */
function ensureKvm(env, sys) {
  if (!sys.exists(KVM)) {
    return fail('this runner has no /dev/kvm, and the Android emulator needs it: run on a Linux runner with KVM, '
      + 'or start an emulator before the action');
  }
  if (sys.accessible(KVM)) {
    return true;
  }
  if (!githubHosted(env)) {
    return fail('this runner\'s user cannot open /dev/kvm, which the Android emulator needs, and the action changes no '
      + 'system setting on a self-hosted runner: give the user access to /dev/kvm, or start an emulator before the action');
  }
  const steps = [
    [['tee', KVM_RULE_FILE], KVM_RULE],
    [['udevadm', 'control', '--reload-rules'], undefined],
    [['udevadm', 'trigger', '--name-match=kvm'], undefined],
    // The trigger only queues the change: the rule has taken effect once udev has handled it.
    [['udevadm', 'settle'], undefined],
  ];
  for (const [args, input] of steps) {
    const result = sys.run('sudo', ['-n', ...args], { timeoutMs: SUDO_TIMEOUT_MS, input });
    if (result.status !== 0) {
      return fail(`could not let this runner's user use /dev/kvm (sudo ${args.join(' ')}): ${complaint(result)}`);
    }
  }
  if (!sys.accessible(KVM)) {
    return fail('this runner\'s user still cannot open /dev/kvm after udev\'s rule for it, and the Android emulator needs it: '
      + 'run on a runner whose udev applies the rule, or start an emulator before the action');
  }
  console.log('Gave this runner\'s user the use of /dev/kvm');
  return true;
}

/** Takes the SDK's folder for the runner's user when sdkmanager could not write into it, on a GitHub-hosted runner. */
function takeSdk(sdk, user, sys) {
  const folders = [sdk, ...['licenses', 'emulator', 'system-images'].map((name) => path.join(sdk, name)).filter(sys.exists)];
  if (folders.every((folder) => sys.writable(folder))) {
    return true;
  }
  const result = sys.run('sudo', ['-n', 'chown', '-R', user, sdk], { timeoutMs: SUDO_TIMEOUT_MS });
  if (result.status !== 0) {
    return fail(`could not take the Android SDK at ${sdk} for this runner's user: ${complaint(result)}`);
  }
  console.log(`Took the Android SDK at ${sdk} for ${user}`);
  return true;
}

/** Removes what the job does not need, on a GitHub-hosted runner. A failure is said and the boot goes on. */
function freeDisk(env, home, sys) {
  const paths = freeablePaths(env, sys.exists);
  if (paths.length === 0) {
    return;
  }
  const before = sys.freeBytes(home);
  const result = sys.run('sudo', ['-n', 'rm', '-rf', ...paths], { timeoutMs: SUDO_TIMEOUT_MS });
  if (result.status !== 0) {
    console.log(`::warning::could not remove ${paths.join(', ')} for room: ${complaint(result)}`);
    return;
  }
  console.log(`Removed ${paths.join(', ')} for room: ${gigabytes(before)} free before, ${gigabytes(sys.freeBytes(home))} after`);
}

/** The sdkmanager packages the emulator needs that the SDK does not have: the emulator itself, and the image. */
function missingPackages(sdk, image, exists) {
  const missing = [];
  if (!exists(path.join(sdk, 'emulator', 'emulator'))) {
    missing.push('emulator');
  }
  if (!exists(packageDir(sdk, image))) {
    missing.push(image);
  }
  return missing;
}

/** The emulator and the image, with a broken download tried again. */
function install(sdk, image, toolEnv, sys) {
  const sdkmanager = path.join(sdk, 'cmdline-tools', 'latest', 'bin', 'sdkmanager');
  if (!sys.exists(sdkmanager)) {
    return fail(`the Android SDK at ${sdk} has no cmdline-tools/latest, whose sdkmanager installs the emulator`);
  }
  sys.run(sdkmanager, ['--licenses'], { timeoutMs: LICENSES_TIMEOUT_MS, input: 'y\n'.repeat(32), env: toolEnv });
  let last = null;
  for (let attempt = 1; attempt <= INSTALL_ATTEMPTS; attempt += 1) {
    const started = sys.now();
    last = sys.run(sdkmanager, ['emulator', image], { timeoutMs: INSTALL_TIMEOUT_MS, env: toolEnv });
    if (last.status === 0) {
      console.log(`Installed the emulator and ${image} in ${String(Math.round((sys.now() - started) / 1000))} s`);
      return true;
    }
    if (attempt < INSTALL_ATTEMPTS) {
      console.log(`The download of the emulator or ${image} broke (${complaint(last)}); trying again`);
      sys.sleep(INSTALL_PAUSE_MS);
    }
  }
  return fail(`could not install the emulator and ${image} in ${String(INSTALL_ATTEMPTS)} tries: ${complaint(last)}`);
}

/** The device, made anew in the job's own folder, with its data partition set small so it fits the runner's disk. */
function createAvd(sdk, image, avdHome, toolEnv, sys) {
  const avdmanager = path.join(sdk, 'cmdline-tools', 'latest', 'bin', 'avdmanager');
  const made = sys.run(avdmanager, ['create', 'avd', '-n', AVD_NAME, '-k', image, '-d', DEVICE_PROFILE, '--force'], {
    timeoutMs: CREATE_TIMEOUT_MS,
    // No custom hardware profile.
    input: 'no\n',
    env: toolEnv,
  });
  if (made.status !== 0) {
    return fail(`could not create the ${AVD_NAME} device on ${image}: ${complaint(made)}`);
  }
  sys.append(path.join(avdHome, `${AVD_NAME}.avd`, 'config.ini'), `disk.dataPartition.size=${String(DATA_PARTITION_MB)}M\n`);
  return true;
}

/**
 * Uses the emulator online, or prepares one and starts it: KVM for the
 * runner's user, the SDK's folder, room on the disk, the emulator and the
 * image, the device, and its start, which returns at once so the build runs
 * while it boots. Returns false after printing the error.
 */
function prepare(env, sys) {
  const sdk = sdkRoot(env);
  const adb = adbOf(sdk, sys.exists);
  const adbDir = adb === 'adb' ? '' : path.dirname(adb);
  const listed = sys.run(adb, ['devices'], { timeoutMs: LIST_TIMEOUT_MS });
  if (listed.status !== 0) {
    return fail(`adb devices failed: ${complaint(listed)}. An android verification needs adb on the runner, `
      + 'the Android SDK\'s or one on PATH');
  }
  const devices = parseDevices(listed.stdout);
  const choice = chooseDevice(devices, env.DEVICE_NAME);
  if (choice.error) {
    return fail(choice.error);
  }
  if (choice.online) {
    console.log(`The emulator ${choice.serial} is online already: the action boots none and changes nothing on it`);
    writeOutputs({ serial: choice.serial, booted: 'false', adb_dir: adbDir, log: '' });
    return true;
  }

  if (sys.platform !== 'linux') {
    return fail('no Android emulator is online, and the action boots one on a Linux runner only: '
      + 'start one before the action, or run on a Linux runner');
  }
  if (sdk === '') {
    return fail('no Android emulator is online, and this runner has no Android SDK to boot one with: '
      + 'ANDROID_HOME is not set');
  }
  const image = systemImagePackage(env.DEVICE_IMAGE, runnerArch(env, sys.arch));
  if (image.error) {
    return fail(image.error);
  }
  const port = emulatorPort(devices);
  if (port === null) {
    return fail(`every emulator port from ${String(FIRST_PORT)} to ${String(LAST_PORT)} is held by a listed device`);
  }
  if (devices.length > 0) {
    console.log(`adb lists ${devices.map((device) => `${device.serial} (${device.state})`).join(', ')}, no emulator `
      + 'online among them: the action boots one of its own');
  }

  const home = String(env.HOME || os.homedir());
  // The job's own folder, so no device of the runner's is replaced and none
  // outlives the job. The emulator is told the same place as the tools that
  // make the device: a device made elsewhere is one the emulator's boot hangs on.
  const avdHome = path.join(String(env.RUNNER_TEMP || os.tmpdir()), AVD_FOLDER);
  const toolEnv = { ...env, ANDROID_AVD_HOME: avdHome };
  // The SDK is written only to install, so one that has both needs no write.
  const missing = missingPackages(sdk, image.package, sys.exists);
  if (!ensureKvm(env, sys)) {
    return false;
  }
  if (missing.length > 0 && !githubHosted(env)) {
    return fail(`this runner's Android SDK at ${sdk} lacks ${missing.map((pkg) => `"${pkg}"`).join(' and ')}, and the action `
      + `installs nothing on a self-hosted runner: install ${missing.length > 1 ? 'them' : 'it'} there with sdkmanager, `
      + 'or start an emulator before the action');
  }
  if (missing.length > 0 && !takeSdk(sdk, String(env.USER || sys.user()), sys)) {
    return false;
  }
  sys.mkdir(avdHome);
  freeDisk(env, home, sys);
  if (missing.length === 0) {
    console.log(`The emulator and ${image.package} are installed already`);
  } else if (!install(sdk, image.package, toolEnv, sys)) {
    return false;
  }
  if (!createAvd(sdk, image.package, avdHome, toolEnv, sys)) {
    return false;
  }

  const serial = `emulator-${String(port)}`;
  const logFile = path.join(String(env.RUNNER_TEMP || os.tmpdir()), 'ironbee-emulator.log');
  const started = sys.start(path.join(sdk, 'emulator', 'emulator'), emulatorArgs({ port, cores: sys.cores }), {
    env: toolEnv,
    logFile,
  });
  if (started.error) {
    return fail(`could not start the emulator: ${started.error}`);
  }
  console.log(`Booting ${serial} on ${image.package}, with ${String(sys.cores)} cores and ${String(MEMORY_MB)} MB; `
    + 'the build runs meanwhile');
  writeOutputs({ serial, booted: 'true', adb_dir: adbDir, log: logFile });
  return true;
}

/**
 * Waits until the device has booted. One this action started is then made
 * ready for a run: unlocked, the system's error dialogs and the animations
 * off, and waited for until the guest's load has come down, since the
 * system's own processes stop answering on a small runner before that.
 * A device that has gone fails the wait at once. Returns false after
 * printing the error.
 */
function wait(env, sys) {
  const serial = String(env.DEVICE_SERIAL || '').trim();
  if (serial === '') {
    return fail('no Android device to wait for: the step that prepares it gave none');
  }
  const adb = env.ADB_DIR ? path.join(env.ADB_DIR, 'adb') : 'adb';
  const booted = env.DEVICE_BOOTED === 'true';
  // Every call gets at most what is left of its stage's bound, so the bounds
  // the plan's timeout floor counts are the most the wait takes. Never 0, which
  // would be no timeout at all.
  const within = (by, timeoutMs) => Math.max(1, Math.min(timeoutMs, by - sys.now()));
  const shell = (args, by, timeoutMs = PROBE_TIMEOUT_MS) => sys.run(adb, ['-s', serial, ...args], { timeoutMs: within(by, timeoutMs) });
  // adb lists an emulator until its process has ended, offline or not: one it
  // no longer lists will not boot or settle.
  const gone = (by) => {
    const listed = sys.run(adb, ['devices'], { timeoutMs: within(by, LIST_TIMEOUT_MS) });
    return listed.status === 0 && !parseDevices(listed.stdout).some((device) => device.serial === serial);
  };
  const pause = (ms, by) => sys.sleep(Math.max(0, Math.min(ms, by - sys.now())));
  const failBoot = (message) => {
    printLogTail(sys, booted ? env.EMULATOR_LOG : '');
    return fail(message);
  };

  const started = sys.now();
  const bootBy = started + BOOT_WAIT_MS;
  const up = shell(['wait-for-device'], bootBy, DEVICE_WAIT_MS);
  if (up.status !== 0) {
    return failBoot(`the device ${serial} did not come up: ${complaint(up)}`);
  }
  for (;;) {
    const probe = shell(['shell', 'getprop', 'sys.boot_completed'], bootBy);
    if (bootCompleted(probe.stdout)) {
      break;
    }
    if (probe.status !== 0 && gone(bootBy)) {
      return failBoot(`the device ${serial} went away while it booted: ${complaint(probe)}`);
    }
    pause(BOOT_POLL_MS, bootBy);
    if (sys.now() >= bootBy) {
      return failBoot(`the device ${serial} did not finish booting in ${String(BOOT_WAIT_MS / 1000)} s`);
    }
  }
  const bootSeconds = Math.round((sys.now() - started) / 1000);
  if (!booted) {
    console.log(`The device ${serial} has booted (waited ${String(bootSeconds)} s for it)`);
    return true;
  }

  const settling = sys.now();
  const settleBy = settling + SETTLE_WAIT_MS;
  shell(['shell', 'input', 'keyevent', '82'], settleBy);
  for (const [key, value] of ANDROID_SETTINGS) {
    const set = shell(['shell', 'settings', 'put', 'global', key, value], settleBy);
    if (set.status !== 0) {
      console.log(`::warning::could not set ${key} to ${value} on ${serial}: ${complaint(set)}`);
    }
  }

  let load = null;
  for (;;) {
    const probe = shell(['shell', 'cat', '/proc/loadavg'], settleBy);
    load = loadOf(probe.stdout);
    if (isSettled(load)) {
      break;
    }
    if (probe.status !== 0 && gone(settleBy)) {
      return failBoot(`the device ${serial} went away while it settled: ${complaint(probe)}`);
    }
    pause(SETTLE_POLL_MS, settleBy);
    if (sys.now() >= settleBy) {
      console.log(`::warning::the emulator's load is still ${load === null ? 'unknown' : String(load)} after `
        + `${String(SETTLE_WAIT_MS / 1000)} s: the run goes on, and the system's own dialogs may show in it`);
      return true;
    }
  }
  console.log(`The emulator ${serial} has booted (waited ${String(bootSeconds)} s for it) and settled `
    + `${String(Math.round((sys.now() - settling) / 1000))} s later (load ${String(load)})`);
  return true;
}

/** The real runner: commands, the detached emulator, the files and the clock. */
function realSystem() {
  return {
    platform: process.platform,
    arch: os.arch(),
    cores: typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length,
    user() {
      try {
        return os.userInfo().username;
      } catch {
        return '';
      }
    },
    run(command, args, { timeoutMs, input, env } = {}) {
      const result = spawnSync(command, args, {
        encoding: 'utf8',
        timeout: timeoutMs,
        input,
        env: env || process.env,
        maxBuffer: 64 * 1024 * 1024,
      });
      return {
        status: result.status,
        stdout: result.stdout || '',
        stderr: result.stderr || (result.error ? result.error.message : ''),
        timedOut: Boolean(result.error && result.error.code === 'ETIMEDOUT'),
      };
    },
    // Detached, its output to a file: it outlives this step, and holds none of the step's streams open.
    start(command, args, { env, logFile }) {
      const fd = fs.openSync(logFile, 'a');
      try {
        const child = spawn(command, args, { detached: true, stdio: ['ignore', fd, fd], env });
        child.on('error', () => {});
        child.unref();
        return { error: child.pid === undefined ? 'it did not start' : null };
      } finally {
        fs.closeSync(fd);
      }
    },
    exists: (candidate) => fs.existsSync(candidate),
    accessible(candidate) {
      try {
        fs.accessSync(candidate, fs.constants.R_OK | fs.constants.W_OK);
        return true;
      } catch {
        return false;
      }
    },
    writable(candidate) {
      try {
        fs.accessSync(candidate, fs.constants.W_OK);
        return true;
      } catch {
        return false;
      }
    },
    mkdir: (folder) => fs.mkdirSync(folder, { recursive: true }),
    append: (file, text) => fs.appendFileSync(file, text),
    freeBytes(folder) {
      try {
        const stats = fs.statfsSync(folder);
        return stats.bavail * stats.bsize;
      } catch {
        return null;
      }
    },
    tail(file, lines) {
      try {
        return fs.readFileSync(file, 'utf8').trimEnd().split('\n').slice(-lines).join('\n');
      } catch {
        return '';
      }
    },
    sleep: (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
    now: () => Date.now(),
  };
}

function main(argv, env, sys) {
  const [command] = argv;
  if (command === 'prepare') {
    return prepare(env, sys);
  }
  if (command === 'wait') {
    return wait(env, sys);
  }
  return fail('usage: android-emulator.js prepare | wait');
}

module.exports = {
  isEmulator,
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
  prepare,
  wait,
  main,
  DEFAULT_IMAGE_TAG,
  WAIT_BOUND_MINUTES,
};

if (require.main === module) {
  if (!main(process.argv.slice(2), process.env, realSystem())) {
    process.exitCode = 1;
  }
}
