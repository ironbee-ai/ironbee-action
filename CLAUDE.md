# IronBee Action

GitHub Action for IronBee CLI — Verify and fix code changes using IronBee DevTools (browser, backend, Node.js) with Claude Code.

## Project Overview

This is a **composite GitHub Action** that orchestrates [IronBee CLI](https://github.com/ironbee-ai/ironbee-cli) and [Claude Code CLI](https://github.com/anthropics/claude-code) to automatically verify code changes against a running application (a web application in a browser, or an API by calling it, as `verification_type` says) and fix issues found. Supports push, PR, manual (`workflow_dispatch`), and scheduled (`schedule`) triggers.

## Two verification modes

The verification runs either on the **IronBee platform** (a verification job created through `ironbee verify run web` or `ironbee verify run api`, as `verification_type` says, followed to a verdict) or **locally** (Claude Code on the runner, as it always did). `verification_mode` picks; `auto` reads repository visibility and whether an Anthropic credential is set. Off github.com (a GHE.com tenant, a GitHub Enterprise Server) the repository counts as private: the platform reads it only through the App registered for its host.

Everything after the verdict is shared: the fix round, the commit, the PR, the report. That is why the agent no longer commits — where a fix lands depends on the trigger, and a step decides it.

Platform mode skips every local-only setup step (Chromium, DevTools, MCP, `ironbee install`), which is most of the runner time.

## A pull request from a fork

Its `pull_request` run holds no secret, so the plan's `claim` output is `true` when that run has no `ironbee_api_key`, is on github.com, has a tunnel target and an `app_start_command` (for `ios`, an `app_path` instead), and `verification_mode` is `auto` or `platform`. Then the mode is platform, two steps make a masked proof (`claim-proof.js`) and upload the artifact its SHA-256 names (a `uses:` step, since a composite's `run:` step has no runtime token), and the CLI gets the proof as `IRONBEE_CLAIM_PROOF` in its environment, never in argv. The proof is kept from everyone outside the run. Code inside it, the pull request's own included, can read it, and can claim only that run's job with it. A claimed run sends no header anywhere (the steps pass `--claim=$CLAIM` to `resolve-plan.js`'s header entry points), posts no comment and runs no fix round. `read-job.js` turns the four refusals that are the maintainer's settings or the platform's state (`NOT_ENABLED`, `LIMIT_REACHED`, `UNAVAILABLE`, `STALE_RUN`) into `claim_refusal` and a notice, and the gate lets those through. Every other fork run, a comment run included, is refused by the plan with what is missing.

## The application's own telemetry

`app_start_command` and `app_restart_command` run with `IRONBEE_COLLECTOR_URL` (the
collector of this run's stage, resolved by `resolve-plan.js` so an empty input still
names the default stage) and `IRONBEE_API_KEY` in their environment. A service whose
OTel collector reads them ships its traces and logs into the verification session.
Nothing is written to disk for it; the values live only in those steps' environments.

## A web application or an API

`verification_type` (`web` by default, or `api`) is resolved and checked by `resolve-plan.js` and published as the plan's `verification_type` output. On the platform it is the CLI's target word, `ironbee verify run "$VERIFICATION_TYPE"`, in both the verification and the re-verification, a fork's claim included: the CLI's two targets take the same options, so nothing else differs. On the runner, an API is verified with the backend DevTools, whose protocol calls are the backend cycle's evidence: the `Configure IronBee` step turns `backend` on and `browser` off after the `ironbee_extra_config` merge, so no setting brings the browser back, and the Playwright cache and the Chromium install are skipped. The local prompt says the application is an API verified by calling it, and asks for requests and responses as evidence instead of screenshots. A deployed API answering 401 or 403 to the reachability check is a warning, not the deployment-protection refusal, and its advice follows the engine: `app_secret_headers` or `verification_context` on the platform, `verification_context` alone on the runner, where the headers do nothing. The fix round's prompt reads the type too.

## An iOS application

`verification_type: ios` is a device type (`DEVICE_TYPES` in `resolve-plan.js`, which a second device type joins without new branches). Its target is `{ kind: 'device', appPath, appId }`, and the CLI call is `ironbee verify run ios --app <app_path> [--app-id <app_id>] --device <udid>`, a fork's claim included. The plan refuses every input of an address target (`ADDRESS_TARGET_INPUTS`) for it, and the device inputs (`DEVICE_TARGET_INPUTS`) for `web` and `api`. The mode is always platform: `auto` resolves to it whatever the repository and the credential, and `local` is refused. `can_fix` is always false, and `fix_unsupported` is true when fixing is on and the run is not a claim, so the report says that fixes are not applied for the type. A fork's run claims with `app_path` in place of a tunnel target and an `app_start_command`.

The steps: `Boot the iOS simulator` runs right after the plan (`ios-simulator.js boot` chooses the simulator from `xcrun simctl list -j`, makes one of the model when the runtime has none, and starts `simctl boot`; a boot refused because the simulator is booted or booting already, from elsewhere since the list, is left to that boot, as one listed so is). `Build the application for the device` runs `app_install_command` and `app_build_command` and starts nothing. `Wait for the iOS simulator` (`simctl bootstatus -b`) runs right before `Run platform verification`, which adds `--device` with the booted udid. For a simulator the action booted, the wait goes on until the runner has settled: the two Xcode commands the CLI's device bridge runs (`simctl spawn` and `devicectl device info displays`) are timed every 5 s, until both took under 2 s three rounds in a row, 420 s at most, then a warning. Only the time is read, not the answer, and a probe cut short is never a quick one. Every probe gets at most what is left of the 420 s, so the wait ends at its bounds, and the plan's timeout floor adds them to every `ios` run: the 10 minutes of `bootstatus` and the settle's 7. The boot step also starts two things it does not wait for, their output in `$RUNNER_TEMP/ironbee-quiet-simulator.log`, which the wait prints in a group: `sudo -n mdutil -a -i off`, the runner's Spotlight indexing, on a GitHub-hosted runner only; and, for a simulator the action boots, `ios-simulator.js quiet <udid>`, which waits for the boot (`simctl bootstatus`) and stops the simulator's services a verification does not use until its next boot (`QUIET_SERVICES`: search and indexing, Siri, suggestions and on-device models, media analysis, reports, content downloads; none an application may call), unless the job's `env` sets `IRONBEE_KEEP_SIMULATOR_SERVICES: true`. Each service is its own `simctl spawn <udid> launchctl remove`, four at a time through `xargs`: `/bin/sh` spawned in a simulator aborts on the hosted runner, and `mdutil` takes over a minute there, which is why neither is waited for. Nothing of it fails the run. Measured on a 3-core hosted runner with a wider list than this one: the load average went from 240-600 to 15-60 in four minutes. `Shut down the iOS simulator` stops one the action booted, before the gate.

## An Android application

`verification_type: android` is the second device type, under the same rules, with an `.apk` in `app_path` and a package name in `app_id`. The CLI call is `ironbee verify run android --app <app_path> [--app-id <app_id>] --device <serial>`. `device_name` is the serial of an emulator online already (`emulator-<port>`, the only kind the CLI's bridge serves), and `device_image` (Android's alone in `DEVICE_TARGET_INPUTS`, refused for `ios`) is the system image of an emulator the action boots: a tag on API 34 for the runner's architecture (`google_apis` by default, not `google_atd`, whose screen is not recorded) or a whole sdkmanager package, checked by the plan.

The steps: `Prepare the Android device` runs right after the iOS boot step. `android-emulator.js prepare` reads `adb devices`, and an emulator online is used as it is, with nothing installed or changed (a phone or an `adb connect` address is passed over). Otherwise, on Linux, and on a GitHub-hosted runner only: KVM for the runner's user (udev's rule, only when `/dev/kvm` is not open to it, then `udevadm settle` and a second look), the SDK's folder for that user (only when not writable and an install is needed), the Haskell and CodeQL toolchains removed (never the NDK or .NET, which the build after it may need), and the emulator and the image through sdkmanager with three tries. A self-hosted runner is never changed and gets nothing installed: the step fails naming what it lacks, KVM for its user or the packages its SDK does not have. Then, on either: the device made in the job's own folder, `RUNNER_TEMP/ironbee-avd`, given to avdmanager and the emulator alike as `ANDROID_AVD_HOME` (so no device of the runner's is replaced and none outlives the job), with a 2 GB data partition, and the emulator started detached with the runner's cores and 3 GB, its log in `RUNNER_TEMP`. `Wait for the Android device` runs right before the iOS wait: the boot's end, then, for an emulator the action started, the error dialogs and the animations off and the wait until the guest's load is under 3, 420 s at most, then a warning. Every call gets at most what is left of its stage's bound (the boot's 300 s, the settle's 420 s), so the plan's timeout floor adds those 12 minutes to every `android` run, and a probe that fails while adb no longer lists the device fails the step at once, with the emulator's log. `Run platform verification` adds `--device` with the serial and puts the device step's adb first on its `PATH`. `Shut down the Android emulator` stops one the action started (`adb emu kill`), before the gate.

## How It Works (local mode)

1. Installs `@ironbee-ai/cli` and `@anthropic-ai/claude-code` globally
2. Writes `.ironbee/config.json` with the collector URL, per-mode DevTools enable flags, and per-mode MCP `LOG_FILE` paths under `.ironbee/artifacts/` so DevTools logs ship with the evidence (the IronBee API key is **never** written to disk — it is passed to `ironbee install` and `claude` as the `IRONBEE_API_KEY` env var, inherited by hooks and MCP subprocesses); `ironbee_extra_config` JSON is deep-merged on top so any IronBee CLI setting can be overridden without a dedicated input, except that an API run (`verification_type: api`) keeps `backend` on and `browser` off
3. Runs `ironbee install --client claude` to set up hooks, skills, rules, and MCP config
4. Sets up Playwright Chromium with GitHub Actions cache, for a web application only
5. Builds a context-aware verification prompt:
   - **push/PR**: diff-based verification with `/ironbee-verify`
   - **manual/scheduled**: full application verification with `/ironbee-verify full`
6. Runs Claude Code CLI with IronBee hooks + IronBee DevTools MCP (`@ironbee-ai/devtools`)
7. Collects evidence (screenshots and recordings, or an API's requests and responses, and the verdicts) and uploads as artifacts
8. Posts a verification report comment on PRs
9. On non-PR events (push, manual, scheduled), creates a fix PR if issues are found

## Architecture

This is a **composite action** (`runs: using: composite`) — not a JS action. It runs Claude Code CLI directly (not via `claude-code-action`).

**Decisions live in `scripts/`, not in YAML-embedded shell.** A decision written in a `run:` block cannot be tested: there is no way to ask "what would this do for a private repository with no Anthropic key" short of pushing a commit and waiting for a runner. Every branch — the mode, the target, the port, the repository binding, the verdict, the report, the fix prompt — is a pure function in a script with a test beside it. The steps invoke commands and wire outputs, and that is all.

## Project Structure

```
action.yml                # Composite action definition — steps only
ghes/action.yml           # GitHub Enterprise Server entry point, generated from
                          #   action.yml by scripts/build-ghes-action.js
scripts/
  resolve-plan.js         # mode, what is verified (web / api / ios / android), target, port, repo
                          #   binding, CLI flags, budget floor, and whether a fork's run claims
  ios-simulator.js        # the simulator an ios run verifies on, from simctl's list: its
                          #   boot started before the build, and the wait for it to
                          #   boot and for the runner to settle after
  android-emulator.js     # the emulator an android run verifies on: one online already, or one
                          #   installed, made and started before the build, and
                          #   the wait for it to boot and settle after
  github-host.js          # the host of the server URL and its flavor (github_com /
                          #   ghe_com / ghes), for `gh` and the artifact steps
  claim-proof.js          # a fork's claim: the masked proof, and the artifact its hash names
  read-job.js             # `ironbee verify --json` output -> verdict / job_id / job_url /
                          #   failure_code / platform_publishes / claim_refusal; job_url is
                          #   the job's `publicUrl` when it is a plain https address, else the console session
  build-report.js         # report markdown, from artifacts (local) or a job body (platform)
  build-fix-prompt.js     # fix-only prompt built from a failing verdict
  build-verify-prompt.js  # a platform run's prompt: the prompt, then verification_context
                          #   under its own heading
  fix-paths.js            # the paths a fix touched: a tree snapshot before it, the diff
                          #   after it, and the staging of those paths alone
  watch-app.js            # runs the CLI while it waits for the application this action
                          #   started, and ends the wait when that exits with an error first
  find-node.sh            # the Node.js the action runs on: the job's own when 22.16.0
                          #   or newer, the tool cache's, or nodejs.org's 22, checked, and
                          #   the prefix its tools install into. Shell, because the job
                          #   may have no Node.js to run a script on
  build-ghes-action.js    # writes ghes/action.yml from action.yml; --check fails on drift
tests/
  *.test.js               # node --test, no dependencies
  action-inputs.test.js   #   the action.yml <-> resolve-plan.js seams: every referenced
                          #   input declared, every read env var exported, every table
                          #   entry's fallback equal to the declared default
.github/workflows/
  build.yml               # CI: validate both entry points, check ghes/action.yml is
                          #   the generated one, run the script tests
  release.yml             # Release: check ghes/action.yml, tag + GitHub Release
CLAUDE.md                 # This file
README.md                 # Usage documentation
LICENSE                   # MIT
```

Run the tests with `node --test tests/*.test.js`.

## Action Inputs

Grouped by area in `action.yml`, in this order, and the README table mirrors it.

**Where it runs:** `verification_mode` (`auto` / `platform` / `local`)
**IronBee — account & endpoints:** `ironbee_api_key` (required), `ironbee_api_url`, `ironbee_collector_url`, `ironbee_console_url`, `ironbee_cli_version`, `ironbee_project`
**IronBee — the job (platform only):** `ironbee_bind_repository`, `ironbee_job_timeout_minutes`
**IronBee — DevTools platforms (local only):** `ironbee_browser_devtools` (default `true`), `ironbee_backend_devtools`, `ironbee_node_devtools`, `ironbee_python_devtools`, `ironbee_terminal_devtools`
**IronBee — config & hygiene:** `ironbee_extra_config` (raw JSON, deep-merged into `.ironbee/config.json`), `ironbee_exclude_files`
**Claude auth (one required):** `anthropic_api_key`, `claude_code_oauth_token`
**Claude Code — install & runtime (local only):** `claude_code_cli_version`, `claude_code_model`, `claude_code_max_turns`, `claude_code_args`
**What to verify:** `verification_type`, `verification_prompt`, `verification_context`, `verification_apply_fix`
**App:** `app_install_command`, `app_build_command`, `app_start_command`, `app_url`, `app_port`, `app_wait_seconds`, `app_headers`, `app_secret_headers`, and for `ios` and `android` `app_path`, `app_id`, `device_name`, and for `android` `device_image`
**GitHub:** `github_token`
**Options:** `working_directory`, `verbose`

Two naming rules the prefixes encode. `ironbee_*` and `claude_code_*` name the **engine
the input configures**, which is what makes "does nothing in the other mode" readable off
the name; `verification_*` carries neither prefix because those inputs reach whichever engine
runs.

Inputs have **no type** — GitHub validates nothing and `type: choice` / `type: boolean`
exist only for `workflow_dispatch` and `workflow_call`, never for an action. So every
boolean input is parsed in `resolve-plan.js` against one vocabulary
(`true`/`1`/`yes`/`on`, `false`/`0`/`no`/`off`) and an unrecognised value **fails the run
naming the input**. Do not add a bare `== 'true'` comparison in a step: that is a third,
narrower vocabulary, and `verbose: on` would then be on in the generated config and off in
the step. `verbose` and `ironbee_exclude_files` are read back from the plan's own outputs
for exactly that reason.

The repository binding measures the changeset from the first base that says
something: the push event's own `before` (it spans every commit in the push, so
it must keep precedence or a multi-commit push silently narrows to its tip),
then the commit's first parent, then nothing. Every other event — a manual
dispatch, a schedule — goes straight to the parent: a dispatch is nearly always
a push being re-run with one setting changed, and a run with no changeset
answers a different question than the one it repeats. `before` is skipped both when this
checkout cannot resolve it and when it resolves to a tree identical to the
commit's — an empty changeset is not an answer, it is a rewrite measured against
itself, and the parent is strictly more to review rather than less. The parent step matters more than it looks
— a force-push orphans the SHA the event reports as `before`, so the shape every
"re-push this change and verify it again" loop takes would otherwise bind the
commit and declare nothing changed, leaving the agent reviewing an application
instead of a change. The parent is read with `git cat-file commit` rather than
`rev-parse <sha>^`, because the default checkout is one commit deep and the
graft makes git report the commit as parentless while the object still names it.

The service endpoints resolve as a set, not one at a time. `ironbee_collector_url`
is the CLI's own stage-inference key, so the generated config **omits**
`collector.url` when nobody named one rather than writing a guess — a written
value pins the CLI's api/console derivation to whatever stage this action
picked. `ironbee_console_url` is the action's own (the report builder uses it,
not the CLI), so `resolve-plan.js` derives it from the collector when it is
unset and publishes it as the `console_url` step output. Report steps read that
output, never the raw input.

Each mode ignores the other's inputs, and `resolve-plan.js` warns in **both** directions
from two tables (`LOCAL_ONLY_INPUTS`, `PLATFORM_ONLY_INPUTS`). Membership is compared
against the input's declared default, not tested for presence — an input with a default is
always present, so presence would put every defaulted input in every warning. A new input
that only one mode reads belongs in one of those tables, with its `action.yml` default
copied into `fallback`.

## Action Outputs

- `verdict` — `pass` / `fail` / `not_applicable` / `unknown`
- `mode` — where the verification ran (`platform` / `local`)
- `job_id`, `job_url` — platform mode only. `job_url` is the job's public page (`publicUrl`, answered when the project shares its verifications) when the API answers a plain https address for it, otherwise the console session link. Any other answer, or an older API that leaves the field out, reads as none. The report's link is the same one
- `artifacts_url` — local mode only; platform evidence lives in the Console
- `platform_publishes` — `true` when the platform publishes the run on the pull request itself; `false` otherwise, and in local mode

## Key Conventions

- No TypeScript, no npm dependencies — including the tests, which use Node's built-in runner
- Decision logic goes in `scripts/` with a test beside it, never in a `run:` block
- Claude Code CLI is called directly with `--output-format stream-json` for live CI logs
- Browser binaries cached at `~/.cache/ms-playwright` using `actions/cache`
- Browser downloads skipped during npm install (`PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=true`)
- IronBee hooks enforce verification flow (recording, screenshots, verdicts)
- PR comments are created/updated (not duplicated) using GitHub API
- No report comment when the job carries a `publication` (`platform_publishes=true` from `read-job.js`, the re-verified job's answer first): the platform writes that run on the pull request itself, and the report stays in the step summary. Only presence counts, never its `status`; an older API that leaves the field out reads as none
- Evidence uploaded via `actions/upload-artifact@v4` with 30-day retention, skipped under `steps.github-host.outputs.flavor == 'ghes'`. GitHub Enterprise Server serves no v4, and github.com refuses v3 when it sets the job up (a skipped step's `uses:` included), so `action.yml` names no v3 action at all. The server has its own entry point, `ghes/action.yml` (`ironbee-ai/ironbee-action/ghes@v1`), generated from `action.yml` by `scripts/build-ghes-action.js`: the uploads on `@v3.2.2` and run on the server alone, the scripts one level up, the name and description its own, nothing else. That version answers no artifact address, so the report there has no download link
- **Never edit `ghes/action.yml` by hand.** Change `action.yml`, then run `node scripts/build-ghes-action.js`; `tests/build-ghes-action.test.js` and the CI's `--check` fail on a copy that is not the generated one, and the release stops before tagging on such a copy
- Every step that calls `gh` sets `GH_HOST` from the `github-host` step and hands the token as both `GH_TOKEN` and `GH_ENTERPRISE_TOKEN` (`gh` reads the first on github.com and `*.ghe.com`, the second on a GitHub Enterprise Server); `tests/action-inputs.test.js` fails on a `gh` step without them
- PR comment includes a session-level IronBee Console link (above the verdict badge) and a per-cycle verification link (`?activityId=…&verificationId=…`) under each cycle heading; host from `ironbee_console_url`, or derived from the collector's stage when that is unset
- User prompt passed via env var to prevent shell command substitution
- `verification_context` goes with every prompt and a comment's prompt never replaces it: a section of its own in the local prompt, and after the prompt under its own heading on the platform (`build-verify-prompt.js`), in the re-verification too. A prompt and context over the platform's 4,000-character cap stop the platform step before the CLI, naming the context, and a comment's focus is judged the same way by `parse-command.js`, which answers it on the pull request; a prompt alone is left to the platform as before. Empty sends exactly what a run sent before it existed
- IronBee API key never written to `.ironbee/config.json`; provided as `IRONBEE_API_KEY` env on the `ironbee install` and `claude` steps so hooks and MCP subprocesses inherit it
- No heredocs in action.yml — all content written via echo/printf to avoid YAML parsing issues
- Trigger-aware: adapts prompt and fix behavior based on event type
- The action's Node.js never goes on the job's `PATH`: no `actions/setup-node`, nothing written to `GITHUB_PATH`. `Find the Node.js the action runs on` outputs `path`, what the action's own steps put first (the prefix its tools install into, then its Node.js unless the job's own is used), and `tools`, that prefix. Every `npm install -g` takes `--prefix "$ACTION_TOOLS"`, and nothing sets npm's prefix for anyone else. A step that runs `node`, `npm`, `npx`, `ironbee` or `claude` carries `ACTION_BIN: ${{ steps.node.outputs.path }}` and starts with `export PATH="${ACTION_BIN:+$ACTION_BIN:}$PATH"`. A step that also runs the application's commands, or git commands whose hooks are the repository's (the commit and the push), leaves its `PATH` the job's and names the action's on its own calls alone, as `PATH="$ACTION_PATH" …`. `tests/action-inputs.test.js` fails on a call with neither
- The history comes without file contents on GitHub-hosted runners only (`RUNNER_ENVIRONMENT`): git keeps the filter in the repository's config, and a self-hosted runner keeps its checkout. A filtered fetch that fails while the checkout is still shallow puts that config back as it was, so the plain fetch after it is not filtered too. One that brought the history and failed after it, on a ref, keeps the filter, without which the missing contents could never be fetched
- A commit is looked up with `git rev-list -n 1 --missing=print`, never `cat-file -e`: in a history without file contents that asks origin for a commit it lacks, and a server that serves any commit by id hands back one a force-push left behind
- **NEVER update the `v1` tag** — it is published on GitHub Marketplace and used by external users. Use `v0` tag for development and testing
- The action performs the commit and the push; the agent only edits files
- `app_start_command` runs under a shell that writes its exit status to `.ironbee/app.exit`. While the CLI waits for a tunnel target's port, `watch-app.js` runs it and reads that file: a non-zero status with the port found closed by every look for five seconds from the first that saw it is an application that died while starting (what it started can open the port just after it ends: a container's published port, a bridge), so the CLI gets one SIGTERM (a job it already created is cancelled, not orphaned), the end of `app.log` is printed as an error, and an empty CLI output becomes a failure envelope with the reason, which `read-job.js` and the report read. A status of 0 is a hand-off (`docker compose up -d`, a process manager) and the wait goes on as before. Watching ends at the port's first connection. The restart before a re-verification is watched the same way when it is the action's own; an `app_restart_command` is run to completion and not watched
- The last step in `action.yml` is the gate that exits with the verification's result. Nothing may be added after it. It passes on a `pass` verdict, and on `not_applicable` only in a run that applied no fix (`FIX_APPLIED`, from the platform fix step's or the local engine's `fixed`, counted only when the plan's `can_fix` is `true`, as the outcome steps count it): after a fix it fails, since the fix went unverified. On the platform engine the CLI exits 1 for `not_applicable` on purpose, so exit 1 with that verdict passes under the same rule, with a notice that nothing was verified; any other non-zero exit fails, as does exit 1 with any other verdict. The commit and the fix PR steps keep a fix only when the verification after it passed (`job-reverified` `pass` on the platform, the local `verdict` step's `pass` on the runner), except on a deployed URL, where none can run and the fix lands as before. The report says "Nothing was verified" under a `not_applicable` badge, with the verdict's reason

## Related Projects

- **ironbee-cli** (`@ironbee-ai/cli`): The CLI tool this action uses for verification hooks
- **claude-code** (`@anthropic-ai/claude-code`): Claude Code CLI
- **ironbee-devtools** (`@ironbee-ai/devtools`): MCP server for IronBee verification, with browser (Playwright), backend, and Node.js modes
