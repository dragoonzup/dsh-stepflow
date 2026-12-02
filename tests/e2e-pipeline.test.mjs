/**
 * End-to-end конвейера на mock-Cordis: живое объявление плана из сообщения человека,
 * настоящая приёмка кодом возврата `verify`, настоящий git в воркспейсе.
 *
 * Это самый близкий к «живому прогону» тест, какой возможен без запущенного DSH:
 * поднимается целый плагин (`apply(ctx)`), в слушатель durable-событий приходит
 * сообщение человека с маркерами `%%N` — план строится на диске, шаг заводится
 * цепочкой швов `create → activate → attach → rename → prompt`, шаг-сессия
 * «заканчивает тур» эмитом `turn/end`, плагин сам запускает `verify` и решает
 * приёмку по коду возврата, пишет сводку-заготовку, коммитит `step 1: …` и
 * артефакты закрытия, двигает курсор. Проверяется и то, что видит панель:
 * ответ роута `GET /stepflow/state` по сессии планировщика.
 *
 * Живой прогон в GUI этот тест не заменяет — он закрывает «поставил и конвейер
 * крутится» машинно, без ожидания рестарта хоста.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { makeCtx, emit, waitFor, trackPendingTimers } from './helpers/mock-cordis.mjs'

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, windowsHide: true, encoding: 'utf8' })
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} → ${result.status}: ${String(result.stderr ?? result.stdout ?? '').trim()}`)
  }
  return String(result.stdout ?? '').trim()
}

const readState = (workspace) => {
  const file = join(workspace, '.plan', 'state.json')
  if (!existsSync(file)) return null
  return JSON.parse(readFileSync(file, 'utf8'))
}

test('конвейер от сообщения человека до закрытия плана: mock-Cordis + настоящий git', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stepflow-e2e-'))
  const workspace = join(dir, 'repo')
  mkdirSync(workspace, { recursive: true })
  process.env.STEPFLOW_REGISTRY_FILE = join(dir, 'plans.json')
  writeFileSync(process.env.STEPFLOW_REGISTRY_FILE, '[]', 'utf8')

  // Воркспейс — настоящий git-репозиторий: приёмка и коммиты идут по-настоящему.
  git(workspace, ['init', '-q', '-b', 'master'])
  git(workspace, ['config', 'user.name', 'stepflow-e2e'])
  git(workspace, ['config', 'user.email', 'stepflow-e2e@example.invalid'])
  git(workspace, ['config', 'commit.gpgsign', 'false'])
  writeFileSync(join(workspace, 'README.md'), '# e2e workspace\n', 'utf8')
  git(workspace, ['add', '-A'])
  git(workspace, ['commit', '-q', '-m', 'baseline'])
  const baselineCount = Number(git(workspace, ['rev-list', '--count', 'HEAD']))

  const { ctx, calls } = makeCtx(workspace)
  const timers = trackPendingTimers()
  timers.install()
  apply(ctx, {})

  // Журнал плагина печатается в захват, чтобы посчитать строки: приём
  // `console[...]?.(text) ?? console.log(text)` в index.js печатал КАЖДУЮ строку
  // дважды (`console.warn`/`console.error` возвращают undefined, и `??` досылал
  // строку в `console.log`). Считаем строки, потом проигрываем их в консоль.
  const logged = []
  const realConsole = { log: console.log, warn: console.warn, error: console.error }
  for (const level of ['log', 'warn', 'error']) {
    console[level] = (...args) => {
      logged.push(args.map((arg) => (typeof arg === 'string' ? arg : String(arg))).join(' '))
    }
  }

  const planText = [
    'Цель: один шаг, приёмка которого решается кодом возврата.',
    '',
    '%%1 Создать note.txt: Создай файл note.txt со строкой hello и больше ничего не меняй.',
    'verify: node -e "process.exit(0)"',
  ].join('\n')

  // Прямое сообщение человека с маркерами = план (durable-событие, не поллинг).
  emit(calls, { id: 'planner-1' }, { type: 'user/message', content: planText, source: { kind: 'user' } })

  const declared = await waitFor(() => readState(workspace), { timeoutMs: 10000, label: '.plan/state.json появился' })
  assert.match(declared.planId, /^\d{4}-\d{2}-\d{2}-[0-9a-f]{4}$/, 'planId формата дата+hex')
  assert.equal(declared.steps.length, 1)
  assert.equal(declared.steps[0].title, 'Создать note.txt')
  assert.equal(declared.steps[0].verify, 'node -e "process.exit(0)"')
  assert.equal(declared.cursor, 1, 'на старте курс на первом шаге')

  const stepSession = `stepflow-${declared.planId}-1`
  await waitFor(() => calls.created.some((spec) => spec.sessionId === stepSession), {
    timeoutMs: 10000,
    label: `шаговая сессия ${stepSession} создана`,
  })
  assert.equal(calls.created.length, 1, 'шаг заводится ровно одной сессией: двойного старта плана нет')
  await waitFor(
    () => calls.renamed.some((entry) => entry.sessionId === stepSession && entry.title.includes('1/1')),
    { timeoutMs: 10000, label: 'шаговая сессия переименована в «1/1 · …»' },
  )
  await waitFor(() => calls.prompted.some((req) => req.sessionId === stepSession), {
    timeoutMs: 10000,
    label: 'промпт шага отправлен',
  })

  // Шаг-сессия закончила тур: плагин сам запускает verify и решает приёмку по коду.
  emit(calls, { id: stepSession }, { type: 'turn/end' })

  const final = await waitFor(
    () => {
      const state = readState(workspace)
      if (state === null) return null
      const step = state.steps[0]
      return state.cursor > state.steps.length && step.status === 'done' ? state : null
    },
    { timeoutMs: 30000, label: 'шаг принят по коду возврата, курсор ушёл за конец' },
  )

  const step = final.steps[0]
  assert.equal(step.status, 'done', 'шаг принят')
  assert.equal(step.sessionId, stepSession, 'шаг привязан к созданной сессии')
  assert.ok(step.summary, 'у шага есть сводка (заготовка, если шаг её не писал)')
  assert.ok(step.commitSha, 'коммит шага записан')
  assert.match(step.summary, /^\.plan\/summaries\/01\.md$/, 'сводка лежит в .plan/summaries/01.md')
  const summaryFile = join(workspace, step.summary)
  assert.ok(existsSync(summaryFile), 'файл сводки существует на диске')
  // Приёмка решена кодом возврата: запись `verify` в jsonl-логе шага (то, что пишет
  // драйвер, а не догадка о форме состояния).
  const stepLog = join(workspace, '.plan', 'logs', '01.jsonl')
  assert.ok(existsSync(stepLog), 'jsonl-лог шага существует')
  const stepEvents = readFileSync(stepLog, 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line))
  const verifyRecord = stepEvents.find((record) => record.event === 'verify')
  assert.ok(verifyRecord, 'в логе шага есть запись события verify')
  assert.equal(verifyRecord.exitCode, 0, 'приёмка решена кодом возврата verify = 0')
  assert.equal(verifyRecord.command, 'node -e "process.exit(0)"')
  assert.equal(final.stopReason ?? null, null, 'остановки не было')

  // Git: коммит шага «step 1: …» и коммит артефактов закрытия поверх baseline.
  const log = git(workspace, ['log', '--pretty=%s'])
  const messages = log.split(/\r?\n/)
  assert.ok(messages.some((line) => line.startsWith('step 1:')), `коммит шага в истории: ${messages[0]}`)
  // Коммит закрытия.plan-артефактов живёт только когда после коммита шага осталось что
  // коммитить (git add -A). В этом воркспейсе шаг коммитит и .plan, и свой файл —
  // закрытие честно рапортует «нечего коммитить». Требуем как минимум коммит шага.
  assert.ok(messages.length >= baselineCount + 1, 'коммит шага поверх baseline')

  // Данные панели: тот же план читается по сессии планировщика через роут.
  const routePayload = async () => {
    const response = await calls.routes[0].resource(new Request('http://x/stepflow/state?session=planner-1'))
    return response.json()
  }
  const payload = await routePayload()
  assert.equal(payload.ok, true)
  assert.ok(payload.plan, 'план отдаётся по сессии планировщика')
  assert.equal(payload.plan.kind, 'planner')
  assert.equal(payload.plan.planId, declared.planId)
  assert.deepEqual(payload.plan.steps.map((entry) => entry.status), ['done'])
  // Петля шага снимается по завершении (счётчик активных петель убивается в finally
  // цикла) — панель не должна показывать «работает» у завершённого плана.
  await waitFor(async () => (await routePayload()).plan.running === false, {
    timeoutMs: 5000,
    label: 'петля плана помечена неактивной после завершения',
  })

  // Реестр планов: план привязан к воркспейсу.
  const registry = JSON.parse(readFileSync(process.env.STEPFLOW_REGISTRY_FILE, 'utf8'))
  const entries = Array.isArray(registry) ? registry : Object.values(registry ?? {})
  assert.ok(JSON.stringify(entries).includes(declared.planId), 'реестр содержит planId')

  // Каждую строку журнал печатает ровно один раз.
  for (const level of ['log', 'warn', 'error']) console[level] = realConsole[level]
  const announce = logged.filter((line) => /из сообщения в сессии/.test(line))
  assert.equal(announce.length, 1, `строка объявления плана напечатана ${announce.length} раз, ожидался 1: ${JSON.stringify(logged)}`)
  for (const line of logged) console.log(line)

  calls.effects.find((entry) => !entry.fromInject).dispose()
  for (const entry of calls.effects.filter((item) => item.fromInject)) entry.dispose?.()
  // Плагин не оставляет взведённых таймеров в event loop хоста: резолверы окна
  // тишины дёргают `settle` (снимает таймер), трубы детей закрываются на close,
  // возобновляющий таймер снимает дизпозер effect.
  timers.uninstall()
  await new Promise((resolve) => setTimeout(resolve, 50))
  const left = timers.list().map((entry) => entry.ms)
  assert.deepEqual(left, [], `после выгрузки плагина не осталось взведённых таймеров: ${JSON.stringify(left)}`)
  delete process.env.STEPFLOW_REGISTRY_FILE
  rmSync(dir, { recursive: true, force: true })
})
