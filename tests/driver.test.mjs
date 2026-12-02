/**
 * Тесты драйвера на фейковых швах (дизайн §12 M2): три шага по очереди; красный
 * verify = один ремонтный тур, затем `.plan/failures/NN.md`, статус `failed` и
 * продолжение; три `failed` подря́д ⇒ остановка с stopReason; поломка попадает
 * в пролог следующего шага; ссылки публикуются; `blocked` и недоступная сессия
 * останавливают конвейер; возобновление после рестарта продолжает с курса.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Реестр планов в тестах не трогаем настоящий ($DSH_HOME): уводим в временный файл.
const REGISTRY_SANDBOX = mkdtempSync(join(tmpdir(), 'stepflow-registry-test-'))
process.env.STEPFLOW_REGISTRY_FILE = join(REGISTRY_SANDBOX, 'plans.json')
process.on('exit', () => {
  delete process.env.STEPFLOW_REGISTRY_FILE
  rmSync(REGISTRY_SANDBOX, { recursive: true, force: true })
})

import { runPipeline, retryStep, resumePlan, stopPlan, markStaleForResume } from '../lib/driver.js'
import { buildInitialState, saveStateFile, writePlanFiles, loadState, mutateState, planDirOf, registerPlan } from '../lib/state.js'
import { resolveConfig } from '../lib/config.js'

function root() {
  return mkdtempSync(join(tmpdir(), 'stepflow-driver-'))
}

function planFixture(workspace, steps) {
  const state = buildInitialState({
    planId: '2026-11-30-drv1',
    objective: 'перевести сервис на v2',
    steps,
    workspace,
    plannerSessionId: 'planner-1',
  })
  saveStateFile(workspace, state)
  writePlanFiles(state)
  registerPlan({ planId: state.planId, workspace, plannerSessionId: 'planner-1' })
  return state
}

const THREE = [
  { n: 1, title: 'Разведка', body: 'список вызовов', verify: 'node check.js 1' },
  { n: 2, title: 'Миграция', body: 'перенести вызовы', verify: 'node check.js 2' },
  { n: 3, title: 'Зачистка', body: 'удалить v1', verify: 'node check.js 3' },
]

const goodReport = (n) => ({
  status: 'done',
  summary: `сводка шага ${n}`,
  evidence: ['evidence'],
  verifyOutput: '',
  touchedFiles: [`src/step${n}.js`],
})

/**
 * Фейковый хост: сессии, turn/end, verify, git, анонсы — всё записывается в журнал.
 * @param {object} options { verify: (n, attempt)=>{exitCode,output}, end: (n,attempt)=>{reason}, failCreate:Set }
 */
function fakeDeps(options = {}) {
  const log = {
    created: [], activated: [], attached: [], watched: [], renamed: [], prompts: [],
    announces: [], commits: [], verifies: [], seq: [],
  }
  const reports = new Map()
  const verify = options.verify ?? (async () => ({ exitCode: 0, output: 'ok' }))
  const end = options.end ?? (async () => ({ reason: 'completed' }))
  const stepOfSession = (sessionId) => {
    const match = /-(\d+)(-r\d+)?$/.exec(String(sessionId))
    return match === null ? 0 : Number.parseInt(match[1], 10)
  }
  const promptIndex = (n) => log.prompts.filter((p) => stepOfSession(p.sessionId) === n).length
  return {
    log,
    reports,
    setReport(n, report) { reports.set(n, report) },
    async ensureSession({ sessionId, cwd, preset }) {
      if (options.failCreate?.has(sessionId)) throw new Error('session archived')
      log.created.push({ sessionId, cwd, preset })
      log.seq.push('create')
      // `create` вправе вернуть другой id (занятая болванка) — драйвер обязан вести шаг по нему.
      return { sessionId: options.createdId === undefined ? sessionId : options.createdId(sessionId) }
    },
    async activateSession({ sessionId }) {
      if (typeof options.activateFail === 'function') throw options.activateFail(sessionId)
      log.activated.push({ sessionId })
      log.seq.push('activate')
      return { activated: true }
    },
    async attachWorkspace({ cwd, sessionId }) {
      log.attached.push({ cwd, sessionId })
      log.seq.push('attach')
      return { attached: true }
    },
    openWatch({ sessionId, n }) {
      log.watched.push({ sessionId, n })
      log.seq.push('watch')
    },
    closeWatch(sessionId) {
      log.seq.push('close')
    },
    async renameSession({ sessionId, title }) {
      log.renamed.push({ sessionId, title })
      log.seq.push('rename')
    },
    async promptSession({ sessionId, text, requestId }) {
      log.prompts.push({ sessionId, text, requestId, n: stepOfSession(sessionId), index: promptIndex(stepOfSession(sessionId)) })
      log.seq.push('prompt')
      return { requestId }
    },
    async waitForTurnEnd({ sessionId }) {
      const n = stepOfSession(sessionId)
      const attempt = promptIndex(n)
      // Контракт шва: резолвится сам исход `turn/end` ({reason, error?, abortKind?}).
      return await end(n, attempt, sessionId)
    },
    async runVerify({ command, cwd, n }) {
      log.verifies.push({ command, cwd, n })
      const attempt = log.verifies.filter((v) => v.n === n).length
      const result = await verify(n, attempt)
      return { exitCode: result.exitCode, timedOut: result.timedOut === true, output: result.output ?? '' }
    },
    async commitStep({ cwd, message }) {
      log.commits.push({ cwd, message })
      return { sha: `c${log.commits.length}` }
    },
    async workspaceStatus() {
      // Коммит завершения плана (§13.10) смотрит на дерево: по умолчанию репозиторий есть
      // и он грязный — артефакты закрытия шага в нём лежат.
      return options.vcs ?? { isRepo: true, clean: false }
    },
    async lastAcceptedCommit() { return { sha: 'base123' } },
    async announceToPlanner({ workspace, text }) { log.announces.push({ workspace, text }) },
    readStepReport(_workspace, n) {
      const report = reports.get(n)
      return report === undefined ? goodReport(n) : report
    },
    clearStepReport() { /* noop */ },
  }
}

const configOf = (overrides = {}) => resolveConfig(overrides).config

test('три шага идут по очереди, каждый в своей сессии, с именами n/N и анонсом-ссылкой', async () => {
  const workspace = root()
  try {
    planFixture(workspace, THREE)
    const deps = fakeDeps()
    const result = await runPipeline({ planId: '2026-11-30-drv1', workspace, config: configOf(), deps })
    assert.equal(result.stopReason, null)
    assert.deepEqual(deps.log.created.map((c) => c.sessionId), [
      'stepflow-2026-11-30-drv1-1',
      'stepflow-2026-11-30-drv1-2',
      'stepflow-2026-11-30-drv1-3',
    ])
    // Строгая последовательность: сессия n+1 создаётся после закрытия шага n.
    assert.equal(deps.log.renamed[1].sessionId, 'stepflow-2026-11-30-drv1-2')
    assert.deepEqual(deps.log.renamed.map((r) => r.title), ['1/3 · Разведка', '2/3 · Миграция', '3/3 · Зачистка'])
    const state = loadState(workspace)
    assert.deepEqual(state.steps.map((s) => s.status), ['done', 'done', 'done'])
    assert.equal(state.cursor, 4)
    assert.deepEqual(state.steps.map((s) => s.commitSha), ['c1', 'c2', 'c3'], 'коммит на шаг (VCS-опора)')
    assert.equal(deps.log.announces.length, 3)
    assert.ok(deps.log.announces[0].text.includes('@[Шаг 1](dsh-session:'), 'ссылка в чат планировщика')
    assert.ok(deps.log.announces[0].text.includes('`done`'))
    // Сводки: сводка шага 1 известна прологу шага 2 (§7).
    const secondPrompt = deps.log.prompts.find((p) => p.n === 2)
    assert.ok(secondPrompt.text.includes('.plan/summaries/01.md'))
    assert.ok(secondPrompt.text.includes('@[Шаг 1](dsh-session:'))
    assert.ok(existsSync(join(planDirOf(workspace), 'summaries', '02.md')))
    assert.ok(result.report.includes('✅ шаг 3/3'))
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('красный verify: один ремонтный тур в ту же сессию, затем фиксация, failed и продолжение', async () => {
  const workspace = root()
  try {
    planFixture(workspace, THREE)
    const deps = fakeDeps({ verify: async (n) => (n === 2 ? { exitCode: 1, output: 'fail: expected 2' } : { exitCode: 0, output: 'ok' }) })
    const result = await runPipeline({ planId: '2026-11-30-drv1', workspace, config: configOf(), deps })
    const state = loadState(workspace)
    assert.equal(state.steps[1].status, 'failed')
    assert.equal(state.steps[1].repairTries, 1)
    assert.equal(state.steps[1].turns, 2)
    assert.equal(state.steps[2].status, 'done', 'конвейер пошёл дальше (v1.1)')
    assert.equal(result.stopReason, null)
    // Один ремонтный тур — и ровно в ту же сессию.
    const step2Prompts = deps.log.prompts.filter((p) => p.n === 2)
    assert.equal(step2Prompts.length, 2)
    assert.ok(step2Prompts[1].text.includes('почини проверку, не расширяя объём'))
    assert.ok(step2Prompts[1].text.includes('fail: expected 2'))
    assert.equal(step2Prompts[0].sessionId, step2Prompts[1].sessionId)
    // Фиксация поломки + она же в прологе следующего шага.
    const failureFile = join(planDirOf(workspace), 'failures', '02.md')
    assert.ok(existsSync(failureFile))
    assert.ok(readFileSync(failureFile, 'utf8').includes('fail: expected 2'))
    assert.deepEqual(state.knownFailures, ['.plan/failures/02.md'])
    const thirdPrompt = deps.log.prompts.find((p) => p.n === 3)
    assert.ok(thirdPrompt.text.includes('.plan/failures/02.md'), 'поломка предыдущего шага в прологе следующего')
    assert.ok(thirdPrompt.text.includes('Не чини их молча'))
    assert.ok(result.report.includes('🟧 шаг 2/3'))
    // Коммита проваленный шаг не получает.
    assert.equal(state.steps[1].commitSha, null)
    assert.ok(deps.log.announces[1].text.includes('`failed`'))
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('три failed подря́д ⇒ конвейер встаёт с stopReason consecutive_failures', async () => {
  const workspace = root()
  try {
    planFixture(workspace, THREE)
    const deps = fakeDeps({ verify: async () => ({ exitCode: 7, output: 'boom' }) })
    const result = await runPipeline({ planId: '2026-11-30-drv1', workspace, config: configOf(), deps })
    assert.equal(result.stopReason, 'consecutive_failures')
    const state = loadState(workspace)
    assert.equal(state.stopReason, 'consecutive_failures')
    assert.deepEqual(state.steps.map((s) => s.status), ['failed', 'failed', 'failed'])
    assert.ok(result.report.includes('⛔'))
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('без команды verify ⇒ unverified, приёмки нет, конвейер идёт и не считает поломки', async () => {
  const workspace = root()
  try {
    planFixture(workspace, THREE.map((s) => ({ ...s, verify: null })))
    const deps = fakeDeps()
    const result = await runPipeline({ planId: '2026-11-30-drv1', workspace, config: configOf(), deps })
    const state = loadState(workspace)
    assert.deepEqual(state.steps.map((s) => s.status), ['unverified', 'unverified', 'unverified'])
    assert.equal(result.stopReason, null)
    assert.equal(deps.log.verifies.length, 0, 'verify не запускается, когда команды нет')
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('blocked останавливает конвейер: шаг 3 не создаётся', async () => {
  const workspace = root()
  try {
    planFixture(workspace, THREE)
    const deps = fakeDeps({ end: async (n) => (n === 2 ? { reason: 'blocked' } : { reason: 'completed' }) })
    const result = await runPipeline({ planId: '2026-11-30-drv1', workspace, config: configOf(), deps })
    assert.equal(result.stopReason, 'blocked')
    const state = loadState(workspace)
    assert.equal(state.steps[1].status, 'blocked')
    assert.equal(state.stopReason, 'blocked')
    assert.equal(deps.log.created.length, 2)
    assert.ok(result.report.includes('⏸'))
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('aborted ⇒ план в paused, плагин ничего не создаёт (§8 v1.1)', async () => {
  const workspace = root()
  try {
    planFixture(workspace, THREE)
    const deps = fakeDeps({ end: async (n) => (n === 1 ? { reason: 'aborted', abortKind: 'user' } : { reason: 'completed' }) })
    const result = await runPipeline({ planId: '2026-11-30-drv1', workspace, config: configOf(), deps })
    assert.equal(result.stopReason, 'paused')
    const state = loadState(workspace)
    assert.equal(state.steps[0].status, 'aborted')
    assert.equal(state.stopReason, 'paused')
    assert.equal(deps.log.created.length, 1)
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('недоступная сессия шага (архив) даёт blocked, а не «успех» (M5)', async () => {
  const workspace = root()
  try {
    planFixture(workspace, THREE)
    const deps = fakeDeps({ failCreate: new Set(['stepflow-2026-11-30-drv1-1']) })
    const result = await runPipeline({ planId: '2026-11-30-drv1', workspace, config: configOf(), deps })
    assert.equal(result.stopReason, 'blocked')
    const state = loadState(workspace)
    assert.equal(state.steps[0].status, 'blocked')
    assert.match(state.steps[0].detail, /сессия шага недоступна/)
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('turn/end error ⇒ failed с кодом и сообщением из reason.error (§8)', async () => {
  const workspace = root()
  try {
    planFixture(workspace, [THREE[0]])
    const deps = fakeDeps({ end: async () => ({ reason: 'error', error: { code: 'E_SCHEMA', message: 'bad json' } }) })
    const result = await runPipeline({ planId: '2026-11-30-drv1', workspace, config: configOf(), deps })
    const state = loadState(workspace)
    assert.equal(state.steps[0].status, 'failed')
    assert.match(state.steps[0].detail, /E_SCHEMA/)
    assert.ok(result.report.includes('🟧'))
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('max-tokens при зелёном verify ⇒ done с пометкой truncated', async () => {
  const workspace = root()
  try {
    planFixture(workspace, [THREE[0]])
    const deps = fakeDeps({ end: async () => ({ reason: 'max-tokens' }) })
    await runPipeline({ planId: '2026-11-30-drv1', workspace, config: configOf(), deps })
    const state = loadState(workspace)
    assert.equal(state.steps[0].status, 'done')
    assert.ok(state.steps[0].flags.includes('truncated'))
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('отчёт шаг-сессии не принимается молча: кривой отчёт ⇒ флаг reportInvalid, приёмка по-прежнему по verify', async () => {
  const workspace = root()
  try {
    planFixture(workspace, [THREE[0]])
    const deps = fakeDeps()
    deps.setReport(1, { status: 'сделал', summary: '  хвост ', evidence: [], verifyOutput: '', touchedFiles: [] })
    await runPipeline({ planId: '2026-11-30-drv1', workspace, config: configOf(), deps })
    const state = loadState(workspace)
    assert.equal(state.steps[0].status, 'done', 'зелёный verify принимает модуль')
    assert.ok(state.steps[0].flags.includes('reportInvalid'))
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('publishLinks=false ⇒ в чат планировщика ничего не публикуется', async () => {
  const workspace = root()
  try {
    planFixture(workspace, [THREE[0]])
    const deps = fakeDeps()
    await runPipeline({ planId: '2026-11-30-drv1', workspace, config: configOf({ publishLinks: false }), deps })
    assert.equal(deps.log.announces.length, 0)
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('plan_retry: чистая сессия -r1 из терминального статуса; незакрытый шаг не берёт', async () => {
  const workspace = root()
  try {
    planFixture(workspace, [THREE[0], THREE[1]])
    const deps = fakeDeps({ end: async (n, attempt) => (n === 1 && attempt === 1 ? { reason: 'blocked' } : { reason: 'completed' }) })
    const first = await runPipeline({ planId: '2026-11-30-drv1', workspace, config: configOf(), deps })
    assert.equal(first.stopReason, 'blocked')
    assert.equal(loadState(workspace).steps[0].status, 'blocked', 'шаг упёрся ⇒ конвейер встал')
    assert.equal(loadState(workspace).steps[1].status, 'planned')
    await assert.rejects(
      () => retryStep({ planId: '2026-11-30-drv1', workspace, n: 2, config: configOf(), deps }),
      (error) => error.code === 'STEP_NOT_TERMINAL',
      'запланированный шаг plan_retry не берёт',
    )
    deps.setReport(1, goodReport(1))
    const result = await retryStep({ planId: '2026-11-30-drv1', workspace, n: 1, note: 'починил вручную', config: configOf(), deps })
    assert.equal(result.stopReason, null)
    const state = loadState(workspace)
    assert.deepEqual(state.steps.map((s) => s.status), ['done', 'done'])
    assert.equal(state.steps[0].attempt, 1)
    assert.ok(deps.log.created.some((c) => c.sessionId === 'stepflow-2026-11-30-drv1-1-r1'))
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('plan_resume снимает paused/blocked и продолжает с курса', async () => {
  const workspace = root()
  try {
    planFixture(workspace, THREE)
    const deps = fakeDeps({ end: async (n, attempt) => (n === 1 && attempt === 1 ? { reason: 'aborted', abortKind: 'user' } : { reason: 'completed' }) })
    const first = await runPipeline({ planId: '2026-11-30-drv1', workspace, config: configOf(), deps })
    assert.equal(first.stopReason, 'paused')
    const resumed = await resumePlan({ planId: '2026-11-30-drv1', workspace, config: configOf(), deps })
    assert.equal(resumed.stopReason, null)
    const state = loadState(workspace)
    assert.deepEqual(state.steps.map((s) => s.status), ['done', 'done', 'done'])
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('plan_stop: петля выходит, план в paused и ждёт ваших указаний', async () => {
  const workspace = root()
  try {
    planFixture(workspace, THREE)
    let stopped = false
    const deps = fakeDeps({
      end: async (n) => {
        if (n === 1 && !stopped) {
          stopped = true
          stopPlan({ workspace, reason: 'user asked' })
        }
        return { reason: 'completed' }
      },
    })
    const result = await runPipeline({ planId: '2026-11-30-drv1', workspace, config: configOf(), deps })
    assert.equal(result.stopReason, 'user asked')
    const state = loadState(workspace)
    assert.equal(state.stopReason, 'paused')
    assert.ok(deps.log.created.length <= 2, 'после остановки новых сессий не создаём')
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('возобновление после рестарта: зависшие шаги возвращаются в ready и конвейер продолжается с курса (M5)', async () => {
  const workspace = root()
  try {
    planFixture(workspace, THREE)
    // Имитируем крах хоста: шаг 1 был running, шаги 2-3 planned. `endedAt` — метка
    // прошлого витка (шов blocked до рестарта): снятие залипшего статуса обязано её стирать.
    mutateState(workspace, (s) => ({ ...s, steps: s.steps.map((st) => (st.n === 1 ? { ...st, status: 'running', endedAt: '2026-11-29T21:15:32.440Z', sessionId: 'stepflow-2026-11-30-drv1-1' } : st)) }))
    const marker = markStaleForResume(workspace)
    assert.equal(marker.resumed, 1)
    assert.equal(loadState(workspace).steps[0].status, 'ready')
    assert.equal(loadState(workspace).steps[0].endedAt, null, 'старый endedAt снят вместе со статусом')
    const deps = fakeDeps()
    const result = await runPipeline({ planId: '2026-11-30-drv1', workspace, config: configOf(), deps })
    assert.equal(result.stopReason, null)
    assert.deepEqual(loadState(workspace).steps.map((s) => s.status), ['done', 'done', 'done'])
    assert.ok(deps.log.created.every((c) => c.sessionId.startsWith('stepflow-2026-11-30-drv1-')), 'возобновление не плодит чужие сессии')
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('захват шага стирает старый endedAt: running не «заканчивается» раньше, чем начался', async () => {
  const workspace = root()
  try {
    planFixture(workspace, THREE)
    // Шаг после цикла blocked→resumePlan возвращается в ready с меткой endedAt прошлого
    // витка; захват (running) обязан обнулить её, иначе в состоянии endedAt < startedAt.
    mutateState(workspace, (s) => ({ ...s, steps: s.steps.map((st) => (st.n === 1 ? { ...st, status: 'ready', endedAt: '2026-11-29T21:15:32.440Z' } : st)) }))
    const deps = fakeDeps()
    const baseEnsure = deps.ensureSession
    let atClaim = null
    deps.ensureSession = async (arg) => {
      if (atClaim === null) atClaim = loadState(workspace).steps.find((st) => st.n === 1)
      return baseEnsure(arg)
    }
    const result = await runPipeline({ planId: '2026-11-30-drv1', workspace, config: configOf(), deps })
    assert.equal(result.stopReason, null)
    assert.equal(atClaim.status, 'running', 'на момент создания сессии шаг уже running')
    assert.equal(atClaim.endedAt, null, 'старый endedAt стёр при захвате')
    assert.ok(atClaim.startedAt > '2026-11-29T21:15:32.440Z', 'startedAt свежее стёртой метки')
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('реальный id из create попадает в состояние сразу: шаг с переименованной сессией резолвится в step_done внутри тура', async () => {
  const workspace = root()
  try {
    planFixture(workspace, THREE)
    // Живой прогон 2026-12-02: после рестарта хоста `create` вернул `session-…` вместо
    // запрошенного `stepflow-<planId>-<n>`, а реальный id писался только в finishStep —
    // весь тур `step_done` шага отвечал STEP_NOT_FOUND и отчёт терялся (reportMissing).
    const deps = fakeDeps({ createdId: (id) => (id.endsWith('-1') ? `session-created-${id}` : id) })
    const basePrompt = deps.promptSession
    let sessionIdAtPrompt = null
    deps.promptSession = async (arg) => {
      if (sessionIdAtPrompt === null) {
        sessionIdAtPrompt = loadState(workspace).steps.find((s) => s.n === 1).sessionId
      }
      return basePrompt(arg)
    }
    const result = await runPipeline({ planId: '2026-11-30-drv1', workspace, config: configOf(), deps })
    assert.equal(result.stopReason, null)
    assert.equal(sessionIdAtPrompt, 'session-created-stepflow-2026-11-30-drv1-1', 'до prompt в состоянии уже id, выданный create')
    assert.equal(loadState(workspace).steps[0].sessionId, sessionIdAtPrompt, 'id сохранён и после закрытия шага')
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('второй драйвер того же плана вытесняет первый (superseded)', async () => {
  const workspace = root()
  try {
    planFixture(workspace, THREE)
    const deps = fakeDeps()
    const first = runPipeline({ planId: '2026-11-30-drv1', workspace, config: configOf(), deps })
    const second = await runPipeline({ planId: '2026-11-30-drv1', workspace, config: configOf(), deps })
    assert.notEqual(second.stopReason, 'superseded')
    const firstResult = await first
    assert.ok(firstResult.stopReason, `первый драйвер должен быть вытеснен, а не отработать весь план: ${String(firstResult.stopReason)}`)
    assert.notEqual(firstResult.stopReason, undefined)
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('шов шага: create → activate → attach → rename → watch → prompt (порядок dsh-schedule)', async () => {
  const workspace = root()
  try {
    planFixture(workspace, THREE)
    const deps = fakeDeps()
    await runPipeline({ planId: '2026-11-30-drv1', workspace, config: configOf(), deps })
    // Холодная сессия prompt не принимает: активация обязана идти до prompt.
    assert.deepEqual(deps.log.seq.slice(0, 6), ['create', 'activate', 'attach', 'rename', 'watch', 'prompt'])
    assert.deepEqual(deps.log.activated.map((a) => a.sessionId), [
      'stepflow-2026-11-30-drv1-1',
      'stepflow-2026-11-30-drv1-2',
      'stepflow-2026-11-30-drv1-3',
    ], 'каждый шаг активирует свою сессию ровно один раз')
    assert.deepEqual(deps.log.attached.map((a) => a.cwd), [workspace, workspace, workspace], 'шаг крепится к воркспейсу плана')
    // Подписка на turn/end открыта ДО prompt и закрыта на приёмке (§16).
    assert.ok(deps.log.seq.indexOf('watch') < deps.log.seq.indexOf('prompt'))
    assert.ok(deps.log.seq.indexOf('prompt') < deps.log.seq.indexOf('close'))
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('create вернул другой id: шаг ведётся по созданному id, он же попадает в состояние', async () => {
  const workspace = root()
  try {
    planFixture(workspace, [THREE[0]])
    const deps = fakeDeps({ createdId: (id) => `srv-${id}` })
    const result = await runPipeline({ planId: '2026-11-30-drv1', workspace, config: configOf(), deps })
    const created = 'srv-stepflow-2026-11-30-drv1-1'
    assert.equal(result.stopReason, null)
    assert.deepEqual(deps.log.activated.map((a) => a.sessionId), [created])
    assert.deepEqual(deps.log.attached.map((a) => a.sessionId), [created])
    assert.deepEqual(deps.log.watched.map((w) => w.sessionId), [created])
    assert.deepEqual(deps.log.renamed.map((r) => r.sessionId), [created])
    assert.ok(deps.log.prompts.length > 0 && deps.log.prompts.every((p) => p.sessionId === created), 'prompt уходит в созданную сессию, не в запрошенную')
    assert.equal(loadState(workspace).steps[0].sessionId, created, 'в состоянии живёт реальный id шаг-сессии')
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('активация архивированной сессии (session/not-found) даёт blocked и остановку, а не «успех»', async () => {
  const workspace = root()
  try {
    planFixture(workspace, THREE)
    const deps = fakeDeps({
      activateFail: (sessionId) => {
        const error = new Error(`activate_failed: сессия ${sessionId} не активировалась: session/not-found`)
        error.code = 'activate_failed'
        return error
      },
    })
    const result = await runPipeline({ planId: '2026-11-30-drv1', workspace, config: configOf(), deps })
    const state = loadState(workspace)
    assert.equal(state.steps[0].status, 'blocked')
    assert.equal(state.steps[0].reason, 'unreachable')
    assert.ok(String(state.steps[0].detail).includes('session/not-found'), 'причина активации видна в состоянии')
    assert.equal(result.stopReason, 'blocked')
    assert.equal(deps.log.created.length, 1, 'на blocked следующий шаг не стартует')
    assert.equal(deps.log.prompts.length, 0, 'prompt в неактивированную сессию не отправляется')
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('сбой шва (активация) = blocked и остановка; plan_resume продолжает с курса (M5)', async () => {
  const workspace = root()
  try {
    planFixture(workspace, THREE)
    const broken = fakeDeps({
      activateFail: (sessionId) => {
        const error = new Error(`activate_failed: сессия ${sessionId} не активировалась: gateway/internal`)
        error.code = 'activate_failed'
        return error
      },
    })
    const first = await runPipeline({ planId: '2026-11-30-drv1', workspace, config: configOf(), deps: broken })
    assert.equal(first.stopReason, 'blocked')
    assert.equal(loadState(workspace).steps[0].status, 'blocked')
    assert.equal(loadState(workspace).cursor, 1, 'курс остался на шаге 1')
    // Возобновление — решение пользователя: тот же курс, починенный шов, план доходит до конца.
    const fixed = fakeDeps()
    const resumed = await resumePlan({ planId: '2026-11-30-drv1', workspace, config: configOf(), deps: fixed })
    assert.equal(resumed.stopReason, null)
    assert.deepEqual(loadState(workspace).steps.map((s) => s.status), ['done', 'done', 'done'])
    assert.equal(fixed.log.created.length, 3, 'после возобновления идут все три шага')
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('завершение плана = ровно один коммит завершения с id плана (§13.10, 0.3.5)', async () => {
  const workspace = root()
  try {
    planFixture(workspace, [THREE[0]])
    const deps = fakeDeps()
    const result = await runPipeline({ planId: '2026-11-30-drv1', workspace, config: configOf(), deps })
    assert.equal(result.stopReason, null)
    assert.deepEqual(loadState(workspace).steps.map((s) => s.status), ['done'])
    const finish = deps.log.commits.filter((c) => c.message.startsWith('plan: план '))
    assert.equal(finish.length, 1, 'коммит завершения ровно один')
    assert.match(finish[0].message, /2026-11-30-drv1 завершён \(1:done\)/, 'коммит называет план и статусы шагов')
    assert.equal(deps.log.commits.length, 2, 'один пошаговый коммит + один завершающий')
    assert.match(result.report, /завершён, артефакты закрытия закоммичены/)
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('halt на blocked не завершает план; чистое дерево коммита не просит', async () => {
  const stalledWorkspace = root()
  const cleanWorkspace = root()
  try {
    planFixture(stalledWorkspace, [THREE[0], THREE[1]])
    const stalled = fakeDeps({ end: async (n) => (n === 1 ? { reason: 'blocked' } : { reason: 'completed' }) })
    const first = await runPipeline({ planId: '2026-11-30-drv1', workspace: stalledWorkspace, config: configOf(), deps: stalled })
    assert.equal(first.stopReason, 'blocked')
    assert.equal(stalled.log.commits.filter((c) => c.message.startsWith('plan: план ')).length, 0, 'halt не завершает план')

    planFixture(cleanWorkspace, [THREE[0]])
    const clean = fakeDeps({ vcs: { isRepo: true, clean: true } })
    const second = await runPipeline({ planId: '2026-11-30-drv1', workspace: cleanWorkspace, config: configOf(), deps: clean })
    assert.equal(second.stopReason, null)
    assert.deepEqual(loadState(cleanWorkspace).steps.map((s) => s.status), ['done'])
    assert.equal(clean.log.commits.filter((c) => c.message.startsWith('plan: план ')).length, 0, 'чистое дерево не порождает коммит')
  } finally {
    rmSync(stalledWorkspace, { recursive: true, force: true })
    rmSync(cleanWorkspace, { recursive: true, force: true })
  }
})
