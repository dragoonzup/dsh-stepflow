/**
 * Тесты живых швов (дизайн §4, §16) на фейковом контексте Cordis: активация холодной
 * сессии, прикрепление к воркспейсу, adopt существующей сессии, пул, форма `prompt`,
 * разбор `turn/end` и подписка «до prompt». Официальные пакеты не импортируются —
 * здесь ровно те Service-формы, которые прочитаны в установленной сборке DSH.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Реестр планов не трогаем настоящий ($DSH_HOME): уводим в временный файл.
const REGISTRY_SANDBOX = mkdtempSync(join(tmpdir(), 'stepflow-seams-registry-'))
process.env.STEPFLOW_REGISTRY_FILE = join(REGISTRY_SANDBOX, 'plans.json')
process.on('exit', () => {
  delete process.env.STEPFLOW_REGISTRY_FILE
  rmSync(REGISTRY_SANDBOX, { recursive: true, force: true })
})

import { makeDeps } from '../lib/seams.js'
import { resolveConfig } from '../lib/config.js'

const configOf = (overrides = {}) => resolveConfig(overrides).config

/**
 * Фейковый контекст Cordis: sessionController (create/rename/prompt/resolveAgent),
 * workingDirectory, get() по сервисам, durable-событие `session/event` с emit.
 * @param {object} options { createdId, createThrows, noResolveAgent, resolveResult, services }
 */
function fakeCtx(options = {}) {
  const calls = []
  const handlers = []
  const controller = {
    async create(request) {
      calls.push(['create', request])
      if (options.createThrows !== undefined) throw options.createThrows
      return { sessionId: options.createdId ?? request.sessionId, agentPreset: request.agentPreset }
    },
    async rename(request) {
      calls.push(['rename', request])
      if (options.renameThrows !== undefined) throw options.renameThrows
    },
    async prompt(request, signal) {
      calls.push(['prompt', request, signal])
      return { accepted: true }
    },
  }
  if (options.noResolveAgent !== true) {
    controller.resolveAgent = async (sessionId) => {
      calls.push(['resolveAgent', sessionId])
      if (typeof options.resolveResult === 'function') return options.resolveResult(sessionId)
      return options.resolveResult ?? { agent: { id: `agent-of-${sessionId}` } }
    }
  }
  const ctx = {
    session: { id: 'planner-1' },
    sessionController: controller,
    workingDirectory: { get: () => options.cwd ?? 'C:/ws' },
    get: (name) => options.services?.[name],
    on(_event, handler) {
      handlers.push(handler)
      return () => {
        const at = handlers.indexOf(handler)
        if (at >= 0) handlers.splice(at, 1)
      }
    },
    off() { /* noop */ },
    logger: { warn() {}, info() {}, error() {} },
  }
  return {
    ctx,
    calls,
    handlers,
    emit(session, event) {
      for (const handler of [...handlers]) handler(session, event)
    },
    handlerCount: () => handlers.length,
  }
}

test('активация резолвит живого Agent’а и возвращает его id', async () => {
  const fake = fakeCtx()
  const deps = makeDeps(fake.ctx, configOf())
  const result = await deps.activateSession({ sessionId: 'stepflow-p-1' })
  assert.equal(result.activated, true)
  assert.equal(result.agentId, 'agent-of-stepflow-p-1')
  assert.deepEqual(fake.calls, [['resolveAgent', 'stepflow-p-1']])
})

test('активация: {error} от resolveAgent = activate_failed с кодом причины', async () => {
  const fake = fakeCtx({ resolveResult: { error: { code: 'session/not-found', message: 'nope' } } })
  const deps = makeDeps(fake.ctx, configOf())
  await assert.rejects(() => deps.activateSession({ sessionId: 'stepflow-p-1' }), (error) => {
    assert.equal(error.code, 'activate_failed')
    assert.ok(error.message.includes('session/not-found'), `в тексте есть причина: ${error.message}`)
    return true
  })
})

test('активация: сборка без resolveAgent = seam_unsupported (честный отказ, не тихий успех)', async () => {
  const fake = fakeCtx({ noResolveAgent: true })
  const deps = makeDeps(fake.ctx, configOf())
  await assert.rejects(() => deps.activateSession({ sessionId: 'stepflow-p-1' }), (error) => {
    assert.equal(error.code, 'seam_unsupported')
    return true
  })
})

test('прикрепление к воркспейсу: есть реестр → attachSession на id шага', async () => {
  const attached = []
  const fake = fakeCtx({
    services: {
      workspaceRegistry: {
        resolveByPath: async (cwd) => ({ attachSession: async (id) => attached.push({ cwd, id }) }),
      },
    },
  })
  const deps = makeDeps(fake.ctx, configOf())
  const result = await deps.attachWorkspace({ cwd: 'C:/ws', sessionId: 'stepflow-p-1' })
  assert.equal(result.attached, true)
  assert.deepEqual(attached, [{ cwd: 'C:/ws', id: 'stepflow-p-1' }])
})

test('прикрепление косметично: нет реестра / нет воркспейса / реестр бросает — шаг живёт', async () => {
  const bare = makeDeps(fakeCtx().ctx, configOf())
  assert.deepEqual(await bare.attachWorkspace({ cwd: 'C:/ws', sessionId: 's' }), { attached: false })

  const noWorkspace = makeDeps(fakeCtx({ services: { workspaceRegistry: { resolveByPath: async () => null } } }).ctx, configOf())
  const missing = await noWorkspace.attachWorkspace({ cwd: 'C:/ws', sessionId: 's' })
  assert.equal(missing.attached, false)
  assert.ok(String(missing.detail).includes('C:/ws'))

  const exploding = makeDeps(fakeCtx({ services: { workspaceRegistry: { resolveByPath: async () => { throw new Error('registry down') } } } }).ctx, configOf())
  const failed = await exploding.attachWorkspace({ cwd: 'C:/ws', sessionId: 's' })
  assert.equal(failed.attached, false)
  assert.ok(String(failed.detail).includes('registry down'))
})

test('create «уже существует» = adopt существующей сессии (приём dsh-schedule)', async () => {
  const fake = fakeCtx({ createThrows: new Error('session session-x already exists') })
  const deps = makeDeps(fake.ctx, configOf())
  const created = await deps.ensureSession({ sessionId: 'session-x', cwd: 'C:/ws', preset: 'step-worker', planId: 'p', n: 1, attempt: 0 })
  assert.deepEqual(created, { sessionId: 'session-x', adopted: true })
})

test('create вернул другой id: драйверу отдаётся созданный id', async () => {
  const fake = fakeCtx({ createdId: 'srv-77' })
  const deps = makeDeps(fake.ctx, configOf())
  const created = await deps.ensureSession({ sessionId: 'stepflow-p-1', cwd: 'C:/ws', preset: 'step-worker', planId: 'p', n: 1, attempt: 0 })
  assert.deepEqual(created, { sessionId: 'srv-77' })
})

test('rename не роняет шаг (имя — косметика, приёмка по verify)', async () => {
  const fake = fakeCtx({ renameThrows: new Error('sessionTitle down') })
  const deps = makeDeps(fake.ctx, configOf())
  await deps.renameSession({ sessionId: 's', title: '1/3 · Разведка' })
  assert.deepEqual(fake.calls.map((c) => c[0]), ['rename'])
})

test('путь пула: болванка из состояния воркспейса; исчерпанный пул = pool_exhausted', async () => {
  const seen = []
  const deps = makeDeps(fakeCtx().ctx, configOf({ sessionSource: 'pool' }))
  deps.poolOf = (arg) => {
    seen.push(arg)
    return [{ sessionId: 'blank-1' }, { sessionId: 'blank-2' }]
  }
  const first = await deps.ensureSession({ sessionId: 'stepflow-p-1', cwd: 'C:/ws', preset: 'step-worker', planId: 'p', n: 1, attempt: 0 })
  assert.deepEqual(first, { sessionId: 'blank-1', adopted: true })
  const second = await deps.ensureSession({ sessionId: 'stepflow-p-2', cwd: 'C:/ws', preset: 'step-worker', planId: 'p', n: 2, attempt: 0 })
  assert.equal(second.sessionId, 'blank-2', 'вторая болванка не берётся повторно')
  assert.deepEqual(seen, ['C:/ws', 'C:/ws'], 'пул читают по воркспейсу, а не по planId')

  const empty = makeDeps(fakeCtx().ctx, configOf({ sessionSource: 'pool' }))
  empty.poolOf = () => []
  await assert.rejects(
    () => empty.ensureSession({ sessionId: 'stepflow-p-3', cwd: 'C:/ws', preset: 'step-worker', planId: 'p', n: 3, attempt: 0 }),
    (error) => {
      assert.equal(error.code, 'pool_exhausted')
      return true
    },
  )
})

test('prompt уходит в sessionController в форме SessionPromptRequest + обязательный AbortSignal', async () => {
  const fake = fakeCtx()
  const deps = makeDeps(fake.ctx, configOf())
  const receipt = await deps.promptSession({ sessionId: 's-1', text: 'тело шага', requestId: 'req-1' })
  assert.deepEqual(receipt, { requestId: 'req-1' })
  const [method, request, signal] = fake.calls[0]
  assert.equal(method, 'prompt')
  assert.deepEqual(request, {
    requestId: 'req-1',
    sessionId: 's-1',
    mode: 'queue',
    content: [{ type: 'text', text: 'тело шага' }],
  })
  // DSH первым оператором зовёт signal.throwIfAborted() (index.ts:467-469): без сигнала вызов падает.
  assert.ok(signal instanceof AbortSignal, 'AbortSignal передаётся вторым аргументом')
  assert.equal(signal.aborted, false, 'сигнал плагина не отменён')
})

test('turn/end после подписки: плоская форма причины; чужая сессия игнорируется; без подписки — blocked', async () => {
  const fake = fakeCtx()
  const deps = makeDeps(fake.ctx, configOf())

  // Подписка не открыта: драйвер обязан получить blocked, а не дождаться таймаута.
  assert.equal((await deps.waitForTurnEnd({ sessionId: 's-1', timeoutSeconds: 1 })).reason, 'blocked')

  deps.openWatch({ sessionId: 's-1', planId: 'p', n: 1 })
  const seen = []
  deps.onStepEvent = (entry) => seen.push(entry)
  const pending = deps.waitForTurnEnd({ sessionId: 's-1', timeoutSeconds: 5 })
  fake.emit({ id: 's-1' }, { type: 'user/message' })
  fake.emit({ id: 'other' }, { type: 'turn/end', reason: { kind: 'completed' } })
  fake.emit({ id: 's-1' }, { type: 'turn/end', reason: { kind: 'aborted', reason: { kind: 'user' } } })
  assert.deepEqual(await pending, { reason: 'aborted', abortKind: 'user' })
  assert.deepEqual(seen.map((entry) => [entry.sessionId, entry.event.type]), [['s-1', 'user/message'], ['s-1', 'turn/end']], 'события чужой сессии в лог шага не пишутся')

  deps.openWatch({ sessionId: 's-2', planId: 'p', n: 2 })
  const errored = deps.waitForTurnEnd({ sessionId: 's-2', timeoutSeconds: 5 })
  fake.emit({ id: 's-2' }, { type: 'turn/end', reason: { kind: 'error', error: { code: 'PROVIDER_502', message: 'bad gateway' } } })
  assert.deepEqual(await errored, { reason: 'error', error: { code: 'PROVIDER_502', message: 'bad gateway' } })
})

test('closeWatch снимает слушателя: после закрытия события шага игнорируются', async () => {
  const fake = fakeCtx()
  const deps = makeDeps(fake.ctx, configOf())
  deps.openWatch({ sessionId: 's-1', planId: 'p', n: 1 })
  assert.equal(fake.handlerCount(), 1)
  deps.closeWatch('s-1')
  assert.equal(fake.handlerCount(), 0)
  assert.equal((await deps.waitForTurnEnd({ sessionId: 's-1', timeoutSeconds: 1 })).reason, 'blocked')
})

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Ставим гонку: исход обещания или 'pending', если он ещё не наступил. */
async function settled(promise, ms) {
  const marker = Symbol('pending')
  const value = await Promise.race([promise, sleep(ms).then(() => marker)])
  return value === marker ? 'pending' : value
}

test('шов ждёт тишины, а не часов промпта: активный шаг переживает окно, молчаливый — нет', async () => {
  const fake = fakeCtx()
  const deps = makeDeps(fake.ctx, configOf())
  deps.openWatch({ sessionId: 's-1', planId: 'p', n: 7 })
  // Окно тишины 1 с: шаг, который каждые 40 мс подаёт событие, обязан жить.
  const pending = deps.waitForTurnEnd({ sessionId: 's-1', timeoutSeconds: 1, maxTotalSeconds: 600 })
  let beating = true
  const heart = setInterval(() => {
    if (beating !== true) return
    fake.emit({ id: 's-1' }, { type: 'tool/call' })
  }, 40)
  try {
    assert.equal(await settled(pending, 1500), 'pending', 'шаг с событиями не умирает на окне тишины (раньше умирал на wall-clock seamTimeoutSeconds)')
    assert.equal(await settled(pending, 1500), 'pending', 'окно продлевается и вторым, и третьим витком работы')
  } finally {
    beating = false
    clearInterval(heart)
  }
  // Молчание длиннее окна — честный `blocked` с причиной, а не «шаг ждёт вас» без объяснений.
  const outcome = await settled(pending, 2500)
  assert.equal(outcome.reason, 'blocked')
  assert.match(String(outcome.detail), /молчит/, `в detail есть факт тишины: ${outcome.detail}`)
  assert.equal(fake.handlerCount(), 0, 'подписка снята: утечки слушателя на шаг нет')
})

test('потолок seamMaxSeconds гасит активный шаг с внятной причиной, а не тихим blocked', async () => {
  const fake = fakeCtx()
  const deps = makeDeps(fake.ctx, configOf())
  deps.openWatch({ sessionId: 's-9', planId: 'p', n: 9 })
  const pending = deps.waitForTurnEnd({ sessionId: 's-9', timeoutSeconds: 1, maxTotalSeconds: 1 })
  const heart = setInterval(() => fake.emit({ id: 's-9' }, { type: 'assistant/message' }), 30)
  try {
    const outcome = await settled(pending, 3000)
    assert.notEqual(outcome, 'pending', 'потолок обязан сработать')
    assert.equal(outcome.reason, 'blocked')
    assert.match(String(outcome.detail), /потолок 1 с/, `в detail есть потолок: ${outcome.detail}`)
    assert.match(String(outcome.detail), /сессия активна/, 'потолок отличается от остановки: сессия жива')
  } finally {
    clearInterval(heart)
  }
})
