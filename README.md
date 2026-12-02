# dsh-stepflow — Stepflow pipeline

Design and the full plan: [`docs/PLUGIN-DESIGN.ru.md`](./docs/PLUGIN-DESIGN.ru.md) (v1.1, authoritative;
the Russian text is the contract, [`docs/PLUGIN-DESIGN.md`](./docs/PLUGIN-DESIGN.md) is its English digest).
User-facing details (Russian): [`docs/DETAIL.md`](./docs/DETAIL.md) — this is the page the DSH plugin
manager renders for the bundle.

Package version **0.3.17** carries **M0–M5 code** and the `%%N` step-key chips (highlighted,
click opens the step session). The seam chain is `create → activate →
attach → rename → watch → prompt`: a cold Session refuses `prompt` until its Agent is
activated, so activation is a first-class seam (checked against the installed DSH source,
see table below). The watcher's timer is the step session's **silence window**, not the age
of the prompt (a busy session is not a stopped one; cap `seamMaxSeconds`).

Verification state, honestly:

- **live, in the DSH web GUI** (`docs/LIVE-RUN.md`, plans `2026-11-30-ec88`, `2026-12-02-c19e`,
  `2026-12-02-8659` on the `stepflow-demo` workspace): declare from a direct human message
  (hash-checked), one session per step in strict order, acceptance by the plugin's own `verify`
  run (exit code 0 → `done` + `step N: <title>` commit + summary), cursor advance, `blocked` halt
  with a reason, resume after a `dsh web` restart, completion commit leaving a clean tree, the
  read-only `GET /stepflow/state` contract answering over HTTP — including through a
  prefix-stripping proxy (`https://host/<prefix>/stepflow/state` = 200 with the full plan JSON,
  measured on the deployed GUI);
- **live, negative paths**: `PLAN_DIRTY_TREE` (fixed in 0.3.2), `invalid session reference URI`
  (0.3.1), `ack: 'True'` from the web composer (0.3.6) — each reproduced in the GUI, then fixed
  and regression-tested; the client's origin-root fetch of the state route (`/stepflow/state`)
  returning 404 behind a prefix-stripping proxy (0.3.8, measured: prefixed = 200, origin root
  = 404) — the panel/card/chips read the route relative to the page URL now, with the base
  chosen by probing and cached after the first success; a step title containing a dot
  (`%%1 Создать note.txt: …`) voided the `Title: rest` shape, so the step session was named
  `1/1 · шаг 1` (0.3.12, found by the end-to-end pipeline test); plan errors reached the model
  without their code in the message text, only in `.code` (0.3.12); every child process left two
  stdio pipes behind and every finished step left a live 600 s silence-window timer in the host's
  event loop (0.3.12, pinned by a timer assertion); every plugin log line printed **twice**
  (`console.warn` returns `undefined`, so `?? console.log(text)` re-emitted it — 0.3.13, found
  while checking the packed artifact, pinned by counting the announce line; a crash between the temp write and the rename of the atomic state writer left `state.json.<pid>.<ms>.tmp` scraps in `.plan/`, and plan commits run `git add -A`, so those scraps landed in the user's git history (0.3.15 - the writer sweeps scraps of the same target older than a minute and leaves a live peer's fresh tmp alone, pinned by a test in `tests/state.test.mjs`); `lib/state.js` imported `tmpdir` and never used it, and its header named the registry path `$DSH_HOME/.dsh/stepflow/plans.json` while the code uses `$DSH_HOME/stepflow/plans.json` (0.3.15 - fixed; a scan test asserts every `node:*` import is used, and two more scans keep the prose clean (no CJK characters inside Cyrillic text; no Latin letters glued to Cyrillic mid-word); the plans registry is one file per machine and
   several DSH processes write it (web + CLI, two profiles); read-modify-write without a version
   check lost records and crashed writers - measured 4 processes x 8 writes giving 8 records of 32
   on disk with 3 writers crashing on `renameSync`, and a plan lost by the registry cannot be found
   by its planner session after a host restart; 0.3.17 added an exclusive lock file
   (`plans.json.lock`, stale after 15 s) plus optimistic CAS on a registry `revision`, measured at
   32/32, 80/80 and 144/144 concurrent records with no crashing writer, and the driver survives an
   index write failure because the plan's own state file is the authority)) —
- **unit-tested only** (147 tests, `npm test`, no DSH needed): red `verify` → one repair turn →
  `.plan/failures/NN.md` → `failed` → continue, three `failed` halt, ceilings, pool blanks,
  `plan_retry`, the extend path, the archive of a finished plan, the client's URL-base selection
  (prefixed deployment, root deployment, hard failure — the extracted client snippet runs in
  tests against a stubbed `fetch`), and **the whole host half booted end to end on a mock Cordis**
  (`apply(ctx)` registers 7 commands, 7 tools, the `GET /stepflow/state` route and the durable
  listener; the one `ctx.effect` disposer releases all of them; a scan asserts no shipped file
  references `@deepseek-ai/*` at runtime — the invariant a profile install rests on);
- **verified as a published artifact** (0.3.12–0.3.13): the check runs against the **extracted
  npm tarball**, not the git tree — from a clone (the script uses the test helper),
  `npm pack` → `tar -xzf` → `node scripts/verify-packed.mjs <package>` boots the unpacked package
  on the mock Cordis and runs the pipeline in a throwaway
  git repo: 7 commands and 7 tools registered, `GET /stepflow/state` answers 200 JSON, the plan is
  declared from a human message, the step session is created exactly once, acceptance is decided
  by `verify`'s exit code, `step 1: …` lands in git history, and the unload disposer releases the
  route, listeners, commands and tools. Measured: `ok: true`, exit 0, one log line per event,
  tarball of 24 files (270.6 kB packed, 610.3 kB unpacked); an anonymous
  `git clone --branch v0.3.17 --depth 1` of the public repo (HEAD `580a35d`, 38 files) passes
  `npm test` 147/147 with **no `npm install`** (the clone has no `node_modules`), and its own
  `npm pack` -> `tar -xzf` -> `verify-packed` run answers `ok: true`, `problems: []`, exit 0: a
  plan from a human message, a step accepted by `verify` exit code, a `step 1: …` commit, the
  route answering `200` with `plugin: "stepflow"`, and the unload disposer releasing route + 2
  listeners + 7 commands + 7 tools; the same script probes activation **without** a web server
  and reports `commands: 7, tools: 7, listeners: 1, routes: 0, routeInjectRan: false`; the
  extracted `lib/state.js` sweeps a stale `state.json.*.tmp` scrap and keeps `state.json` intact
  (`sweepWorks: true`).
- **verified by eye in the deployed GUI** (0.3.9, screenshot
  [`docs/evidence/chips-live-0.3.9.png`](./docs/evidence/chips-live-0.3.9.png)): the `%%N` chips
  render inside the sent human message (keys `%%1…%%3` of a declared plan, `stepflow-key--muted`),
  and the client's self-check `window.__stepflowClient` reports every registration `ok` with no
  apply error;
- **found by that same look, and fixed** (0.3.9): the client half had never registered anything,
  in any run. The module context is a proxy that throws `cannot get property "locale" without
  inject`, and `locale` was missing from the module's `inject` list, so `apply` died on its first
  line — silently, with no panel, no card and no chips. The root cause is reproduced in the
  live page and pinned by a source-contract test;
- **not possible in DSH 0.2.2-rc.5**: a plugin cannot add a right-sidebar tab. The tab-type
  service takes only already declared kinds, and its registry is closed — live probe of the
  running service: `guide, subagentchat, plan, changes-review, scheduleTask, files, text,
  terminal`; asking for one gives `sidebarRight: tab kind "text" is already registered
  (fallback)`. The panel's body and title slots stay registered through `ctx.slots.inject`
  (the official sidebar packages register that way; a bare `slots.register` on the keyed slot
  is silently ignored), so the tab appears the day the host opens a plugin-usable kind;
- **status of this profile** (honest): the checkout was re-pointed from `dsh-stepflow/` to the
  repository root, and no host restart has run since — so the running process still carries the
  pre-root host rows, and the host-side fixes of 0.3.7+ are inert until `dsh web` restarts. The
  client half is live (chips verified in the GUI above); the full pipeline on the current build is
  the one live run still owed, and it needs that restart;
- **unit-tested only, and still needing eyes**: the turn-tail card pixels. The slot
  `conversation.chat.turnTail` is real (declared in the installed `dsh-client-ui-chat`, used by
  the official deliverables package) and the registration reports `ok`; the card renders only in
  a chat whose session owns the workspace's active plan, and no chat of the recorded runs
  satisfies that after those plans closed.

One planner chat holds a plan with `%%N` markers. Every step runs in **its own top-level DSH
session**, created and closed strictly in sequence; the plugin runs the step's `verify`
command in the workspace and gates acceptance on its **exit code**; a red verify buys one
repair turn, then a failure record, and the pipeline continues. Step session links appear
in the planner chat (clickable `dsh-session:` mentions) and, once the host opens plugin tab kinds
in the right sidebar (0.2.2-rc.5 keeps that registry for first-party tabs), in the panel.

## Commands

| Command | Purpose |
|---|---|
| `/stepflow-plan <plan text>` | declare the plan from your own message (verbatim) and start the pipeline |
| `/stepflow-status` | steps, statuses, cursor, summaries, failures |
| `/stepflow-stop [reason]` | stop: plan goes to `paused`, no new sessions are created |
| `/stepflow-resume` | continue from the cursor; clears `paused` / `awaiting_ack` / `blocked` / `aborted` |
| `/stepflow-retry <n> [note]` | re-run a step in a clean session `stepflow-<planId>-<n>-r<k>` |
| `/stepflow-pool <size>` | create pool blanks for `sessionSource: pool` |
| `/stepflow-m0 [text]` | M0 seam check: create+rename+prompt of one step session, event log |

Model tools: `plan_declare` (accepts only text you said in this session — hash-checked),
`plan_status`, `plan_stop`, `plan_resume`, `plan_retry`, `plan_pool`, `step_done`
(executor report: `status`, `summary`, `evidence`, `verifyOutput`, `touchedFiles` — evidence,
never acceptance).

> **Live-run limitation (DSH 0.2.2-rc.5, web client).** Plugin slash commands do not run from
> the web composer: `CommandRuntime.execute(agent, line, attachments, signal)` is a `@Remote`
> method and touches the signal before the handler (`dsh-commands/src/index.ts:361-371`), and an
> `AbortSignal` does not survive that RPC — every `/stepflow-*` submission settles as
> `gateway/internal: Cannot read properties of undefined (reading 'throwIfAborted')` without
> reaching plugin code. Built-in commands are fine because the client adapter executes them
> locally. The live surface is the model tools (`plan_declare`, `plan_status`, `plan_resume`, …)
> plus the durable-event listener that declares a plan from a direct human message; the commands
> stay registered for UI discovery and for adapters that pass a real signal (CLI).

Marker grammar (user-visible contract): `%%N` = `%%` + digits, any position in the line;
strict numbering by default; `verify: <command>` may sit inline at the end of the body;
`verify: -` means no acceptance gate. A step title is taken from the `Title: rest` shape at the
head of the body — a dot inside the title is fine (`%%1 Создать note.txt: …` names the step
session `1/1 · Создать note.txt`; before 0.3.12 the dot voided the shape and the session fell
back to `1/1 · шаг 1`), the separator stays the colon, and the title is capped at 80 chars.

## Pipeline rules (§8)

- green verify → `done`, commit `step N: <title>`, summary;
- no verify command → `unverified` (no gate, pipeline continues);
- red verify → one repair turn in the same session, then `.plan/failures/NN.md`, `failed`, continue;
- `blocked` (step stuck) and `aborted` (user interruption) → the pipeline halts; resuming with
  your instructions is your call, the plugin decides nothing;
- 3 consecutive `failed` → `consecutive_failures` halt; ceilings: `maxTurnsPerStep`, `maxSteps`,
  `tokenBudgetPlan`, verify timeout, and the seam pair: `seamTimeoutSeconds` is the **silence
  window** of the step session (extended by every event it emits), `seamMaxSeconds` is the cap
  for a session that keeps working. A step that runs for an hour is not a stall.

State lives in the workspace: `.plan/state.json` (CAS revision), `ROADMAP.md`, `tasks/NN.md`,
`summaries/NN.md`, `failures/NN.md`, `logs/NN.jsonl`, `reports/NN.json`. The plan registry is
outside the package: `$DSH_HOME/stepflow/plans.json` (`STEPFLOW_REGISTRY_FILE` overrides), so
state survives plugin updates and host restarts; after a restart in-flight steps return to
`ready` and the pipeline continues from the cursor (`autoResumeAfterRestart`). The restart scan
also prunes ghost records: an archived plan's entry whose `statePath` is now occupied by a
newer plan (the path is workspace-wide) is dropped, so the new plan resumes once, not per ghost.

## Tests

```
npm test                          # = node --test (discovery of tests/*.test.mjs)
node --test tests/seams.test.mjs  # one file: file paths work, a directory path does NOT on Node ≥ 22

# the published artifact (not the git tree) boots and runs the pipeline — writes to %TEMP% only:
npm pack --pack-destination "$env:TEMP\stepflow-pack"
tar -xzf "$env:TEMP\stepflow-pack\local-dsh-stepflow-<version>.tgz" -C "$env:TEMP\stepflow-pack"
node scripts\verify-packed.mjs "$env:TEMP\stepflow-pack\package"   # exit 0 = ok, prints a JSON report
```

147 tests, no DSH needed: the whole host half boots on a mock Cordis context — commands, tools,
the HTTP route, the durable listener, and the unload disposer (`tests/boot.test.mjs`) — so the
installer's "registered the clone, does it come up" is checked without starting DSH.
`tests/e2e-pipeline.test.mjs` goes further and runs the **pipeline end to end** on the same mock:
a human message with `%%N` markers declares the plan, the step is created through the seam chain
`create → activate → attach → rename → prompt`, `turn/end` closes the turn, the plugin runs
`verify` for real and accepts on its exit code (recorded in `.plan/logs/01.jsonl`), writes the
summary, commits `step 1: …` in a real temp git repo, moves the cursor past the end, and the state
route serves the finished plan to the panel; the test also asserts the plugin leaves **no live
timers** in the host's event loop after unload (a leak of one 600 s timer per step is what it
found and fixed). The driver runs against fake seams (session creation, activation,
workspace attach, `turn/end`, verify, git), the seams module runs against a fake Cordis
context (`resolveAgent` → `{agent}`/`{error}`, `workspaceRegistry.resolveByPath` →
`attachSession`, `SessionPromptRequest` shape), the plan service runs on fake `workspaceStatus`
/`commitStep` (clean-tree gate, archive of a finished plan), the plan registry is redirected to
a temp file. `node --check client.js` parses the client bundle; the client's `%%N` rule is
extracted from `client.js` and run in Node by the state tests (forward-only queries, fence skip).

The test suite cleans its scratch directories on exit (a `workspace()` helper registers each
temp dir and a `process.on('exit')` hook removes them): before that fix, `npm test` leaked a temp
directory per test, 307 `stepflow-state-*` directories on one machine.

## Seams verified against the installed DSH source

| Seam | Source read |
|---|---|
| plugin right to call `create` | `dsh-schedule/src/runtime.ts:470-479` calls the same service in-process |
| service name `sessionController` | `dsh-api-session-controller/src/index.ts:179` |
| `SessionCreateRequest` / `SessionCreateValue` | `…/src/types.ts:268-285` |
| **activating a cold Session** (`prompt` is refused until the Agent is live) | `…/src/index.ts:271-273` `resolveAgent(sessionId) → {agent} | {error}`; precedent `dsh-schedule/src/runtime.ts:447-479` (`create` → `activate`) |
| **joining the Workspace for sidebar visibility** | `dsh-schedule/src/runtime.ts:482-490`: `ctx.get('workspaceRegistry').resolveByPath(cwd)?.attachSession(sessionId)` |
| rename request/value | `…/src/types.ts:298-307` |
| prompt request (requestId, mode, content) | `…/src/types.ts:324-332`; source `{kind:'user', rpcId}` — `index.ts:467-492` |
| **`prompt(request, signal)` requires an `AbortSignal`**: `signal.throwIfAborted()` is the first statement, so a call without the signal throws `Cannot read properties of undefined (reading 'throwIfAborted')` | `…/src/index.ts:467-469`; cost us the live run — M0 stopped after `rename`, pipeline step 1 became `blocked` / `unreachable` with exactly that message |
| durable `session/event` with `(session, event)` | `dsh-session/src/index.ts:79` |
| `%%N` chips: UserText matcher + keyed node renderer `conversation.user.text.node` (session scope, JSON-only node data, `key` = rule id; taken keys `command|file|folder|quote|secret|session|skill|text`) | `dsh-client-ui-conversation/src/client/contract/user-text.ts:40-63`, `contract/slots.ts:185-227`; precedent `dsh-client-ui-secret-mask/src/client/index.ts:29-32`, `dsh-message-quotes/src/client/quote-rule.ts:12-29` |
| client session navigation from a plugin: `ctx.uiWorkspace.openSession(sessionId)` | `dsh-client-ui-workspace/src/client/navigation.ts:45,293`; precedent `dsh-client-ui-schedule/src/client/index.ts:154-156`, `dsh-client-ui-subagent/src/client/index.ts:57`, `dsh-client-ui-chat/src/client/apply.ts:310` |
| **`dsh-session:` mention payload is `base64url(JSON.stringify(id))`**, not `base64url(id)`: the decoder JSON-parses the payload, demands a string, and re-encodes to check the URI is canonical — a raw-id payload is rejected, and because the resolver runs on every direct user message at `agent/pre-step`, the step turn dies at once: `This turn failed — invalid session reference URI "dsh-session:c3RlcGZs…" — Unexpected token 's', "stepflow-2"… is not valid JSON`. The portable bundle cannot import the DSH package at runtime, so `sessionReferenceUri` mirrors that encoder (host `lib/state.js`, client `client.js`), and the state tests round-trip through a flat copy of the DSH decode rules | `dsh-session-reference/src/uri.ts:16-19, 26-41, 69-87`; hook `dsh-session-reference/src/index.ts:128-135, 147-172`; cost us the live run — every step after the first (the prologue carries the prev-step link) fell in under a second with `reportMissing` |
| `turn/end` reasons (full map) | `dsh-session/src/types.ts:206-235` |
| preset declaration rows, minimal composition shape | `@deepseek-ai/dsh-agent-preset/README.md`, `dsh-web-app/presets/minimal.patch.yml`, `dsh-doc/references/compositions.md` |
| `tool-todo` config `allowParallelInProgress` is **required** (no default) | `@deepseek-ai/dsh-tool-todo/src/index.ts:29-43` |
| tool registration shape (`parameters` field map, `output.schema/render`) | `@deepseek-ai/dsh-tools/README.md:45-62` |
| read-only route: `register({ kind:'exact', path, resource })` | `@deepseek-ai/dsh-host-webserver/README.md` |
| client module shape (`window.__ModuleLoader__.load`) | `dsh-doc/templates/decoration/client.js` |
| portable bundle: no runtime `@deepseek-ai/*` imports | `dsh-github-connect/AGENTS.md` |

## Deliberate deviations from the design skeleton

- state authority is `.plan/state.json` with CAS revision, not `ctx.storageDomain` — a portable
  bundle cannot import the official storage package at runtime;
- tool definitions are hand-written (JSON Schema subset), not `defineTool`, same reason;
- chat cards render through the `conversation.chat.turnTail` list slot, not
  `uiConversation.events.register`;
- the panel reads one exact read-only GET route (`/stepflow/state`), no mutation path at all;
- two bundle rows (`stepflow`, `preset-step-worker`) instead of the design's three.

## Install from git

The bundle ships **no runtime npm dependencies**: a portable DSH bundle must not import
`@deepseek-ai/*` at runtime, and `@deepseek-ai/cordis` is a peer that resolves from the DSH
installation itself. Installation is therefore a file registration — no `npm install`, no build
step, no network access beyond the clone. Measured, so the claim is not folklore: `npm install
<packed tarball>` in an empty temp consumer against `registry.npmjs.org` exits 0 (npm pulls the
peer `@deepseek-ai/cordis@4.1.0` from npm, which is public), and `npm test` in a clean clone of
the tag passes with **no install at all**.

```powershell
git clone https://github.com/dragoonzup/dsh-stepflow.git
cd dsh-stepflow
node --version     # >= 20.18.1 (node --test discovers tests/*.test.mjs)
npm test           # 147 tests, green; optional, ~15 s, writes nothing outside %TEMP%
```

Register the checkout in the profile you use (pick one):

- **Web GUI**: the left rail's **Plugins** button → the panel *Plugins* ("Install, enable, and
  configure plugins") → **Add plugin** → its «Choose how to add a plugin» menu → pick the cloned
  directory (labels measured in the deployed 0.2.2-rc.5 GUI);
- **Harness agent**: `plugin_manager` → `install_bundle` with `target` = the cloned directory
  (`link:<path>` is the spec form the tool accepts);
- **CLI**: `dsh plugin --profile web add link:C:\path\to\dsh-stepflow` (`dsh plugin … ` forwards
  the arguments to pnpm in the profile directory — verified against `dsh plugin --help`).

`cordis.patch.yml` contributes two rows: the `stepflow` host plugin and the `preset-step-worker`
agent preset that step sessions run under. Installation changes **every** session of that profile
(design §11), so it requires explicit user approval. A profile-resolution error
(`cannot resolve profile bundle "@local/dsh-stepflow"`) after moving the checkout means the
recorded link path is stale: `dsh plugin --profile web add link:<new path>` (or
`plugin_manager` → `remove_bundle` + `install_bundle`) re-points it.

After installing: restart the host (`dsh web`). Host rows (`index.js`, `lib/*`,
`cordis.patch.yml`) are read at process start only. The client bundle (turn-tail card, `%%N`
chips, panel slots) is served from disk with a per-file content `rev`, so a **page reload** of
the GUI picks an edited client up — measured on the deployed install: `rev` moved
`dd7ee7795476` → `e383968d1659` after an edit, and the reload ran the new module; the HMR
receiver applies client edits without a reload only with `pnpm run dev:web` from a DSH checkout,
which a plugin install never has.
Verify a client install from the browser console:
`window.__stepflowClient` → `{factory, apply, notes: ["ok reg#0", …], applyError: null}`. The
client half is declared for `platform: web`, so a headless/TUI/desktop host loads the host rows
(tools, listener, pipeline) without the UI parts - and for that to be true the host half must not
require the web server: as of 0.3.16 `webServer` is deliberately outside the static `inject`
(cordis `lib/index.js`: `_refresh` keeps a fiber INACTIVE while any injected service is missing, so a
static requirement deactivated the whole plugin, tools and pipeline included, on a host with no web
server). The panel route is requested by a separate `ctx.inject([...])` sub-fiber. Verified at unit
level on a mock Cordis with and without `webServer` (commands, tools and the durable listener register
in both cases; the route only when the web server exists); not measured against a real headless
binary. The plugin detail page re-reads `docs/DETAIL.md`
from the installed directory on a **page reload** too (measured: a doc edit showed up after a
reload, host not restarted), so documentation fixes need no restart.

Verify by eye in the Plugins panel (measured in the deployed 0.2.2-rc.5 GUI, 02.12): the card
title is the localized name (`Stepflow pipeline`), its version line reads live from
`package.json` (measured showing `v0.3.13`), the description is the honest one from
`locale/*.json` and re-reads from disk on a **page reload** (seen change from "141 unit tests" to
"145 unit tests" across two reloads the same day, host not restarted), the card icon
renders from `icon.svg` (as a `data:image/svg+xml` `<img>`), and opening the card renders
`docs/DETAIL.md` (sections Format / Commands / Acceptance / Configuration).

Smoke-check the install without running a plan: ask the model `plan_status` in a workspace
with no plan — the answer `PLAN_NOT_FOUND: в этом воркспейсе нет плана (.plan/state.json
отсутствует)` means the tool is registered and reads workspace state. Then, in a clean git
workspace (the `vcsMode: require_clean` gate demands `git status --porcelain` be empty), declare
a plan with `plan_declare(text: <the exact text you sent>, ack: true)` — `ack: true` declares the
plan and waits for `plan_resume`; the receipt names the plan id, the steps, and the cursor. Stop
it with `plan_stop` to leave the workspace untouched apart from `.plan/`.

Uninstall: `plugin_manager` → `remove_bundle`, or `dsh plugin --profile web remove stepflow`.

## Acceptance checklists (design §12)

Legend: `[x]` = observed live in the runs recorded in [`docs/LIVE-RUN.md`](./docs/LIVE-RUN.md)
(plans `2026-11-30-ec88`, `2026-12-02-c19e`, `2026-12-02-8659`, `2026-12-02-7a32`);
`[ ]` = unit-tested only, or needs a human eye. Nothing here is checked off from documentation.

M0 (live seam chain):
- [x] plugin's right to `create` a top-level session confirmed live (every step session);
- [x] `create → activate → attach → rename → prompt` receipts and `turn/end` recorded in
  `.plan/m0-log.jsonl` / `.plan/logs/NN.jsonl`;
- [ ] sidebar title `1/1 · M0 seam` seen by eye (the seam receipt is the evidence; the pixels
  need a human).

M1–M2 (live):
- [x] a human message with markers declares the plan: `.plan/` files appear, steps are declared,
  the pipeline starts (listener path live with `c19e`; tool path live with `8659`, `7a32`);
- [x] steps run in separate sessions in strict order, titled `n/N · title`, attached to the
  workspace group in the sidebar (session `stepflow-2026-12-02-8659-1` ran 28 minutes under the
  silence-window timer, step 2 took its session the second step 1 closed);
- [x] acceptance is the exit code the plugin itself ran: `node check.js 4` → `exitCode 0` →
  `done` + `step 1: Sub` commit `a5ad589`, cursor → 2 (and the same for steps 2, 3);
- [x] `blocked` halts the pipeline with `stopReason` and a reason string (`c19e` step 1 asked a
  question and waited: `status=blocked`, `lastNote: «шаг ждёт вас: конвейер встал.»`);
- [ ] red verify → one repair turn → `.plan/failures/NN.md` → `failed` → continue, and the
  three-consecutive-`failed` halt: unit-tested (driver tests), the dedicated red-acceptance run on
  a copy workspace has not been executed in the GUI.

M3 (live):
- [x] planner chat carries a per-step announcement with a `@[Шаг N](dsh-session:…)` mention, and
  DSH rewrites it into a readable `@Шаг N` with a snapshot (the 0.3.1 incident is the proof of the
  encoder contract: a non-canonical payload killed every step after the first);
- [x] the step prologue carries the objective, cwd, the previous step's link, summary paths and
  failure warnings (the same link is what triggered the 0.3.1 resolver path live).

M4 (GUI, the data contract is live; the pixels need a human):
- [x] `GET /stepflow/state?session=<id>` answers over HTTP with `plan.kind`, `planId`, `cursor`,
  `running`, `stopReason`, `steps[].{n,status,sessionId,verify,flags}` — verified live 02.12.2026,
  through the deployment's prefix-stripping proxy (`https://host/<prefix>/stepflow/state` = 200,
  full plan JSON for the real planner session);
- [x] the client reads that route **relative to the page URL**, not from the origin root: the
  deployed GUI proved the old form dead (`https://host/stepflow/state` = 404 while the prefixed
  route returns 200), so behind a proxy the panel/card/chips could never load; fixed in 0.3.8,
  base chosen by probing (page base first, origin root as fallback) and cached after the first
  success, covered by an executable test that runs the extracted client snippet against a stubbed
  `fetch` for a prefixed deployment, a root deployment and a hard failure;
- [x] `%%N` chips render in the sent human message of the deployed GUI (`%%1…%%3` of a declared
   plan, muted style, `window.__stepflowClient` reports all registrations `ok`) —
   [`docs/evidence/chips-live-0.3.9.png`](./docs/evidence/chips-live-0.3.9.png); the chip click
   path (open the step session) is guarded against the context proxy and still needs a click
   by eye;
- [ ] turn-tail card in the planner chat: the slot is real and the registration is `ok`, the
   rendering needs a chat whose session owns the active plan (the recorded runs all closed);
- [ ] right-sidebar tab "Stepflow pipeline": **blocked by the host** in 0.2.2-rc.5 — plugin tab
   kinds are not openable (live evidence above); the body/title slots are registered and ready;
- [ ] panel, card and chips share one poll per session and the poll stops with the last
   subscriber (code-level `useSyncExternalStore` store; not measured live).

M5 (live):
- [x] after a `dsh web` restart the plan resumes from the cursor and in-flight steps return to
  `ready` (observed at the 02.12 restart: resume announce for `c19e` with the step released);
- [x] the restart scan is silent for a terminal plan: the console log of the start at 07:44:40
  (2792 B) has **zero** `stepflow` lines, and the ghost registry record of the archived plan
  `c19e` is pruned (`pruneRegistry`), leaving one registry entry for the workspace;
- [x] a seam failure (activation refused, cold session, bad mention payload) settles as `blocked`
  with a reason, not a silent success (0.3.1, 0.3.4 incidents, both reproduced live);
- [ ] archived/unreachable step session yields `blocked` (unit-tested path for a session that
  cannot be resumed).
