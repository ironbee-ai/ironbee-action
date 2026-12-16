# IronBee Action

GitHub Action for [IronBee CLI](https://github.com/ironbee-ai/ironbee-cli) — Verify and fix code changes using IronBee DevTools (browser, backend, and Node.js modes) with Claude Code.

## Demo

https://github.com/user-attachments/assets/4015258a-a6d5-45dd-8ddf-5d736d489436

## What It Does

IronBee Action verifies your code changes against a running application, fixes what it finds, and reports on the pull request.

## Two ways to verify

The verification itself can run in one of two places. Everything after it — the verdict, the fix, the commit, the report — is the same either way.

| | **Platform** | **Local** |
|---|---|---|
| Where the agent runs | IronBee's infrastructure | this runner |
| Model cost | IronBee's | your Anthropic account |
| Runner setup | none — no Chromium, no DevTools install | Chromium (none for an API), DevTools, MCP, ~2 minutes |
| Needs an Anthropic credential | only to fix what it finds | yes |
| Evidence | in the IronBee Console | Console **and** a workflow artifact |
| Private repositories | needs the IronBee GitHub App installed | works with any checkout |

`verification_mode` picks between them and defaults to `auto`:

- the repository is **public** → **platform**. A public repository can be checked out without the GitHub App.
- the repository is **private** and an Anthropic credential is set → **local**. A private repository needs the App, and whether it is installed is the one thing the action cannot check for free — so it uses the engine it knows can run. **If the App does cover your repository, set `verification_mode: platform`.**
- the repository is **private** with no Anthropic credential → **platform**, because it is the only engine available. If the App is missing the run fails saying so — set `ironbee_bind_repository: false` to verify the application without a checkout instead.

Off github.com (a GHE.com tenant, a GitHub Enterprise Server) the repository counts as private whatever its visibility: the platform reads it only through the App registered for its host. See [GitHub Enterprise](#github-enterprise).

An iOS or Android application is verified on the platform only, whatever the repository. See [An iOS application](#an-ios-application) and [An Android application](#an-android-application).

## A web application or an API

`verification_type` says what is verified. `web`, the default, is a web
application, verified in a browser. `api` is an API, verified by calling it:
HTTP, GraphQL, gRPC and WebSocket requests, and the responses they get. Both
take the same target, a deployed `app_url` or an application started on the
runner, and both run in either mode.

```yaml
      - uses: ironbee-ai/ironbee-action@v1
        with:
          ironbee_api_key: ${{ secrets.IRONBEE_API_KEY }}
          verification_type: api
          app_start_command: 'npm start'
          app_port: '8080'
```

- **On the platform** the job runs the platform's API harness in place of the
  browser one. A pull request from a fork claims an API's verification just as
  it claims a web application's.
- **On this runner** the agent verifies an API with the backend DevTools: the
  action turns them on and the browser DevTools off, whatever
  `ironbee_browser_devtools`, `ironbee_backend_devtools` and
  `ironbee_extra_config` say, and installs no browser. The other DevTools
  platforms (Node.js, Python, terminal) apply as you set them. The agent saves
  the requests it made and the responses they got as the run's evidence.
- **A deployed API that answers 401 or 403** to the action's first request is a
  warning, not a refusal: an API that needs credentials says so, where a web
  application would be showing a login page. On the platform, give the run the
  credentials in `app_secret_headers`, or say in `verification_context` how to
  obtain them. The request carries the headers you gave, so a 401 or 403 that
  answers `app_secret_headers` says to check that their credentials are valid
  for the API. Plain `app_headers` carry no credentials. On
  this runner the headers do nothing, so say it in `verification_context`.

## An iOS application

`verification_type: ios` verifies an iOS application on a simulator of the
runner. The action builds the application with `app_build_command`, and the
IronBee CLI installs the `.app` that `app_path` names on the simulator. The
platform's agent then drives the application through a reverse tunnel, and
records it as it does a web application.

```yaml
jobs:
  verify:
    runs-on: macos-15
    # The floor the action prints at the top of its log, plus the time the build takes.
    timeout-minutes: 120
    steps:
      - uses: actions/checkout@v4

      - uses: ironbee-ai/ironbee-action@v1
        with:
          ironbee_api_key: ${{ secrets.IRONBEE_API_KEY }}
          verification_type: ios
          app_build_command: >-
            xcodebuild -project MyApp.xcodeproj -scheme MyApp -configuration Debug
            -destination 'generic/platform=iOS Simulator' -derivedDataPath build build
          app_path: build/Build/Products/Debug-iphonesimulator/MyApp.app
```

- **A macOS runner with the Xcode the application needs.** The runner's image
  decides the Xcode, its iOS SDK and the simulators it has, so pick the
  `runs-on` image the application builds on.
- **The simulator.** `device_name` names it, such as `iPhone 17 Pro`, and the
  action takes the newest iOS runtime that offers it. Empty, the default, takes
  the newest iPhone. A simulator of that model already on the runner is used,
  and one is made when there is none.
- **The boot overlaps the build.** The action starts the simulator's boot before
  `app_install_command` and `app_build_command` run, in a step of their own, and
  waits for it to finish right before the verification. A simulator the action
  booted is shut down at the end of the job.
- **The wait for the runner to settle.** A simulator's first boot leaves the
  system's own first-run work going after the boot has ended. On a small
  hosted runner (3 cores and 7 GB of memory) the Xcode commands that drive
  the device then take many seconds instead of one, and a call on the device,
  such as folding it, is not answered in time. So for a simulator it booted,
  the action waits until those commands answer quickly again. On a runner at
  rest that takes about 15 seconds. It can take a few minutes on a busy one,
  and after 7 minutes the run goes on with a warning.
- **A quieter simulator.** A simulator keeps services running that a
  verification does not use: search and indexing, Siri, suggestions and
  on-device models, media analysis, reports, content downloads. On a small
  hosted runner they hold the processors for as long as the simulator is up,
  and the run and its recording are slower for it. For a simulator it booted,
  the action stops them until the simulator's next boot, as soon as the boot
  has finished and while your application builds, and the wait prints what
  was stopped. Nothing your application may call is stopped: not push,
  iCloud, accounts, the calendar, reminders, Health, Home, Wallet, the stores,
  location or background tasks. A workflow that verifies Siri or Spotlight
  itself sets `IRONBEE_KEEP_SIMULATOR_SERVICES: true` in its job's `env`, and
  they are left running. On a GitHub-hosted runner the action also turns the
  runner's own Spotlight indexing off. A self-hosted runner's setting is
  never changed.
- **The application.** `app_path` is the `.app` the build writes for the
  simulator, relative to `working_directory`. `app_id` is its bundle id, read
  from the build when empty. With `app_id` alone nothing is installed, so the
  simulator must have the application already.
- **Nothing is started.** `app_start_command`, `app_url`, `app_port`,
  `app_restart_command`, `app_logs_command`, `app_wait_seconds`, `app_headers`
  and `app_secret_headers` describe a web application or an API, and a run of
  this type that sets any of them is refused, naming them.
- **The platform only.** `auto` verifies on the platform, for a private
  repository with an Anthropic credential too, and `verification_mode: local`
  is refused. A private repository needs the IronBee GitHub App, as for any
  platform run, or `ironbee_bind_repository: false`.
- **No fix round.** A failed run is reported and nothing is fixed, whatever the
  credential: the verification after a fix would need the application built
  and installed again. With `verification_apply_fix` on, the default, the
  report says that fixes are not applied for this type.
- **A pull request from a fork** claims the verification when `app_path` is
  set. See [Pull Requests From Forks](#pull-requests-from-forks).

## An Android application

`verification_type: android` verifies an Android application on an emulator of
the runner, one the action boots or one that is online already. A physical
device is not verified on. The action builds the
application with `app_build_command`, and the IronBee CLI installs the `.apk`
that `app_path` names on the device. The platform's agent then drives the
application through a reverse tunnel, and records it as it does a web
application.

```yaml
jobs:
  verify:
    runs-on: ubuntu-latest
    # The floor the action prints at the top of its log, plus the time the build takes.
    timeout-minutes: 115
    steps:
      - uses: actions/checkout@v4

      - uses: actions/setup-java@v4
        with:
          distribution: temurin
          java-version: '17'

      - uses: ironbee-ai/ironbee-action@v1
        with:
          ironbee_api_key: ${{ secrets.IRONBEE_API_KEY }}
          verification_type: android
          app_build_command: ./gradlew assembleDebug
          app_path: app/build/outputs/apk/debug/app-debug.apk
```

- **A Linux runner, when the action boots the emulator.** GitHub's Linux image
  has adb and the Android SDK, and no emulator or system image. When no
  emulator is online, a step of the action prepares one:
  - on a GitHub-hosted runner it lets the runner's user use KVM and takes the
    SDK's folder for that user, when they need it,
  - on a GitHub-hosted runner it removes toolchains an Android build does not
    use (Haskell and CodeQL), for the room the emulator needs,
  - on a GitHub-hosted runner it installs the emulator and the system image
    that `device_image` names, and tries a broken download again,
  - it creates the device in the job's temporary folder (`RUNNER_TEMP`), which
    the runner empties after the job, so no device of the runner's is
    replaced. It gives the device a 2 GB data partition and boots it with the
    runner's cores and 3 GB of memory,
  - it turns the animations and the system's error dialogs off, and waits
    until the system has settled, which is when the guest's load has come
    down, and not only until it has booted. An emulator that goes away
    meanwhile stops the step at once.

  A self-hosted runner is left as it is: its system, its disk and its Android
  SDK. When it lacks something the step stops and names it: KVM for the
  runner's user, or the emulator and the system image in its SDK, which
  `sdkmanager` installs.

  A hosted Linux runner of a private repository has 2 cores and 7 GB of memory.
  On such a runner the emulator's own system processes stop answering for a
  while after a cold boot, and their dialog covers the application. The wait
  for the system to settle is what keeps it away. It can take a few minutes
  there, and after 7 minutes the run goes on with a warning.
- **The system image.** `device_image` is `google_apis` by default: no Play
  Store, and root allowed, which the network capture needs. It is not
  `google_atd`, the image made for automated tests, because that image does not
  record the screen, and the run's recording would hold almost nothing. A tag
  such as `google_apis_playstore` is taken on API 34 for the runner's
  architecture, and a whole sdkmanager package such as
  `system-images;android-35;google_apis;x86_64` is taken as it is. On an image
  with Play Store every device tool works and the screen is recorded, and the
  network capture does not work, because the image forbids root.
- **An emulator online already.** When `adb devices` lists one online, the
  action uses it as it is: it installs, boots and changes nothing, and only
  waits for its boot to have finished. `device_name` names it by its serial,
  such as `emulator-5554`, and is needed only when several are online. A phone
  or an `adb connect` address online beside it is passed over, and with no
  emulator online the action boots one.
- **The boot overlaps the build.** The emulator's boot starts before
  `app_install_command` and `app_build_command` run, in a step of their own,
  and the action waits for it right before the verification. An emulator the
  action started is shut down at the end of the job.
- **The application.** `app_path` is the `.apk` the build writes, relative to
  `working_directory`. `app_id` is its package name, read from the `.apk` when
  empty. With `app_id` alone nothing is installed, so the device must have the
  application already.
- **The rest is as for iOS.** Nothing is started, and a run of this type that
  sets an input of a web application or an API is refused, naming it. It runs on
  the platform only, `verification_mode: local` is refused, and no fix round
  follows a failed run. A pull request from a fork claims the verification when
  `app_path` is set.

## What a run does

1. Resolve the plan — mode, target, changeset — and refuse anything that cannot work, before installing anything
2. Verify: start a platform job and follow it, or run the agent here
3. Fix what a failing verdict reported, when `fix` is on and an Anthropic credential is set
4. Commit the fixes — to the PR branch on a pull request, as a new PR otherwise
5. Report on the pull request, with a link to the run in the IronBee Console

When the repository is connected to IronBee (the GitHub App, or the GitLab connection), the platform writes a platform run's findings on the pull request itself: a check, inline comments with suggested fixes, and a summary. The action then leaves its own report comment out and keeps the report in the job's step summary; the `platform_publishes` output says which happened.

## Quick Start

```yaml
name: IronBee Verification

on:
  push:
    branches: [main]
  pull_request:
    types: [opened, synchronize]

permissions:
  contents: write
  pull-requests: write
  issues: write

jobs:
  verify:
    runs-on: ubuntu-latest
    timeout-minutes: 45
    steps:
      - uses: actions/checkout@v4

      - uses: ironbee-ai/ironbee-action@v1
        with:
          ironbee_api_key: ${{ secrets.IRONBEE_API_KEY }}
          anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
```

## Trigger Modes

The action adapts its behavior based on the trigger event:

| Trigger | Verification Mode | Fix Behavior |
|---------|-------------------|-------------|
| `pull_request` | Diff-based — verifies changed pages (endpoints, for an API) | Commits fixes to PR branch, posts verification report comment unless the platform publishes the run on the pull request itself |
| `push` (main/master) | Diff-based — verifies changed pages (endpoints, for an API) | Creates fix PR automatically if issues found |
| `workflow_dispatch` | Full — verifies entire application | Creates fix PR automatically if issues found |
| `schedule` | Full — verifies entire application | Creates fix PR automatically if issues found |
| `issue_comment` | Diff-based — verifies the pull request the comment is on (never switched off by `verification_auto`) | Commits fixes to the PR branch **only when the comment asks**, posts the report comment unless the platform publishes the run on the pull request itself |

### PR Verification

```yaml
on:
  pull_request:
    types: [opened, synchronize]
```

Reviews the PR diff, verifies affected pages (or endpoints, for an API), and posts a verification report comment — unless the platform publishes the run on the pull request itself. Fixes are committed directly to the PR branch.

### Push to Main

```yaml
on:
  push:
    branches: [main]
```

Reviews the pushed commit diff and verifies affected pages (or endpoints, for an API). If issues are found, creates a new branch with fixes and opens a PR.

### Scheduled Smoke Test

```yaml
on:
  schedule:
    - cron: '0 9 * * 1'  # Every Monday at 09:00 UTC
```

Runs a full application verification on a schedule. No diff — tests the entire application. Creates a fix PR if issues are found.

### On Demand, From a Comment

```yaml
on:
  issue_comment:
    types: [created]

concurrency:
  group: ironbee-${{ github.event.issue.number }}
  cancel-in-progress: true

jobs:
  verify:
    # WHO may run it is decided here, not by the action. An `issue_comment`
    # event fires for anyone who can leave a comment and runs in the BASE
    # repository with its secrets — so this condition is the security boundary.
    if: >-
      github.event.issue.pull_request &&
      contains(fromJSON('["OWNER","MEMBER","COLLABORATOR"]'), github.event.comment.author_association) &&
      startsWith(github.event.comment.body, '/ironbee-verify')
    runs-on: ubuntu-latest
    timeout-minutes: 120
    steps:
      # `issue_comment` runs on the DEFAULT branch and `github.sha` points there,
      # not at the pull request — the head has to be checked out explicitly.
      - uses: actions/checkout@v4
        with:
          ref: refs/pull/${{ github.event.issue.number }}/head
          fetch-depth: 0
      - uses: ironbee-ai/ironbee-action@v0
        with:
          ...
```

Then, on any pull request:

```
/ironbee-verify
/ironbee-verify --fix
/ironbee-verify check the coupon flow end to end
/ironbee-verify --fix the totals are wrong when a coupon is applied
```

Options are marked with `--`, so scanning stops at the first token that is not
one and everything after it is the instruction for the agent. That is what makes
`/ironbee-verify fix the cart total` a prompt rather than a run that commits: a
bare `fix` is an ordinary English verb, and reading it as a flag would apply
changes nobody asked for. A multi-line comment works too — the whole body below
the command line is the prompt.

A comment's prompt replaces `verification_prompt` for that run.
`verification_context` is sent with it all the same, so the notes every run needs
(how to sign in, what is switched off) stay when a comment narrows the focus —
see [Notes about the environment](#notes-about-the-environment). A comment's
prompt that passes the platform's 4,000 characters together with the context is
answered with the reason, as a malformed command is.

The command must be the first non-quoted line of the comment, so a comment that
merely discusses it, or a reply that quotes it, starts nothing.

`--fix` is opt-in per comment and can never go beyond the workflow's own
configuration. With fixing on (`verification_apply_fix`, and an Anthropic
credential to fix with), `--fix` applies the fixes, and a comment without it
verifies and reports only. With fixing off — `verification_apply_fix: false`, or
no Anthropic credential — a comment with `--fix` runs a report-only verification,
and the report says in one line that fixing is off in this workflow. Unknown
options are answered with a usage reply rather than read as prose, and that run
ends red — a composite action cannot stop halfway, so the alternative would be
verifying something other than what was asked for.

The comment gets an 👀 reaction when the run starts and 👍 / 👎 when it ends —
an `issue_comment` run does not appear in the pull request's checks, so without
them there is nothing to tell "it started" from "nothing listened".

**Fork pull requests are refused on this event**, and for the opposite reason to
the usual one: a comment run holds the base repository's secrets, so building
and starting a fork's code under it would hand them to whoever opened it.

A comment on a plain issue, not a pull request, runs nothing even when the job's
`if:` lets it through: the action neither reads the comment nor looks a pull
request up, and the run ends skipped.

### Turning Automatic Verification Off

To have **only** the comment command (and a manual dispatch) verify anything,
while a push or a pull request does nothing. There are two ways, and they cost
different things.

**In your workflow's `if:` — nothing runs at all.** GitHub evaluates this before
a runner is assigned, so the job is skipped outright: no runner minutes, no
checkout, no builds.

```yaml
jobs:
  verify:
    if: >-
      (github.event_name != 'issue_comment' && vars.IRONBEE_VERIFICATION_AUTO != 'false') ||
      (github.event_name == 'issue_comment' &&
       github.event.issue.pull_request &&
       contains(fromJSON('["OWNER","MEMBER","COLLABORATOR"]'), github.event.comment.author_association) &&
       startsWith(github.event.comment.body, '/ironbee-verify'))
```

**Or hand it to the action — one line, and it decides.**

```yaml
      - uses: ironbee-ai/ironbee-action@v0
        with:
          verification_auto: ${{ vars.IRONBEE_VERIFICATION_AUTO }}   # 'false' switches it off
```

The action's first real step resolves to "nothing to do", every step after it is
skipped, and the job ends green in seconds — no verification, no job charged
against your quota, no gate.

**What the input cannot do is give back the steps that ran before it.** An action
is a step: by the time its first line executes, your checkout, image builds and
dependency installs have already happened, and nothing inside a step can reach
back before itself. In a workflow that builds Docker images that is most of the
run's cost. So: the input is the convenient one, the `if:` is the one that
actually saves the time. Use the `if:` when the job does expensive setup, the
input when it does not — or both, since the input is harmless once the `if:` is
there.

Neither switches off a run somebody asked for **by name**: a comment command and
a `workflow_dispatch` still verify. "Automatic" describes a push and a pull
request, not a person pressing a button.

### Manual Verification

```yaml
on:
  workflow_dispatch:
```

Trigger a full verification manually from the GitHub Actions UI. Creates a fix PR if issues are found.

## Permissions

The action requires these GitHub token permissions:

| Permission | Required | Purpose |
|------------|----------|---------|
| `contents: write` | Yes | Commit fixes to PR branches, create fix branches |
| `pull-requests: write` | Yes | Post verification report comments on PRs, create fix PRs |
| `issues: write` | Yes | Update PR comments, and add reactions on a comment-triggered run |

## Pull Requests From Forks

GitHub gives a `pull_request` run from a **fork** no secrets and a read-only
token, so it has no `ironbee_api_key`. The action verifies it anyway, by
**claim**: the run proves to IronBee that it is a real, running workflow run of
your repository, and IronBee creates the verification job itself, on your
repository's own project. Nothing of yours is on the runner.

A fork's run claims when all of these hold:

- The event is `pull_request`.
- The run has no `ironbee_api_key`. A fork's run gets an empty secret, so the
  usual `${{ secrets.IRONBEE_API_KEY }}` is fine.
- The run is on github.com.
- `app_start_command` starts the application on the runner, with `app_port` or
  a localhost `app_url`, and IronBee reaches it through the tunnel. With
  `verification_type: ios` or `android`, `app_path` names the application the
  run builds instead.
- `verification_mode` is `auto` or `platform`.

Any other fork run is refused, and the error says what is missing.

A fork's run gets no repository variables either, so a job `if:` that waits for a
variable to be `'true'` skips every fork pull request. To keep forks of your
repository quiet, name the repository instead:
`if: github.repository == 'owner/repo'`.

Two settings decide whether fork pull requests are verified, and the workflow
needs nothing else:

- **The project's switch.** "Verify pull requests from forks" in the project's
  settings in the IronBee Console. It is off by default, and until it is on a
  fork's run ends with a notice.
- **GitHub's approval.** With "Require approval for all external contributors"
  (repository settings, Actions, General), no fork run starts before a
  maintainer approves it, so no claim is made either. GitHub's default covers
  first-time contributors.

What a claimed run does:

- It makes a random secret, masks it, and uploads a small artifact named after
  the secret's hash (`ironbee-claim-…`, kept for a day). The secret leaves the
  run only for IronBee, so nobody outside the run sees it. Code inside the run,
  the pull request's own included, can read it, and gains nothing by it: it
  claims only that run's own verification.
- It runs the verification as usual. `verification_prompt` and
  `verification_context` reach the agent as notes that came with the run.
- The job is the repository's own project, bound to the pull request, with no
  environment and no headers. `ironbee_project`, `ironbee_environment`,
  `ironbee_bind_repository`, `app_headers`, `app_secret_headers` and fixing do
  nothing here, and a warning names the ones the workflow set.
- It posts no comment and runs no fix round. The report goes to the step
  summary, and IronBee publishes the result on the pull request through its
  GitHub App.
- A `fail` verdict fails the job, as on any run.

A refused claim ends with a notice and a green job, because a contributor's pull
request should not go red over the maintainer's settings:

| Refusal | What it means |
|---------|---------------|
| `not_enabled` | Fork verification is not turned on for this repository |
| `limit_reached` | The pull request had as many fork verifications as it gets in a day (10 in 24 hours) |
| `unavailable` | IronBee could not take on the verification now |
| `stale_run` | The run is not for the pull request's latest commit, or the pull request is no longer open |

A run IronBee could not confirm as a real run of the repository fails the job.

To verify a fork's pull request again, re-run its workflow run: a new attempt
makes a new claim. GitHub Enterprise Server and GHE.com do not offer the claim,
so a fork's run there is refused.

## GitHub Enterprise

The action runs on a GHE.com tenant (`<name>.ghe.com`) and on a GitHub Enterprise
Server as it does on github.com. Every `gh` call goes to the run's own host, with
the workflow's token.

- **The platform reads your repository through the IronBee GitHub App registered
  for your host**, from the IronBee Console's GitHub Enterprise section (Enterprise
  plan). The repository counts as private, so `auto` runs locally when an
  Anthropic credential is set: set `verification_mode: platform` once the App
  covers the repository.
- **Under an IP allow list**, the host accepts the workflow's token only from
  listed addresses: run on your own runners, or on larger runners with static
  addresses, and list them.
- **The IronBee CLI** is the latest release unless `ironbee_cli_version` pins one.
  A pinned version must be one that serves enterprise hosts, **0.54.0** or
  later: an older CLI sends the repository as github.com's repository of the
  same name.
- **A server named by an IP address or by one label** gets no repository named:
  set `ironbee_bind_repository: false` or `verification_mode: local`, or a
  platform run stops, finding no repository to bind.

**On GitHub Enterprise Server**, name the server's entry point:

```yaml
      - uses: ironbee-ai/ironbee-action/ghes@v1
```

It is the same action, with the same inputs and outputs, except for its artifact
uploads: the server serves no v4 of `actions/upload-artifact`, and github.com
refuses v3 even in a step it skips, so `ironbee-ai/ironbee-action@v1` names v4
and skips its uploads on the server, and `ironbee-ai/ironbee-action/ghes@v1`
names `v3.2.2` and uploads there. A workflow on the server that names
`ironbee-ai/ironbee-action@v1` still runs, without the artifacts (the server
must then still find `actions/upload-artifact@v4`, which that entry point names).

- It has no hosted runners: `runs-on` names your own. The history the action
  fetches comes without file contents on GitHub-hosted runners only, and a later
  step of the same job that reads old file contents fetches them then.
- It looks for an action on the server first. A site admin makes these available
  there, at these versions (`actions-sync` copies them with their tags; under
  GitHub Connect, the server's own older copy of an action wins until it is
  updated or removed):

  | Action | Version |
  |---|---|
  | `ironbee-ai/ironbee-action` | the one your workflow names. The repository carries both entry points, so syncing it with `actions-sync` brings `ghes` along |
  | `actions/cache` | `v4` |
  | `actions/upload-artifact` | `v3.2.2` |
  | `actions/checkout`, in your workflow | `v4` |

- A runner needs `gh`, `jq`, `git` and `curl`; GitHub Actions Runner 2.327.1 or
  newer for the `ghes` entry point in every mode (the runner loads
  `actions/upload-artifact@v3.2.2`, which runs on Node 24, when it sets up the
  job, even where the upload is skipped); in local mode, root or password-less `sudo` for the browser's
  system packages; and, when a private authority signed the server's
  certificate, `NODE_EXTRA_CA_CERTS` naming it.
- A runner reaches, on 443, the IronBee API and collector, the npm registry,
  Anthropic's API whenever fixing is on or the mode is local, Playwright's browser
  download in local mode, and, in platform mode with the application on the
  runner, the verification tunnel's endpoint the API gives the run. On Linux and
  macOS it reaches nodejs.org as well, unless the job's own `node` or the
  runner's tool cache has a Node.js 22.16.0 or newer. On Windows it downloads no
  Node.js, so one of those two has to have it.
- The server's entry point uploads the evidence and the application log with
  `actions/upload-artifact@v3.2.2`. That version gives no address, so the report
  has no download link and `artifacts_url` stays empty: find them among the
  workflow run's artifacts.

## Give the job enough time

The action prints the `timeout-minutes` its configuration needs, at the top of
the run. Set at least that much on the job:

```yaml
jobs:
  verify:
    runs-on: ubuntu-latest
    timeout-minutes: 90
```

The number is the CLI's wait for the verification job to start, the job's own
timeout (twice when a fix round can run), and a margin for the action's
installs, its report and a fix round. For `ios` and `android` it adds the wait
for the device at its bounds, its boot's and its settle's: 17 minutes for a
simulator and 12 for an emulator. Your application's build is not in it, so add
the time the build takes.

It cannot check this for you — GitHub exposes a job's own timeout to nothing
running inside it. When the step is killed mid-run the verification job is
cancelled and the run reads as a platform failure, which is the one failure mode
worth spending a line of configuration to avoid.

## Protected deployments

A preview deployment behind SSO or a protection bypass answers 401 or 403 to the
verification, and the run would report on the login page. The action refuses that
case in preflight, by name. The preflight request carries `app_headers` and
`app_secret_headers` as the platform run does, so a protection they bypass passes
it; local mode does not use them, so there a 401 or 403 is refused whatever they
hold. With `verification_type: api` a 401 or 403 is a warning instead: an API
answers it to a call without credentials, and there is no login page to report on.

The preflight follows no redirect — curl would repeat the headers to whatever
host it names — so an SSO redirect is logged with its 3xx status and not refused,
and a login page served with **200** cannot be told apart from an application by a
status code either. Neither is caught, and the verdict will describe the login
page.

Two ways past it:

- **`app_secret_headers`** — if the protection can be bypassed with a header,
  put it there. The value is encrypted before it is stored and is never returned
  by the API. It is readable inside the run itself, which is the caller's own
  verification of the caller's own deployment; do not use this field for
  anything that protects more than the target.
- **Verify on the runner instead** — set `app_start_command` and `app_port`, and
  leave `app_url` empty. This verifies the application rather than the
  deployment: edge configuration, rewrites and the built artifact are not
  exercised.

## Usage Examples

### With Application Configuration

```yaml
- uses: ironbee-ai/ironbee-action@v1
  with:
    ironbee_api_key: ${{ secrets.IRONBEE_API_KEY }}
    anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
    app_build_command: 'npm run build'
    app_start_command: 'npm run dev'
    app_url: 'http://localhost:3000'
```

The action runs on a Node.js of its own, 22.16.0 or newer, and never puts it on
the job's `PATH`. The commands it runs for the application
(`app_install_command`, `app_build_command`, `app_start_command`,
`app_restart_command` and `app_logs_command`) run on the job's own `PATH`, with
the job's Node.js or with none, and so do the repository's own git hooks when the
action commits a fix. The job's steps after the action find the same Node.js as
before it, whether the action passed, failed or was cancelled. When the job's own
`node` is 22.16.0 or newer, the action uses that one. Otherwise it takes a
Node.js 22.16.0 or newer from the runner's tool cache, where `actions/setup-node`
keeps the versions it installs, and prefers the newest 22 there. Failing that, it
downloads the newest Node.js 22 from nodejs.org into the job's temporary directory
and checks it against its published SHA-256. It downloads only where it can use
nodejs.org's build: Linux and macOS, on x64 and arm64. Anywhere else, Windows
included, it downloads none. A runner where none of these gives it one needs Node.js 22 set
up before the action, for example with `actions/setup-node`. The action installs
its tools (the IronBee CLI, DevTools and Claude Code) into a directory of its own
in the job's temporary directory, so `ironbee` and `claude` are not on the job's
`PATH` after the action. Claude Code on the runner, in local mode and in the fix
round, runs the commands it chooses itself on the action's Node.js.

### With Custom Instructions

```yaml
- uses: ironbee-ai/ironbee-action@v1
  with:
    ironbee_api_key: ${{ secrets.IRONBEE_API_KEY }}
    anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
    verification_prompt: 'Focus on the checkout flow and payment form validation'
    claude_code_max_turns: '30'
```

### Notes about the environment

`verification_prompt` says what to check, and a comment's prompt replaces it.
`verification_context` says what the environment under test is like, and is sent
with every run: beside `verification_prompt`, beside a comment's prompt, and on
its own when there is no prompt, in platform and local mode, in the first
verification and in the re-verification after a fix. Put there what every run
needs to know, such as how to sign in:

```yaml
- uses: ironbee-ai/ironbee-action@v1
  with:
    ironbee_api_key: ${{ secrets.IRONBEE_API_KEY }}
    verification_prompt: 'Focus on the checkout flow and payment form validation'
    verification_context: |
      Sign in as demo@example.com with the password shown on the login page.
      Payments run against the sandbox, and email sending is switched off.
```

A comment `/ironbee-verify check the coupon flow` then verifies the coupon flow,
and the agent still knows how to sign in. On the platform the two are sent as one
text, the context under its own heading after the prompt, and the platform takes
up to 4,000 characters of it: a prompt and a context that together pass that stop
the run before the platform is asked, with an error that says so. On this runner
the context is a section of its own in the agent's prompt. Empty, the default,
sends exactly what a run sent before.

### With OAuth Token

```yaml
- uses: ironbee-ai/ironbee-action@v1
  with:
    ironbee_api_key: ${{ secrets.IRONBEE_API_KEY }}
    claude_code_oauth_token: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
```

### Commit the IronBee Config to the Repo

The files IronBee generates (`.ironbee/`, `.claude/`, `.mcp.json`, `.gitignore`) are kept out of the commits this action makes, because they are its working files rather than the change being verified. Turn that off to let a run commit the setup it generated — useful if you want it available for local development:

```yaml
- uses: ironbee-ai/ironbee-action@v1
  with:
    ironbee_api_key: ${{ secrets.IRONBEE_API_KEY }}
    anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
    ironbee_exclude_files: 'false'
```

### With Custom IronBee Console URL

The PR comment includes a link to the IronBee Console for the verification session. The host is derived from `ironbee_collector_url`'s stage, falling back to `console.ironbee.ai`. Name it explicitly if you self-host:

```yaml
- uses: ironbee-ai/ironbee-action@v1
  with:
    ironbee_api_key: ${{ secrets.IRONBEE_API_KEY }}
    anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
    ironbee_console_url: 'console.example.com'
```

### Enable Additional DevTools Platforms

By default only the browser platform runs, and with `verification_type: api` only the backend platform, the browser left out. Opt into the others when you want IronBee to verify those layers too. They apply to **local mode** — a platform run uses the platforms its harness declares:

```yaml
- uses: ironbee-ai/ironbee-action@v1
  with:
    ironbee_api_key: ${{ secrets.IRONBEE_API_KEY }}
    anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
    ironbee_browser_devtools: 'true'
    ironbee_backend_devtools: 'true'
    ironbee_node_devtools: 'false'
    ironbee_python_devtools: 'false'
    # A PTY on the runner — enable it only when the CLI is what you are verifying.
    ironbee_terminal_devtools: 'false'
```

### Raw Config Overrides

For any IronBee CLI setting not exposed as a dedicated input, pass a JSON object via `ironbee_extra_config`. It is deep-merged into the generated `.ironbee/config.json` and user keys win:

```yaml
- uses: ironbee-ai/ironbee-action@v1
  with:
    ironbee_api_key: ${{ secrets.IRONBEE_API_KEY }}
    anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
    ironbee_extra_config: |
      {
        "verification": { "enable": true },
        "browserDevTools": { "env": { "LOG_FILE": "/tmp/browser-devtools.log" } }
      }
```

### Verbose Logging

```yaml
- uses: ironbee-ai/ironbee-action@v1
  with:
    ironbee_api_key: ${{ secrets.IRONBEE_API_KEY }}
    anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
    verbose: 'true'
```

## Inputs

| Input | Required | Default | Description |
|-------|----------|---------|-------------|
| **Where the verification runs** | | | |
| `verification_mode` | No | `auto` | `auto`, `platform`, or `local` — see [Two ways to verify](#two-ways-to-verify) |
| **IronBee — account & endpoints** | | | |
| `ironbee_api_key` | Yes | | IronBee API key. Authenticates the collector, and the platform API in platform mode |
| `ironbee_api_url` | No | | IronBee API base URL. Empty uses the CLI default |
| `ironbee_collector_url` | No | | IronBee collector endpoint URL. Empty uses the CLI default — and leaving it empty is what lets the CLI resolve every other service URL to the same stage, since an explicit one here is how it infers which stage that is. The application's own commands run with the resolved URL as `IRONBEE_COLLECTOR_URL` and the key as `IRONBEE_API_KEY` in their environment, so a service whose OTel collector reads them ships its traces and logs to the verification session |
| `ironbee_console_url` | No | | IronBee Console hostname (no scheme) for session links in the report. Empty derives it from `ironbee_collector_url`, so a non-production collector does not produce production links |
| `ironbee_cli_version` | No | `latest` | IronBee CLI version to install. Empty means `latest`, so an `inputs.x \|\| vars.X` chain that resolves to nothing still works |
| `ironbee_project` | No | | Project the results attach to. Empty derives it from the git remote |
| `ironbee_environment` | No | | Environment the run is against, by name — selects that environment's variables and secrets on top of the project-wide ones. An unknown name is created by the first run that uses it. Empty falls back to the deployment environment on a `deployment` / `deployment_status` event, and otherwise means no environment: a job's own `environment:` key is not exposed to the job, so nothing else can be derived |
| **IronBee — the verification job** (platform mode only) | | | |
| `ironbee_bind_repository` | No | `true` | Bind the run to the repository so the agent reads the changeset. Turn it off to verify the application without repository context — what a private repository the IronBee GitHub App does not cover needs |
| `ironbee_job_timeout_minutes` | No | | Run timeout for the verification job. Empty uses the API default |
| **IronBee — DevTools platforms** (local mode only) | | | |
| `ironbee_browser_devtools` | No | `true` | Web UI, DOM, console, a11y, screenshots, recording |
| `ironbee_backend_devtools` | No | `false` | HTTP, gRPC, GraphQL, WebSocket, DB, logs. Always on with `verification_type: api`, and the browser always off |
| `ironbee_node_devtools` | No | `false` | Node.js runtime — tracepoints, exceptions, variables, HTTP capture |
| `ironbee_python_devtools` | No | `false` | Python runtime (debugpy) — tracepoints, exceptions, logs, thread dumps |
| `ironbee_terminal_devtools` | No | `false` | CLI, REPL and TUI verification by driving a PTY. **This gives the agent a shell on the runner** — enable it only where that is the thing being verified |
| **IronBee — config & repo hygiene** | | | |
| `ironbee_extra_config` | No | | Raw IronBee config (JSON) deep-merged into `.ironbee/config.json`; user keys win |
| `ironbee_exclude_files` | No | `true` | Keep IronBee-generated files (`.ironbee/`, `.claude/`, `.mcp.json`, `.gitignore`) out of the commits this action makes. Turn it off to let a run commit the IronBee setup it generated |
| **Claude Code — auth** | | | |
| `anthropic_api_key` | Yes* | | Anthropic API key for Claude Code |
| `claude_code_oauth_token` | No* | | Claude Code OAuth token (alternative auth) |
| **Claude Code — install & runtime** (local mode only) | | | |
| `claude_code_cli_version` | No | `latest` | Claude Code CLI version to install. Empty means `latest` |
| `claude_code_model` | No | | Claude model for the agent that runs on this runner. Platform mode uses the platform default |
| `claude_code_max_turns` | No | `100` | Maximum conversation turns for the agent that runs on this runner |
| `claude_code_args` | No | | Additional Claude Code CLI arguments |
| **What to verify, and what to do about it** | | | |
| `verification_type` | No | `web` | `web` verifies a web application in a browser, `api` an API by calling it (HTTP, GraphQL, gRPC, WebSocket). Both modes take either. On this runner `api` turns the backend DevTools on and the browser off, and installs no browser. See [A web application or an API](#a-web-application-or-an-api). `ios` verifies the iOS application `app_path` names on a simulator of a macOS runner, and `android` the Android application on an emulator, one the action boots on a Linux runner or one online already, on the platform only and with no fix round. See [An iOS application](#an-ios-application) and [An Android application](#an-android-application) |
| `verification_prompt` | No | | Additional instructions for the verification agent. Reaches whichever engine runs |
| `verification_context` | No | | Notes about the environment under test that every run needs, such as how to sign in or what is switched off. Sent beside the prompt in every verification and re-verification, whether the prompt is `verification_prompt`, a comment's or none. Reaches whichever engine runs. See [Notes about the environment](#notes-about-the-environment) |
| `verification_apply_fix` | No | `true` | Apply fixes for the issues a failing verification reports. Needs an Anthropic credential; without one the run verifies and reports only |
| **Application under test** | | | |
| `app_install_command` | No | | Command to install dependencies |
| `app_build_command` | No | | Command to build the application. With `verification_type: ios` or `android` it builds the `.app` or the `.apk` that `app_path` names, in a step of its own while the device boots |
| `app_start_command` | No | | Command to start the application. It runs with `IRONBEE_COLLECTOR_URL` and `IRONBEE_API_KEY` in its environment, the collector of this run's stage, for the application's own telemetry |
| `app_url` | No | | Application URL for verification. A **routable** URL is verified as a deployment; a `localhost` one means the application runs on this runner and is reached through a reverse tunnel |
| `app_port` | No | | Local port the application listens on, for a tunnelled target. Required when `app_start_command` is set without an `app_url`, or when `app_url` points at localhost without a port. No default — a guessed port tunnels to nothing. The port in `app_url` wins when both name one |
| `app_restart_command` | No | | Command that restarts the application so it picks up the fixes, run between the fix round and the re-verification. Empty stops the process this action started and re-runs `app_build_command` (when set) and `app_start_command` — right only when that command runs the application itself. One that hands off (docker compose, a process manager) leaves the pre-fix code running, and the re-verification then reports a confident result about code that no longer exists. For a compose project: `docker compose up -d --build`. Like `app_start_command`, it runs with `IRONBEE_COLLECTOR_URL` and `IRONBEE_API_KEY` in its environment |
| `app_logs_command` | No | | Command that prints the application's own logs, captured into the evidence artifact. Needed whenever `app_start_command` hands off — what the action captures then is lifecycle chatter, not the application, so a service that died or stopped consuming leaves no trace. For compose: `docker compose logs --no-color --tail=2000` |
| `app_wait_seconds` | No | | How long to wait for the local application to accept connections. Empty uses the CLI default (60s). When the process `app_start_command` started exits with an error status before then (a build inside it failed, the server crashed at boot, a wrong command) and the port stays closed a few seconds after, the run stops waiting and fails, with the last lines of `app.log` in the job log. One that exits with 0, having handed the application off (`docker compose up -d`, a process manager), is waited for as before |
| `app_headers` | No | | Request headers for a deployed URL, one `Name: value` per line. **Non-secret values only** — they are stored in the clear and readable by anyone with any of the account's credentials |
| `app_secret_headers` | No | | Request headers whose values are secret — a deployment-protection bypass, an environment token. Same `Name: value` per line, from a GitHub secret. Encrypted before storage and never read back |
| `app_path` | No | | With `verification_type: ios` or `android`, the `.app` that `app_build_command` builds for the simulator, or the `.apk` it builds, relative to `working_directory`. It is installed on the device before the job. A pull request from a fork needs it to claim |
| `app_id` | No | | With `verification_type: ios` or `android`, the application's bundle id or package name. Empty reads it from `app_path`. Given alone, nothing is installed and the device must have the application already |
| `device_name` | No | | With `verification_type: ios`, the simulator by name, such as `iPhone 17 Pro`, on the newest iOS runtime that offers it. Empty takes the newest iPhone. With `verification_type: android`, the serial of an emulator online already, such as `emulator-5554`. Empty takes the single one online, or boots one when none is |
| `device_image` | No | `google_apis` | With `verification_type: android`, the system image of the emulator the action boots when no emulator is online: a tag on API 34 for the runner's architecture, such as `google_apis` or `google_apis_playstore`, or a whole sdkmanager package, such as `system-images;android-35;google_apis;x86_64`. Not `google_atd`, the image made for automated tests, which does not record the screen. A self-hosted runner's SDK must have it, with the emulator: the action installs nothing there |
| **GitHub** | | | |
| `github_token` | No | `github.token` | GitHub token for PR operations |
| **Action — general behaviour** | | | |
| `working_directory` | No | `.` | Working directory for verification |
| `verbose` | No | `false` | Log tool responses, the prompt, the artifact list and verdict details |

Every `true`/`false` input also accepts `1`/`0`, `yes`/`no` and `on`/`off`. Anything else
fails the run naming the input — GitHub does not type-check action inputs, so a value
nobody validates is a setting that silently did not apply.

*Required for local mode, and for fixing in platform mode. A platform run that only verifies needs neither.

## Outputs

| Output | Description |
|--------|-------------|
| `verdict` | `pass`, `fail`, `not_applicable`, or `unknown`. The job passes on `pass`, and on `not_applicable` in a run that applied no fix. `not_applicable` means the run verified nothing: the report says so, and in platform mode the job also carries a notice. After a fix it fails the job, since the fix went unverified |
| `mode` | Where the verification ran: `platform` or `local` |
| `job_id` | Verification job id — platform mode only |
| `job_url` | Link to the run — platform mode only. The verification's public page when the project shares its verifications and the API answers a plain https address for it, otherwise the IronBee Console session once the job has started. The report links the same page |
| `artifacts_url` | Download URL for verification evidence — **local mode only**. In platform mode the evidence is captured on the platform and lives in the Console; this output is empty. Empty on GitHub Enterprise Server too, where the artifact version gives no address |
| `platform_publishes` | `true` when the platform publishes the run on the pull request itself, so the action posted no report comment; `false` otherwise, and always in local mode |

## How It Works

### Verification Flow

1. **Setup** — Installs `@ironbee-ai/cli`, `@anthropic-ai/claude-code`, `@ironbee-ai/devtools`, and Playwright Chromium (cached across runs; not for an API)
2. **Configure** — Writes `.ironbee/config.json` with the collector URL, the DevTools platform enable flags, and the MCP `LOG_FILE` paths under `.ironbee/artifacts/` (deep-merging `ironbee_extra_config` on top), then runs `ironbee install --client claude` to set up hooks, skills, rules, and MCP config. The IronBee API key is passed via the `IRONBEE_API_KEY` env var (not written to disk) and inherited by hooks and MCP subprocesses
3. **Verify** — Claude Code runs `/ironbee-verify` (or `/ironbee-verify full` for manual/scheduled) which:
   - Reviews the code diff (push/PR) or tests the full app (manual/scheduled)
   - Builds and starts the application
   - Records sessions via the enabled DevTools modes and takes screenshots (for an API, makes the requests and keeps the responses)
   - Tests functionality and checks for errors
   - Submits a verdict (pass/fail)
4. **Fix** — If verification fails, Claude Code fixes the issues and re-verifies
5. **Report** — Posts a verification report on the PR with a session-level IronBee Console link, per-cycle verification links (`activityId` + `verificationId`), and a downloadable evidence artifact

### Fix Behavior

- **PR trigger** — fixes are committed and pushed to the PR branch
- **Push / Manual / Scheduled** — fixes go to a new branch and a PR is opened
- **`verification_type: ios` or `android`** — nothing is fixed, and the report says so (see [An iOS application](#an-ios-application))

The action performs the commit and the push itself. The agent only edits files.
Only what a fix changed is committed. In platform mode the install and the build
run before the fix, so their output is never part of it. In local mode the agent
installs, builds and fixes in one run: a run with no fix cycle (a failing
verdict, then another) commits nothing, and a fix commit may also carry what the
agent's own install or build wrote. Files the running application writes in
unignored paths while the fix runs count as changes too, as they always did. With
`ironbee_exclude_files: false` the IronBee setup files are committed alongside a
fix.

### Verifying the same pull request again

A new push, a re-run, another `/ironbee-verify` or the re-verification after a
fix does not pile up reports. The action's report comment is edited in place
(after a fix, to the re-verified run, with the run before it linked), and the
pull request's checks show the newest `pull_request` run. When the platform
publishes the run, it does the same with its own: its IronBee check shows the
newest run, the earlier run's inline comments are replaced by the new run's, and
its summary comment is edited in place. The earlier report stays with its own
run — in that workflow run's step summary, and as its job in the IronBee
Console.

### Re-verification after a fix

One fix round per run, and a re-verification only where it can mean something.

A **tunnelled** target is re-verified: the application is restarted with the fixed code and a second verification runs, with the same prompt and `verification_context` as the first. A **deployed URL** is not — the deployment still serves the code that was deployed, so a second run would verify the same bytes and report a result unrelated to the fix. There the loop closes when the fix is deployed and the workflow runs again.

A fix is committed, or opened as a pull request, only when the verification after it passed. One that ends in `fail`, `unknown` or `not_applicable`, or does not run, keeps the fix out, and a `not_applicable` after a fix fails the job: the fix was not verified. On a deployed URL, where no verification can follow the fix, the fix lands as before. The local engine follows the same rule with its own last verdict.

### Evidence Collection

Screenshots and recordings are organized by verification cycle (an API run keeps its requests and responses there instead):

```
.ironbee/artifacts/
  cycle-1/
    screenshots/homepage-before-fix.png
    recordings/verification.webm
  cycle-2/
    screenshots/homepage-after-fix.png
    recordings/verification.webm
```

Evidence is uploaded as GitHub Actions artifacts (30-day retention) and linked in the PR comment. On GitHub Enterprise Server the report carries no link: see [GitHub Enterprise](#github-enterprise).

### Caching

Playwright Chromium binaries (~200MB) are cached using `actions/cache` to speed up subsequent runs. An API run installs no browser and skips the cache. The cache key is based on the runner OS. Browser downloads during `npm install` are skipped (`PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=true`) and installed separately with system dependencies.

## License

MIT
