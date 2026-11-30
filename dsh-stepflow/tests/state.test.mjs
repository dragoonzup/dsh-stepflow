/**
 * Тесты состояния: CAS-ревизия, файлы `.plan/`, курсор возобновления, заголовки,
 * упоминания `dsh-session:`, хеш объявления и реестр планов (M1/M5).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, existsSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  STATE_SCHEMA,
  buildInitialState,
  writePlanFiles,
  loadState,
  saveStateFile,
  mutateState,
  RevisionConflict,
  findCursor,
  staleRunningStatuses,
  formatTitle,
  renderStateSummary,
  sessionMention,
  textSha,
  stepSessionId,
  newPlanId,
  writeSummary,
  writeFailure,
  appendStepLog,
  registerPlan,
  listPlans,
  findPlanBySession,
  pruneRegistry,
  statePathOf,
} from '../lib/state.js'

function workspace() {
  return mkdtempSync(join(tmpdir(), 'stepflow-state-'))
}

function stepsFixture() {
  return [
    { n: 1, title: 'Разведка', body: 'список вызовов', verify: null },
    { n: 2, title: 'Миграция', body: 'перенести вызовы', verify: 'npm test' },
    { n: 3, title: null, body: 'удалить v1', verify: 'npm test' },
  ]
}

function freshState(root) {
  return buildInitialState({
    planId: '2026-11-30-a1b2',
    objective: 'перевести сервис на API v2',
    steps: stepsFixture(),
    workspace: root,
    plannerSessionId: 'planner-1',
    planSource: 'listener',
    textSha: textSha('цель. %%1 …'),
  })
}

test('состояние стартует с ready у первого шага и planned у остальных', () => {
  const state = freshState(workspace())
  assert.equal(state.schema, STATE_SCHEMA)
  assert.equal(state.revision, 1)
  assert.equal(state.cursor, 1)
  assert.equal(state.steps[0].status, 'ready')
  assert.equal(state.steps[1].status, 'planned')
  assert.equal(state.steps[2].title, null)
})

test('newPlanId: дата + 4 hex', () => {
  const id = newPlanId(new Date('2026-11-30T12:00:00+03:00'))
  assert.match(id, /^2026-11-30-[0-9a-f]{4}$/)
})

test('stepSessionId: шаг и починка (-r<k>)', () => {
  assert.equal(stepSessionId('2026-11-30-a1b2', 2), 'stepflow-2026-11-30-a1b2-2')
  assert.equal(stepSessionId('2026-11-30-a1b2', 2, 1), 'stepflow-2026-11-30-a1b2-2-r1')
})

test('.plan/ создаётся: ROADMAP, задачи, каталоги summaries/failures/logs', () => {
  const root = workspace()
  const state = freshState(root)
  writePlanFiles(state)
  assert.ok(existsSync(join(root, '.plan', 'ROADMAP.md')))
  assert.ok(existsSync(join(root, '.plan', 'tasks', '01.md')))
  assert.ok(existsSync(join(root, '.plan', 'tasks', '03.md')))
  assert.ok(existsSync(join(root, '.plan', 'summaries')))
  assert.ok(existsSync(join(root, '.plan', 'failures')))
  const task = readFileSync(join(root, '.plan', 'tasks', '02.md'), 'utf8')
  assert.ok(task.includes('перенести вызовы'), 'тело шага записано дословно')
  assert.ok(task.includes('verify: npm test'))
  const roadmap = readFileSync(join(root, '.plan', 'ROADMAP.md'), 'utf8')
  assert.ok(roadmap.includes('перевести сервис на API v2'))
})

test('saveStateFile/loadState: файл лежит в .plan/state.json и читается обратно', () => {
  const root = workspace()
  const state = freshState(root)
  const file = saveStateFile(root, state)
  assert.equal(file, statePathOf(root))
  const loaded = loadState(root)
  assert.deepEqual(loaded.steps.map((s) => s.n), [1, 2, 3])
  assert.equal(loaded.objective, 'перевести сервис на API v2')
})

test('CAS: запись с устаревшей ревизией даёт RevisionConflict, параллельные мутации не затирают друг друга', () => {
  const root = workspace()
  const state = freshState(root)
  saveStateFile(root, state)
  const a = mutateState(root, (s) => ({ ...s, steps: s.steps.map((st) => (st.n === 1 ? { ...st, status: 'running' } : st)) }))
  assert.equal(a.revision, 2)
  assert.throws(() => saveStateFile(root, { ...a, revision: 2 }), RevisionConflict)
  const b = mutateState(root, (s) => ({ ...s, knownFailures: ['.plan/failures/02.md'] }))
  assert.equal(b.revision, 3)
  assert.equal(b.steps[0].status, 'running', 'мутация a сохранена')
  assert.deepEqual(b.knownFailures, ['.plan/failures/02.md'], 'мутация b применена')
  assert.throws(() => mutateState(root, (s) => s, { expectedRevision: 1 }), RevisionConflict)
})

test('mutateState: plan отсутствует → явная ошибка, а не молчание', () => {
  assert.throws(() => mutateState(join(tmpdir(), 'stepflow-нет-такого-плана'), (s) => s), /не найден/)
})

test('findCursor: пропускает закрытые (done/unverified/failed/skipped), встаёт на первый незакрытый', () => {
  const steps = [
    { n: 1, status: 'done' },
    { n: 2, status: 'failed' },
    { n: 3, status: 'planned' },
  ]
  assert.equal(findCursor(steps), 3, 'failed закрыт: конвейер уже пошёл дальше (v1.1)')
  assert.equal(findCursor([{ n: 1, status: 'done' }, { n: 2, status: 'unverified' }]), 3, 'unverified — шаг закрыт без приёмки, курсор дальше')
  assert.equal(findCursor([{ n: 1, status: 'done' }]), 2)
  assert.equal(findCursor([{ n: 1, status: 'running' }]), 1)
})

test('staleRunningStatuses находит зависшие после рестарта шаги (M5)', () => {
  const steps = [{ n: 1, status: 'running' }, { n: 2, status: 'verifying' }, { n: 3, status: 'done' }]
  assert.deepEqual(staleRunningStatuses(steps).map((s) => s.n), [1, 2])
})

test('formatTitle: формат по умолчанию и пользовательский', () => {
  const root = workspace()
  const state = freshState(root)
  assert.equal(formatTitle(state, state.steps[0]), '1/3 · Разведка')
  assert.equal(formatTitle(state, state.steps[2]), '3/3 · Шаг 3')
  const custom = { ...state, titleFormat: 'шаг {n}: {title}' }
  assert.equal(formatTitle(custom, state.steps[1]), 'шаг 2: Миграция')
})

test('renderStateSummary — ограниченный вывод: статусы, verify, пути артефактов', () => {
  const state = freshState(workspace())
  const text = renderStateSummary(state)
  assert.ok(text.includes('1/3 Разведка [ready]'))
  assert.ok(text.includes('verify: npm test'))
  assert.ok(text.includes('2026-11-30-a1b2'))
})

test('sessionMention: base64url id и чистая метка', () => {
  const mention = sessionMention('Шаг 2', 'stepflow-2026-11-30-a1b2-2')
  const encoded = Buffer.from('stepflow-2026-11-30-a1b2-2', 'utf8').toString('base64url')
  assert.equal(mention, `@[Шаг 2](dsh-session:${encoded})`)
  assert.ok(!/[[\]]/.test(mention.slice(2, mention.indexOf(']')).replace('Шаг 2', '')))
})

test('textSha: нормализация CRLF, стабильность, различие содержимого', () => {
  const a = textSha('строка одна\r\nстрока две')
  const b = textSha('строка одна\nстрока две')
  assert.equal(a, b)
  assert.notEqual(a, textSha('строка одна\nстрока ТРИ'))
  assert.match(a, /^[0-9a-f]{16}:\d+$/)
})

test('сводки и поломки пишутся в .plan и возвращают относительные пути', () => {
  const root = workspace()
  const state = freshState(root)
  writePlanFiles(state)
  const summaryPath = writeSummary(root, 2, '# Сводка шага 2\nготово')
  const failurePath = writeFailure(root, 2, 'поломка')
  assert.equal(summaryPath, '.plan/summaries/02.md')
  assert.equal(failurePath, '.plan/failures/02.md')
  assert.ok(existsSync(join(root, summaryPath)))
  assert.ok(existsSync(join(root, failurePath)))
  appendStepLog(root, 2, { t: 'x', event: 'turn/end' })
  const log = readFileSync(join(root, '.plan', 'logs', '02.jsonl'), 'utf8')
  assert.ok(log.includes('"turn/end"'))
})

test('реестр планов: идемпотентная регистрация, поиск по сессии планировщика и по шаг-сессии, prune', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stepflow-registry-'))
  const registryFile = join(dir, 'plans.json')
  process.env.STEPFLOW_REGISTRY_FILE = registryFile
  try {
    const root = workspace()
    const state = freshState(root)
    saveStateFile(root, state)
    writePlanFiles(state)
    mutateState(root, (s) => ({ ...s, steps: s.steps.map((st) => (st.n === 2 ? { ...st, sessionId: 'stepflow-2026-11-30-a1b2-2' } : st)) }))
    registerPlan({ planId: state.planId, workspace: root, plannerSessionId: 'planner-1' })
    registerPlan({ planId: state.planId, workspace: root, plannerSessionId: 'planner-1' })
    const plans = listPlans()
    assert.equal(plans.length, 1, 'повторная регистрация не дублирует запись')
    assert.equal(findPlanBySession('planner-1').planId, state.planId)
    assert.equal(findPlanBySession('stepflow-2026-11-30-a1b2-2').planId, state.planId)
    assert.equal(findPlanBySession('чужая-сессия'), null)
    pruneRegistry()
    assert.equal(listPlans().length, 1)
    rmSync(root, { recursive: true, force: true })
    pruneRegistry()
    assert.equal(listPlans().length, 0, 'план без state.json выпадает из реестра')
  } finally {
    delete process.env.STEPFLOW_REGISTRY_FILE
    rmSync(dir, { recursive: true, force: true })
  }
})
