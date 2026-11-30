# dsh-stepflow — Stepflow pipeline (M0)

Dzhdesign and the full plan: [`../PLUGIN-DESIGN.ru.md`](../PLUGIN-DESIGN.ru.md) (v1.1).
This package is the bundle from §11; version **0.1.0 covers M0 — проверка швов** (§12).

## What M0 does

One command in a planner session:

```
/stepflow-m0 [text for the step session]
```

It exercises every seam the pipeline needs, and returns a receipt:

1. `sessionController.create({ sessionId: "stepflow-<planId>-1", cwd, agentPreset: "step-worker" })` —
   a normal sidebar session in **this session's working directory** on the bundle's own preset.
2. `sessionController.rename({ sessionId, title: "1/1 · M0 seam" })` — measures the
   create→rename visibility window (risk §13.4).
3. `ctx.on('session/event', …)` subscribed **before** the prompt, filtered by the step session id.
4. `sessionController.prompt({ requestId, sessionId, mode: "queue", content })` — acceptance
   acknowledged, completion awaited via the durable `turn/end`.
5. Every step-session event appended to `.plan/m0-log.jsonl` in the workspace.
6. Command text reports: preset, cwd, create/rename/prompt durations, the `turn/end` reason
   (full map: completed / aborted / blocked / error / max-tokens / interrupted / forked) and the event list.

The M0 step prompt asks for a plain `M0-OK` reply — no tools, so the `step-worker` preset is
persona-only. Worker tools (fs, shell, todo) arrive with M2, when steps run real task bodies.

## Seams verified against the installed DSH source

| Seam | Source read |
|---|---|
| plugin right to call `create` | `dsh-schedule/src/runtime.ts:470-479` calls the same service in-process |
| service name `sessionController` | `dsh-api-session-controller/src/index.ts:179` (`super(ctx, 'sessionController', …)`) |
| `SessionCreateRequest` fields | `…/src/types.ts:268-277` (`workspaceId? ∪ cwd`, `sessionId?`, `agentPreset?`) |
| `SessionCreateValue` names the session actually used | `…/src/types.ts:280-285` |
| rename request/value | `…/src/types.ts:298-307` |
| prompt request (requestId, mode, content) | `…/src/types.ts:324-332`; `prompt()` sets source `{kind:'user', rpcId}` — `index.ts:467-492` |
| durable `session/event` with `(session, event)` | `dsh-session/src/index.ts:79` |
| `turn/end` reasons | `dsh-session/src/types.ts:206-235` (merge-extensible map) |
| preset declaration row | `@deepseek-ai/dsh-agent-preset/README.md`; web ships presets as patch rows |
| web composition provides the controller | `@deepseek-ai/dsh-web-app/cordis.patch.yml:117` (`- id: session-controller`) |

## Install

Requires explicit user approval — it changes **every** session in the profile
(design §11). Host changes need a `dsh web` restart; a fresh bundle can activate over HMR.

- CLI: `dsh plugin --profile web add link:C:\Users\ss\DSHplagins\NewSessionPlug\dsh-stepflow`
- Harness: ask the agent to run `plugin_manager` → `install_bundle` with this directory.

## Config (row `stepflow`, loose-validated in M0)

| Field | Default | Meaning |
|---|---|---|
| `stepPresetId` | `step-worker` | preset the step sessions run |
| `seamTimeoutSeconds` | `600` | how long M0 waits for `turn/end` |

## M0 acceptance checklist (design §12)

- [ ] new session visible in the sidebar titled `1/1 · M0 seam`, preset `step-worker`;
- [ ] `turn/end` recorded in `.plan/m0-log.jsonl` and in the command receipt;
- [ ] plugin's right to `create` confirmed live (no permission/Remote gate on direct service calls).

## Roadmap

M1 parser `%%N` + `.plan/` state → M2 driver + verify + gate §8 → M3 `dsh-session:` links →
M4 right-sidebar panel → M5 restart resilience. The `parser/state/driver/contract` module split
in the design skeleton arrives with M1; M0 stays a single file on purpose.
