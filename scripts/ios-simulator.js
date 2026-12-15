#!/usr/bin/env node

// The iOS simulator an `ios` run verifies on: which one, its boot started
// before the build and waited for after it, so the two overlap.
//
// Which one is a pure function of what `xcrun simctl list -j` answers, so the
// test file asks it without Xcode. The entry points at the bottom run `simctl`
// through a runner the tests replace, and write the step's outputs.
//
//   node ios-simulator.js boot          choose one, make it when needed, start its boot
//   node ios-simulator.js wait <udid>   wait until that simulator has finished booting,
//                                       and settled when this action booted it

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const IOS_RUNTIME_PREFIX = 'com.apple.CoreSimulator.SimRuntime.iOS-';

// A numbered iPhone with no suffix: `iPhone 17`, not Pro, Max, Air, e or Duo.
const PLAIN_IPHONE = /^iPhone \d+$/;

const LIST_TIMEOUT_MS = 60_000;
const CREATE_TIMEOUT_MS = 60_000;
const BOOT_TIMEOUT_MS = 120_000;
const WAIT_TIMEOUT_MS = 600_000;
const SETTLE_WAIT_MS = 420_000;
const SETTLE_POLL_MS = 5_000;
const PROBE_TIMEOUT_MS = 10_000;
// A probe answers in about a second on a runner at rest.
const SETTLED_PROBE_MS = 2_000;
// One quick answer comes in the middle of a busy stretch too.
const SETTLED_ROUNDS = 3;
/** The most the wait can take before the verification: the boot's bound, then the settle's, which every probe keeps to. */
const WAIT_BOUND_MINUTES = Math.ceil((WAIT_TIMEOUT_MS + SETTLE_WAIT_MS) / 60_000);

function versionParts(version) {
  return String(version).split('.').map((part) => Number(part) || 0);
}

function newerFirst(a, b) {
  const av = versionParts(a);
  const bv = versionParts(b);
  for (let i = 0; i < Math.max(av.length, bv.length); i += 1) {
    const diff = (bv[i] || 0) - (av[i] || 0);
    if (diff !== 0) {
      return diff;
    }
  }
  return 0;
}

/**
 * `…SimRuntime.iOS-26-2` → `26.2`. A runtime made for one device carries that
 * device after the version (`…iOS-27-2-iPhone19-4`), so the leading numbers alone.
 */
function versionOfIdentifier(identifier) {
  const parts = identifier.slice(IOS_RUNTIME_PREFIX.length).split('-');
  const end = parts.findIndex((part) => !/^\d+$/.test(part));
  return (end < 0 ? parts : parts.slice(0, end)).join('.');
}

/** The usable iOS runtimes, newest first, each with the simulators it offers. */
function iosRuntimes(list) {
  const runtimes = list && Array.isArray(list.runtimes) ? list.runtimes : [];
  return runtimes
    .filter((runtime) => runtime && typeof runtime.identifier === 'string'
      && runtime.identifier.startsWith(IOS_RUNTIME_PREFIX) && runtime.isAvailable !== false)
    .map((runtime) => {
      const version = typeof runtime.version === 'string' && runtime.version !== ''
        ? runtime.version
        : versionOfIdentifier(runtime.identifier);
      return {
        identifier: runtime.identifier,
        version,
        name: typeof runtime.name === 'string' && runtime.name !== '' ? runtime.name : `iOS ${version}`,
        deviceTypes: (Array.isArray(runtime.supportedDeviceTypes) ? runtime.supportedDeviceTypes : [])
          .filter((type) => type && typeof type.identifier === 'string' && typeof type.name === 'string'),
      };
    })
    .sort((a, b) => newerFirst(a.version, b.version));
}

/** The leading model number of an iPhone's name, or -1 for a name with none. */
function modelNumber(name) {
  const match = name.match(/^iPhone (\d+)/);
  return match ? Number(match[1]) : -1;
}

/**
 * The newest iPhone a runtime offers: the plain numbered one with the highest
 * number, else the iPhone with the highest number, else the first iPhone.
 * The Duo and the other suffixed models are taken only when nothing plain is there.
 */
function newestIphone(deviceTypes) {
  const iphones = deviceTypes.filter((type) => type.productFamily === 'iPhone');
  const plain = iphones.filter((type) => PLAIN_IPHONE.test(type.name));
  const pool = plain.length > 0 ? plain : iphones;
  let best = null;
  for (const type of pool) {
    if (best === null || modelNumber(type.name) > modelNumber(best.name)) {
      best = type;
    }
  }
  return best;
}

/** The available simulators of a runtime, as `simctl list -j` lists them. */
function devicesOf(list, runtimeIdentifier) {
  const devices = list && list.devices && Array.isArray(list.devices[runtimeIdentifier])
    ? list.devices[runtimeIdentifier]
    : [];
  return devices.filter((device) => device && typeof device.udid === 'string' && device.udid !== ''
    && typeof device.name === 'string' && device.isAvailable !== false);
}

/** A booted one first, so a run on a machine that kept one waits for nothing. */
function preferred(devices) {
  return devices.find((device) => device.state === 'Booted') || devices[0] || null;
}

function existing(device, runtime) {
  return {
    error: null,
    udid: device.udid,
    name: device.name,
    os: runtime.name,
    state: typeof device.state === 'string' ? device.state : 'Unknown',
    create: null,
  };
}

/**
 * The simulator to verify on, from `simctl list -j`'s answer.
 *
 * Named: the newest iOS runtime that offers a simulator of that name, and a
 * simulator of that model on it, made when there is none. A name no runtime
 * offers may still be a simulator's own, such as one a self-hosted Mac keeps.
 * Unnamed: the newest iPhone of the newest runtime that offers a plain one, so
 * a runtime made for one device alone (the Duo's) is not taken by default.
 *
 * @returns {{ error: string|null, udid: string, name: string, os: string, state: string,
 *   create: { deviceType: string, runtime: string }|null }}
 */
function chooseSimulator(list, deviceName) {
  const runtimes = iosRuntimes(list);
  const wanted = String(deviceName == null ? '' : deviceName).trim();
  if (runtimes.length === 0) {
    return { error: 'this runner\'s Xcode has no iOS simulator runtime: run on a macOS image that has one' };
  }

  let runtime = null;
  let deviceType = null;
  if (wanted !== '') {
    for (const candidate of runtimes) {
      const offered = candidate.deviceTypes.find((type) => type.name === wanted);
      if (offered) {
        runtime = candidate;
        deviceType = offered;
        break;
      }
    }
    if (deviceType === null) {
      for (const candidate of runtimes) {
        const named = preferred(devicesOf(list, candidate.identifier).filter((device) => device.name === wanted));
        if (named !== null) {
          return existing(named, candidate);
        }
      }
      const offered = [...new Set(runtimes.flatMap((candidate) => candidate.deviceTypes
        .filter((type) => type.productFamily === 'iPhone')
        .map((type) => type.name)))];
      return {
        error: `no iOS runtime of this runner's Xcode offers a simulator named "${wanted}", and no simulator has that name`
          + (offered.length > 0 ? `. The iPhones it offers: ${offered.join(', ')}` : ''),
      };
    }
  } else {
    runtime = runtimes.find((candidate) => candidate.deviceTypes.some((type) => type.productFamily === 'iPhone'
      && PLAIN_IPHONE.test(type.name)))
      || runtimes.find((candidate) => candidate.deviceTypes.some((type) => type.productFamily === 'iPhone'))
      || null;
    if (runtime === null) {
      return { error: 'no iOS runtime of this runner\'s Xcode offers an iPhone simulator: name one in device_name' };
    }
    deviceType = newestIphone(runtime.deviceTypes);
  }

  const ofModel = devicesOf(list, runtime.identifier).filter((device) => device.deviceTypeIdentifier === deviceType.identifier);
  const reused = ofModel.find((device) => device.state === 'Booted')
    || ofModel.find((device) => device.name === deviceType.name)
    || ofModel[0]
    || null;
  if (reused !== null) {
    return existing(reused, runtime);
  }
  return {
    error: null,
    udid: '',
    name: deviceType.name,
    os: runtime.name,
    state: 'Shutdown',
    create: { deviceType: deviceType.identifier, runtime: runtime.identifier },
  };
}

/** Whether a simulator in this state is to be booted, rather than booted or booting already. */
function needsBoot(state) {
  return state !== 'Booted' && state !== 'Booting';
}

// ─── The shell entry points ──────────────────────────────────────────────────

/** Runs `xcrun` with `args`, its output captured. */
function runXcrun(args, timeoutMs) {
  // `simctl list -j` on a Mac with many runtimes and devices outgrows Node's 1 MiB default.
  const result = spawnSync('xcrun', args, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
  return {
    status: result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || (result.error ? result.error.message : ''),
    timedOut: Boolean(result.error && result.error.code === 'ETIMEDOUT'),
  };
}

/** The last line a failed `xcrun` said, its error stream first. */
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

/**
 * Chooses the simulator, makes it when there is none of that model, and
 * starts its boot. `simctl boot` returns once the boot has started, and the
 * build runs while it goes on. Returns false after printing the error.
 */
function boot(env, run) {
  const listed = run(['simctl', 'list', '-j'], LIST_TIMEOUT_MS);
  if (listed.status !== 0) {
    console.log(`::error::xcrun simctl list failed: ${complaint(listed)}. An ios verification runs on a macOS runner with Xcode`);
    return false;
  }
  let list;
  try {
    list = JSON.parse(listed.stdout);
  } catch {
    console.log('::error::xcrun simctl list answered something that is not JSON');
    return false;
  }
  const choice = chooseSimulator(list, env.DEVICE_NAME);
  if (choice.error) {
    console.log(`::error::${choice.error}`);
    return false;
  }

  let udid = choice.udid;
  if (choice.create !== null) {
    const made = run(['simctl', 'create', choice.name, choice.create.deviceType, choice.create.runtime], CREATE_TIMEOUT_MS);
    udid = made.status === 0 ? made.stdout.trim() : '';
    if (udid === '') {
      console.log(`::error::could not create the ${choice.name} simulator on ${choice.os}: ${complaint(made)}`);
      return false;
    }
    console.log(`Created the ${choice.name} simulator on ${choice.os} (${udid})`);
  }

  // Only a simulator this run booted is shut down at the end of the job.
  let booted = false;
  if (needsBoot(choice.state)) {
    const started = run(['simctl', 'boot', udid], BOOT_TIMEOUT_MS);
    // Refused because something else has booted it, or is booting it, since the
    // list: left to that boot, as one listed so is.
    const current = /current state: (\w+)/i.exec(started.stderr);
    if (started.status !== 0 && (current === null || needsBoot(current[1]))) {
      console.log(`::error::could not boot the ${choice.name} simulator on ${choice.os} (${udid}): ${complaint(started)}`);
      return false;
    }
    booted = started.status === 0;
    console.log(`Booting the ${choice.name} simulator on ${choice.os} (${udid}); the build runs meanwhile`);
  } else {
    console.log(`The ${choice.name} simulator on ${choice.os} (${udid}) is ${choice.state.toLowerCase()} already`);
  }
  writeOutputs({ udid, name: choice.name, os: choice.os, booted: booted ? 'true' : 'false' });
  return true;
}

/** The Xcode commands the CLI's device bridge runs on the runner while a device is driven. */
function settleProbes(udid, displaysFile) {
  return [
    ['simctl', 'spawn', udid, 'launchctl', 'print', 'system'],
    ['devicectl', 'device', 'info', 'displays', '--device', udid, '--json-output', displaysFile, '--quiet'],
  ];
}

/** Whether a round whose slowest probe took `slowestMs` is a quick one. */
function isQuick(slowestMs) {
  return slowestMs < SETTLED_PROBE_MS;
}

function seconds(ms) {
  return (ms / 1000).toFixed(1);
}

/**
 * Waits until the runner answers again. A simulator's first boot leaves the
 * system's own first-run work going, and on a small runner the bridge's Xcode
 * commands then take longer than the bridge waits for them. Only how long a
 * probe takes is read, not what it answers: an Xcode without the command
 * refuses as fast.
 */
function settle(udid, run, clock) {
  const displaysFile = path.join(os.tmpdir(), `ironbee-settle-${udid}.json`);
  const started = clock.now();
  const by = started + SETTLE_WAIT_MS;
  let quickRounds = 0;
  let slowest = 0;
  let settled = true;
  for (;;) {
    let round = 0;
    let cut = false;
    for (const probe of settleProbes(udid, displaysFile)) {
      const asked = clock.now();
      // At most what is left of the settle, so it ends at its bound (never 0,
      // which would be no timeout). A probe cut short is no quick one.
      const answer = run(probe, Math.max(1, Math.min(PROBE_TIMEOUT_MS, by - asked)));
      round = Math.max(round, clock.now() - asked);
      cut = cut || answer.timedOut;
    }
    slowest = Math.max(slowest, round);
    quickRounds = isQuick(round) && !cut ? quickRounds + 1 : 0;
    if (quickRounds >= SETTLED_ROUNDS) {
      break;
    }
    clock.sleep(Math.max(0, Math.min(SETTLE_POLL_MS, by - clock.now())));
    if (clock.now() >= by) {
      settled = false;
      break;
    }
  }
  fs.rmSync(displaysFile, { force: true });
  return { settled, waitedMs: clock.now() - started, slowestMs: slowest };
}

const realClock = {
  now: () => Date.now(),
  sleep: (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
};

/**
 * Waits until the simulator has finished booting, and for one this action
 * booted until the runner has settled. Returns false after printing the error.
 */
function wait(udid, run, { booted = false, clock = realClock } = {}) {
  if (!String(udid || '').trim()) {
    console.log('::error::no simulator to wait for: the step that boots it gave none');
    return false;
  }
  const started = clock.now();
  // `-b` boots it first when it is not booting, so a boot that never started is not waited for forever.
  const status = run(['simctl', 'bootstatus', udid, '-b'], WAIT_TIMEOUT_MS);
  if (status.status !== 0) {
    console.log(`::error::the simulator ${udid} did not finish booting: ${complaint(status)}`);
    return false;
  }
  const bootedLine = `The simulator ${udid} has booted (waited ${String(Math.round((clock.now() - started) / 1000))} s for it)`;
  if (!booted) {
    console.log(bootedLine);
    return true;
  }

  const { settled, waitedMs, slowestMs } = settle(udid, run, clock);
  if (!settled) {
    console.log(bootedLine);
    console.log(`::warning::the runner's Xcode commands still took up to ${seconds(slowestMs)} s after `
      + `${String(SETTLE_WAIT_MS / 1000)} s: the run goes on, and a call on the device may not answer in time`);
    return true;
  }
  console.log(`${bootedLine} and settled ${String(Math.round(waitedMs / 1000))} s later `
    + `(its commands took up to ${seconds(slowestMs)} s meanwhile)`);
  return true;
}

function main(argv, env, run) {
  const [command, udid] = argv;
  if (command === 'boot') {
    return boot(env, run);
  }
  if (command === 'wait') {
    return wait(udid, run, { booted: env.DEVICE_BOOTED === 'true' });
  }
  console.log('::error::usage: ios-simulator.js boot | wait <udid>');
  return false;
}

module.exports = { chooseSimulator, iosRuntimes, newestIphone, needsBoot, isQuick, boot, wait, main, WAIT_BOUND_MINUTES };

if (require.main === module) {
  if (!main(process.argv.slice(2), process.env, runXcrun)) {
    process.exitCode = 1;
  }
}
