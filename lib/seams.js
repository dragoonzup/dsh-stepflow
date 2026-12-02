/**
 * Живые швы DSH для драйвера (дизайн §4, §16): реализация контракта `deps`,
 * который драйвер вызывает через инжектируемые зависимости. Официальные пакеты
 * в рантайме не импортируем — профиль-установка их третьему плагину не даёт
 * (тот же приём, что в dsh-github-connect); работает на Service-интерфейсах
 * `sessionController`, `workingDirectory`, `webServer` и durable-событии `session/event`.
 *
 * Контракт deps (его же проверяют тесты драйвера на фейках):
 *  ensureSession({sessionId,cwd,preset,title,planId,n,attempt}) → {sessionId}
 *  activateSession({sessionId})          — резолв живого Agent'а (холодная сессия не принимает prompt)
 *  attachWorkspace({cwd,sessionId})      — прикрепление к воркспейсу (видимость в сайдбаре), косметика
 *  renameSession({sessionId,title})
 *  openWatch({sessionId,planId,n}) / closeWatch(sessionId)   — подписка ДО prompt
 *  promptSession({sessionId,text,requestId})
 *  waitForTurnEnd({sessionId,timeoutSeconds,maxTotalSeconds}) → {reason, error?, abortKind?, detail?}
 *      — ждёт `turn/end`; `timeoutSeconds` = окно ТИШИНЫ (продлевается событиями сессии),
 *        `maxTotalSeconds` = потолок на шаг; «шаг работает час» — не поломка.
 *  runVerify({command,cwd,timeoutSeconds}) → {exitCode,timedOut,output}
 *  commitStep({cwd,message}) / lastAcceptedCommit({cwd}) / workspaceStatus({cwd})
 *  announceToPlanner({workspace,text})
 *  readStepReport(workspace,n) / clearStepReport(workspace,n)
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { planDirOf, loadState, listPlans, appendStepLog } from './state.js'

const MAX_VERIFY_OUTPUT_CHARS = 200_000
const REPORT_DIR = 'reports'
/** Значения по умолчанию, если драйвер не передал свой конфиг: окно тишины 10 мин, потолок шага 2 ч. */
const SEAM_IDLE_FALLBACK_SECONDS = 600
const SEAM_CAP_FALLBACK_SECONDS = 7200

const NN = (n) => String(n).padStart(2, '0')

/** Полный список причин `turn/end` (dsh-session/src/types.ts:206-235) в плоскую форму. */
function mapTurnEndReason(reason) {
  const kind = reason?.kind ?? 'completed'
  const out = { reason: kind }
  if (kind === 'error') {
    out.error = { code: reason?.error?.code ?? 'UNKNOWN', message: reason?.error?.message ?? '' }
  }
  if (kind === 'aborted') {
    out.abortKind = reason?.reason?.kind ?? reason?.reason ?? 'user'
  }
  return out
}

function spawnCollect(command, args, cwd, timeoutMs) {
  return new Promise((resolve) => {
    let output = ''
    let timedOut = false
    let child
    try {
      child = spawn(command, args, { cwd, windowsHide: true })
    } catch (error) {
      resolve({ exitCode: 127, output: String(error?.message ?? error), timedOut: false })
      return
    }
    const timer = setTimeout(() => {
      timedOut = true
      try { child.kill('SIGKILL') } catch { /* уже мёртв */ }
    }, timeoutMs)
    const collect = (chunk) => {
      if (output.length < MAX_VERIFY_OUTPUT_CHARS) output += String(chunk)
    }
    child.stdout?.on('data', collect)
    child.stderr?.on('data', collect)
    child.on('error', (error) => {
      clearTimeout(timer)
      closeChildStreams(child)
      resolve({ exitCode: 127, output: `${output}\n${String(error?.message ?? error)}`, timedOut: false })
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      closeChildStreams(child)
      const exitCode = timedOut ? 124 : (code ?? (signal ? 128 : 0))
      resolve({ exitCode, output, timedOut })
    })
  })
}

/**
 * Закрыть stdio-трубы ребёнка. Смерти процесса мало: открытые read-концы, наследованные
 * грандчайдом, оставляют живые `PipeWrap`-ручки, и они держат event loop хоста — по две
 * трубы на каждый запуск `verify`/`git` (50-шаговый план = сотня ручек). Найдено
 * e2e-тестом конвейера: после прогона процесс Node не завершался с
 * `["PipeWrap","PipeWrap", …]`.
 */
function closeChildStreams(child) {
  for (const stream of [child?.stdin, child?.stdout, child?.stderr]) {
    try {
      stream?.destroy?.()
    } catch {
      /* уже закрыто */
    }
  }
}

/** Одинаковая проверка для `git` и `verify`: запуск в воркспейсе с таймаутом. */
function runShellLine(line, cwd, timeoutSeconds) {
  const timeoutMs = Math.max(1, Math.trunc(timeoutSeconds)) * 1000
  return new Promise((resolve) => {
    const shell = process.platform === 'win32'
      ? { command: process.env.ComSpec ?? 'cmd.exe', args: ['/d', '/s', '/c', line] }
      : { command: '/bin/sh', args: ['-c', line] }
    let output = ''
    let timedOut = false
    let child
    try {
      child = spawn(shell.command, shell.args, { cwd, env: process.env, windowsHide: true })
    } catch (error) {
      resolve({ exitCode: 127, output: String(error?.message ?? error), timedOut: false })
      return
    }
    const timer = setTimeout(() => {
      timedOut = true
      try { child.kill('SIGKILL') } catch { /* уже мёртв */ }
    }, timeoutMs)
    const collect = (chunk) => {
      if (output.length < MAX_VERIFY_OUTPUT_CHARS) output += String(chunk)
    }
    child.stdout?.on('data', collect)
    child.stderr?.on('data', collect)
    child.on('error', (error) => {
      clearTimeout(timer)
      closeChildStreams(child)
      resolve({ exitCode: 127, output: `${output}\n${String(error?.message ?? error)}`, timedOut: false })
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      closeChildStreams(child)
      const exitCode = timedOut ? 124 : (code ?? (signal ? 128 : 0))
      resolve({ exitCode, output, timedOut })
    })
  })
}

/**
 * AbortSignal для `prompt` обязателен: у `sessionController.prompt(request, signal)`
 * первым оператором идёт `signal.throwIfAborted()`
 * (dsh-api-session-controller/src/index.ts:467-469), и вызов без сигнала падает как
 * «Cannot read properties of undefined (reading 'throwIfAborted')» — это стоило нам
 * и `blocked`-шага конвейера, и красной карточки команды. Сигнал плагина не отменяем:
 * отмена шага — это остановка петли (plan_stop), а не обрыв записи в чат.
 */
export const neverAbortedSignal = new AbortController().signal

function isAlreadyExists(error) {
  const text = `${error?.code ?? ''} ${error?.message ?? ''}`.toLowerCase()
  return /exist|already|дублик|существ/.test(text)
}

function reportPath(workspace, n) {
  return join(planDirOf(workspace), REPORT_DIR, `${NN(n)}.json`)
}

/**
 * Гонка «`turn/end` против окна тишины». Окно — не стендовые часы шага, а молчание
 * сессии: каждое событие (`assistant/message`, `tool/call`, `step/start`…) двигает
 * `watcher.eventsSeen`, и окно перезаводится, пока шаг дышит. `turn/end` резолвит
 * исход; окно, истёкшее без нового события, резолвит `undefined` (сигнал «тишина»).
 *
 * Потолок `capMs` проверяется внутри окна: активный шаг упирается в него не позже
 * чем через окно тишины, а не ждёт, пока петля сама заметит. Резолвер снимаем
 * списком — на `turn/end` их забирает эмит, и `settle` обязана не оставить хвостов.
 */
function raceQuiet(watcher, idleMs, capMs) {
  return new Promise((resolve) => {
    let timer
    let seen = watcher.eventsSeen
    const entry = {}
    const settle = (value) => {
      clearTimeout(timer)
      const at = watcher.resolvers.indexOf(entry)
      if (at >= 0) watcher.resolvers.splice(at, 1)
      resolve(value)
    }
    entry.settle = settle
    watcher.resolvers.push(entry)
    const arm = () => {
      timer = setTimeout(() => {
        if (Date.now() - watcher.startedAt >= capMs) {
          settle(undefined)
          return
        }
        // Событие за окном = шаг дышит: окно перезаводим ОТ этой точки, снимая
        // новый снимок счётчика (иначе одно раннее событие продлевало бы окно вечно).
        if (watcher.eventsSeen > seen) {
          seen = watcher.eventsSeen
          arm()
          return
        }
        settle(undefined)
      }, idleMs)
    }
    arm()
  })
}

/**
 * Собирает `deps` для драйвера.
 * @param {object} ctx контекст плагина (sessionController, workingDirectory)
 * @param {object} config разрешенная конфигурация строки ряда
 */
export function makeDeps(ctx, config) {
  const watchers = new Map()
  const poolTaken = new Set()

  const deps = {
    async ensureSession({ sessionId, cwd, preset, title, planId, n, attempt }) {
      // Путь пула (§3.1): берём незанятую болванку из state.pool. Болванки лежат в
      // состоянии воркспейса, поэтому poolOf зовём по cwd (planId — только страховка).
      if (config.sessionSource === 'pool') {
        const pool = deps.poolOf?.(cwd) ?? deps.poolOf?.(planId) ?? []
        const free = pool.find((entry) => !poolTaken.has(entry.sessionId))
        if (free !== undefined) {
          poolTaken.add(free.sessionId)
          return { sessionId: free.sessionId, adopted: true }
        }
        const error = new Error(`pool_exhausted: свободных болванок нет, план ${planId} шаг ${n} не кем запустить`)
        error.code = 'pool_exhausted'
        throw error
      }
      try {
        const created = await ctx.sessionController.create({ sessionId, cwd, agentPreset: preset })
        return { sessionId: created?.sessionId ?? sessionId }
      } catch (error) {
        // Наличие сессии = успех adopt: тот же приём, что в dsh-schedule (runtime.ts:472).
        if (isAlreadyExists(error)) return { sessionId, adopted: true }
        throw error
      }
    },

    /**
     * Активация сессии: холодная сессия не принимает `prompt`, пока её Agent не
     * активирован — тот же приём, что в dsh-schedule (`runtime.ts:447-479`:
     * `create` → `activate`, где фолбэком waterfall выступает `sessionController.resolveAgent`).
     * `resolveAgent` — публичный метод сервиса: `index.ts:271-273` → `agent.ts:ApiSessionAgentResult`
     * = `{ agent }` | `{ error }`, поэтому проверку делаем на наличие `error`, а не на бросок.
     */
    async activateSession({ sessionId }) {
      const controller = ctx.sessionController
      if (typeof controller?.resolveAgent !== 'function') {
        const error = new Error('seam_unsupported: sessionController.resolveAgent недоступен в этой сборке DSH')
        error.code = 'seam_unsupported'
        throw error
      }
      const resolved = await controller.resolveAgent(sessionId)
      if (resolved && 'error' in resolved && resolved.error) {
        const detail = String(resolved.error?.code ?? resolved.error?.message ?? resolved.error)
        const error = new Error(`activate_failed: сессия ${sessionId} не активировалась: ${detail}`)
        error.code = 'activate_failed'
        throw error
      }
      return { activated: true, agentId: resolved?.agent?.id ?? null }
    },

    /**
     * Прикрепление сессии к воркспейсу, зарегистрированному на её пути: без этого
     * сессия не видна в группе воркспейса в сайдбаре (приём dsh-schedule, runtime.ts:482-490).
     * Косметика: сбой не роняет шаг.
     */
    async attachWorkspace({ cwd, sessionId }) {
      const registry = ctx.get?.('workspaceRegistry')
      if (registry === undefined || typeof registry.resolveByPath !== 'function') return { attached: false }
      try {
        const workspace = await registry.resolveByPath(cwd)
        if (workspace == null) return { attached: false, detail: `воркспейс не зарегистрирован на ${cwd}` }
        await workspace.attachSession?.(sessionId)
        return { attached: true }
      } catch (error) {
        console.warn(`stepflow: сессия ${sessionId} не прикрепилась к воркспейсу ${cwd}: ${String(error?.message ?? error)}`)
        return { attached: false, detail: String(error?.message ?? error) }
      }
    },

    async renameSession({ sessionId, title }) {
      try {
        await ctx.sessionController.rename({ sessionId, title })
      } catch (error) {
        // Переименование не должно ронять шаг: имя косметика, приёмка по verify.
        console.warn(`stepflow: rename не удался для ${sessionId}: ${String(error?.message ?? error)}`)
      }
    },

    /** Подписка ДО prompt: быстрый `turn/end` не должен быть пропущен. */
    openWatch({ sessionId, planId, n }) {
      deps.closeWatch(sessionId)
      // `startedAt`/`eventsSeen` — часы шага и счётчик «дышит ли сессия»: окно тишины
      // продлевается каждым событием, а не живёт по стендовым часам промпта.
      const watcher = { events: [], turnEnd: null, resolvers: [], off: null, planId, n, startedAt: Date.now(), lastEventAt: Date.now(), eventsSeen: 0 }
      watcher.off = ctx.on('session/event', (session, event) => {
        if (session?.id !== sessionId) return
        watcher.events.push(event?.type)
        watcher.eventsSeen += 1
        watcher.lastEventAt = Date.now()
        deps.onStepEvent?.({ planId, n, sessionId, event })
        if (event?.type === 'turn/end') {
          const outcome = mapTurnEndReason(event.reason)
          watcher.turnEnd = outcome
          // Резолвим через `settle`, а не через сырой `resolve` промиса: сырой резолв
          // не снимал взведённый таймер окна тишины, и на каждый завершённый шаг в
          // event loop хоста оставался живой таймер на всё окно (`seamTimeoutSeconds`,
          // по умолчанию 600 с). Инвариант «settle обязана не оставить хвостов» (§
          // этого файла) нарушался именно здесь — нашёл e2e-тест конвейера.
          for (const entry of watcher.resolvers.splice(0)) entry.settle(outcome)
        }
      })
      watchers.set(sessionId, watcher)
    },

    closeWatch(sessionId) {
      const watcher = watchers.get(sessionId)
      if (watcher === undefined) return
      try { watcher.off?.() } catch { /* уже снято */ }
      // Закрытый watcher не оставляет висящих резолверов: снимаем их как «тишину»,
      // иначе вызвавший ждёт промиса, а за ним живёт таймер окна.
      for (const entry of watcher.resolvers.splice(0)) entry.settle?.(undefined)
      watchers.delete(sessionId)
    },

    async promptSession({ sessionId, text, requestId }) {
      const id = requestId ?? `stepflow-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      await ctx.sessionController.prompt({
        requestId: id,
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text }],
      }, neverAbortedSignal)
      return { requestId: id }
    },

    /**
     * Ожидание `turn/end`. Раньше таймер считал стендовые часы промпта, и длинный
     * шаг (`node check.js` на целом воркспейсе, рефакторинг, долгая сборка) умирал
     * как `blocked` на ровно `seamTimeoutSeconds` — посреди живой работы: сессия
     * писала события, watcher их видел, петля этого не замечала. Теперь считаются
     * ТОЛЬКО часы тишины: пока сессия подаёт события, окно перезаводится; `blocked`
     * — за реальное молчание (`idleMs`) или за потолок шага (`capMs`).
     */
    async waitForTurnEnd({ sessionId, timeoutSeconds, maxTotalSeconds }) {
      const watcher = watchers.get(sessionId)
      if (watcher === undefined) return { reason: 'blocked', detail: 'шаг не наблюдался: подписка не открыта' }
      if (watcher.turnEnd !== null) {
        deps.closeWatch(sessionId)
        return watcher.turnEnd
      }
      const idleMs = Math.max(1, Math.trunc(timeoutSeconds ?? SEAM_IDLE_FALLBACK_SECONDS)) * 1000
      const capMs = Math.max(idleMs, Math.max(1, Math.trunc(maxTotalSeconds ?? SEAM_CAP_FALLBACK_SECONDS)) * 1000)
      try {
        for (;;) {
          const outcome = await raceQuiet(watcher, idleMs, capMs)
          if (outcome !== undefined) return outcome
          const silentMs = Date.now() - watcher.lastEventAt
          if (silentMs >= idleMs) {
            return {
              reason: 'blocked',
              detail: `шаг ${watcher.n}: сессия молчит ${Math.round(silentMs / 1000)} с без событий (turn/end не дождились за ${Math.round((Date.now() - watcher.startedAt) / 1000)} с ожидания)`,
            }
          }
          if (Date.now() - watcher.startedAt >= capMs) {
            return {
              reason: 'blocked',
              detail: `шаг ${watcher.n}: потолок ${Math.round(capMs / 1000)} с на шаг исчерпан, turn/end не дождились; сессия активна (последнее событие ${Math.round(silentMs / 1000)} с назад) — длинный шаг лечится \`seamMaxSeconds\`, это не остановка работы`,
            }
          }
        }
      } finally {
        deps.closeWatch(sessionId)
      }
    },

    async runVerify({ command, cwd, timeoutSeconds }) {
      const result = await runShellLine(command, cwd, timeoutSeconds)
      return { exitCode: result.exitCode, timedOut: result.timedOut, output: result.output }
    },

    async workspaceStatus({ cwd }) {
      const probe = await spawnCollect('git', ['rev-parse', '--is-inside-work-tree'], cwd, 15_000)
      if (probe.exitCode !== 0) return { isRepo: false, clean: true, head: null }
      const status = await spawnCollect('git', ['status', '--porcelain'], cwd, 30_000)
      const head = await spawnCollect('git', ['rev-parse', '--short', 'HEAD'], cwd, 15_000)
      return { isRepo: true, clean: status.output.trim() === '', head: head.output.trim() || null }
    },

    async commitStep({ cwd, message, touchedFiles }) {
      const status = await deps.workspaceStatus({ cwd })
      if (status.isRepo === false) return { sha: null, skipped: 'not-a-repo' }
      if (status.clean === true) return { sha: status.head, skipped: 'nothing-to-commit' }
      const add = await spawnCollect('git', ['add', '-A'], cwd, 60_000)
      if (add.exitCode !== 0) return { sha: null, skipped: `git add: ${add.output.trim().slice(0, 200)}` }
      const commit = await spawnCollect('git', ['commit', '-m', message], cwd, 60_000)
      if (commit.exitCode !== 0) return { sha: null, skipped: `git commit: ${commit.output.trim().slice(0, 200)}` }
      const head = await spawnCollect('git', ['rev-parse', '--short', 'HEAD'], cwd, 15_000)
      return { sha: head.output.trim() || null }
    },

    async lastAcceptedCommit({ cwd }) {
      const head = await spawnCollect('git', ['rev-parse', '--short', 'HEAD'], cwd, 15_000)
      return { sha: head.exitCode === 0 ? (head.output.trim() || null) : null }
    },

    async announceToPlanner({ workspace, text }) {
      if (config.publishLinks !== true) return { sent: false, skipped: 'publishLinks=false' }
      // Планировщик берём из реестра планов (state.plannerSessionId), в его чат.
      const plannerSessionId = deps.plannerOf?.(workspace)
      if (!plannerSessionId) return { sent: false, skipped: 'no planner session' }
      try {
        await ctx.sessionController.prompt({
          requestId: `stepflow-announce-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          sessionId: plannerSessionId,
          mode: 'queue',
          content: [{ type: 'text', text }],
        }, neverAbortedSignal)
        return { sent: true }
      } catch (error) {
        return { sent: false, skipped: String(error?.message ?? error) }
      }
    },

    readStepReport(workspace, n) {
      const file = reportPath(workspace, n)
      try {
        if (!existsSync(file)) return null
        const parsed = JSON.parse(readFileSync(file, 'utf8'))
        return parsed !== null && typeof parsed === 'object' ? parsed : null
      } catch {
        return null
      }
    },

    clearStepReport(workspace, n) {
      try {
        rmSync(reportPath(workspace, n), { force: true })
      } catch { /* не критично */ }
    },

    writeStepReport(workspace, n, report) {
      const file = reportPath(workspace, n)
      mkdirSync(join(planDirOf(workspace), REPORT_DIR), { recursive: true })
      writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
      return file
    },

    onStepEvent({ planId, n, sessionId, event }) {
      // Поток событий шаг-сессии → .plan/logs/NN.jsonl (§5 logs).
      try {
        const workspace = deps.workspaceOf?.(planId)
        if (typeof workspace !== 'string' || workspace === '') return
        appendStepLog(workspace, n, {
          t: new Date().toISOString(),
          event: event?.type,
          turn: event?.turn,
          reason: event?.reason?.kind,
          sessionId,
        })
      } catch { /* лог не должен влиять на шаг */ }
    },

    /** planId → воркспейс по реестру планов (§5). */
    workspaceOf(planId) {
      try {
        const entry = listPlans().find((plan) => plan.planId === planId)
        return entry?.workspace ?? null
      } catch {
        return null
      }
    },

    plannerOf(workspace) {
      try {
        return loadState(workspace)?.plannerSessionId ?? null
      } catch {
        return null
      }
    },

    /** Пул болванок плана: state.pool (§3.1); пустой список = путь create. */
    poolOf(planId) {
      try {
        const workspace = deps.workspaceOf?.(planId)
        if (typeof workspace !== 'string' || workspace === '') return []
        const pool = loadState(workspace)?.pool
        return Array.isArray(pool) ? pool : []
      } catch {
        return []
      }
    },

    /** Пул болванок: создаём size пустых сессий на пресете шага (§3.1). */
    async createPool({ workspace, size }) {
      const made = []
      for (let k = 0; k < size; k += 1) {
        const sessionId = `stepflow-pool-${Date.now().toString(36)}-${k}-${Math.random().toString(36).slice(2, 6)}`
        try {
          const created = await ctx.sessionController.create({ sessionId, cwd: workspace, agentPreset: config.stepPresetId })
          made.push({ sessionId: created?.sessionId ?? sessionId, adopted: false })
        } catch (error) {
          made.push({ sessionId, adopted: false, error: String(error?.message ?? error) })
        }
      }
      return made
    },
  }

  return deps
}
