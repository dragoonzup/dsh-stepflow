/**
 * Сервис планов: точка входа для команд, инструментов модели, слушателя чата
 * и HTTP-роута панели (дизайн §2, §3, §5, §6, §9). Здесь собираются разбор
 * текста плана, проверка чистого дерева VCS, запись состояния и запуск петли
 * драйвера; сами переходы статусов живёт в driver.js.
 */
import { existsSync, mkdirSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { parsePlan, extendPlan, hasMarker, textOfUserMessage, isDirectHumanMessage } from './parser.js'
import {
  loadState,
  saveStateFile,
  writePlanFiles,
  buildInitialState,
  newPlanId,
  mutateState,
  registerPlan,
  findPlanBySession,
  listPlans,
  statePathOf,
  planDirOf,
  renderStateSummary,
  textSha,
  TERMINAL_STATUSES,
} from './state.js'
import { runPipeline, retryStep, resumePlan, stopPlan, markStaleForResume, activeLoop } from './driver.js'
import { resolveConfig } from './config.js'

export class PlanError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

/**
 * Предупреждения парсера — объекты `{code, detail, position}`; в квитанции планировщику
 * нужна строка: `[object Object]` в ответе на объявление плана читателю бесполезен.
 */
function formatWarning(warning) {
  if (typeof warning === 'string') return warning
  const code = warning?.code ?? 'WARNING'
  const detail = warning?.detail ?? warning?.message ?? ''
  const position = Number.isInteger(warning?.position) ? ` (позиция ${warning.position}, следующий свободный номер ${warning.nextFree})` : ''
  return detail === '' ? `${code}${position}` : `${code}: ${detail}${position}`
}

/** Петли этого процесса: planId → Promise. Нужны для статуса и защиты от двойного старта. */
const loops = new Map()

function isPlanActive(state) {
  if (state === null) return false
  if (state.steps.some((s) => !TERMINAL_STATUSES.has(s.status))) return true
  return state.stopReason === 'paused' || state.stopReason === 'awaiting_ack'
}

function archiveFinishedPlan(workspace, state) {
  const file = statePathOf(workspace)
  if (!existsSync(file)) return null
  const archiveDir = join(planDirOf(workspace), 'archive')
  // Имя с планом; при повторном архиве того же плана — `-2`, `-3`: renameSync на
  // Windows не перезаписывает, и молчаливый провал архива стоил бы state.json прошлого плана.
  let target = join(archiveDir, `state-${state.planId}.json`)
  let suffix = 2
  while (existsSync(target) && suffix <= 50) {
    target = join(archiveDir, `state-${state.planId}-${suffix}.json`)
    suffix += 1
  }
  try {
    mkdirSync(archiveDir, { recursive: true })
    // state.json уходит в архив; roadmap/tasks/сводки остаются как память плана.
    renameSync(file, target)
    return target
  } catch {
    return null
  }
}

/**
 * @param {object} io { ctx, deps, getConfig, log }
 */
export function createPlanService(io) {
  const { ctx, deps, getConfig } = io
  const config = () => resolveConfig(getConfig()).config

  function startPlan(planId, workspace) {
    if (loops.get(planId) !== undefined) return loops.get(planId)
    const cfg = config()
    const promise = runPipeline({ planId, workspace, config: cfg, deps })
      .then((result) => {
        loops.delete(planId)
        return result
      })
      .catch((error) => {
        loops.delete(planId)
        mutateState(workspace, (state) => ({ ...state, stopReason: 'driver_error', lastNote: String(error?.message ?? error) }))
        io.log?.('error', `stepflow: петля плана ${planId} упала: ${String(error?.stack ?? error)}`)
        return { planId, stopReason: 'driver_error', report: String(error?.message ?? error) }
      })
    loops.set(planId, promise)
    return promise
  }

  function receipt(state, extra) {
    const steps = state.steps.map((s) => `${s.n} ${s.title ?? `шаг ${s.n}`}${s.verify ? ` [verify: ${s.verify}]` : ''}`).join('; ')
    const ack = state.stopReason === 'awaiting_ack' ? '\nплан объявлен и ждёт подтверждения: подтвердите plan_resume.' : ''
    return `план ${state.planId}: ${state.steps.length} шагов, цель «${state.objective}».\n${steps}\nкурсор: ${state.cursor}${state.stopReason ? `\nstopReason: ${state.stopReason}` : ''}${ack}${extra ? `\n${extra}` : ''}`
  }

  const service = {
    PlanError,
    loops,
    activeLoop,

    hasMarker(text) {
      const cfg = config()
      return hasMarker(text, { marker: cfg.marker, markerAliases: cfg.markerAliases, legacyAtAt: cfg.legacyAtAt })
    },

    /** Разбор и создание плана из текста планировщика. Команды и инструменты — одни и те же правила. */
    async declare({ workspace, text, plannerSessionId, ack = false }) {
      const cfg = config()
      if (!service.hasMarker(text)) {
        throw new PlanError('PLAN_MARKER_INVALID', `в тексте нет маркеров «${cfg.marker}N» — план не из чего строить (формат: ${cfg.marker}1 Название: тело шага)`)
      }
      const existing = loadState(workspace)
      if (existing !== null && isPlanActive(existing)) {
        throw new PlanError('PLAN_ALREADY_ACTIVE', `в воркспейсе уже активен план ${existing.planId} (курсор ${existing.cursor}, шаги открыты). Остановите plan_stop, снимите план и повторите объявление.`)
      }

      const parsed = parsePlan(text, {
        marker: cfg.marker,
        markerAliases: cfg.markerAliases,
        legacyAtAt: cfg.legacyAtAt,
        numbering: cfg.numbering,
        maxSteps: cfg.maxSteps,
      })
      if (parsed.ok !== true) {
        const position = parsed.position !== undefined ? ` (позиция ${parsed.position}, следующий свободный номер ${parsed.nextFree})` : ''
        throw new PlanError(parsed.code ?? 'PLAN_MARKER_INVALID', `${parsed.code ?? 'PLAN_MARKER_INVALID'}: ${parsed.message ?? 'разбор не удался'}${position}`)
      }

      const status = await deps.workspaceStatus({ cwd: workspace })
      if (cfg.vcsMode === 'require_clean' && cfg.allowDirtyTree !== true && status.isRepo === true && status.clean === false) {
        throw new PlanError('PLAN_DIRTY_TREE', `PLAN_DIRTY_TREE: в воркспейсе незакоммиченные изменения — план начинается с чистой истории (git status --porcelain), иначе нечем откатывать шаг. Закоммитьте или разрешите allowDirtyTree.`)
      }

      // state.json завершённого плана уходит в архив только после всех проверок:
      // архив двигает `.plan/` в git-дереве, и объявление, которое архивирует до
      // проверки чистоты, само создаёт себе PLAN_DIRTY_TREE и оставляет воркспейс
      // грязным — повторное объявление тонет в той же причине. Движок коммита
      // шага (`git add -A`) подчищает дерево за собой.
      let archived = null
      let archiveNote = null
      if (existing !== null) {
        archived = archiveFinishedPlan(workspace, existing)
        if (archived !== null) {
          if (status.isRepo === true && cfg.vcsMode !== 'off') {
            const commit = await deps.commitStep({ cwd: workspace, message: `plan: архив завершённого плана ${existing.planId}`, touchedFiles: [] })
            archiveNote = commit?.sha
              ? `завершённый план ${existing.planId} перенесён в архив и закоммичен (${commit.sha}): ${archived}`
              : `завершённый план ${existing.planId} перенесён в архив (${archived}), но не закоммичен: ${commit?.skipped ?? 'git не ответил'} — дерево грязное, коммит за вами`
          }
          else archiveNote = `завершённый план ${existing.planId} перенесён в архив: ${archived}`
        }
      }

      const planId = newPlanId()
      const state = buildInitialState({ planId, objective: parsed.objective, steps: parsed.steps, workspace, plannerSessionId })
      if (ack === true || cfg.requirePlanAck === true) state.stopReason = 'awaiting_ack'
      if (status.isRepo === false && cfg.vcsMode !== 'off') {
        state.vcsModeNote = 'не git-репозиторий: коммиты шага и git-опора пропущены'
      }
      saveStateFile(workspace, state)
      writePlanFiles(state)
      registerPlan({ planId, workspace, plannerSessionId: plannerSessionId ?? null })

      const warnings = (parsed.warnings ?? []).map(formatWarning)
      if (archiveNote !== null) warnings.push(archiveNote)
      if (state.stopReason === 'awaiting_ack') {
        return { started: false, planId, text: receipt(state, warnings.join('\n')) }
      }
      void startPlan(planId, workspace)
      return { started: true, planId, text: receipt(state, warnings.join('\n')) }
    },

    /** Добавление шагов в активный план (§2: новый маркер в чате = новый шаг). */
    async extend({ workspace, text, plannerSessionId }) {
      const cfg = config()
      const state = loadState(workspace)
      if (state === null) {
        return service.declare({ workspace, text, plannerSessionId })
      }
      const parsed = extendPlan(state.steps, text, {
        marker: cfg.marker,
        markerAliases: cfg.markerAliases,
        legacyAtAt: cfg.legacyAtAt,
        numbering: cfg.numbering,
        maxSteps: cfg.maxSteps,
      })
      if (parsed.ok !== true) {
        throw new PlanError(parsed.code ?? 'PLAN_MARKER_INVALID', `${parsed.code}: ${parsed.message ?? ''}${parsed.position !== undefined ? ` (позиция ${parsed.position}, следующий свободный номер ${parsed.nextFree})` : ''}`)
      }
      const next = mutateState(workspace, (current) => ({ ...current, steps: parsed.steps, cursor: Math.min(current.cursor, parsed.steps.length) }))
      writePlanFiles(next)
      if (state.stopReason === 'paused' || state.stopReason === 'consecutive_failures' || state.stopReason === 'budget') {
        return { started: false, planId: state.planId, text: `шаги добавлены к плану ${state.planId} (now ${parsed.steps.length}); план приостановлен (${state.stopReason}) — продолжите plan_resume.` }
      }
      if (activeLoop(state.planId) === null && state.stopReason !== 'awaiting_ack') void startPlan(state.planId, workspace)
      return { started: true, planId: state.planId, text: `шаги добавлены к плану ${state.planId}: всего ${parsed.steps.length}; курсор ${next.cursor}.` }
    },

    async status({ workspace, planId }) {
      const state = loadState(workspace)
      if (state === null) throw new PlanError('PLAN_NOT_FOUND', `в этом воркспейсе нет плана (.plan/state.json отсутствует)`)
      if (planId && planId !== state.planId) throw new PlanError('PLAN_NOT_FOUND', `план ${planId} не найден; в воркспейсе ${state.planId}`)
      const running = activeLoop(state.planId) !== null
      return { text: `${renderStateSummary(state)}\nпетля: ${running ? 'работает' : 'не активна'}` }
    },

    async stop({ workspace, reason }) {
      const state = loadState(workspace)
      if (state === null) throw new PlanError('PLAN_NOT_FOUND', 'в этом воркспейсе нет плана')
      stopPlan({ workspace, reason: reason ?? 'plan_stop' })
      const after = loadState(workspace)
      return { text: `план ${after.planId} приостановлен (${after.stopReason}); незакрытые шаги переведены в paused. Продолжайте plan_resume с вашими указаниями.` }
    },

    async resume({ workspace, planId }) {
      const state = loadState(workspace)
      if (state === null) throw new PlanError('PLAN_NOT_FOUND', 'в этом воркспейсе нет плана')
      if (planId && planId !== state.planId) throw new PlanError('PLAN_NOT_FOUND', `план ${planId} не найден; в воркспейсе ${state.planId}`)
      if (activeLoop(state.planId) !== null) return { text: `петля плана ${state.planId} уже работает` }
      const result = await resumePlan({ planId: state.planId, workspace, config: config(), deps })
      return { text: `план ${state.planId}: ${result.stopReason ?? 'шаги закрыты'}\n${result.report}` }
    },

    async retry({ workspace, n, planId, note }) {
      const state = loadState(workspace)
      if (state === null) throw new PlanError('PLAN_NOT_FOUND', 'в этом воркспейсе нет плана')
      if (n === undefined || n === null) throw new PlanError('PLAN_MARKER_INVALID', 'plan_retry требует номер шага n')
      if (planId && planId !== state.planId) throw new PlanError('PLAN_NOT_FOUND', `план ${planId} не найден; в воркспейсе ${state.planId}`)
      const result = await retryStep({ planId: state.planId, workspace, n: Number(n), note, config: config(), deps })
      return { text: `шаг ${n} после retry: ${result.stopReason ?? 'готово'}\n${result.report}` }
    },

    async pool({ workspace, size }) {
      const cfg = config()
      const state = loadState(workspace)
      if (state === null) throw new PlanError('PLAN_NOT_FOUND', 'план не объявлен: пул привязан к плану')
      const count = Math.max(0, Math.min(Number(size) || 0, 50))
      const made = await deps.createPool({ workspace, size: count })
      mutateState(workspace, (current) => ({ ...current, pool: [...(current.pool ?? []), ...made.map((entry) => ({ ...entry, planId: state.planId }))] }))
      const ok = made.filter((entry) => entry.error === undefined).length
      const failed = made.filter((entry) => entry.error !== undefined)
      const lines = [`пул плана ${state.planId}: создано ${ok} болванок (sessionSource=${cfg.sessionSource})`]
      if (failed.length > 0) lines.push(`ошибки: ${failed.map((entry) => `${entry.sessionId}: ${entry.error}`).join('; ')}`)
      if (cfg.sessionSource !== 'pool') lines.push('шаги идут из create: болванки не используются (измените sessionSource=pool)')
      return { text: lines.join('\n') }
    },

    /** Возобновление после рестарта хоста: реестр планов + снятие залипших статусов (M5). */
    async resumeAfterRestart() {
      const cfg = config()
      if (cfg.autoResumeAfterRestart !== true) return []
      const done = []
      for (const entry of listPlans()) {
        const state = loadState(entry.workspace)
        if (state === null) continue
        // Запись-«призрак» архивированного плана: её statePath указывает на текущий
        // state.json воркспейса, а там уже новый план. Без этого пропуска новый план
        // обрабатывается по каждой такой записи — planId в списке возобновлённых
        // дублируется, залипшие статусы снимаются повторно.
        if (state.planId !== entry.planId) continue
        if (state.steps.every((step) => TERMINAL_STATUSES.has(step.status))) continue
        if (state.stopReason === 'awaiting_ack') continue
        const marker = markStaleForResume(entry.workspace)
        if (marker === null) continue
        const planner = state.plannerSessionId ?? entry.plannerSessionId
        if (planner !== null && planner !== undefined) {
          deps.announceToPlanner({ workspace: entry.workspace, text: `stepflow: после перезапуска возобновляю план ${state.planId} с курса ${marker.resumed > 0 ? `(снят(ы) залипший(ие) шаг(ов): ${marker.resumed})` : ''}` })
        }
        void startPlan(state.planId, entry.workspace)
        done.push(state.planId)
      }
      return done
    },

    /** Данные для панели и карточек чата (§9): план по сессии планировщика или шаг-сессии. */
    forSession(sessionId) {
      const entry = findPlanBySession(sessionId)
      if (entry === null || entry === undefined) return null
      const state = loadState(entry.workspace)
      if (state === null) return null
      const stepOf = state.steps.find((step) => step.sessionId === sessionId) ?? null
      return {
        kind: stepOf === null ? 'planner' : 'step',
        planId: state.planId,
        workspace: entry.workspace,
        objective: state.objective,
        cursor: state.cursor,
        stopReason: state.stopReason ?? null,
        running: activeLoop(state.planId) !== null,
        updatedAt: state.updatedAt ?? null,
        currentStep: stepOf === null ? null : { n: stepOf.n, status: stepOf.status, attempt: stepOf.attempt },
        steps: state.steps.map((step) => ({
          n: step.n,
          title: step.title ?? null,
          status: step.status,
          verify: step.verify ?? null,
          sessionId: step.sessionId ?? null,
          attempt: step.attempt ?? 0,
          flags: step.flags ?? [],
          summary: step.summary ?? null,
          failure: step.failure ?? null,
          commitSha: step.commitSha ?? null,
          detail: step.detail ?? null,
          reason: step.reason ?? null,
          turns: step.turns ?? 0,
          repairTries: step.repairTries ?? 0,
        })),
      }
    },

    recentPlans(limit = 3) {
      const plans = listPlans()
      const detailed = plans
        .map((entry) => {
          const state = loadState(entry.workspace)
          if (state === null) return null
          return {
            planId: state.planId,
            workspace: entry.workspace,
            objective: state.objective,
            cursor: state.cursor,
            stopReason: state.stopReason ?? null,
            running: activeLoop(state.planId) !== null,
            plannerSessionId: state.plannerSessionId ?? entry.plannerSessionId ?? null,
            steps: state.steps.map((step) => ({
              n: step.n,
              title: step.title ?? null,
              status: step.status,
              verify: step.verify ?? null,
              sessionId: step.sessionId ?? null,
              flags: step.flags ?? [],
              summary: step.summary ?? null,
              failure: step.failure ?? null,
              commitSha: step.commitSha ?? null,
              detail: step.detail ?? null,
            })),
          }
        })
        .filter(Boolean)
      return detailed.slice(-limit).reverse()
    },

    /** Слушатель durable-событий: прямое сообщение человека с маркерами = план (дизайн §3). */
    onSessionEvent(session, event) {
      const cfg = config()
      if (event?.type !== 'user/message') return
      const sessionId = session?.id
      if (typeof sessionId !== 'string' || sessionId === '') return
      // Шаг-сессии плана план не объявляют. Префикс `stepflow-` для этого ненадёжен:
      // пользовательская сессия может носить такое имя (шаговая сессия M0, ставшая
      // чатом планировщика), и тогда маркеры человека игнорируются молча. Шаг-сессию
      // берём из реестра планов: её шаг прописан в состоянии.
      const owned = findPlanBySession(sessionId)
      if (owned !== null && owned !== undefined) {
        const ownerState = loadState(owned.workspace)
        if (ownerState !== null && ownerState.steps.some((step) => step.sessionId === sessionId)) return
      }
      const text = textOfUserMessage(event)
      if (text === '' || !isDirectHumanMessage(event)) return
      io.rememberHumanText?.(sessionId, text)
      if (!service.hasMarker(text)) return
      const workspace = ctx.workingDirectory?.get(session)
      if (typeof workspace !== 'string' || workspace === '') return
      const existing = loadState(workspace)
      if (existing !== null && isPlanActive(existing)) {
        void service.extend({ workspace, text, plannerSessionId: sessionId }).catch(() => { /* уже активный — молча */ })
        return
      }
      void service.declare({ workspace, text, plannerSessionId: sessionId })
        .then((result) => io.log?.('info', `stepflow: план ${result.planId} из сообщения в сессии ${sessionId}`))
        .catch((error) => io.log?.('warn', `stepflow: автообъявление плана не удалось (${error?.code ?? 'ERR'}): ${String(error?.message ?? error)}`))
    },

    /** Проверка доверия: plan_declare принимает текст, который человек произнёс в этой сессии (§6). */
    verifyDeclaredText(sessionId, text) {
      const hashes = io.recentHumanHashes?.(sessionId) ?? []
      if (hashes.length === 0) return true
      return hashes.includes(textSha(text))
    },

    startPlan,
    isDirectHumanMessage,
    textOfUserMessage,
    stateForWorkspace: (workspace) => loadState(workspace),
  }

  return service
}
