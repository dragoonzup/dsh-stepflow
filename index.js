/**
 * stepflow — хост-половина плагина (дизайн docs/PLUGIN-DESIGN.ru.md, в1.1).
 *
 * Один планировщик держит план с маркерами `%%N`; каждый шаг исполняется в
 * ОТДЕЛЬНОЙ сессии DSH, создаваемой и закрываемой строго по очереди; приёмку
 * решает код возврата `verify`, который плагин запускает сам; ссылка на сессию
 * шага публикуется в чат планировщика и видна в сайдбаре.
 *
 * Что здесь живёт (M1–M5):
 *  - строки команд: /stepflow-plan, /stepflow-status, /stepflow-stop,
 *    /stepflow-resume, /stepflow-retry, /stepflow-pool (+ /stepflow-m0 — проверка швов M0);
 *  - инструменты модели `plan_*` и `step_done` (lib/tools.js);
 *  - слушатель durable-событий: прямое сообщение человека с маркерами строит план (lib/plans.js);
 *  - роут `GET /stepflow/state` для панели (lib/http.js);
 *  - возобновление после рестарта хоста (lib/driver.js + реестр планов).
 *
 * Официальные пакеты в рантайме не импортируются (правило портативного бандла):
 * работаем на Service-интерфейсах Cordis и стабильных формах sessionController.
 * Регистрируемое принадлежит `ctx.effect`; слушатели снимаются на выгрузку.
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { resolveConfig } from './lib/config.js'
import { makeDeps, neverAbortedSignal } from './lib/seams.js'
import { createPlanService, PlanError } from './lib/plans.js'
import { registerStepflowTools } from './lib/tools.js'
import { registerStepflowRoute } from './lib/http.js'
import { newPlanId, pruneRegistry, textSha } from './lib/state.js'

export const name = 'stepflow'

// Статический inject - только те сервисы, которые есть у хоста любого вида
// (headless, TUI, desktop, web). Cordis держит fiber в INACTIVE, пока все
// инжектируемые сервисы не активны (cordis/lib/index.js: _refresh -> _setEpoch),
// поэтому требование `webServer` здесь глушило весь плагин целиком на хосте без
// веб-сервера: ни инструментов, ни слушателя, ни конвейера. Панельный роут
// регистрируется отдельно, через ctx.inject(['webServer'], ...) - там, где
// веб-сервер есть, он заведётся; где его нет, конвейер работает без панели.
export const inject = ['sessionController', 'commands', 'workingDirectory', 'tools']

const DEFAULT_PRESET = 'step-worker'
const DEFAULT_SEAM_TIMEOUT_S = 600
const DEFAULT_STEP_TEXT = 'Проверка швов M0. Ответь ровно одной строкой: M0-OK. Не вызови инструменты и не меняй файлы.'

/** Активные слушатели M0-проверки: снимаются при выгрузке (practices.md, правило 2). */
const activeListeners = new Set()

function stamp() {
  return new Date().toISOString()
}

// `newPlanId` — один источник в lib/state.js (дата + 4 hex, §5); локальная копия
// расходилась бы с форматом реестра (у неё не было padEnd для короткого hex).

function appendSeamLog(dir, record) {
  try {
    mkdirSync(dir, { recursive: true })
    appendFileSync(join(dir, 'm0-log.jsonl'), `${JSON.stringify({ t: stamp(), ...record })}\n`, 'utf8')
  } catch (error) {
    console.warn(`stepflow: не удалось записать m0-лог: ${String(error)}`)
  }
}

/** Человекочитаемое описание причины `turn/end` (полный список: dsh-session types 206-235). */
function describeReason(reason) {
  if (reason === null || reason === undefined) return 'unknown'
  switch (reason.kind) {
    case 'completed':
      return 'completed'
    case 'aborted':
      return `aborted (${reason.reason?.kind ?? 'unknown'})`
    case 'blocked':
      return 'blocked'
    case 'error':
      return `error (${reason.error?.code ?? 'UNKNOWN'}: ${reason.error?.message ?? ''})`
    case 'max-tokens':
      return 'max-tokens'
    case 'interrupted':
      return 'interrupted'
    case 'forked':
      return 'forked'
    default:
      return `custom(${reason.kind ?? JSON.stringify(reason)})`
  }
}

/**
 * Подписка на события одной шаговой сессии (durable, не поллинг).
 * @returns Promise итога { outcome, reasonText, events } и stop() для снятия.
 */
function watchSeamSession(ctx, sessionId, dir, planId, n) {
  const events = []
  let resolveOutcome
  const outcome = new Promise((resolve) => { resolveOutcome = resolve })
  const off = ctx.on('session/event', (session, event) => {
    if (session?.id !== sessionId) return
    events.push(event.type)
    appendSeamLog(dir, { planId, n, sessionId, event: event.type, turn: event.turn, reason: event.reason })
    if (event.type === 'turn/end') {
      settle({ outcome: 'turn-end', reasonText: describeReason(event.reason), turn: event.turn })
    }
  })
  const handle = {
    outcome,
    events,
    stop: () => settle({ outcome: 'stopped', reasonText: 'listener stopped' }),
  }
  let settled = false
  function settle(result) {
    if (settled) return
    settled = true
    activeListeners.delete(handle)
    off()
    resolveOutcome(result)
  }
  activeListeners.add(handle)
  return handle
}

/** Одна проверка швов M0: create → rename → prompt → durable turn/end, с таймаутом. */
async function runSeamCheck(ctx, config, invocation) {
  const presetId = typeof config.stepPresetId === 'string' && config.stepPresetId.trim() !== ''
    ? config.stepPresetId.trim()
    : DEFAULT_PRESET
  const timeoutMs = (Number.isFinite(config.seamTimeoutSeconds) && config.seamTimeoutSeconds > 0
    ? config.seamTimeoutSeconds
    : DEFAULT_SEAM_TIMEOUT_S) * 1000

  const cwd = ctx.workingDirectory.get(invocation.agent.session)
  const planId = newPlanId()
  const sessionId = `stepflow-${planId}-1`
  const dir = join(cwd, '.plan')
  const stepText = invocation.rawInput.trim() !== '' ? invocation.rawInput.trim() : DEFAULT_STEP_TEXT
  const t0 = Date.now()

  const created = await ctx.sessionController.create({ sessionId, cwd, agentPreset: presetId })
  const createdId = created.sessionId
  const createdMs = Date.now() - t0
  appendSeamLog(dir, { planId, n: 1, sessionId: createdId, event: 'm0/create', createdMs, agentPreset: created.agentPreset })

  // Порядок швов = порядок драйвера (dsh-schedule runtime.ts:447-490):
  // create → activate → attach → rename → prompt. Только так прогон M0 предсказывает M2.
  if (typeof ctx.sessionController?.resolveAgent !== 'function') {
    return { kind: 'error', text: 'stepflow M0: шов `sessionController.resolveAgent` недоступен — нечем активировать сессию; холодная сессия prompt не принимает.' }
  }
  const tActivate = Date.now()
  const resolved = await ctx.sessionController.resolveAgent(createdId)
  if (resolved && 'error' in resolved && resolved.error) {
    const detail = String(resolved.error?.code ?? resolved.error?.message ?? resolved.error)
    appendSeamLog(dir, { planId, n: 1, sessionId: createdId, event: 'm0/activate', ok: false, detail })
    return { kind: 'error', text: `stepflow M0: активация сессии ${createdId} не удалась: ${detail}` }
  }
  const activatedMs = Date.now() - tActivate
  appendSeamLog(dir, { planId, n: 1, sessionId: createdId, event: 'm0/activate', activatedMs })

  // Прикрепление к воркспейсу, зарегистрированному на cwd: без него сессия не видна
  // в группе воркспейса сайдбара (приём dsh-schedule, runtime.ts:482-490). Косметика.
  const tAttach = Date.now()
  let attachNote = 'реестр воркспейсов недоступен'
  try {
    const registry = ctx.get?.('workspaceRegistry')
    const workspace = typeof registry?.resolveByPath === 'function' ? await registry.resolveByPath(cwd) : undefined
    if (workspace != null) { await workspace.attachSession?.(createdId); attachNote = 'прикреплена' }
    else attachNote = `воркспейс не зарегистрирован на ${cwd}`
  } catch (error) { attachNote = `сбой прикрепления: ${String(error?.message ?? error)}` }
  const attachedMs = Date.now() - tAttach
  appendSeamLog(dir, { planId, n: 1, sessionId: createdId, event: 'm0/attach', attachedMs, note: attachNote })

  const t1 = Date.now()
  await ctx.sessionController.rename({ sessionId: createdId, title: '1/1 · M0 seam' })
  const renamedMs = Date.now() - t1
  appendSeamLog(dir, { planId, n: 1, sessionId: createdId, event: 'm0/rename', renamedMs, title: '1/1 · M0 seam' })

  const watch = watchSeamSession(ctx, createdId, dir, planId, 1)

  const t2 = Date.now()
  await ctx.sessionController.prompt({
    requestId: `stepflow-${planId}-1-${Date.now()}`,
    sessionId: createdId,
    mode: 'queue',
    content: [{ type: 'text', text: stepText }],
  }, neverAbortedSignal)
  const promptedMs = Date.now() - t2
  appendSeamLog(dir, { planId, n: 1, sessionId: createdId, event: 'm0/prompt', promptedMs })

  let timer
  const raced = await Promise.race([
    watch.outcome,
    new Promise((resolve) => { timer = setTimeout(() => resolve({ outcome: 'timeout', reasonText: `no turn/end within ${Math.round(timeoutMs / 1000)}s` }), timeoutMs) }),
  ]).finally(() => {
    clearTimeout(timer)
    watch.stop()
  })

  const totalMs = Date.now() - t0
  const lines = [
    `stepflow M0: сессия ${createdId}`,
    `пресет: ${created.agentPreset ?? presetId} · cwd: ${cwd}`,
    `create: ${createdMs} ms · activate: ${activatedMs} ms · attach: ${attachedMs} ms (${attachNote}) · rename: ${renamedMs} ms · prompt accepted: ${promptedMs} ms`,
    `turn/end: ${raced.reasonText}${raced.turn !== undefined ? ` (turn ${raced.turn})` : ''}`,
    `события шаговой сессии: ${watch.events.join(', ') || 'нет'}`,
    `итого: ${totalMs} ms · лог: ${join(dir, 'm0-log.jsonl')}`,
  ]
  const ok = raced.outcome === 'turn-end' && raced.reasonText.startsWith('completed')
  return { kind: ok ? 'success' : 'error', text: lines.join('\n') }
}

/**
 * Память «что человек говорил в этой сессии» для проверки доверия plan_declare (§6):
 * держим только хэши последних сообщений, с TTL; полные тексты не храним.
 */
function createHumanTextMemory(ttlMs = 15 * 60 * 1000, maxPerSession = 8) {
  const bySession = new Map()
  return {
    remember(sessionId, text) {
      if (typeof sessionId !== 'string' || sessionId === '' || typeof text !== 'string') return
      const entry = bySession.get(sessionId) ?? { hashes: [], at: 0 }
      entry.hashes.push(textSha(text))
      if (entry.hashes.length > maxPerSession) entry.hashes.splice(0, entry.hashes.length - maxPerSession)
      entry.at = Date.now()
      bySession.set(sessionId, entry)
    },
    hashes(sessionId) {
      const entry = bySession.get(sessionId)
      if (entry === undefined) return []
      if (Date.now() - entry.at > ttlMs) {
        bySession.delete(sessionId)
        return []
      }
      return entry.hashes
    },
    clear() {
      bySession.clear()
    },
  }
}

/** Форматирование ошибки плана в текст команды: код + что делать дальше. */
function planErrorText(error) {
  const code = error instanceof PlanError || typeof error?.code === 'string' ? String(error.code) : 'PLAN_ERROR'
  const message = String(error?.message ?? error)
  // PlanError носит код в тексте (`CODE: …`), чтобы модель видела его в message;
  // в тексте команды код должен стоять один раз.
  const detail = message.startsWith(`${code}:`) ? message.slice(code.length + 1).trim() : message
  return `${code}\n${detail}`
}

export function apply(ctx, rawConfig = {}) {
  const { config, warnings } = resolveConfig(rawConfig)
  for (const warning of warnings) console.warn(`stepflow: конфигурация: ${warning}`)

  const deps = makeDeps(ctx, config)
  const memory = createHumanTextMemory()
  const service = createPlanService({
    ctx,
    deps,
    getConfig: () => config,
    log: (level, text) => {
      // `console.warn` и `console.error` возвращают undefined: прежний приём
      // `console[…]?.(text) ?? console.log(text)` дописывал ту же строку вторично,
      // и каждая строка журнала плагина печаталась дважды (двойная «план … из
      // сообщения в сессии …» в выводе проверки собранного артефакта).
      const sink = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log
      sink.call(console, text)
    },
    rememberHumanText: (sessionId, text) => memory.remember(sessionId, text),
    recentHumanHashes: (sessionId) => memory.hashes(sessionId),
  })

  const cwdOf = (invocation) => ctx.workingDirectory.get(invocation.agent.session)

  // input — необязательная строка-подсказка: пустая строка отклоняется хостом,
  // поэтому для команд без аргументов поле не отправляем вовсе.
  const command = (definitionId, name, description, input, handler) => ctx.commands.register({
    definitionId: `@local/dsh-stepflow/${definitionId}`,
    name,
    description,
    ...(input ? { input } : {}),
    handler,
  })

  const disposers = []

  disposers.push(command('m0', 'stepflow-m0', 'Проверка швов M0: создаёт сессию шага (create+rename+prompt) и пишет её turn/end в .plan/m0-log.jsonl', { hint: '[текст для шаговой сессии]' },
    (invocation) => runSeamCheck(ctx, config, invocation)))

  disposers.push(command('plan', 'stepflow-plan', 'Объявить план из текста планировщика (строки «%%N Заголовок: тело», опционально `verify: команда`) и запустить конвейер', { hint: '[полный текст плана]' },
    (invocation) => {
      const workspace = cwdOf(invocation)
      const text = invocation.rawInput ?? ''
      memory.remember(invocation.agent.session.id, text)
      return service.declare({ workspace, text, plannerSessionId: invocation.agent.session.id, source: 'command:/stepflow-plan' })
        .then((result) => ({ kind: 'success', text: result.text }))
        .catch((error) => ({ kind: 'error', text: planErrorText(error) }))
    }))

  disposers.push(command('status', 'stepflow-status', 'Состояние плана: шаги, статусы, курсор, сводки и поломки', null,
    (invocation) => service.status({ workspace: cwdOf(invocation) })
      .then((result) => ({ kind: 'success', text: result.text }))
      .catch((error) => ({ kind: 'error', text: planErrorText(error) }))))

  disposers.push(command('stop', 'stepflow-stop', 'Остановить конвейер: план в paused, новые сессии не создаются', { hint: '[причина]' },
    (invocation) => service.stop({ workspace: cwdOf(invocation), reason: invocation.rawInput })
      .then((result) => ({ kind: 'success', text: result.text }))
      .catch((error) => ({ kind: 'error', text: planErrorText(error) }))))

  disposers.push(command('resume', 'stepflow-resume', 'Продолжить план с курса (снимает paused/awaiting_ack/blocked/aborted)', null,
    (invocation) => service.resume({ workspace: cwdOf(invocation) })
      .then((result) => ({ kind: 'success', text: result.text }))
      .catch((error) => ({ kind: 'error', text: planErrorText(error) }))))

  disposers.push(command('retry', 'stepflow-retry', 'Повторить шаг в чистой сессии stepflow-<planId>-<n>-r<k>', { hint: '<номер шага> [что исправлено]' },
    (invocation) => {
      const parts = (invocation.rawInput ?? '').trim().split(/\s+/)
      const n = Number.parseInt(parts[0] ?? '', 10)
      if (!Number.isFinite(n)) return Promise.resolve({ kind: 'error', text: 'нужен номер шага: /stepflow-retry 2' })
      const note = parts.slice(1).join(' ') || undefined
      return service.retry({ workspace: cwdOf(invocation), n, note })
        .then((result) => ({ kind: 'success', text: result.text }))
        .catch((error) => ({ kind: 'error', text: planErrorText(error) }))
    }))

  disposers.push(command('pool', 'stepflow-pool', 'Создать болванки сессий для пути sessionSource=pool', { hint: '<количество>' },
    (invocation) => {
      const size = Number.parseInt((invocation.rawInput ?? '').trim(), 10)
      if (!Number.isFinite(size)) return Promise.resolve({ kind: 'error', text: 'нужно число: /stepflow-pool 3' })
      return service.pool({ workspace: cwdOf(invocation), size })
        .then((result) => ({ kind: 'success', text: result.text }))
        .catch((error) => ({ kind: 'error', text: planErrorText(error) }))
    }))

  disposers.push(registerStepflowTools(ctx, service, deps, () => config))
  // Роут состояния для панели. `webServer` намеренно вне статического inject:
  // на хосте без веб-сервера (headless/TUI/desktop) этот fiber остаётся INACTIVE и
  // тело не исполняется - конвейер при этом активен, панель просто некуда вешать.
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => {
      const disposeRoute = registerStepflowRoute(webCtx, service)
      return () => disposeRoute()
    }, 'stepflow: маршрут /stepflow/state')
  })


  // Durable-события: прямое сообщение человека с маркерами = план (не поллинг).
  disposers.push(ctx.on('session/event', (session, event) => {
    try {
      service.onSessionEvent(session, event)
    } catch (error) {
      console.warn(`stepflow: разбор события не удался: ${String(error?.message ?? error)}`)
    }
  }))

  // M5: после рестарта хоста — реестр, снятие залипших статусов, продолжение с курса.
  // Откладываем: к моменту активации плагина сессии ещё не обязаны быть загружены.
  const resumeTimer = setTimeout(() => {
    pruneRegistry()
    service.resumeAfterRestart().then((resumed) => {
      if (resumed.length > 0) console.log(`stepflow: возобновлены после перезапуска планы: ${resumed.join(', ')}`)
    }).catch((error) => console.warn(`stepflow: возобновление не удалось: ${String(error?.message ?? error)}`))
  }, 2000)
  disposers.push(() => clearTimeout(resumeTimer))

  // Владелец регистраций — контекст плагина; очистка на выгрузку (practices.md, правило 2).
  ctx.effect(() => () => {
    for (const dispose of disposers.reverse()) {
      try {
        if (typeof dispose === 'function') dispose()
      } catch (error) {
        console.warn(`stepflow: очистка не удалась: ${String(error?.message ?? error)}`)
      }
    }
    for (const handle of [...activeListeners]) handle.stop()
    activeListeners.clear()
    memory.clear()
  }, 'stepflow: команды, инструменты, роут, слушатель, возобновление')
}
