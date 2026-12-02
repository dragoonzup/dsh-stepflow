/**
 * Сервис планов (`lib/plans.js`) на фейковых швах: объявление плана не должно
 * трогать файлы воркспейса, пока не пройдены все проверки. Порядок «архив →
 * проверка чистого дерева» рождал PLAN_DIRTY_TREE из собственной же грязи:
 * архив завершённого плана двигает `.plan/` в git, отказ не откатывает движение,
 * и каждое повторное объявление падало на том же камне.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, rmSync, readFileSync } from 'node:fs'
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

/* ——— регрессии 02.12: продление активного плана, тексты ошибок парсера, молчание слушателя ——— */

function awaitingPlan(root, planId) {
  const state = buildInitialState({
    planId,
    objective: 'план в ожидании подтверждения',
    steps: [{ n: 1, title: 'Первый шаг', body: 'первое тело', verify: null }],
    workspace: root,
    plannerSessionId: 'planner-old',
  })
  state.stopReason = 'awaiting_ack'
  saveStateFile(root, state)
  writePlanFiles(state)
  return state
}

test('extend: %%N в чате дописывает шаги в активный план (регрессия: TypeError и молчание слушателя)', async () => {
  const root = workspace()
  const registry = join(root, 'plans.json')
  process.env.STEPFLOW_REGISTRY_FILE = registry
  try {
    awaitingPlan(root, '2026-11-30-bbbb')
    const service = makeService(root, { commits: [] })
    const result = await service.extend({ workspace: root, text: '%%2 Второй: тело второго, verify: -', plannerSessionId: 'planner-old' })
    const state = loadState(root)
    assert.deepEqual(state.steps.map((step) => step.n), [1, 2], 'шаг дописан')
    assert.equal(state.steps[1].status, 'planned', 'у дописанного шага есть статус (у extend-шага его не было)')
    assert.equal(state.steps[1].verify, null, 'verify: - прочитан как «приёмки нет»')
    assert.equal(result.started, false, 'под awaiting_ack петля не стартует — и рапорт этого не обещает')
    assert.match(result.text, /дописаны к плану/)
    assert.ok(existsSync(join(root, '.plan', 'tasks', '02.md')), 'задача 02.md записана')
    assert.ok(readFileSync(join(root, '.plan', 'ROADMAP.md'), 'utf8').includes('Второй'), 'ROADMAP обновлён')
  }
  finally {
    delete process.env.STEPFLOW_REGISTRY_FILE
    rmSync(root, { recursive: true, force: true })
  }
})

test('extend: пропуск номера — типизированная ошибка с причиной и свободным номером', async () => {
  const root = workspace()
  const registry = join(root, 'plans.json')
  process.env.STEPFLOW_REGISTRY_FILE = registry
  try {
    awaitingPlan(root, '2026-11-30-cccc')
    const service = makeService(root, { commits: [] })
    await assert.rejects(
      () => service.extend({ workspace: root, text: '%%5 Пятый: тело пятого', plannerSessionId: 'planner-old' }),
      (error) => {
        assert.equal(error.code, 'PLAN_MARKER_INVALID')
        assert.match(error.message, /следующий свободный/i)
        assert.ok(!error.message.includes('undefined'), 'в тексте нет «undefined»: ' + error.message)
        return true
      },
    )
    assert.equal(loadState(root).steps.length, 1, 'состояние не тронуто')
  }
  finally {
    delete process.env.STEPFLOW_REGISTRY_FILE
    rmSync(root, { recursive: true, force: true })
  }
})

test('declare: пропуск номера — планировщик видит причину, а не «разбор не удался»', async () => {
  const root = workspace()
  const registry = join(root, 'plans.json')
  process.env.STEPFLOW_REGISTRY_FILE = registry
  try {
    const service = makeService(root, { commits: [] })
    await assert.rejects(
      () => service.declare({ workspace: root, text: 'цель\n%%1 A: тело\n%%3 B: тело', plannerSessionId: 'planner-new', ack: true }),
      (error) => {
        assert.equal(error.code, 'PLAN_MARKER_INVALID')
        assert.match(error.message, /пропуск/)
        assert.match(error.message, /следующий свободный номер — 2\b/i)
        return true
      },
    )
  }
  finally {
    delete process.env.STEPFLOW_REGISTRY_FILE
    rmSync(root, { recursive: true, force: true })
  }
})

test('declare: предупреждение парсера в квитанции — текстом и без «undefined»', async () => {
  const root = workspace()
  const registry = join(root, 'plans.json')
  process.env.STEPFLOW_REGISTRY_FILE = registry
  try {
    const service = makeService(root, { commits: [] })
    const result = await service.declare({
      workspace: root,
      text: 'план %% без цифр\n%%1 A: тело, verify: -\n%%2 B: тело, verify: -',
      plannerSessionId: 'planner-new',
      ack: true,
    })
    assert.match(result.text, /MARKER_WITHOUT_DIGITS/)
    assert.ok(!result.text.includes('undefined'), 'в квитанции нет «номер undefined»: ' + result.text)
  }
  finally {
    delete process.env.STEPFLOW_REGISTRY_FILE
    rmSync(root, { recursive: true, force: true })
  }
})

test('слушатель: у новой сессии нет рабочего каталога — план не объявлен и причина видна в логе', async () => {
  const root = workspace()
  const registry = join(root, 'plans.json')
  process.env.STEPFLOW_REGISTRY_FILE = registry
  const logs = []
  try {
    const service = createPlanService({
      ctx: { workingDirectory: { get: () => undefined } },
      getConfig: () => ({}),
      log: (level, text) => logs.push(level + ': ' + text),
      rememberHumanText: () => {},
      recentHumanHashes: () => [],
      deps: {
        workspaceStatus: async () => ({ isRepo: false, clean: true, head: null }),
        commitStep: async () => ({ sha: null }),
        announceToPlanner: () => {},
      },
    })
    service.onSessionEvent({ id: 'session-new' }, { type: 'user/message', source: { kind: 'user' }, content: [{ type: 'text', text: PLAN_TEXT }] })
    await new Promise((resolve) => setImmediate(resolve))
    assert.ok(logs.some((line) => line.startsWith('warn:') && line.includes('рабочего каталога')), 'в логе есть причина пропуска: ' + JSON.stringify(logs))
    assert.equal(existsSync(join(root, '.plan', 'state.json')), false, 'план не объявлен')
  }
  finally {
    delete process.env.STEPFLOW_REGISTRY_FILE
    rmSync(root, { recursive: true, force: true })
  }
})


test('plan_stop: чужой planId — PLAN_NOT_FOUND, своего плана касание только по своему id', async () => {
  const root = workspace()
  const registry = join(root, 'plans.json')
  process.env.STEPFLOW_REGISTRY_FILE = registry
  try {
    openPlan(root, '2026-11-30-dddd')
    const service = makeService(root, { commits: [] })
    await assert.rejects(
      () => service.stop({ workspace: root, planId: '2026-11-30-zzzz' }),
      (error) => error.code === 'PLAN_NOT_FOUND',
    )
    assert.notEqual(loadState(root).stopReason, 'paused', 'чужим id план не останавливается')
    const result = await service.stop({ workspace: root, reason: 'проверка' })
    assert.match(result.text, /приостановлен/)
    assert.equal(loadState(root).stopReason, 'paused', 'свой id останавливает')
  }
  finally {
    delete process.env.STEPFLOW_REGISTRY_FILE
    rmSync(root, { recursive: true, force: true })
  }
})


test('declare: planSource и textSha пишутся по каналу объявления (инструмент — не чат)', async () => {
  const root = workspace()
  const registry = join(root, 'plans.json')
  process.env.STEPFLOW_REGISTRY_FILE = registry
  try {
    const service = makeService(root, { commits: [] })
    const viaTool = await service.declare({ workspace: root, text: 'цель\n%%1 A: тело, verify: -', plannerSessionId: 'planner-tool', ack: true, source: 'tool:plan_declare' })
    const toolState = loadState(root)
    assert.equal(toolState.planSource, 'tool:plan_declare', 'канал объявления виден в state.json')
    assert.match(String(toolState.textSha), /^[0-9a-f]{16}:\d+$/, 'хеш объявления записан, а не null')
    assert.equal(toolState.plannerSessionId, 'planner-tool')
    assert.match(viaTool.text, /цель «цель»/)

    rmSync(join(root, '.plan', 'state.json'), { force: true })
    const viaChat = await service.declare({ workspace: root, text: '%%1 B: тело, verify: -', plannerSessionId: 'planner-chat', ack: true })
    const chatState = loadState(root)
    assert.equal(chatState.planSource, 'listener', 'путь по умолчанию — слушатель чата')
    assert.match(String(chatState.textSha), /^[0-9a-f]{16}:\d+$/)
  }
  finally {
    delete process.env.STEPFLOW_REGISTRY_FILE
    rmSync(root, { recursive: true, force: true })
  }
})

test('declare: план без цели — квитанция говорит «цель не указана», а не пустые кавычки', async () => {
  const root = workspace()
  const registry = join(root, 'plans.json')
  process.env.STEPFLOW_REGISTRY_FILE = registry
  try {
    const service = makeService(root, { commits: [] })
    const result = await service.declare({
      workspace: root,
      text: '%%1 A: тело шага, verify: -\n%%2 B: тело шага, verify: -',
      plannerSessionId: 'planner-nogoal',
      ack: true,
    })
    assert.match(result.text, /цель не указана/, 'текст квитанции: ' + result.text)
    assert.ok(!result.text.includes('цель «»'), 'пустых кавычек в квитанции нет')
    assert.equal(loadState(root).objective, '', 'цель осталась пустой в состоянии — это нормальная форма плана с %%1 в первой строке')
  }
  finally {
    delete process.env.STEPFLOW_REGISTRY_FILE
    rmSync(root, { recursive: true, force: true })
  }
})


test('declare: пропуск номера — фраза про свободный номер звучит один раз, а не дважды', async () => {
  const root = workspace()
  const registry = join(root, 'plans.json')
  process.env.STEPFLOW_REGISTRY_FILE = registry
  try {
    const service = makeService(root, { commits: [] })
    await assert.rejects(
      () => service.declare({ workspace: root, text: 'цель\n%%1 A: тело\n%%3 B: тело', plannerSessionId: 'planner-dup', ack: true }),
      (error) => {
        const mentions = (String(error.message).match(/свободный номер/gi) ?? []).length
        assert.equal(mentions, 1, 'фраза «свободный номер» одна: ' + error.message)
        assert.equal((String(error.message).match(/PLAN_MARKER_INVALID/g) ?? []).length, 1, 'код в тексте один: ' + error.message)
        assert.match(error.message, /пропуск/)
        return true
      },
    )
  }
  finally {
    delete process.env.STEPFLOW_REGISTRY_FILE
    rmSync(root, { recursive: true, force: true })
  }
})

