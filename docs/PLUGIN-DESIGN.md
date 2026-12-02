# New Session Pipeline (`dsh-stepflow`) — plugin design and build plan

[Русский](PLUGIN-DESIGN.ru.md) | English

Status: **implementation status v1.2 — code M1–M5 written, live run pending**, 2026-11-30
(the Russian [`PLUGIN-DESIGN.ru.md`](PLUGIN-DESIGN.ru.md) is the authoritative document).
All product decisions are fixed
(§14.1), no open questions. Package `dsh-stepflow` 0.2.0 carries M0–M5: parser `%%N`, `.plan/`
state with CAS revision plus a plan registry outside the package, the driver with `verify`
acceptance and the §8 gate, the step prologue, `dsh-session:` links, the right-sidebar panel
and turn-tail card, restart resilience. Unit layer: `node --test` — 118 tests, the driver
runs against fake seams. Nothing installed yet, profile unchanged — installing the bundle needs
your explicit approval, then the live GUI run closes the §12 checklists. History:
v0.1 → v0.2 — the single-line mobile contract (§2.1) and the marker `%%N` replacing `@@N`
(collision with `@label` mentions and `@path` file links); v0.2 → v0.3 — your decisions as a
list (the `..N` alias removed, numbering `strict`); v0.3 → v1.0 — full step-session autonomy
inside the workspace, the "one repair → record the failure → next step" policy, the panel in
the right sidebar, `deps` cancelled, code in `NewSessionPlug/dsh-stepflow` + GitHub.
Everything marked *verified* was read in the installed DSH `0.2.2-rc.5` (paths and quotes §15).

---

## 1. Goal

One chat holds the plan. Every step is a **separate top-level DSH session with its own
context**, created and closed **strictly in sequence**, visible in the GUI: as an ordinary
sidebar session and as a clickable link in the planner's chat.

User story:

1. In one session you write the blocks `%%1 …`, `%%2 …`, `%%3 …`.
2. The plugin parses the markers deterministically and shows the pipeline.
3. For step 1 it creates a new session running the step-worker preset, sends it the step
   body, waits for the durable `turn/end` event, and runs `verify`.
4. Green `verify` ⇒ the step is closed and step 2 is created. Red ⇒ one repair attempt in the
   same session; if it fails, the failure is recorded in `.plan/failures/02.md`, the step is
   marked `failed`, and the pipeline moves on to the next step.
5. Sidebar shows `1/7 · Recon`. Step 2 receives `@[Step 1](dsh-session:…)` plus step 1's
   written summary.

Non-goals for v1: parallel sessions, subagents (delegation depth `0` becomes irrelevant),
automatic retries (except the single repair of §8), schedule-driven runs,
"the model decides where the boundary is", git worktrees, cross-workspace steps, a per-step
approval gate (acceptance is `verify` only), explicit `deps` between steps (order = numbering),
and halting the whole pipeline over a failed step (see §8: repair → record → continue).

## 2. Marker grammar (the contract with you)

**Why not `@@`.** `@` is live syntax in DSH: `@label` session mentions
(`@[label](dsh-session:…)`) and `@path` file references — the collision you noticed.
`/` is taken by commands (`/plan`), `:` by keys (`verify:`) and tool names, `#` by Markdown
headings, and `..` reads as a path (`../config`). So the primary marker is
**`%%N`: two percent signs and a number, digits immediately and always.** `%%` almost never
occurs in prose or Markdown, `%` has no DSH syntax, and `100%` or `50%%` never become markers:
digits must follow `%%` immediately.

```
plan      := goalLine stepBlock+
stepBlock := marker title? body
marker    := "%%" digits            # always a new step; digits immediately, any position
body      := text up to the marker | end of message
sep       := "."                    # end of the previous sentence = ordinary punctuation
verifyLine:= "verify:" command | "verify: -"
```

Parser rules (no LLM, text only):

| Rule | On violation |
|---|---|
| `%%` + digits = **always a new step**, at any position in the message (no line start required) | — |
| digits follow `%%` **immediately** and are mandatory; read greedily to the first non-digit: `%%10` is step 10 | `%%` with no digits = a parser warning (looks like a typo), no step is created |
| **the preceding sentence is always separated by a period**: `… describe the calls. %%2 Migration …` — the period closes step 1 | with no period, the position of `%%N` itself is the boundary |
| no separator is needed after the digits: `%%10Migration` = step 10 with body "Migration" | — |
| a single `%` is ordinary text | `100%` and `50%%` (no digits immediately) are not markers |
| periods and percent signs inside a body are ordinary text | decimals (`1.5`), abbreviations, `../config`, `verify: node -e "1.5"` are not boundaries |
| aliases on by default: **none**; `%%шаг N` enabled on request through `markerAliases` | `..N` is **not accepted** by the parser (your decision) |
| legacy `@@N` — config-only, **off** by default | requires a digit plus a space on its left, so it never eats `@label` mentions or `@path` files |
| `numbering: "strict"` (default): numbers `1..N` unique, ascending, no gaps | typed error naming the position and the next free number; **no plan is created**, no silent renumbering |
| `numbering: "sequence"`: every `%%` = a new step in order, the number is only a hint | a mismatched number = a parser warning, the plan is still created |
| `verify:` is the last non-empty body line; `verify: -` means no command | an unknown key in the body becomes a parser warning |

### 2.1 The note: mobile contract

You often work with the Web UI from a phone, so the contract is single-line:

- **`%%` + digits = always a new step.** The marker need not start a line, no newlines are
  required from you, and the rule is context-free: wherever `%%N` appears, that is a new step.
- **Digits follow `%%` immediately, always.** `%% Migration` is not a step — it raises a parser
  warning; `%%10Migration` is step 10, and no separator is needed after the number.
- **The preceding sentence is always separated by a period** — ordinary punctuation, not syntax:
  `. %%2 Migration` — the period closes step 1 and the marker starts at `%%`. An ellipsis no
  longer collides with the marker, so the contract never asks for a space before the marker.
- Canonical single-line form:

  ```
  Goal: move the service to API v2. %%1 Recon: list the API calls in src/net.js.
  %%2 Migration: port the calls to v2 and update the tests, verify: npm test.
  %%3 Removal: drop the v1 branches, update README, verify: npm test
  ```

- A period or a percent sign in the middle of a body is not a boundary:
  `verify: node -e "console.log(1.5)"`, abbreviations, decimals, `../config`, `100%` stay text.
- `%%3` sent as the next message = a new step; in `sequence` mode the next number is assigned
  for you, in `strict` mode you keep the numbering and a duplicate/skip yields an error naming
  the next free number.
- The plugin never requires newlines: the whole grammar works in a single line, and line breaks
  are only readability.
- Cost of this choice: `%` sits on the symbols page on a phone, so `%%` ≈ 2 taps per character —
  paid back in readability; by your decision there is no `..N` alias and no other syntactic
  discount. `@@N` is not primary syntax (it collides with mentions and file links, §2) and is
  enabled only behind a compatibility flag.

Input shapes: (a) one message containing every step; (b) `%%1`, then `%%2` as you go.
Trust requirement: the plugin parses from the durable `user/message` event, **not** from
model tool arguments. Text-hash comparison follows: the model may neither add a step nor
rephrase one — a mismatch raises a typed error.

## 3. Architecture

Bundle rows:

| Row | Role |
|---|---|
| `stepflow` | core: marker parser, pipeline state, the "step → session → acceptance" driver |
| `stepflow-tools` | model-facing tools (`defineTool`) |
| `stepflow-preset` | the agent preset for step sessions (`@deepseek-ai/dsh-agent-preset` declaration) |
| client row of the package | pipeline panel and chat rows (`dsh.client`) |

Injection is optional per the rule "put optional services in `inject` so the plugin stays
inactive in profiles without them": `sessionController`, `sessions`, `sessionPersistence`,
`agentPresets`, `storage`, `tools`, `systemPrompt`, `commands`, `workingDirectory`; for UI,
: `slots`, `uiConversation`.

Measured refinement (0.3.16, cordis `lib/index.js`): a static `inject` entry keeps the plugin fiber
INACTIVE until every injected service is active (`_refresh` -> `_setEpoch`). That is the right
behaviour for a service some profiles merely lack, and fatal for one a whole host kind never
provides: declaring `webServer` statically meant no activation at all on headless/TUI/desktop - no
tools, no listener, no pipeline. A service that is absent by host kind is requested by a separate
`ctx.inject([name], callback)` sub-fiber instead.

One step, in order:

1. An `agent/pre-step` listener sees the incoming messages; when the first direct human
   message starts with a marker, the parser builds or extends the plan.
2. The plugin writes state (§5) and publishes the pipeline card.
3. Pick the next ready step: order = numbering, no `deps` in v1.
4. `sessionController.create` ⇒ `sessionId` = `stepflow-<planId>-<n>`, project directory,
   `step-worker` preset.
5. `rename` ⇒ `n/N · title` (visible in the sidebar).
6. `prompt` = the §7 prologue + the verbatim step body. "Accepted" ≠ "completed".
7. Subscribe to that session's `session/event` until `turn/end` (or the Remote
   `observeEvent` stream).
8. Run the step's `verify` command **from the plugin**, in the workspace, with a timeout.
9. The step session calls `step_done` with a structured report before finishing.
10. The §8 gate: `done` / `failed` (after one repair) / `blocked` / `aborted`.
11. Publish `@[Step n](dsh-session:<base64url-id>)` into the planner chat.
12. Step n+1 is created after step n closes, **regardless of** `done`/`failed`; on `failed`
    the failure record enters the next step's prologue (§7). The pipeline halts only on
    `blocked`/`aborted`, the step ceiling, the token budget, and three `failed` in a row.

## 4. DSH seams (verified)

| Concern | Seam | Source |
|---|---|---|
| create a session | `@Remote('create') create(request: SessionCreateRequest): Promise<SessionCreateValue>` — "Create one ordinary Session… request — optional blank Session to reuse, **location**, and **Agent preset**" | `docs/subsystems/session.md:911` |
| session preset | "The reused Session runs the requested `agentPreset`, or the configured default… a change is logged as `agent-preset/selected`" | `dsh-api-session-controller` README |
| rename | `@Remote('rename') rename(request: SessionRenameRequest)` | `docs/subsystems/session.md:967` |
| acceptance is not completion | "Acceptance acknowledges insertion, not execution or completion" | `dsh-api-session-controller` README |
| step terminal | `'turn/end': { turn: number; reason: TurnEndReason }` | `docs/subsystems/session.md:43` |
| end reasons | `TurnEndReasonMap`: `completed`, `aborted{reason}`, `blocked`, `error{kind:'error',error}`, `'max-tokens'`; "plugins extend it by merging variants into the map" | `@deepseek-ai/dsh-session/src/types.ts:206-238` |
| watch a foreign session | `session/event`, `session/created`; Remote stream `observeEvent`; "consume `session/event`; `agent/*` is the live coordination API" | `docs/subsystems/session.md`, `docs/agent-lifecycle.md:91` |
| tell your message apart | `'user/message'`: "direct human prompt… `agent.inject()`… goal continuation… `source` tells them apart" | `docs/subsystems/session.md:55` |
| clickable link + context handoff | `@[label](dsh-session:<base64url-id>)`, `maxReferences: 3`, snapshot as untrusted context, `listCandidates` | `dsh-session-reference` README |
| Web host | row `- id: session-controller` in the Web composition | `@deepseek-ai/dsh-web-app/cordis.patch.yml:117` |
| why not the scheduler | "A `new` target permits executions beside one another" | `docs/subsystems/schedule.md:127` |
| plugin-as-orchestrator precedent | `inject: ['tools','workflowEngine','subagents','systemPrompt']`, fixed script, "the model supplies data only", report schema + `maxHandoffChars` | `@deepseek-ai/dsh-tool-ralph` README and `src/index.ts` |
| task-board precedent | tasks with dependencies, claim/complete/reopen, compare-and-set, file hints | `dsh-agent-team` README |
| scheme source | "discover plans → analyze deps → group waves → spawn agents"; "intra-wave overlap… MUST NOT run [in parallel]"; single writer of `STATE.md` | `~\.claude\gsd-core\workflows\execute-phase.md` |

## 5. State and artifacts

**Where:** the plugin storage domain `stepflow` (durable, with `stateVersion`) plus readable
workspace files for audit and resumability.

We add no new session event types: the rules forbid it (readers accept an unknown stored
event only with `ignorable: true`, and `appendPluginRecord()` is reserved for DSH's
experimental packages).

```jsonc
// .plan/state.json
{
  "schema": 1,
  "planId": "2026-11-30-a1b2",
  "objective": "move the service to API v2",
  "revision": 9,
  "steps": [
    {
      "n": 1, "title": "Recon", "status": "done", "verify": null,
      "sessionId": "stepflow-2026-11-30-a1b2-1",
      "summary": ".plan/summaries/01.md",
      "turns": 1, "tokensIn": 18320, "tokensOut": 2110,
      "startedAt": "2026-11-30T10:02:11+03:00", "endedAt": "2026-11-30T10:09:02+03:00"
    },
    {
      "n": 2, "title": "Migration", "status": "failed", "verify": "npm test",
      "repairTries": 1,
      "sessionId": "stepflow-2026-11-30-a1b2-2",
      "failure": ".plan/failures/02.md",
      "turns": 2, "tokensIn": 41005, "tokensOut": 5120,
      "reason": "verify", "detail": "net.spec.js:41 and api.spec.js:12 fail"
    },
    { "n": 3, "title": "Drop v1", "status": "ready" }
  ],
  "cursor": 3,
  "knownFailures": [".plan/failures/02.md"],
  "stopReason": null
}
```

Files: `.plan/ROADMAP.md` (goal, constraints), `.plan/tasks/NN.md` (the verbatim step body +
`verify`), `.plan/summaries/NN.md` (what was done, what was checked, files touched),
`.plan/failures/NN.md` (what was checked, the `verify` output, files touched — the source for
the next step's prologue and for a "retry" action), `.plan/logs/NN.jsonl` (optional, from the
event stream). Resume: a rerun skips steps in `done` (the GSD scheme) and continues from the
first open one; `failed` steps are listed and re-run only on the explicit `plan_retry`
command. State mutations go through a revision (CAS) so parallel tool calls cannot overwrite
each other.

## 6. Model-facing tools

| Tool | Arguments | Returns | Errors |
|---|---|---|---|
| `plan_declare` | `objective`, `text` (the message verbatim) | `planId`, `{n, title, verify}[]`, parser warnings | `PLAN_MARKER_INVALID` (number and position + the **next free number** in the payload), `PLAN_ALREADY_ACTIVE`, `PLAN_TEXT_MISMATCH` |
| `plan_status` | `planId?` | cursor, statuses, session links, last summary | `PLAN_NOT_FOUND` |
| `plan_stop` | `planId`, `reason` | acknowledgement; the running step is not killed without an explicit `cancelStep: true` | `PLAN_NOT_ACTIVE` |
| `step_done` | called by the **step session**: `{status: done\|blocked, summary, evidence[], verifyOutput, touchedFiles[]}` | `{accepted: true}` | `STEP_NOT_RUNNING`, `STEP_REPORT_INVALID` (schema/size) |
| `plan_retry` | `planId`, `n` | re-run step `n`: `failed → ready`, a clean session, the plan's `verify` | `STEP_NOT_FAILED`, `PLAN_BUSY` |

Wording rules (from the tool-design reference): minimal context first, details on demand;
parameter rules live on the parameter; describe behavior, not implementation; bounded output
(identifiers and paths, no log dumps); critical constraints before the action; say every fact
once (never repeat a tool definition inside its system-prompt section).

`step_done` reports are validated twice (in the driver script and at the tool boundary) and
against `maxReportChars` (mirroring ralph's `maxHandoffChars = 16384`), failing loudly
instead of truncating.

## 7. Step-session prologue (fixed, token-stable)

```
You are step {n} of {N} in the plan "{objective}". Working directory: {cwd}.
Files and git are the authority.
The step body below is the user's verbatim requirement.
Read: {AGENTS.md}, {ROADMAP}, earlier summaries: {summaries},
previous step session: @[Step {n-1}](dsh-session:…).
Known failures of earlier steps: {failures}. Do not silently fix them and do not expand scope — they are on record.
Mode: full autonomy inside the workspace, no tool approvals are requested.
Finish: implement exactly the step body; never edit .plan/state.json.
Run: {verify | "no verify required"}. Write {summary}. Call step_done with the report.
```

Cost rule: the prologue never re-narrates summaries, it only names paths and links — every
run pays for the prologue again.

## 8. Step lifecycle and the gate

`planned → ready → running → verifying → repairing → done | failed | blocked | aborted | skipped`

| `turn/end.reason` | `verify` | decision |
|---|---|---|
| `completed` | green / no command | `done` ⇒ next step |
| `completed` | red, repair not used yet | stay in the step: the driver sends **the same session** one repair turn "fix the check, do not expand scope", then re-runs `verify` (turn 2) |
| `completed` | red after the repair | `failed`: record `.plan/failures/NN.md` (what was checked, the output, files touched) ⇒ **next step** |
| `blocked` | any | `blocked` ⇒ the pipeline halts: the step waits for you |
| `error` | any | `failed` with the code and message from `reason.error` ⇒ record ⇒ next step |
| `aborted` | any | `aborted` ⇒ the pipeline halts (a cancellation is your decision, not a failure) |
| `max-tokens` | green | `done` marked `truncated` ⇒ next step |
| `max-tokens` | red | repair turn as above; after the repair, record and continue |
| `completed` without `step_done` | green | `done` marked `reportMissing` (the step may not have reached the tool) |

Budgets and brakes for v1: `maxSteps`, `maxTurnsPerStep = 2` (step + one repair),
`tokenBudgetPlan`, `verifyTimeoutSeconds`, `maxConsecutiveFailures = 3` — three `failed` in a
row stop the pipeline, so we never build floors on a cracked foundation; the cause is written
to `stopReason`. A failed step never blocks the next one: its `.plan/failures/NN.md` enters
the next step's prologue and the panel, and a rerun happens only through `plan_retry`.

## 9. GUI

Three levels, cheapest to richest:

1. **Native, no UI code.** Step sessions are ordinary sidebar rows; the title
   `n/N · title` is set through `rename`. There is no native tree grouping for ordinary
   sessions (indent exists only for subagent-origin rows), so ordering comes from the
   numbered title.
2. **Planner chat rows.** Register an event definition with
   `ctx.uiConversation.events.register()` and its view in the `conversation.chat.node` slot
   under the definition's `kind` — a step card: number and title, status, duration, one line
   of `verify` output, and the `dsh-session:` link.
3. **The pipeline panel in the right sidebar** (your decision): the step list `n/N · title`
   with statuses, the current cursor highlighted, a token counter, through `ctx.slots.inject`
   + `ctx.slots.register`. Clicking a card or a panel row opens the step session **in the
   current tab** (`autoOpenSessionOnClick`); back is DSH's own navigation.

Mandatory client rules: React comes from the browser module table (never install a second
copy); factories stay side-effect free, resources register inside `apply` through
`ctx.effect`/`ctx.on` with cleanup; style with theme tokens `--dsw-alias-*`, route visible
text through the client locale service; write no DOM outside the slot, never replace the app
root, never read another plugin's DOM to plan placement; do not start with motion work around
host controls. Existing progress-UI precedents: `ui-workflow-run`, the Automation tasks page
(`ui-schedule`), the task board (`ui-agent-team`).

## 10. Configuration (`Config`, validated at row activation)

| Field | Default | Meaning |
|---|---|---|
| `stepPresetId` | `step-worker` | preset for step sessions |
| `stepAutonomy` | `workspace-full` | full autonomy inside the workspace: no tool approvals there; approvals outside the workspace stay on |
| `titleFormat` | `{n}/{N} · {title}` | session title |
| `marker` / `markerAliases` | `%%` / `[]` | boundary syntax; `["%%шаг"]` on request; `..` is not offered |
| `legacyAtAt` | `false` | accept `@@N` as a boundary (requires a digit and a space on its left, so it never eats `@label` mentions or `@path` files) |
| `numbering` | `strict` | `strict` — your numbers are significant (duplicate/skip = an error naming the next free number); `sequence` — every `%%` = a new step in order, the number is a hint |
| `maxSteps` | `50` | plan step ceiling |
| `maxTurnsPerStep` | `2` | step + one repair |
| `repairTriesMax` | `1` | one repair attempt per failed `verify` |
| `onVerifyFail` | `record_and_continue` | record `.plan/failures/NN.md` and move to the next step |
| `maxConsecutiveFailures` | `3` | three `failed` in a row ⇒ the pipeline halts |
| `verifyTimeoutSeconds` | `600` | verify timeout |
| `tokenBudgetPlan` | `0` (off) | per-plan token budget |
| `maxReportChars` | `16384` | step report cap |
| `autoOpenSessionOnClick` | `true` | a card or panel click opens the step session in the current tab |
| `requirePlanAck` | `false` | confirm the plan before starting (off by your decision) |

## 11. Bundle skeleton and installation

```
NewSessionPlug/
  dsh-stepflow/
    package.json          // @local/dsh-stepflow, "type": "module",
                          // exports { ".", "./client", "./locale/*.json", "./icon" },
                          // dsh.bundle.patch = "./cordis.patch.yml", files: [...]
    cordis.patch.yml      // - insert: stepflow, stepflow-tools, stepflow-preset, client row
    index.js              // export function apply(ctx, config) + export const inject + Config
    lib/{parser,state,driver,contract}.js
    client.js             // dsh.client: lazy factory whose id is the package name
    locale/{en,ru}.json   // meta.title, meta.description, meta.detail; UI strings
    docs/DETAIL.md
    icon.svg              // SVG/PNG/WebP ≤ 256 KiB, inside the package
```

Rules: a host plugin exports exactly one form (`apply(ctx, config)` with `inject` and
`Config`, or a default service class); every resource registers inside `apply`; plugin and
row names are unique; the package never writes the profile's `package.json` /
`cordis.patch.yml` and never runs pnpm in the profile directory. Installation:
`plugin_manager` `install_bundle` with the absolute bundle directory — it changes **every**
session of the profile and needs your explicit permission (plus explicit approval of any
reported build scripts). Verify installation through `application: applied`, a new session,
and live slot registrations; logs and process lists prove nothing.

**Where the code lives (your decision):** `NewSessionPlug/dsh-stepflow`, a git repository;
`PLUGIN-DESIGN.ru.md` / `PLUGIN-DESIGN.md` in the repository root, the bundle in a
subdirectory. Publishing to GitHub through the connected account is a separate explicit
permission of yours (repository creation and the first push); until then everything stays local.

**Layout changed 02.12.2026 (0.3.7), public repository:** the package moved to the repository
root (`dsh-stepflow/` → root) so that `git clone` yields an installable bundle directory with
nothing to configure, and `PLUGIN-DESIGN.ru.md` / `PLUGIN-DESIGN.md` moved to `docs/` (the plugin
manager reads `docs/DETAIL.md`, so design documents live beside it). DSH records the bundle by
its install path: after moving a checkout, the recorded link goes stale
(`cannot resolve profile bundle`), and installation must be re-pointed
(`dsh plugin --profile web add link:<path>`, or `remove_bundle` + `install_bundle`).

## 12. Milestones

| Milestone | Scope | Acceptance |
|---|---|---|
| **M0 seam proof** | minimal plugin: command → `create` + `rename` + `prompt`, log `turn/end` | a new session with the chosen preset appears in the GUI; completion is observed; the plugin is confirmed allowed to call `create` |
| **M1 parser + state** | `plan_declare`/`plan_status`, `.plan/`, parser tests | a plan builds from `%%1 … %%3`; errors follow §2; resume skips `done` |
| **M2 driver** | step loop, `verify`, `step_done`, the §8 gate with one repair | on a toy repo 3 steps run strictly in order; a red `verify` gives one repair turn, then `.plan/failures/NN.md`, status `failed` and continuation; three in a row ⇒ halt with `stopReason` |
| **M3 references** | `dsh-session:` links in chat, prologue links to the previous step and to known failures | clicking opens the step session; step 2 sees step 1's snapshot and its failure record |
| **M4 panel** | chat cards + the pipeline panel in the right sidebar, click in the current tab | progress readable without logs; the UX review passes |
| **M5 durability** | Host restart, session archive, cancellation, budgets | after restart the pipeline resumes at the cursor; an archived step session yields `blocked`, never "success" |

## 13. Risks and unverified points (close them by M0)

1. **Whether a plugin may call `ctx.sessionController.create`** (the service is marked `core`
   with no listed consumers; the Web composition injects it as the creation provider).
   Inspection is unavailable in this profile, so verify against the package source.
2. Exact `SessionCreateRequest`/`SessionCreateValue` fields (docs name reuse-blank,
   `location`, `agentPreset`).
3. The full `TurnEndReasonMap` list (reading stopped after `max-tokens`).
4. The window between `create` and `rename` (the session shows as New Session); no `title`
   is documented on `create`.
5. Ordinary sessions carry no "created by" lineage, so the pipeline grouping is the plugin's.
6. Cost: every step pays a full window again; a budget is mandatory.
7. Plugin-run `verify` executes in the workspace ⇒ plugin permissions and output capture.
8. Steps in one workspace never run concurrently — accepted deliberately for v1.
9. **Continuing after `failed`** (your decision): the next step builds on unverified ground.
   Mitigation: `.plan/failures/NN.md` enters the next step's prologue (§7) and the panel, a
   rerun is only `plan_retry`, and `maxConsecutiveFailures` is the ceiling.
10. **Autonomy inside the workspace** (your decision): the step runs `git commit`, package
    installs and deletions without approvals. Environment requirement: the workspace is a
    clean git repository, so `verify` and a step rollback have something to lean on; enable
    `tokenBudgetPlan` and `maxSteps` on real plans.

## 14. Decisions

### 14.1 Decided (by you, v1.0)

- One context = the plan; every step = its own top-level session with its own context; strictly
  sequential; no subagents.
- Step acceptance is the `verify` command only; no per-step approval gate.
- The single-line mobile contract (§2.1): marker **`%%N`**, digits immediately after `%%`, always.
- No `..N` alias: the parser does not accept it. `@@N` exists only behind the `legacyAtAt` flag,
  off by default.
- Numbering is **`strict`**: a duplicate or a skip = a typed error naming the position and the
  next free number; no plan is created.
- Aliases like `%%шаг N` are off by default, enabled through `markerAliases` on request.
- Step sessions run with **full autonomy inside the workspace**: no tool approvals there,
  approvals outside the workspace remain.
- Pipeline panel: **right sidebar** plus planner chat rows.
- A card click and a panel-row click open the step session **in the current tab**.
- A failed step: **one repair** in the same session; if it fails, record
  `.plan/failures/NN.md`, mark `failed`, **move to the next step**. The pipeline halts only on
  `blocked`/`aborted`, the step ceiling, the token budget, and three `failed` in a row.
- No `deps` between steps in v1: order = numbering.
- Code: `NewSessionPlug/dsh-stepflow` + git; GitHub through a separate explicit permission.
- Working mode now: **finish the document; no code, no installation, no profile changes**.

### 14.2 No open questions

Product decisions are closed, the summary is in §14.1. What remains are the technical risks of
§13, which M0 closes by proving the seams; design changes then follow from limits actually
found in DSH, recorded in the version history.

## 15. Sources

Local (read, installed): `docs/subsystems/{session,schedule,subagent,plan,workflow,goal,
skills,commands}.md`, `docs/agent-lifecycle.md`, `docs/capability-seams.md`,
`@deepseek-ai/dsh-{api-session-controller,session-reference,session,agent-team,tool-ralph,
experimental-ralph-bundle,schedule,headless,tool-session-query}/README.md`,
`@deepseek-ai/dsh-tool-ralph/src/index.ts`, `@deepseek-ai/dsh-session/src/types.ts`,
`@deepseek-ai/dsh-web-app/cordis.patch.yml`, skill references `plugin-development.md`,
`host-plugin.md`, `ui-plugin.md`, `practices.md`, `compositions.md`, `tool-design.md`,
`~\.claude\gsd-core\workflows\{plan-phase,execute-phase}.md`, `~\.dsh\skills\gsd\SKILL.md`,
and the profile bundle inventory (`plugin_manager list_bundles`).

External (scheme comparison): LangChain Deep Agents (overview/context-engineering/subagents),
Anthropic "How we built our multi-agent research system", Microsoft Magentic-One +
arXiv:2411.04468, `eyaltoledano/claude-task-master`, `ghuntley.com/ralph`, `snarktank/ralph`,
GitHub spec-kit issues #1476/#3068.

Full survey of existing systems: [../research/planner-fresh-contexts.md](../research/planner-fresh-contexts.md).
