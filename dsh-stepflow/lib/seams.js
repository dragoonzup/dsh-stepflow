/**
 * Живые швы DSH для драйвера (дизайн §4, §16): реализация контракта `deps`,
 * который драйвер вызывает через инжектируемые зависимости. Официальные пакеты
 * в рантайме не импортируем — профиль-установка их третьему плагину не даёт
 * (тот же приём, что в dsh-github-connect); работает на Service-интерфейсах
 * `sessionController`, `workingDirectory`, `webServer` и durable-событии `session/event`.
 *
 * Контракт deps (его же проверяют тесты драйвера на фейках):
 *  ensureSession({sessionId,cwd,preset,title,planId,n,attempt}) → {sessionId}
 *  renameSession({sessionId,title})
 *  openWatch({sessionId,planId,n}) / closeWatch(sessionId)   — подписка ДО prompt
 *  promptSession({sessionId,text,requestId})
 *  waitForTurnEnd({sessionId,timeoutSeconds}) → {reason, error?, abortKind?, detail?}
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
      resolve({ exitCode: 127, output: `${output}\n${String(error?.message ?? error)}`, timedOut: false })
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      const exitCode = timedOut ? 124 : (code ?? (signal ? 128 : 0))
      resolve({ exitCode, output, timedOut })
    })
  })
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
      resolve({ exitCode: 127, output: `${output}\n${String(error?.message ?? error)}`, timedOut: false })
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      const exitCode = timedOut ? 124 : (code ?? (signal ? 128 : 0))
      resolve({ exitCode, output, timedOut })
    })
  })
}

function isAlreadyExists(error) {
  const text = `${error?.code ?? ''} ${error?.message ?? ''}`.toLowerCase()
  return /exist|already|дублик|существ/.test(text)
}

function reportPath(workspace, n) {
  return join(planDirOf(workspace), REPORT_DIR, `${NN(n)}.json`)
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
      // Путь пула (§3.1): берём незанятую болванку из state.pool.
      if (config.sessionSource === 'pool') {
        const pool = deps.poolOf?.(planId) ?? []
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
      const watcher = { events: [], turnEnd: null, resolvers: [], off: null, planId, n }
      watcher.off = ctx.on('session/event', (session, event) => {
        if (session?.id !== sessionId) return
        watcher.events.push(event?.type)
        deps.onStepEvent?.({ planId, n, sessionId, event })
        if (event?.type === 'turn/end') {
          const outcome = mapTurnEndReason(event.reason)
          watcher.turnEnd = outcome
          for (const resolve of watcher.resolvers.splice(0)) resolve(outcome)
        }
      })
      watchers.set(sessionId, watcher)
    },

    closeWatch(sessionId) {
      const watcher = watchers.get(sessionId)
      if (watcher === undefined) return
      try { watcher.off?.() } catch { /* уже снято */ }
      watchers.delete(sessionId)
    },

    async promptSession({ sessionId, text, requestId }) {
      const id = requestId ?? `stepflow-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      await ctx.sessionController.prompt({
        requestId: id,
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text }],
      })
      return { requestId: id }
    },

    async waitForTurnEnd({ sessionId, timeoutSeconds }) {
      const watcher = watchers.get(sessionId)
      if (watcher === undefined) return { reason: 'blocked', detail: 'шаг не наблюдались: подписка не открыта' }
      if (watcher.turnEnd !== null) {
        deps.closeWatch(sessionId)
        return watcher.turnEnd
      }
      const timeoutMs = Math.max(1, Math.trunc(timeoutSeconds ?? 600)) * 1000
      let timer
      const raced = await Promise.race([
        new Promise((resolve) => watcher.resolvers.push(resolve)),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve({ reason: 'blocked', detail: `turn/end не дождились за ${Math.round(timeoutMs / 1000)} с (шаг ${watcher.n})` }), timeoutMs)
        }),
      ]).finally(() => {
        clearTimeout(timer)
        deps.closeWatch(sessionId)
      })
      return raced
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
        })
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
