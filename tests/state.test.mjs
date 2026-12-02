/**
 * Тесты состояния: CAS-ревизия, файлы `.plan/`, курсор возобновления, заголовки,
 * упоминания `dsh-session:`, хеш объявления и реестр планов (M1/M5).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, existsSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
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

const scratchDirs = []
function workspace() {
  const dir = mkdtempSync(join(tmpdir(), 'stepflow-state-'))
  scratchDirs.push(dir)
  return dir
}

// Уборка за собой: без неё каждый прогон оставлял в %TEMP% по каталогу на тест
// (307 каталогов `stepflow-state-*` на машине за три недели — «npm test» протекал
// в temp навсегда). Временные файлы удаляются при выходе процесса, даже если тест
// упал в середине.
process.on('exit', () => {
  for (const dir of scratchDirs) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // temp чистит ОС — уборка не обязана удаваться
    }
  }
})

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

test('sessionMention: каноничный URI — base64url от JSON-строки id', () => {
  const mention = sessionMention('Шаг 2', 'stepflow-2026-11-30-a1b2-2')
  const encoded = Buffer.from(JSON.stringify('stepflow-2026-11-30-a1b2-2'), 'utf8').toString('base64url')
  assert.equal(mention, `@[Шаг 2](dsh-session:${encoded})`)
  assert.ok(!/[[\]]/.test(mention.slice(2, mention.indexOf(']')).replace('Шаг 2', '')))
})

/**
 * Плоская копия правил `decodeSessionReferenceUri` (dsh-session-reference/src/uri.ts:26-41):
 * payload обязан быть base64url без паддинга, декодироваться в JSON-строку и быть
 * каноничным (пересборка = тот же URI). Только такой URI принимает DSH; на всём
 * остальном промпт шага падает как SESSION_REFERENCE_INVALID_REFERENCE.
 */
function decodeSessionReferenceUri(uri) {
  const scheme = 'dsh-session:'
  assert.ok(uri.startsWith(scheme), 'схема dsh-session:')
  const payload = uri.slice(scheme.length)
  assert.match(payload, /^[A-Za-z0-9_-]+$/, 'payload без паддинга и вне base64url-алфавита')
  const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
  assert.equal(typeof parsed, 'string', 'decoded id — строка')
  assert.equal(`${scheme}${Buffer.from(JSON.stringify(parsed), 'utf8').toString('base64url')}`, uri, 'URI каноничен')
  return parsed
}

function uriOfMention(mention) {
  const match = /\((dsh-session:[^)\s]*)\)/.exec(mention)
  assert.ok(match, `в mention есть URI: ${mention}`)
  return match[1]
}

test('dsh-session URI проходит decodeSessionReferenceUri: id возвращается дословно', () => {
  const ids = [
    'stepflow-2026-11-30-a1b2-2',
    'stepflow-2026-11-30-a1b2-1-r1',
    'session-3a7d02ac-f640-4a38-a42c-9e79fb6add53',
    'шаг/1 "кавычки" [x] бэкслэш \\',
  ]
  for (const id of ids) {
    assert.equal(decodeSessionReferenceUri(uriOfMention(sessionMention('Шаг 1', id))), id)
  }
})

test('client.js кодирует тот же каноничный URI, что и host (parity)', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const b64 = /const base64url = \(id\) => \{[\s\S]*?\n\s*\}/.exec(source)?.[0]
  const mentionOf = /const mentionOf = \(label, id\) => [^\r\n]*\r?\n/.exec(source)?.[0]
  assert.ok(b64 && mentionOf, 'в client.js найдены base64url и mentionOf')
  const build = new Function('TextEncoder', 'btoa', `${b64}\n${mentionOf}\nreturn mentionOf`)(
    TextEncoder,
    (binary) => Buffer.from(binary, 'binary').toString('base64'),
  )
  const client = build('Шаг 2', 'stepflow-2026-11-30-a1b2-2')
  assert.equal(client, sessionMention('Шаг 2', 'stepflow-2026-11-30-a1b2-2'))
  assert.equal(decodeSessionReferenceUri(uriOfMention(client)), 'stepflow-2026-11-30-a1b2-2')
})

/** Плоская копия правила client.js: тесты не тащат в Node браузерный бандл. */
function buildStepKeyRule() {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const literal = /const stepKeyRule = \{[\s\S]*?\r?\n {8}\}\r?\n/.exec(source)?.[0]
  assert.ok(literal, 'в client.js найдено правило stepKeyRule')
  return new Function(`${literal}\nreturn stepKeyRule`)()
}

const KEYS_TEXT = 'Чиним app.js.\n%%1 Починить add: сумма. verify: node check.js 1\nключ %%3 появится позже, %ключ и %% не ключи\n%%1234 — не ключ'

test('client.js: правило %%N даёт ближайший ключ от from и идёт только вперёд', () => {
  const rule = buildStepKeyRule()
  assert.equal(rule.id, 'stepflow', 'id правила = key рендерера')
  const start = KEYS_TEXT.indexOf('%%1')
  assert.deepEqual(rule.match(KEYS_TEXT, 0), { id: 'stepflow', start, end: start + 3, data: { n: 1, key: '%%1' } })
  const next = rule.match(KEYS_TEXT, start + 3)
  assert.equal(next.data.key, '%%3')
  assert.equal(KEYS_TEXT.slice(next.start, next.end), '%%3', 'диапазон покрывает ровно ключ')
  assert.ok(next.start >= start + 3, 'никаких кандидатов раньше from')
  assert.equal(rule.match(KEYS_TEXT, next.end), undefined, '%%1234, %% и %ключ ключами не считаются')
  assert.equal(rule.match('обычный текст без ключей', 0), undefined)
  assert.equal(rule.match('```\n%%2 в код-блоке\n```', 0), undefined, 'внутри ```-блока ключ не подсвечиваем')
})

test('client.js: обход планировщика покрывает все ключи плана по одному разу', () => {
  const rule = buildStepKeyRule()
  const nodes = []
  let from = 0
  for (;;) {
    const node = rule.match(KEYS_TEXT, from)
    if (node === undefined) break
    assert.ok(node.start >= from, 'каждый запрос даёт кандидата от from')
    assert.ok(node.end > node.start, 'непустой диапазон')
    nodes.push(node)
    from = node.end
    assert.ok(nodes.length < 10, 'правило не зацикливается')
  }
  assert.deepEqual(nodes.map((node) => node.data.key), ['%%1', '%%3'])
  assert.deepEqual(nodes.map((node) => node.data.n), [1, 3])
})

test('client.js: чип %%N стоит на conversation.user.text.node и открывает сессию через uiWorkspace', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.match(source, /inject: \[[^\]]*'uiConversation'[^\]]*\]/, 'клиент просит uiConversation')
  assert.match(source, /inject: \[[^\]]*'uiWorkspace'[^\]]*\]/, 'клиент просит uiWorkspace для открытия сессий')
  assert.match(source, /ctx\.uiConversation\.userText\.register\(stepKeyRule\)/, 'правило зарегистрировано в UserText')
  assert.match(source, /name: 'conversation\.user\.text\.node',\s*key: 'stepflow'/, 'рендерер на ключ stepflow')
  assert.match(source, /key: 'stepflow'/, 'ключ рендерера не пересекается с command|file|folder|quote|secret|session|skill|text')
  assert.match(source, /inject: \[[^\]]*'locale'[^\]]*\]/, "locale обязан быть в inject: чтение ctx.locale вне списка бросает 'cannot get property \"locale\" without inject' и обрывало apply целиком (живой замер 0.3.9)")
  assert.match(source, /ctx\.slots\.inject\('sidebar\.right\.pane\.tab'/, 'тело вкладки регистрируется через slots.inject: голый slots.register на keyed-слоте сайдбар молча игнорирует')
  assert.doesNotMatch(source, /ctx\.sidebarRightTabs\.register\(/, 'тип вкладки плагину в 0.2.2-rc.5 не зарегистрировать: kinds закрыты (замер: tab kind "text" is already registered)')
  assert.match(source, /safe\(\(\) => ctx\.uiWorkspace\)/, 'uiWorkspace читается обёрткой: ctx-прокси бросает на неинжектённое имя')
  assert.match(source, /ws\?\.openSession/, 'сессия шага открывается штатным сервисом клиента')
  assert.doesNotMatch(source, /ctx\.sidebarRight\?\./, 'читать неинжектённые сервисы напрямую нельзя — прокси бросает исключение внутри рендера')
  assert.match(source, /safe\(\(\) => ctx\.layout\?\.openRightbar/, 'openRightbar тоже под обёрткой safe')
  assert.match(source, /useSyncExternalStore/, 'панель, карточка и чипы делят один опрос состояния')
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

test('pruneRegistry: запись архивированного плана-«призрака» выпадает, когда state.json принадлежит новому плану', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stepflow-registry-prune-'))
  process.env.STEPFLOW_REGISTRY_FILE = join(dir, 'plans.json')
  try {
    const root = workspace()
    const old = freshState(root)
    saveStateFile(root, old)
    writePlanFiles(old)
    registerPlan({ planId: old.planId, workspace: root, plannerSessionId: 'planner-old' })
    // План завершён и уехал в архив: файл по тому же пути занимает новый план
    // (renameSync уносит старый state.json, новый пишется на то же место).
    const fresh = buildInitialState({
      planId: '2026-12-02-c19e',
      objective: 'новый план того же воркспейса',
      steps: [{ n: 1, title: 'Шаг', body: 'тело', verify: null }],
      workspace: root,
      plannerSessionId: 'planner-new',
    })
    fresh.revision = (loadState(root).revision ?? 0) + 1
    saveStateFile(root, fresh)
    writePlanFiles(fresh)
    registerPlan({ planId: fresh.planId, workspace: root, plannerSessionId: 'planner-new' })

    pruneRegistry()
    const plans = listPlans()
    assert.equal(plans.length, 1, 'призрачная запись старого плана вычищена')
    assert.equal(plans[0].planId, '2026-12-02-c19e', 'новая запись цела')
    assert.equal(findPlanBySession('planner-old'), null, 'старая сессия планировщика больше не резолвится в новый план')
    assert.equal(findPlanBySession('planner-new').planId, '2026-12-02-c19e')
  } finally {
    delete process.env.STEPFLOW_REGISTRY_FILE
    rmSync(dir, { recursive: true, force: true })
  }
})

test('клиент строит URL маршрута от базы страницы: GUI за префиксным прокси жив (замер 02.12.2026)', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  // Замер на боевом развёртывании: `https://host/<prefix>/stepflow/state` = 200 (полный
  // JSON плана), `https://host/stepflow/state` = 404 — прокси срезает префикс и в корень
  // origin не маршрутизирует. Запрос `/stepflow/state` (ведущий слэш) из браузера уходит
  // именно в корень origin => панель, карточка и чипы ловили 404 на таком GUI.
  assert.match(source, /document\.baseURI/)
  assert.match(source, /candidates\.push\(new URL\(rel, PAGE_BASE\)\.href\)/)
  assert.match(source, /new URL\(`\/\$\{rel\}`, PAGE_BASE\)/)
  assert.match(source, /winningBase = url\.slice\(0, url\.length - rel\.length\)/)
  assert.equal(/fetch\(['"]\/stepflow/.test(source), false, 'fetch от корня origin — панель за префиксом ловит 404')
  assert.equal(source.includes("'/stepflow/state'"), false, 'абсолютный путь маршрута в клиентском fetch')
})


test('клиент: выбор базы маршрута работает и за префиксным прокси, и в корне origin (исполняемый сниппет)', async () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  // Извлечение толерантно к EOL: рабочий tree на Windows может быть CRLF (.gitattributes
  // даёт LF только на clone), якорь `^ {8}}$` с флагом `m` работает в обоих случаях.
  const snippet = source.match(/const PAGE_BASE =[\s\S]*?async function loadState\(sessionId\) \{[\s\S]*?^\s{8}\}\s*$/mu)
  assert.ok(snippet !== null, 'не вырезан фрагмент выбора базы маршрута из client.js')
  assert.ok(snippet[0].length > 400, 'слишком короткий фрагмент базы маршрута: ' + snippet[0].length)
  const factory = new Function('document', 'fetch', `${snippet}\nreturn { loadState }`)

  // Развёртывание за префиксом: страница https://host/<prefix>/, маршрут живёт там же,
  // корень origin — 404 (боевой замер 02.12.2026).
  const hrefOf = (url) => (typeof url === 'string' ? url : String(url?.href ?? url))
  const asked = []
  const loadPrefixed = factory(
    { baseURI: 'https://host/ZlubOV/' },
    async (url) => {
      const href = hrefOf(url)
      asked.push(href)
      return href === 'https://host/ZlubOV/stepflow/state?session=s1'
        ? { ok: true, status: 200, json: async () => ({ ok: true, marker: 'prefix' }) }
        : { ok: false, status: 404, json: async () => ({}) }
    },
  ).loadState
  assert.deepEqual(await loadPrefixed('s1'), { ok: true, marker: 'prefix' }, 'маршрут за префиксом должен читаться с первой попытки')
  assert.deepEqual(asked, ['https://host/ZlubOV/stepflow/state?session=s1'], 'обращение в корень origin при префиксе недопустимо: ' + asked.join(', '))

  // Развёртывание в корне origin: страница https://host/, маршрут там же.
  const askedRoot = []
  const loadRoot = factory(
    { baseURI: 'https://host/' },
    async (url) => {
      askedRoot.push(hrefOf(url))
      return hrefOf(url) === 'https://host/stepflow/state?session=s2'
        ? { ok: true, status: 200, json: async () => ({ ok: true, marker: 'root' }) }
        : { ok: false, status: 404, json: async () => ({}) }
    },
  ).loadState
  assert.deepEqual(await loadRoot('s2'), { ok: true, marker: 'root' }, 'маршрут в корне origin должен читаться')

  // Полный отказ обеих баз — ошибка с кодом последнего ответа, не тихий успех.
  await assert.rejects(
    factory({ baseURI: 'https://host/ZlubOV/' }, async () => ({ ok: false, status: 503, json: async () => ({}) })).loadState('s3'),
    (error) => {
      assert.match(String(error.message), /503/)
      return true
    },
  )
})

test('атомарная запись не оставляет осколков tmp; чужие свежие tmp не трогает', () => {
  // Писатель создаёт `<file>.<pid>.<ms>.tmp` + rename. Падение процесса между этими
  // шагами оставляло осколок в `.plan/`, а план коммитится `git add -A` — мусор
  // попадал в историю репозитория пользователя. Осколки старше минуты подчищаются,
  // свежий tmp живого писателя из другого процесса — нет.
  const ws = workspace()
  const state = buildInitialState({
    planId: '2026-12-02-tmp1',
    objective: 'осколки',
    steps: [{ n: 1, title: 'один', body: 'тело', verify: null }],
    workspace: ws,
    plannerSessionId: 'planner-tmp',
  })
  saveStateFile(ws, state)
  const planDir = join(ws, '.plan')
  const stateFile = join(planDir, 'state.json')
  const tmpSiblings = () => readdirSync(planDir).filter((name) => name.startsWith('state.json.') && name.endsWith('.tmp'))
  assert.deepEqual(tmpSiblings(), [], 'обычная запись не оставляет временных файлов')

  const stale = join(planDir, 'state.json.999999.1000.tmp')
  writeFileSync(stale, '{"half":"written','utf8')
  const old = new Date(Date.now() - 10 * 60_000)
  utimesSync(stale, old, old)
  const fresh = join(planDir, 'state.json.888888.2000.tmp')
  writeFileSync(fresh, '{"live":"writer','utf8')

  saveStateFile(ws, { ...state, revision: 2 })
  assert.ok(!existsSync(stale), 'осколок старше минуты обязан быть подчищен')
  assert.ok(existsSync(fresh), 'свежий tmp другого процесса трогать нельзя')
  assert.deepEqual(loadState(ws).planId, '2026-12-02-tmp1', 'подчистка не трогает сам state.json')

  utimesSync(fresh, old, old)
  saveStateFile(ws, { ...state, revision: 3 })
  assert.ok(!existsSync(fresh), 'став осколком, tmp удаляется')
  assert.deepEqual(tmpSiblings(), [], 'после последней записи осколков нет')
})


test('конкурентная запись реестра из нескольких процессов не теряет планы', async () => {
  // Замер до замка: 4 процесса по 8 записей -> 8 записей на диске из 32, три писателя
  // падают на rename; CAS с повторами улучшил до 30-32, но 8 писателей теряли 34 из 80.
  // После замка: 8x10 -> 80, 12x12 -> 144. Тест повторяет суть на 3 процессах.
  const dir = mkdtempSync(join(tmpdir(), 'stepflow-race-test-'))
  const regFile = join(dir, 'plans.json')
  process.env.STEPFLOW_REGISTRY_FILE = regFile
  const stateModule = new URL('../lib/state.js', import.meta.url)
  const childFile = join(dir, 'writer.mjs')
  const childSource = [
    'const s = await import(process.argv[2])',
    'const tag = process.argv[3]',
    'const n = Number(process.argv[4])',
    'for (let i = 0; i < n; i += 1) {',
    '  s.registerPlan({ planId: `${tag}-${i}`, workspace: `/ws/${tag}-${i}`, plannerSessionId: `${tag}-p${i}` })',
    '}',
  ].join('\n')
  writeFileSync(childFile, childSource, 'utf8')

  const writers = 3
  const perWriter = 5
  const exits = await Promise.all(
    Array.from({ length: writers }, (_, index) => {
      const tag = String.fromCharCode(65 + index)
      return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [childFile, stateModule.href, tag, String(perWriter)], {
          stdio: 'ignore',
          env: { ...process.env, STEPFLOW_REGISTRY_FILE: regFile },
        })
        child.on('error', reject)
        child.on('exit', (code) => resolve({ tag, code }))
      })
    }),
  )

  const registry = JSON.parse(readFileSync(regFile, 'utf8'))
  const expected = writers * perWriter
  assert.deepEqual(exits.map((entry) => entry.code), Array(writers).fill(0), `писатели не падают: ${JSON.stringify(exits)}`)
  assert.equal(registry.plans.length, expected, `реестр не теряет записи: ${registry.plans.length} из ${expected}`)
  const ids = new Set(registry.plans.map((plan) => plan.planId))
  assert.equal(ids.size, expected, 'каждый план на месте, дублей нет')
  assert.equal(typeof registry.revision, 'number', 'реестр несёт номер ревизии для CAS')

  delete process.env.STEPFLOW_REGISTRY_FILE
  rmSync(dir, { recursive: true, force: true })
})
