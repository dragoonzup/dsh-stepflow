/**
 * Драйвер конвейера (дизайн §3, §8, §12 M2/M3/M5).
 *
 * Драйвер — одна асинхронная петля на план, по одной на воркспейс. Все швы DSH
 * (create/rename/prompt, подписка на `turn/end`, запуск `verify`, git) приходят
 * через `deps`, поэтому петля тестируется на фейках без DSH, а живые вызовы
 * подставляет index.js.
 *
 * Инварианты дизайна, которые здесь держатся:
 *  - строгая последовательность: шаг n+1 создаётся после закрытия шага n (§3);
 *  - приёмку считает код возврата `verify`, вывод шаг-сессии — справка (§13.7);
 *  - красные `verify`, `failed`, `unverified` НЕ останавливают конвейер;
 *    останавливают только `blocked`/`aborted`, потолки и три `failed` подря́д (§8);
 *  - состояние меняется только через ревизию (CAS, §5);
 *  - `driverToken` в состоянии: второй драйвер того же плана вытесняет старый,
 *    а после рестарта хоста возобновление забирает курс (M5).
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { decide, consecutiveFailureHalt, budgetHalt } from './gate.js'
import { buildPrologue, buildRepairPrompt, buildFailureRecord, buildStepAnnouncement, validateStepReport, buildSummaryScaffold } from './contract.js'
import {
  loadState,
  mutateState,
  findCursor,
  formatTitle,
  stepSessionId,
  writeSummary,
  writeFailure,
  appendStepLog,
  writePlanFiles,
  registerPlan,
  planDirOf,
  TERMINAL_STATUSES,
} from './state.js'

const newToken = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36)

/** Активные петли: planId → { token, stop() }. */
const runningLoops = new Map()

export function activeLoop(planId) {
  return runningLoops.get(planId) ?? null
}

/** Один шаг: собрать пролог, создать сессию, замолвить имя, отправить, дождаться. */
async function runStepTurn(deps, state, step, config, attempt) {
  const sessionId = step.sessionId ?? stepSessionId(state.planId, step.n, attempt)
  const title = formatTitle(state, step)
  const summaries = state.steps
    .filter((s) => s.n < step.n && s.summary)
    .map((s) => s.summary)
  const failures = Array.isArray(state.knownFailures) ? state.knownFailures : []
  const prologue = buildPrologue({
    objective: state.objective,
    total: state.steps.length,
    n: step.n,
    title: step.title,
    cwd: state.workspace,
    body: step.body,
    prevSessionId: state.steps.find((s) => s.n === step.n - 1)?.sessionId ?? null,
    summaries,
    failures,
    roadmapPath: '.plan/ROADMAP.md',
    taskPath: `.plan/tasks/${String(step.n).padStart(2, '0')}.md`,
    summaryPath: `.plan/summaries/${String(step.n).padStart(2, '0')}.md`,
    verifyCommand: step.verify,
  })

  const created = await deps.ensureSession({ sessionId, cwd: state.workspace, preset: config.stepPresetId, title, planId: state.planId, n: step.n, attempt, state, step })
  // `create` может вернуть другой id (занятая болванка, уже начавшая тур): ведём всё дальше по созданному id.
  const session = created?.sessionId ?? sessionId
  // Имя сессии, выданное при create, пишем в состояние СРАЗУ: `step_done` шаг-сессии резолвится
  // по `state.steps[].sessionId`, и до записи реального id (finishStep) отчёт шага был бы
  // STEP_NOT_FOUND. Живой прогон 2026-12-02: после рестарта хоста create вернул
  // `session-…` вместо запрошенного `stepflow-<planId>-<n>` — весь тур шага не мог сдать отчёт.
  if (session !== step.sessionId) patchStep(state.workspace, step.n, { sessionId: session })
  // Порядок dsh-schedule (runtime.ts:447-490): create → activate → joinWorkspace → name.
  // Холодная сессия не принимает prompt, пока её Agent не активирован.
  await deps.activateSession?.({ sessionId: session })
  // Косметика: прикрепление к воркспейсу (видимость в сайдбаре), сбой не роняет шаг.
  await deps.attachWorkspace?.({ cwd: state.workspace, sessionId: session })
  await deps.renameSession({ sessionId: session, title })
  deps.clearStepReport?.(state.workspace, step.n)
  // Подписка на `turn/end` — ДО prompt: быстрый итог не должен быть пропущен (§16).
  deps.openWatch?.({ sessionId: session, planId: state.planId, n: step.n })
  const prompt = await deps.promptSession({ sessionId: session, text: prologue, requestId: `${state.planId}-${step.n}-t${attempt}` })
  // Контракт шва: исход `{reason, error?, abortKind?}`; допускаем и обёртку {outcome}.
  const rawOutcome = await deps.waitForTurnEnd({ sessionId: session, timeoutSeconds: config.seamTimeoutSeconds, maxTotalSeconds: config.seamMaxSeconds, planId: state.planId, n: step.n })
  const outcome = rawOutcome?.outcome ?? rawOutcome
  return { sessionId: session, title, prompt, outcome }
}

/** Приёмка: плагин сам запускает verify в воркспейсе (§13.7). */
async function runAcceptance(deps, state, step, config) {
  if (step.verify === null || step.verify === undefined || step.verify === '') return null
  const result = await deps.runVerify({ command: step.verify, cwd: state.workspace, timeoutSeconds: config.verifyTimeoutSeconds, n: step.n })
  appendStepLog(state.workspace, step.n, { t: new Date().toISOString(), event: 'verify', command: step.verify, exitCode: result.exitCode, timedOut: result.timedOut })
  return result
}

/** Статус-мутация через CAS: одна точка записи для всех переходов. */
function patchStep(workspace, n, patch, extra = {}) {
  return mutateState(workspace, (state) => {
    const steps = state.steps.map((step) => (step.n === n ? { ...step, ...patch } : step))
    const next = { ...state, steps, cursor: findCursor(steps) }
    if (extra.knownFailures) next.knownFailures = Array.from(new Set([...(state.knownFailures ?? []), ...extra.knownFailures]))
    if (extra.stopReason !== undefined) next.stopReason = extra.stopReason
    if (extra.revisionNote) next.lastNote = extra.revisionNote
    return next
  })
}

/**
 * Петля плана. Завершается на остановке, при halt-статусе, потолках и исчерпании шагов.
 * @param {object} input { planId, workspace, config, deps, resume?: boolean }
 * @returns {Promise<{ planId: string, stopReason: string|null, report: string }>}
 */
export async function runPipeline({ planId, workspace, config, deps, resume = false }) {
  const token = newToken()
  const previous = runningLoops.get(planId)
  if (previous !== undefined) previous.stop('вытеснен новым драйвером')
  const control = { token, stopped: false, stop(reason) { control.stopped = true; control.stopReason = reason } }
  runningLoops.set(planId, control)

  // Водим в состояние: кто владеет петлёй (для возобновления после рестарта).
  mutateState(workspace, (state) => ({ ...state, driverToken: token, driverOwnedAt: new Date().toISOString() }))
  try {
    registerPlan({ planId, workspace, plannerSessionId: null })
  } catch (error) {
    // Тот же класс: реестр - индекс, состояние плана на диске. Прогон продолжается.
    console.warn(`stepflow: запись в реестр не удалась: ${String(error?.message ?? error)}`)
  }

  const report = []
  let stopReason = null
  try {
    for (;;) {
      if (control.stopped) { stopReason = control.stopReason ?? 'user_stop'; break }
      const state = loadState(workspace)
      if (state === null) { stopReason = 'state_missing'; break }
      if (state.driverToken !== token) { stopReason = 'superseded'; break }
      if (state.stopReason === 'paused' || state.steps.every((s) => TERMINAL_STATUSES.has(s.status))) break
      if (state.steps.some((s) => s.status === 'blocked' || s.status === 'aborted' || s.status === 'paused')) {
        stopReason = state.stopReason ?? state.steps.find((s) => s.status === 'blocked')?.status ?? 'halted'
        break
      }

      const budget = budgetHalt(state, config)
      if (budget !== null) {
        mutateState(workspace, (s) => ({ ...s, stopReason: budget.stopReason, lastNote: budget.detail }))
        report.push(`⛔ ${budget.detail}`)
        stopReason = budget.stopReason
        break
      }

      const cursor = findCursor(state.steps)
      const step = state.steps.find((s) => s.n === cursor)
      if (step === undefined) break

      const attempt = step.attempt ?? 0
      const startedAt = new Date().toISOString()
      // `endedAt: null`: перезахват шага (resumed/retry) обязан стирать финальную метку
      // прошлого витка, иначе в состоянии висит `endedAt` раньше нового `startedAt`.
      patchStep(workspace, step.n, { status: 'running', startedAt, endedAt: null, sessionId: step.sessionId ?? stepSessionId(state.planId, step.n, attempt), reason: null, detail: null })
      // Реальный id созданной сессии записывается сразу в runStepTurn (сразу после create),
      // финиш лишь подтверждает его: до записи шаг-сессия не резолвилась в step_done.

      let turn = null
      try {
        turn = await runStepTurn(deps, state, step, config, attempt)
      } catch (error) {
        // Сессия недоступна (архив, сбой Remote) — это `blocked`, а не «успех» (M5).
        const detail = `сессия шага недоступна: ${String(error?.message ?? error)}`
        patchStep(workspace, step.n, { status: 'blocked', reason: 'unreachable', detail, endedAt: new Date().toISOString() })
        report.push(`⛔ шаг ${step.n}: ${detail} — конвейер встал.`)
        mutateState(workspace, (s) => ({ ...s, stopReason: 'blocked', lastNote: detail }))
        stopReason = 'blocked'
        break
      }

      const verifyResult = await runAcceptance(deps, state, step, config)
      const reportValue = deps.readStepReport(workspace, step.n)
      const decision = decide({
        reason: turn.outcome?.reason ?? 'unknown',
        error: turn.outcome?.error ?? null,
        abortKind: turn.outcome?.abortKind ?? null,
        outcomeDetail: turn.outcome?.detail ?? null,
        verifyCommand: step.verify,
        verifyResult,
        repairTries: step.repairTries ?? 0,
        repairTriesMax: config.repairTriesMax,
        turnsUsed: (step.turns ?? 0) + 1,
        maxTurnsPerStep: config.maxTurnsPerStep,
        reportMissing: reportValue === null,
      })

      // Ремонтный тур: тот же пролог, тот же объём, один раз на шаг (§8).
      if (decision.sendRepair) {
        patchStep(workspace, step.n, {
          status: 'repairing',
          repairTries: (step.repairTries ?? 0) + 1,
          turns: (step.turns ?? 0) + 1,
          sessionId: turn.sessionId,
          reason: decision.reason,
          detail: decision.detail,
          flags: decision.flags,
        })
        const repairText = buildRepairPrompt({ verifyCommand: step.verify, verifyOutput: verifyResult?.output ?? '', stepBody: step.body, n: step.n })
        deps.clearStepReport?.(workspace, step.n)
        deps.openWatch?.({ sessionId: turn.sessionId, planId: state.planId, n: step.n })
        await deps.promptSession({ sessionId: turn.sessionId, text: repairText, requestId: `${state.planId}-${step.n}-repair` })
        const repairRaw = await deps.waitForTurnEnd({ sessionId: turn.sessionId, timeoutSeconds: config.seamTimeoutSeconds, maxTotalSeconds: config.seamMaxSeconds, planId: state.planId, n: step.n })
        const repairOutcome = repairRaw?.outcome ?? repairRaw
        const repairVerify = await runAcceptance(deps, state, step, config)
        const repairReport = deps.readStepReport(workspace, step.n)
        const repairDecision = decide({
          reason: repairOutcome?.reason ?? 'unknown',
          error: repairOutcome?.error ?? null,
          abortKind: repairOutcome?.abortKind ?? null,
          outcomeDetail: repairOutcome?.detail ?? null,
          verifyCommand: step.verify,
          verifyResult: repairVerify,
          repairTries: (step.repairTries ?? 0) + 1,
          repairTriesMax: config.repairTriesMax,
          turnsUsed: (step.turns ?? 0) + 2,
          maxTurnsPerStep: config.maxTurnsPerStep,
          reportMissing: repairReport === null,
        })
        const repairResult = await finishStep({ planId, workspace, state, step, config, deps, decision: repairDecision, verifyResult: repairVerify, stepReport: repairReport, sessionId: turn.sessionId, log: report, control, token })
        stopReason = repairResult.stopReason
        if (stopReason !== null) break
        continue
      }

      const result = await finishStep({ planId, workspace, state, step, config, deps, decision, verifyResult, stepReport: reportValue, sessionId: turn.sessionId, log: report, control, token })
      stopReason = result.stopReason
      if (stopReason !== null) break
    }

    // Коммит завершения плана (§13.10): закрытие последнего шага оставляет в дереве
    // артефакты (`state.json`, `ROADMAP.md`, сводки). Без коммита дерево грязное, и
    // следующее объявление плана упирается в `PLAN_DIRTY_TREE` по строгому
    // `require_clean`. В 0.3.1 этот коммит был (`800cdaf`), в перезаписи драйвера
    // (окно тишины, 0.3.3–0.3.4) он потерялся.
    const finished = loadState(workspace)
    const completed = finished !== null
      && finished.steps.length > 0
      && finished.steps.every((s) => TERMINAL_STATUSES.has(s.status))
      && stopReason === null
    if (completed && config.vcsMode !== 'off' && typeof deps.workspaceStatus === 'function') {
      const status = await deps.workspaceStatus({ cwd: workspace })
      if (status?.isRepo === true && status.clean === false) {
        const done = await deps.commitStep({
          cwd: workspace,
          message: `plan: план ${planId} завершён (${finished.steps.map((s) => `${s.n}:${s.status}`).join(' ')})`,
          touchedFiles: [],
        })
        report.push(done?.sha
          ? `🏁 план ${planId} → завершён, артефакты закрытия закоммичены (${done.sha})`
          : `план ${planId} → завершён; коммит артефактов не выполнен: ${done?.skipped ?? 'git не ответил'}`)
      }
    }
  } finally {
    if (runningLoops.get(planId) === control) runningLoops.delete(planId)
    // Собираем подписки: утечка слушателя на шаг = утечка памяти хоста.
    try {
      const finalState = loadState(workspace)
      for (const step of finalState?.steps ?? []) {
        if (step.sessionId) deps.closeWatch?.(step.sessionId)
      }
    } catch { /* состояние могло быть удалено */ }
  }
  return { planId, stopReason, report: report.join('\n') }
}

/**
 * Закрытие шага: статус, сводка/поломка, коммит (VCS-опора §13.10), анонс ссылки
 * в чат планировщика (§3.11) и проверка потолка `failed` (§8).
 */
async function finishStep(input) {
  const { planId, workspace, state, step, config, deps, decision, verifyResult, sessionId, control } = input
  const log = input.log ?? []
  const reportValue = input.stepReport ?? null
  const reportIsObject = reportValue !== null && typeof reportValue === 'object' && 'summary' in reportValue
  const reportText = reportIsObject ? reportValue.summary : reportValue === null ? '' : String(reportValue)
  const reportValid = reportIsObject ? validateStepReport(reportValue, config.maxReportChars) : { ok: reportValue !== null, errors: [], normalized: null }
  const flags = [...decision.flags]
  if (reportIsObject && !reportValid.ok) flags.push('reportInvalid')
  // Туров считаем по свежему состоянию: ремонтный тур уже записан до закрытия шага.
  const liveStep = loadState(workspace)?.steps?.find((s) => s.n === step.n) ?? step
  const turns = (liveStep.turns ?? step.turns ?? 0) + 1
  // Шаг закрыт — подписку снимаем сразу, а не в конце петли: иначе её события
  // пишутся в лог шага до конца всего конвейера (шум и рост файла).
  if (typeof deps.closeWatch === 'function' && sessionId) deps.closeWatch(sessionId)

  let summaryPath = step.summary
  let failurePath = step.failure
  const touchedFiles = reportValid?.normalized?.touchedFiles ?? []

  if (decision.status === 'done' || decision.status === 'unverified') {
    // Шаг по прологу пишет сводку сам; пустой файл = скелет из отчёта (M2 §5).
    const summaryFile = join(planDirOf(workspace), 'summaries', `${String(step.n).padStart(2, '0')}.md`)
    const stepWroteOwn = existsSync(summaryFile) && readFileSync(summaryFile, 'utf8').trim() !== ''
    if (stepWroteOwn) {
      summaryPath = `.plan/summaries/${String(step.n).padStart(2, '0')}.md`
    } else if (summaryPath === null || summaryPath === undefined) {
      const scaffold = reportText !== '' ? reportText : buildSummaryScaffold({ n: step.n, title: step.title, objective: state.objective })
      summaryPath = writeSummary(workspace, step.n, scaffold)
    }
    const commit = config.vcsMode === 'off' ? { sha: null } : await deps.commitStep({ cwd: workspace, message: `step ${step.n}: ${step.title ?? `шаг ${step.n}`}`, touchedFiles })
    patchStep(workspace, step.n, {
      status: decision.status,
      endedAt: new Date().toISOString(),
      summary: summaryPath,
      reason: decision.reason,
      detail: decision.detail,
      flags,
      sessionId,
      turns,
      commitSha: commit?.sha ?? null,
      tokensIn: reportValue?.tokensIn ?? null,
      tokensOut: reportValue?.tokensOut ?? null,
    })
    log.push(`✅ шаг ${step.n}/${state.steps.length} → ${decision.status}${flags.length > 0 ? ` (${flags.join(', ')})` : ''}: ${decision.detail}`)
  } else if (decision.status === 'failed') {
    const lastCommit = await deps.lastAcceptedCommit({ cwd: workspace })
    const record = buildFailureRecord({
      n: step.n,
      title: step.title,
      verifyCommand: step.verify,
      verifyOutput: verifyResult?.output ?? '',
      reason: decision.reason,
      detail: decision.detail,
      touchedFiles,
      lastCommitSha: lastCommit?.sha ?? null,
      exitCode: verifyResult?.exitCode ?? null,
      timedOut: verifyResult?.timedOut ?? false,
      flags,
    })
    failurePath = writeFailure(workspace, step.n, record)
    patchStep(workspace, step.n, {
      status: 'failed',
      endedAt: new Date().toISOString(),
      failure: failurePath,
      reason: decision.reason,
      detail: decision.detail,
      flags,
      sessionId,
      turns,
    }, { knownFailures: [failurePath] })
    log.push(`🟧 шаг ${step.n}/${state.steps.length} → failed: ${decision.detail} → ${failurePath}`)
  } else {
    // halt: blocked / aborted(paused)
    patchStep(workspace, step.n, {
      status: decision.status,
      endedAt: new Date().toISOString(),
      reason: decision.reason,
      detail: decision.detail,
      flags,
      sessionId,
      turns,
    }, { stopReason: decision.halt, revisionNote: decision.detail })
    log.push(`⏸ шаг ${step.n}/${state.steps.length} → ${decision.status}: ${decision.detail}`)
  }

  if (config.publishLinks && sessionId) {
    const fresh = loadState(workspace)
    const closed = fresh.steps.find((s) => s.n === step.n)
    const text = buildStepAnnouncement({
      n: step.n,
      total: fresh.steps.length,
      title: step.title,
      status: closed?.status ?? decision.status,
      sessionId,
      detail: decision.detail,
      flags,
      verifyLine: step.verify ? `verify: ${step.verify} → ${verifyResult?.exitCode ?? 'n/a'}` : null,
    })
    await deps.announceToPlanner({ workspace, text })
  }

  const after = loadState(workspace)
  const ceiling = consecutiveFailureHalt(after.steps, config.maxConsecutiveFailures)
  if (ceiling !== null) {
    mutateState(workspace, (s) => ({ ...s, stopReason: ceiling.stopReason, lastNote: ceiling.detail }))
    log.push(`⛔ ${ceiling.detail}`)
    return { stopReason: ceiling.stopReason, log }
  }
  writePlanFiles(after)
  try {
    registerPlan({ planId, workspace, plannerSessionId: after.plannerSessionId })
  } catch (error) {
    // Реестр - индекс планов; файл состояния уже записан строкой выше. Потеря записи
    // индекса (конкуренция нескольких процессов за реестр) не должна убивать прогон:
    // предупреждаем, запись восстановится при следующем возобновлении после рестарта.
    console.warn(`stepflow: запись в реестр не удалась: ${String(error?.message ?? error)}`)
  }
  return { stopReason: decision.halt, log }
}

/**
 * plan_retry (§6): новый запуск шага из терминального статуса в чистой сессии
 * `stepflow-<planId>-<n>-r<k>`; в пролог попадают задача модуля и последний отчёт.
 */
export async function retryStep({ planId, workspace, n, note, config, deps }) {
  const state = loadState(workspace)
  if (state === null) throw new Error('PLAN_NOT_FOUND')
  const step = state.steps.find((s) => s.n === n)
  if (step === undefined) throw new Error('STEP_NOT_FOUND')
  if (!TERMINAL_STATUSES.has(step.status) && step.status !== 'blocked' && step.status !== 'aborted') {
    const error = new Error(`шаг ${n} в статусе ${step.status}: plan_retry берёт только терминальные статусы`)
    error.code = 'STEP_NOT_TERMINAL'
    throw error
  }
  const attempt = (step.attempt ?? 0) + 1
  const sessionId = stepSessionId(planId, n, attempt)
  mutateState(workspace, (s) => ({
    ...s,
    steps: s.steps.map((st) => (st.n === n ? { ...st, status: 'ready', attempt, sessionId, failure: null, repairTries: 0, turns: 0, flags: [], reason: null, detail: null, startedAt: null, endedAt: null } : st)),
    stopReason: null,
    knownFailures: (s.knownFailures ?? []).filter((p) => !p.endsWith(`/${String(n).padStart(2, '0')}.md`)),
  }))
  if (note) appendStepLog(workspace, n, { t: new Date().toISOString(), event: 'plan_retry', note })
  return runPipeline({ planId, workspace, config, deps })
}

/** plan_resume: снять `paused`/`blocked`/`aborted` и продолжить с курса. */
export async function resumePlan({ planId, workspace, config, deps }) {
  const state = loadState(workspace)
  if (state === null) throw new Error('PLAN_NOT_FOUND')
  const cleared = mutateState(workspace, (s) => ({
    ...s,
    stopReason: null,
    steps: s.steps.map((st) => (st.status === 'aborted' || st.status === 'blocked' || st.status === 'paused' ? { ...st, status: 'ready', reason: null, detail: null } : st)),
  }))
  writePlanFiles(cleared)
  return runPipeline({ planId, workspace, config, deps, resume: true })
}

/** plan_stop: остановка по вашей команде — план уходит в `paused` и ждёт ваших указаний. */
export function stopPlan({ workspace, reason = 'user_stop' }) {
  const loop = activeLoop(loadState(workspace)?.planId)
  if (loop !== null) loop.stop(reason)
  return mutateState(workspace, (s) => ({
    ...s,
    stopReason: 'paused',
    lastNote: `plan_stop: ${reason}; план приостановлен и ждёт plan_resume с вашими указаниями.`,
    steps: s.steps.map((st) => (st.status === 'running' || st.status === 'verifying' || st.status === 'repairing' ? { ...st, status: 'paused' } : st)),
  }))
}

/**
 * Возобновление после рестарта хоста (M5): шаги, зависшие в running/verifying/repairing,
 * возвращаются в `ready` с сохранением id сессии и попытки — конвейер продолжается с курса.
 */
export function markStaleForResume(workspace) {
  const state = loadState(workspace)
  if (state === null) return null
  const stale = state.steps.filter((s) => s.status === 'running' || s.status === 'verifying' || s.status === 'repairing')
  if (state.steps.every((s) => TERMINAL_STATUSES.has(s.status))) return { planId: state.planId, resumed: 0, terminal: true }
  const cleared = mutateState(workspace, (s) => ({
    ...s,
    driverToken: null,
    steps: s.steps.map((st) => (st.status === 'running' || st.status === 'verifying' || st.status === 'repairing'
      ? { ...st, status: 'ready', endedAt: null, reason: 'resumed_after_restart', detail: 'шаг был в работе на момент рестарта хоста; продолжение с курса' }
      : st)),
  }))
  writePlanFiles(cleared)
  return { planId: state.planId, resumed: stale.length, terminal: false }
}
