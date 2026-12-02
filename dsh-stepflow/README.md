# dsh-stepflow — Stepflow pipeline

Design and the full plan: [`../PLUGIN-DESIGN.ru.md`](../PLUGIN-DESIGN.ru.md) (v1.1, authoritative).
User-facing details (Russian): [`docs/DETAIL.md`](./docs/DETAIL.md).
Package version **0.3.4** carries **M0–M5 code** and the `%%N` step-key chips (highlighted,
click opens the step session). The seam chain is `create → activate →
attach → rename → watch → prompt`: a cold Session refuses `prompt` until its Agent is
activated, so activation is a first-class seam (checked against the installed DSH source,
see table below). The watcher's timer is the step session's **silence window**, not the age
of the prompt (a busy session is not a stopped one; cap `seamMaxSeconds`). M1–M5 are covered
by 118 unit tests; the live GUI run is the remaining
verification step, tracked by the acceptance checklists at the end of this file.

One planner chat holds a plan with `%%N` markers. Every step runs in **its own top-level DSH
session**, created and closed strictly in sequence; the plugin runs the step's `verify`
command in the workspace and gates acceptance on its **exit code**; a red verify buys one
repair turn, then a failure record, and the pipeline continues. Step session links appear
in the planner chat (clickable `dsh-session:` mentions) and in the right-sidebar panel.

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
`verify: -` means no acceptance gate.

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
```

118 tests, no DSH needed: the driver runs against fake seams (session creation, activation,
workspace attach, `turn/end`, verify, git), the seams module runs against a fake Cordis
context (`resolveAgent` → `{agent}`/`{error}`, `workspaceRegistry.resolveByPath` →
`attachSession`, `SessionPromptRequest` shape), the plan service runs on fake `workspaceStatus`
/`commitStep` (clean-tree gate, archive of a finished plan), the plan registry is redirected to
a temp file. `node --check client.js` parses the client bundle; the client's `%%N` rule is
extracted from `client.js` and run in Node by the state tests (forward-only queries, fence skip).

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

## Install

Requires explicit user approval — it changes **every** session in the profile (design §11).
Host rows need a `dsh web` restart; the client bundle applies over HMR.

- Harness: ask the agent to run `plugin_manager` → `install_bundle` with this directory.
- CLI: `dsh plugin --profile web add link:C:\Users\ss\DSHplagins\NewSessionPlug\dsh-stepflow`

## Acceptance checklists (design §12)

M0 (live):
- [ ] new session visible in the sidebar titled `1/1 · M0 seam`, preset `step-worker`;
- [ ] `turn/end` recorded in `.plan/m0-log.jsonl` and in the command receipt;
- [ ] plugin's right to `create` confirmed live.

M1–M2 (live):
- [ ] `/stepflow-plan` from a human message creates `.plan/` files, declares steps, starts the pipeline;
- [ ] steps run in separate sessions in strict order, titled `n/N · title`, visible in the sidebar;
- [ ] red verify → one repair turn → failure record → pipeline continues;
- [ ] `blocked`/`aborted` halt with `stopReason`; three `failed` halt.

M3 (live):
- [ ] planner chat shows clickable `@[Шаг N](dsh-session:…)` links per closed step;
- [ ] the step prologue carries the objective, cwd, prev-step link, summary paths, failure warnings.

M4 (live, GUI):
- [ ] right-sidebar tab "Stepflow pipeline" lists steps, statuses, cursor; clicking opens the session;
- [ ] turn-tail card in the planner chat reflects the current step; hidden when no plan;
- [ ] `%%N` keys in sent user messages render as status-coloured chips, the tooltip names the
  step (number, title, status), and clicking a chip opens that key's step session;
- [ ] panel, card and chips share one `/stepflow/state` poll per session (no per-component timer),
  and the poll stops when the last subscriber unmounts.

M5 (live):
- [ ] after `dsh web` restart the plan resumes from the cursor; in-flight steps return to `ready`;
- [ ] archived/unreachable step session yields `blocked`, not a silent success.
