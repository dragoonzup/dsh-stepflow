/**
 * Сервис планов (`lib/plans.js`) на фейковых швах: объявление плана не должно
 * трогать файлы воркспейса, пока не пройдены все проверки. Порядок «архив →
 * проверка чистого дерева» рождал PLAN_DIRTY_TREE из собственной же грязи:
 * архив завершённого плана двигает `.plan/` в git, отказ не откатывает движение,
 * и каждое повторное объявление падало на том же камне.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createPlanService } from '../lib/plans.js'
import { buildInitialState, saveStateFile, writePlanFiles, loadState, registerPlan } from '../lib/state.js'

let counter = 0
function workspace() {
  counter += 1
  return mkdtempSync(join(tmpdir(), `stepflow-plans-${counter}-`))
}

/** Завершённый план: все шаги в терминальном статусе, stopReason пустой. */
function finishedPlan(root, planId) {
  const state = buildInitialState({
    planId,
    objective: 'завершённый план',
    steps: [{ n: 1, title: 'Старый шаг', body: 'старое тело', verify: null }],
    workspace: root,
    plannerSessionId: 'planner-old',
  })
  state.steps = state.steps.map((step) => ({ ...step, status: 'done' }))
  // CAS: запись проходит при disk.revision === state.revision - 1.
  state.revision = (loadState(root)?.revision ?? 0) + 1
  saveStateFile(root, state)
  writePlanFiles(state)
  return state
}

function openPlan(root, planId) {
  const state = buildInitialState({
    planId,
    objective: 'активный план',
    steps: [{ n: 1, title: 'Открытый шаг', body: 'тело', verify: null }],
    workspace: root,
    plannerSessionId: 'planner-old',
  })
  saveStateFile(root, state)
  writePlanFiles(state)
  return state
}

function makeService(root, { clean = true, commits = [] }) {
  return createPlanService({
    ctx: { workingDirectory: { get: () => root } },
    getConfig: () => ({}),
    log: () => {},
    rememberHumanText: () => {},
    recentHumanHashes: () => [],
    deps: {
      workspaceStatus: async () => ({ isRepo: true, clean, head: 'deadbee' }),
      commitStep: async (arg) => {
        commits.push(arg)
        return { sha: 'cafe123' }
      },
      // Драйвер на время тестов не запускается: declare с ack=true не стартует петлю.
      announceToPlanner: () => {},
    },
  })
}

const PLAN_TEXT = 'Новая цель.\n%%1 Новый шаг: тело нового шага'

test('PLAN_DIRTY_TREE: declare ничего не трогает до проверки дерева — повторный declare возможен', async () => {
  const root = workspace()
  const registry = join(root, 'plans.json')
  process.env.STEPFLOW_REGISTRY_FILE = registry
  try {
    finishedPlan(root, '2026-11-30-aaaa')
    const commits = []
    const service = makeService(root, { clean: false, commits })
    await assert.rejects(
      () => service.declare({ workspace: root, text: PLAN_TEXT, plannerSessionId: 'planner-new', ack: true }),
      (error) => error.code === 'PLAN_DIRTY_TREE',
    )
    assert.equal(loadState(root).planId, '2026-11-30-aaaa', 'состояние старого плана не тронуто')
    assert.equal(existsSync(join(root, '.plan', 'archive')), false, 'архив не создан: проверка дерева была до архива')
    assert.equal(commits.length, 0, 'git не вызывался до проверки')
  }
  finally {
    delete process.env.STEPFLOW_REGISTRY_FILE
    rmSync(root, { recursive: true, force: true })
  }
})

test('чистое дерево: завершённый план уезжает в архив, архив коммитится, новый план объявлен', async () => {
  const root = workspace()
  const registry = join(root, 'plans.json')
  process.env.STEPFLOW_REGISTRY_FILE = registry
  try {
    finishedPlan(root, '2026-11-30-aaaa')
    const commits = []
    const service = makeService(root, { clean: true, commits })
    const result = await service.declare({ workspace: root, text: PLAN_TEXT, plannerSessionId: 'planner-new', ack: true })
    assert.equal(result.started, false, 'ack ждёт подтверждения')
    const after = loadState(root)
    assert.notEqual(after.planId, '2026-11-30-aaaa', 'объявлен новый план')
    assert.equal(after.stopReason, 'awaiting_ack')
    assert.equal(after.steps.length, 1)
    assert.ok(existsSync(join(root, '.plan', 'archive', 'state-2026-11-30-aaaa.json')), 'state.json старого плана в архиве')
    assert.equal(commits.length, 1, 'архив закоммичен одним движком коммита шага')
    assert.match(commits[0].message, /archiv|архив.*2026-11-30-aaaa/i, 'коммит называет архивированный план')
    assert.match(result.text, /архив/, 'квитанция говорит про архив')
    assert.match(result.text, /подтверждения/, 'квитанция просит подтвердить')
  }
  finally {
    delete process.env.STEPFLOW_REGISTRY_FILE
    rmSync(root, { recursive: true, force: true })
  }
})

test('повторный архив того же плана не затирает первый архив', async () => {
  const root = workspace()
  const registry = join(root, 'plans.json')
  process.env.STEPFLOW_REGISTRY_FILE = registry
  try {
    finishedPlan(root, '2026-11-30-aaaa')
    const service = makeService(root, { clean: true, commits: [] })
    await service.declare({ workspace: root, text: PLAN_TEXT, plannerSessionId: 'planner-new', ack: true })
    // Тот же planId во второй раз: старый архив сохранён, новый получает суффикс.
    finishedPlan(root, '2026-11-30-aaaa')
    await service.declare({ workspace: root, text: '%%1 Ещё шаг: тело', plannerSessionId: 'planner-new', ack: true })
    assert.ok(existsSync(join(root, '.plan', 'archive', 'state-2026-11-30-aaaa.json')), 'первый архив цел')
    assert.ok(existsSync(join(root, '.plan', 'archive', 'state-2026-11-30-aaaa-2.json')), 'второй архив рядом')
  }
  finally {
    delete process.env.STEPFLOW_REGISTRY_FILE
    rmSync(root, { recursive: true, force: true })
  }
})

test('квитанция declare печатает предупреждения парсера текстом, а не [object Object]', async () => {
  const root = workspace()
  const registry = join(root, 'plans.json')
  process.env.STEPFLOW_REGISTRY_FILE = registry
  try {
    const service = makeService(root, { clean: true, commits: [] })
    const result = await service.declare({
      workspace: root,
      text: '%%1 Шаг без двоеточия, рядом %% без цифр',
      plannerSessionId: 'planner-new',
      ack: true,
    })
    assert.doesNotMatch(result.text, /\[object Object]/, 'объект предупреждения в квитанции не печатается')
    assert.match(result.text, /MARKER_WITHOUT_DIGITS/, 'код предупреждения виден планировщику')
    assert.equal(loadState(root).steps[0].title, null, 'шаг без двоеточия остаётся без заголовка (фолбэк в панели)')
  }
  finally {
    delete process.env.STEPFLOW_REGISTRY_FILE
    rmSync(root, { recursive: true, force: true })
  }
})

test('PLAN_ALREADY_ACTIVE: активный план не архивируется и остаётся нетронутым', async () => {
  const root = workspace()
  const registry = join(root, 'plans.json')
  process.env.STEPFLOW_REGISTRY_FILE = registry
  try {
    openPlan(root, '2026-11-30-bbbb')
    const service = makeService(root, { clean: true, commits: [] })
    await assert.rejects(
      () => service.declare({ workspace: root, text: PLAN_TEXT, plannerSessionId: 'planner-new', ack: true }),
      (error) => error.code === 'PLAN_ALREADY_ACTIVE',
    )
    assert.equal(loadState(root).planId, '2026-11-30-bbbb')
    assert.equal(loadState(root).steps[0].status, 'ready', 'открытый шаг не тронут')
    assert.equal(existsSync(join(root, '.plan', 'archive')), false)
  }
  finally {
    delete process.env.STEPFLOW_REGISTRY_FILE
    rmSync(root, { recursive: true, force: true })
  }
})

/** Сбрасывает микрозадачи: onSessionEvent вызывает declare без ожидания. */
async function flush(times = 12) {
  for (let i = 0; i < times; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

test('слушатель: шаг-сессия плана молчит, сессия человека с именем stepflow-* объявляет план', async () => {
  const root = workspace()
  const registry = join(root, 'plans.json')
  process.env.STEPFLOW_REGISTRY_FILE = registry
  try {
    const state = buildInitialState({
      planId: '2026-11-30-cccc',
      objective: 'первый план',
      steps: [{ n: 1, title: 'Шаг', body: 'тело', verify: null }],
      workspace: root,
      plannerSessionId: 'planner-old',
    })
    state.steps = state.steps.map((step) => ({ ...step, status: 'done', sessionId: 'stepflow-2026-11-30-cccc-1' }))
    saveStateFile(root, state)
    writePlanFiles(state)
    registerPlan({ planId: '2026-11-30-cccc', workspace: root, plannerSessionId: 'planner-old' })

    const service = createPlanService({
      ctx: { workingDirectory: { get: () => root } },
      getConfig: () => ({}),
      log: () => {},
      rememberHumanText: () => {},
      recentHumanHashes: () => [],
      deps: {
        workspaceStatus: async () => ({ isRepo: false, clean: true, head: null }),
        commitStep: async () => ({ sha: null, skipped: 'no repo' }),
        createSession: async () => { throw new Error('fake seams: сессия не создаётся') },
        announceToPlanner: () => {},
      },
    })
    const event = { type: 'user/message', content: '%%1 Новый шаг: тело', source: { kind: 'user' } }
    assert.ok(service.isDirectHumanMessage(event), 'событие — прямое человеческое сообщение')

    // Шаг-сессия этого плана: маркеры игнорируются молча, состояние не трогается.
    service.onSessionEvent({ id: 'stepflow-2026-11-30-cccc-1' }, event)
    await flush()
    assert.equal(loadState(root).planId, '2026-11-30-cccc', 'шаг-сессия плана план не объявляет')

    // Сессия человека, названная как шаговая (M0-шов, ставший чатом планировщика):
    // префикс `stepflow-` больше не глушит маркеры — план объявляется.
    service.onSessionEvent({ id: 'stepflow-2026-11-30-7fa9-1' }, event)
    await flush()
    const after = loadState(root)
    assert.notEqual(after.planId, '2026-11-30-cccc', 'сессия человека с именем stepflow-* объявляет план')
    assert.equal(after.plannerSessionId, 'stepflow-2026-11-30-7fa9-1')
    assert.ok(existsSync(join(root, '.plan', 'archive', 'state-2026-11-30-cccc.json')), 'завершённый план ушёл в архив')
  }
  finally {
    delete process.env.STEPFLOW_REGISTRY_FILE
    rmSync(root, { recursive: true, force: true })
  }
})

test('resumeAfterRestart: запись-«призрак» архивированного плана не возобновляет текущий план дважды', async () => {
  const root = workspace()
  process.env.STEPFLOW_REGISTRY_FILE = join(root, 'plans.json')
  try {
    const open = openPlan(root, '2026-12-02-ffff')
    registerPlan({ planId: open.planId, workspace: root, plannerSessionId: 'planner-new' })
    // Призрак завершённого плана: тот же воркспейс, planId в state.json отсутствует
    // (файл состояния переписан новым планом). На живом прогоне это стоило того, что
    // план всплывал в списке возобновлённых дважды, а залипшие статусы снимались повторно.
    registerPlan({ planId: '2026-11-30-aaaa', workspace: root, plannerSessionId: 'planner-old' })

    const announced = []
    const service = createPlanService({
      ctx: { workingDirectory: { get: () => root } },
      getConfig: () => ({}),
      log: () => {},
      rememberHumanText: () => {},
      recentHumanHashes: () => [],
      deps: {
        workspaceStatus: async () => ({ isRepo: false, clean: true, head: null }),
        commitStep: async () => ({ sha: null }),
        announceToPlanner: ({ text }) => { announced.push(text) },
        ensureSession: async () => { throw new Error('fake seams: DSH нет') },
      },
    })
    const resumed = await service.resumeAfterRestart()
    assert.deepEqual(resumed, [open.planId], 'planId в списке возобновлённых ровно один раз')
    assert.equal(announced.length, 1, 'анонс планировщику один раз, не за каждую запись реестра')
  }
  finally {
    await flush()
    delete process.env.STEPFLOW_REGISTRY_FILE
    rmSync(root, { recursive: true, force: true })
  }
})
