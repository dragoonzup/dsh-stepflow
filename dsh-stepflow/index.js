/**
 * stepflow — host half (M0: проверка швов, дизайн §12 M0).
 *
 * M0 назначен снять риски §13.1–4 живым прогоном:
 *  - имеет ли плагин право вызывать ctx.sessionController.create (прецедент:
 *    dsh-schedule runtime.ts:471 делает ровно это в том же процессе);
 *  - поля SessionCreateRequest {cwd?, sessionId?, agentPreset?} → {sessionId};
 *  - полный список turn/end причин (dsh-session/src/types.ts:206-235);
 *  - окно create→rename и видимость сессии в сайдбаре.
 *
 * Команда /stepflow-m0 [текст]:
 *  1. create: сессия stepflow-<planId>-1 в рабочем каталоге текущей сессии,
 *     на пресете step-worker (объявлен в cordis.patch.yml этого бандла);
 *  2. rename: заголовок "1/1 · M0 seam" (окно видимости New Session → имя);
 *  3. prompt: queue-режим, текст шага (по умолчанию «ответь M0-OK»);
 *  4. подписка ctx.on('session/event') до терминального turn/end;
 *  5. все события шаговой сессии — в .plan/m0-log.jsonl рабочего каталога;
 *  6. итог (причина turn/end, длительности) возвращается прямо в ответ команды.
 *
 * Драйвер, парсер %%N, verify и гейт §8 — M1/M2. Здесь только швы.
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

export const name = 'stepflow'

// Опциональные сервисы в статическом inject: без них плагин остаётся
// неактивным (правило practices.md), а не падает при активации.
export const inject = ['sessionController', 'commands', 'workingDirectory']

const DEFAULT_PRESET = 'step-worker'
const DEFAULT_SEAM_TIMEOUT_S = 600
const DEFAULT_STEP_TEXT = 'Проверка швов M0. Ответь ровно одной строкой: M0-OK. Не вызывай инструменты и не меняй файлы.'

/** Активные слушатели шагов: снимать при выгрузке плагина (practices.md, правило 2). */
const activeListeners = new Set()

/** ISO-временная метка для JSONL. */
function stamp() {
  return new Date().toISOString()
}

/** Локальный план-идентификатор: дата + 4 hex, как в дизайн §5 (2026-11-30-a1b2). */
function newPlanId() {
  const now = new Date()
  const ymd = [
    String(now.getFullYear()),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'),
  ].join('-')
  const hex = Math.random().toString(16).slice(2, 6)
  return `${ymd}-${hex}`
}

/** Одна JSONL-запись в .plan/m0-log.jsonl; сбой записи не должен ронять конвейер. */
function appendSeamLog(dir, record) {
  try {
    mkdirSync(dir, { recursive: true })
    appendFileSync(join(dir, 'm0-log.jsonl'), `${JSON.stringify({ t: stamp(), ...record })}\n`, 'utf8')
  } catch (error) {
    console.warn(`stepflow: не удалось записать m0-лог: ${String(error)}`)
  }
}

/** Человекочитаемое описание причины turn/end (полный список — dsh-session types 206-235). */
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
 * Подписка на события одной шаговой сессии (durable-события, не поллинг).
 * @returns Promise с итогом { outcome, reasonText, events } и stop() для снятия.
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

/** Одна проверка швов. Ошибки RemoteError прокидываются в текст команды кодом. */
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

  // 1. create — сессия в рабочем каталоге планировщика, на пресете шаг-исполнителя.
  const created = await ctx.sessionController.create({
    sessionId,
    cwd,
    agentPreset: presetId,
  })
  const createdId = created.sessionId
  const createdMs = Date.now() - t0
  appendSeamLog(dir, { planId, n: 1, sessionId: createdId, event: 'm0/create', createdMs, agentPreset: created.agentPreset })

  // 2. rename — фиксируем окно create→rename (риск §13.4: сессия видима как New Session).
  const t1 = Date.now()
  await ctx.sessionController.rename({ sessionId: createdId, title: '1/1 · M0 seam' })
  const renamedMs = Date.now() - t1
  appendSeamLog(dir, { planId, n: 1, sessionId: createdId, event: 'm0/rename', renamedMs, title: '1/1 · M0 seam' })

  // 3. подписка ДО prompt: не пропустить быстрый turn/end.
  const watch = watchSeamSession(ctx, createdId, dir, planId, 1)

  // 4. prompt — принятие ≠ завершение; ждём durable turn/end.
  const t2 = Date.now()
  await ctx.sessionController.prompt({
    requestId: `stepflow-${planId}-1-${Date.now()}`,
    sessionId: createdId,
    mode: 'queue',
    content: [{ type: 'text', text: stepText }],
  })
  const promptedMs = Date.now() - t2
  appendSeamLog(dir, { planId, n: 1, sessionId: createdId, event: 'm0/prompt', promptedMs })

  // 5. ждём turn/end с таймаутом; на выходе — полный итог швов в текст команды.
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
    `create: ${createdMs} ms · rename: ${renamedMs} ms · prompt accepted: ${promptedMs} ms`,
    `turn/end: ${raced.reasonText}${raced.turn !== undefined ? ` (turn ${raced.turn})` : ''}`,
    `события шаговой сессии: ${watch.events.join(', ') || 'нет'}`,
    `итого: ${totalMs} ms · лог: ${join(dir, 'm0-log.jsonl')}`,
  ]
  const ok = raced.outcome === 'turn-end' && raced.reasonText.startsWith('completed')
  return { kind: ok ? 'success' : 'error', text: lines.join('\n') }
}

export function apply(ctx, config = {}) {
  const disposeCommand = ctx.commands.register({
    definitionId: '@local/dsh-stepflow/m0',
    name: 'stepflow-m0',
    description: 'M0 seam check: создаёт сессию шага (create+rename+prompt) и пишет её turn/end в .plan/m0-log.jsonl',
    input: { hint: '[текст для шаговой сессии]' },
    handler: (invocation) => runSeamCheck(ctx, config, invocation),
  })

  // Владелец регистраций — контекст плагина; очистка на выгрузку (practices.md, правило 2).
  ctx.effect(() => () => {
    disposeCommand()
    for (const handle of [...activeListeners]) handle.stop()
    activeListeners.clear()
  }, 'stepflow: m0 command & listeners')
}
