/**
 * Состояние плана и артефакты `.plan/` (дизайн §5). Единственный источник истины —
 * файл `.plan/state.json` с ревизией (CAS): параллельные вызовы инструментов не
 * перетирают состояние. Домен `ctx.storageDomain` не используем сознательно:
 * он требует рантайм-импорта официального пакета, а профиль-установка его не даёт
 * (тот же приём, что в dsh-github-connect), — файл читается человеком и выживает
 * после обновления плагина.
 *
 * Реестр планов живёт вне пакета: `$DSH_HOME/stepflow/plans.json` (по умолчанию
 * `~/.dsh/stepflow/plans.json`), чтобы
 * плагин после рестарта хоста нашёл план по воркспейсу (M5) и чтобы веб-роут
 * отдавал состояние панели по id сессии.
 */
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'

/** Схема состояния: менять при изменении полей или семантики свёртки. */
export const STATE_SCHEMA = 1
export const PLAN_DIR = '.plan'

/** Терминальные статусы шага (гейт §8 закончен); plan_retry берёт шаг из них. */
export const TERMINAL_STATUSES = new Set(['done', 'unverified', 'failed', 'skipped'])
/** Открытые статусы: план по ним продолжается. */
export const OPEN_STATUSES = new Set(['planned', 'ready', 'running', 'verifying', 'repairing', 'blocked', 'aborted', 'paused'])

const STATUS_ORDER = ['planned', 'ready', 'running', 'verifying', 'repairing', 'done', 'unverified', 'failed', 'blocked', 'aborted', 'paused', 'skipped']

export function isValidStatus(status) {
  return STATUS_ORDER.includes(status)
}

/** Корень плана = рабочая папка; каталог `.plan` внутри неё. */
export function planDirOf(workspace) {
  return join(workspace, PLAN_DIR)
}

export function statePathOf(workspace) {
  return join(planDirOf(workspace), 'state.json')
}

/** Имя шаг-сессии: `stepflow-<planId>-<n>`, починка `-r<k>` (§6 plan_retry). */
export function stepSessionId(planId, n, attempt = 0) {
  return attempt > 0 ? `stepflow-${planId}-${n}-r${attempt}` : `stepflow-${planId}-${n}`
}

/** Идентификатор плана: дата + 4 hex (§5 пример 2026-11-30-a1b2). */
export function newPlanId(now = new Date()) {
  const ymd = [
    String(now.getFullYear()),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'),
  ].join('-')
  const hex = Math.random().toString(16).slice(2, 6).padEnd(4, '0')
  return `${ymd}-${hex}`
}

const NN = (n) => String(n).padStart(2, '0')

function ensureDir(dir) {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return dir
}

/**
 * Подчистка осиротевших временных файлов после атомарной записи.
 * Писатель создаёт `<file>.<pid>.<ms>.tmp` и затем делает rename; если процесс
 * умирает между этими двумя шагами, осколок остаётся лежать в `.plan/` — а план
 * коммитится `git add -A`, то есть осколок от падения процесса попадает в историю
 * репозитория пользователя. Удаляем осколки того же целевого файла старше минуты: живой
 * писатель другого процесса (его tmp свежий) не затрагивается.
 */
function sweepStaleTemps(file) {
  const dir = dirname(file)
  const prefix = `${basename(file)}.`
  let entries
  try {
    entries = readdirSync(dir)
  } catch {
    return
  }
  const now = Date.now()
  for (const name of entries) {
    if (!name.startsWith(prefix) || !name.endsWith('.tmp')) continue
    const full = join(dir, name)
    try {
      const mtime = statSync(full).mtimeMs
      if (now - mtime > 60_000) unlinkSync(full)
    } catch {
      /* файл исчез между проверкой и удалением — не наша забота */
    }
  }
}

/** Атомарная запись: во временный файл + rename (свой целевой путь проверяем явно). */
/**
 * Атомарная запись: tmp-файл + rename. Под конкуренцией нескольких процессов
 * ``renameSync`` на Windows даёт преходящие ошибки (EPERM, EBUSY, EACCES), и tmp-файл уникален по
 * pid+ms+попытке, поэтому повтор безопасен. Осколки чужих падений подчищает
 * sweepStaleTemps.
 */
function writeFileAtomic(file, text, { attempts = 8 } = {}) {
  ensureDir(dirname(file))
  let lastError
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const tmp = `${file}.${process.pid}.${Date.now()}.${attempt}.tmp`
    try {
      writeFileSync(tmp, text, 'utf8')
      renameSync(tmp, file)
      sweepStaleTemps(file)
      return file
    } catch (error) {
      lastError = error
      try {
        unlinkSync(tmp)
      } catch {
        // tmp уже нет: значит rename успел отработать - перечитываем и решаем по факту
      }
      sleepSync(5 + Math.floor(Math.random() * 30))
    }
  }
  throw lastError
}

function readJsonSafe(file) {
  try {
    if (!existsSync(file)) return null
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/**
 * Каноническая форма шага состояния: те же поля у шага из объявления плана и у шага,
 * дописанного в активный план (`extendPlan`). Один источник — нет расхождения между
 * «шаг создан» и «шаг добавлен» (у добавленного шага не было `status`, и панель
 * рисовала `[undefined]`).
 */
export function buildStep(step, { status = 'planned' } = {}) {
  return {
    n: step.n,
    title: step.title ?? null,
    status,
    verify: step.verify ?? null,
    body: step.body ?? '',
    sessionId: null,
    attempt: 0,
    summary: null,
    failure: null,
    repairTries: 0,
    turns: 0,
    tokensIn: null,
    tokensOut: null,
    startedAt: null,
    endedAt: null,
    commitSha: null,
    flags: [],
    reason: null,
    detail: null,
  }
}

/**
 * Начальное состояние из разобранного плана (§5 jsonc).
 * @param {object} input { planId, objective, steps:[{n,title,body,verify}], workspace,
 *                         plannerSessionId, planSource, textSha, titleFormat, sessionSource }
 */
export function buildInitialState(input) {
  const now = new Date().toISOString()
  const steps = input.steps.map((step, index) => buildStep(step, { status: index === 0 ? 'ready' : 'planned' }))
  return {
    schema: STATE_SCHEMA,
    planId: input.planId,
    objective: input.objective ?? '',
    workspace: input.workspace,
    plannerSessionId: input.plannerSessionId ?? null,
    planSource: input.planSource ?? 'listener',
    textSha: input.textSha ?? null,
    titleFormat: input.titleFormat ?? '{n}/{N} · {title}',
    sessionSource: input.sessionSource ?? 'create',
    pool: [],
    revision: 1,
    steps,
    cursor: 1,
    knownFailures: [],
    stopReason: null,
    createdAt: now,
    updatedAt: now,
  }
}

/** Запись файлов плана: ROADMAP.md + задачи. state.json пишет saveState. */
export function writePlanFiles(state) {
  const dir = planDirOf(state.workspace)
  ensureDir(join(dir, 'tasks'))
  ensureDir(join(dir, 'summaries'))
  ensureDir(join(dir, 'failures'))
  const roadmap = [
    `# План «${state.objective || state.planId}»`,
    '',
    `- planId: \`${state.planId}\``,
    `- воркспейс: \`${state.workspace}\``,
    `- сессия планировщика: \`${state.plannerSessionId ?? '—'}\``,
    `- шагов: ${state.steps.length}; порядок = нумерация (\`deps\` в v1 нет)`,
    '',
    '## Шаги',
    '',
    ...state.steps.map((step) => `${step.n}. ${step.title ?? `Шаг ${step.n}`} — статус \`${step.status}\`${step.verify ? `, \`verify: ${step.verify}\`` : ', `verify: -`'}`),
    '',
  ].join('\n')
  writeFileAtomic(join(dir, 'ROADMAP.md'), `${roadmap}\n`)
  for (const step of state.steps) {
    const task = [
      `# Шаг ${step.n}: ${step.title ?? 'без заголовка'}`,
      '',
      'Тело задачи (дословно из сообщения пользователя):',
      '',
      step.body === '' ? '_(пусто)_' : step.body,
      '',
      `verify: ${step.verify ?? '-'}`,
      '',
    ].join('\n')
    writeFileAtomic(join(dir, 'tasks', `${NN(step.n)}.md`), task)
  }
  return dir
}

/** Читает состояние; returns null, если файла нет или схема не та. */
export function loadState(workspace) {
  const raw = readJsonSafe(statePathOf(workspace))
  if (raw === null) return null
  if (raw.schema !== STATE_SCHEMA) return { ...raw, schemaMismatch: true }
  return raw
}

/** Конфликт ревизий: параллельная запись уже ушла вперёд. */
export class RevisionConflict extends Error {
  constructor(expected, actual) {
    super(`revision conflict: ожидалась ${expected}, на диске ${actual}`)
    this.name = 'RevisionConflict'
    this.code = 'REVISION_CONFLICT'
    this.expected = expected
    this.actual = actual
  }
}

/**
 * Чтение-изменение-запись с CAS по ревизии (§5: изменения состояния идут через ревизию).
 * @param {string} workspace корень плана
 * @param {(state) => object} transform чистая функция: возвращает новое состояние
 * @param {object} options { expectedRevision?, retries=3 }
 */
export function mutateState(workspace, transform, options = {}) {
  const retries = Number.isSafeInteger(options.retries) ? options.retries : 3
  let lastConflict = null
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const current = loadState(workspace)
    if (current === null) throw new Error(`план в ${workspace} не найден`)
    if (current.schemaMismatch === true) throw new Error(`несовместимая схема состояния: schema=${String(current.schema)}`)
    if (options.expectedRevision !== undefined && current.revision !== options.expectedRevision && attempt === 0) {
      throw new RevisionConflict(options.expectedRevision, current.revision)
    }
    const next = transform(current)
    const revision = current.revision + 1
    const candidate = { ...next, revision, updatedAt: new Date().toISOString() }
    try {
      saveStateFile(workspace, candidate)
      return candidate
    } catch (error) {
      if (error?.code === 'REVISION_CONFLICT') {
        lastConflict = error
        continue
      }
      throw error
    }
  }
  throw lastConflict ?? new Error('mutateState: исчерпаны попытки')
}

/**
 * Сохранение с проверкой ревизии на диске: запись проходит, только если
 * дисковая ревизия равна `state.revision - 1` (то есть никто не успел вписаться).
 */
export function saveStateFile(workspace, state) {
  const file = statePathOf(workspace)
  const onDisk = readJsonSafe(file)
  const expected = (state.revision ?? 1) - 1
  if (onDisk !== null && typeof onDisk.revision === 'number' && onDisk.revision !== expected) {
    throw new RevisionConflict(expected, onDisk.revision)
  }
  writeFileAtomic(file, `${JSON.stringify(state, null, 2)}\n`)
  return file
}

/** Файл сводки шага (§5 summaries) и путь к нему. */
export function writeSummary(workspace, n, text) {
  const file = join(planDirOf(workspace), 'summaries', `${NN(n)}.md`)
  writeFileAtomic(file, text.endsWith('\n') ? text : `${text}\n`)
  return `${PLAN_DIR}/summaries/${NN(n)}.md`
}

/** Файл записи о поломке (§5 failures) и путь к нему. */
export function writeFailure(workspace, n, text) {
  const file = join(planDirOf(workspace), 'failures', `${NN(n)}.md`)
  writeFileAtomic(file, text.endsWith('\n') ? text : `${text}\n`)
  return `${PLAN_DIR}/failures/${NN(n)}.md`
}

/** JSONL-лог шага из потока событий (опционально, §5 logs). */
export function appendStepLog(workspace, n, record) {
  try {
    const dir = join(planDirOf(workspace), 'logs')
    ensureDir(dir)
    appendFileSync(join(dir, `${NN(n)}.jsonl`), `${JSON.stringify(record)}\n`, 'utf8')
  } catch {
    /* лог не должен ронять конвейер */
  }
}

/** Курсор: первый незакрытый шаг; `done` пропускаются (схема GSD, §5). */
export function findCursor(steps) {
  const index = steps.findIndex((step) => !TERMINAL_STATUSES.has(step.status))
  return index === -1 ? steps.length + 1 : steps[index].n
}

/** Возобновляемые статусы после рестарта: шаг был в работе → его надо перепринять (§12 M5). */
export function staleRunningStatuses(steps) {
  return steps.filter((step) => step.status === 'running' || step.status === 'verifying' || step.status === 'repairing')
}

/** Форматирует заголовок шаг-сессии (titleFormat `{n}/{N} · {title}`). */
export function formatTitle(state, step) {
  const total = state.steps.length
  const title = step.title ?? `Шаг ${step.n}`
  const format = typeof state.titleFormat === 'string' && state.titleFormat !== '' ? state.titleFormat : '{n}/{N} · {title}'
  return format
    .replace('{n}', String(step.n))
    .replace('{N}', String(total))
    .replace('{title}', title)
    .slice(0, 120)
}

/** Печать короткого отчёта состояния для инструментов (ограниченный вывод, §6). */
export function renderStateSummary(state) {
  // Пустая цель — нормальная форма плана, который начинается сразу с `%%1`;
  // печатать «» в кавычках значит врать читателю, что цель пустая строка осознанная.
  const objective = String(state.objective ?? '').trim() === '' ? 'цель не указана' : `«${state.objective}»`
  const lines = [
    `план \`${state.planId}\` · ${objective} · курс ${state.cursor}/${state.steps.length}` +
      (state.stopReason ? ` · остановлен: ${state.stopReason}` : ''),
    ...state.steps.map((step) => {
      const marks = Array.isArray(step.flags) && step.flags.length > 0 ? ` (${step.flags.join(', ')})` : ''
      const verify = step.verify ? `verify: ${step.verify}` : 'verify: -'
      const failure = step.failure ? ` · ${step.failure}` : ''
      const summary = step.summary ? ` · ${step.summary}` : ''
      return `  ${step.n}/${state.steps.length} ${step.title ?? 'без заголовка'} [${step.status}]${marks} · ${verify}${failure}${summary}`
    }),
  ]
  return lines.join('\n')
}

/** Хеш текста объявления (для `PLAN_TEXT_MISMATCH`, §2 требование доверия). */
export function textSha(text) {
  const normalized = String(text ?? '').replace(/\r\n/g, '\n').trim()
  // Детерминированный FNV-1a 64: достаточно для сравнения «сообщение дословно», без crypto-зависимостей.
  let h1 = 0x811c9dc5 >>> 0
  let h2 = 0x01000193 >>> 0
  for (let i = 0; i < normalized.length; i += 1) {
    const code = normalized.charCodeAt(i)
    h1 = Math.imul(h1 ^ (code & 0xff), 0x01000193) >>> 0
    h2 = Math.imul(h2 ^ ((code >> 8) & 0xff), 0x811c9dc5) >>> 0
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}:${normalized.length}`
}

/**
 * canonical `dsh-session:` URI: base64url от **JSON-строки** id.
 * DSH декодирует payload как `JSON.parse` и требует каноничности URI
 * (`dsh-session-reference/src/uri.ts:16-19, 26-41`), поэтому base64url сырого id
 * отбрасывается: `JSON.parse` падает на `stepflow-…`, и промпт шага умирает как
 * `SESSION_REFERENCE_INVALID_REFERENCE` («This turn failed»). Портативный бандл не
 * импортирует пакет DSH в рантайме, так что кодируем сами — тем же алгоритмом.
 */
export function sessionReferenceUri(sessionId) {
  const payload = Buffer.from(JSON.stringify(String(sessionId)), 'utf8').toString('base64url')
  return `dsh-session:${payload}`
}

/** canonical mention `@[label](dsh-session:<base64url(JSON-string)>)` (§4, README session-reference). */
export function sessionMention(label, sessionId) {
  const safeLabel = String(label ?? sessionId).replace(/[[\]]/g, '').trim()
  return `@[${safeLabel}](${sessionReferenceUri(sessionId)})`
}

// ── реестр планов вне пакета (§5: переживаемость после рестарта хоста) ──────

export function dshHome() {
  const configured = process.env.DSH_HOME
  if (typeof configured === 'string' && configured.trim() !== '') return configured.trim()
  return join(homedir(), '.dsh')
}

export function registryPath() {
  return join(dshHome(), 'stepflow', 'plans.json')
}

/** Временная папка для тестов реестра (тесты подменяют через env). */
function registryFile() {
  const override = process.env.STEPFLOW_REGISTRY_FILE
  if (typeof override === 'string' && override.trim() !== '') return override
  return registryPath()
}

export function readRegistry() {
  const file = registryFile()
  const raw = readJsonSafe(file)
  if (raw === null || !Array.isArray(raw.plans)) return { schema: 1, plans: [] }
  return raw
}

/** Синхронная пауза между повторами (общий буфер + Atomics.wait доступен в Node). */
function sleepSync(ms) {
  if (ms <= 0) return
  try {
    const shared = new Int32Array(new SharedArrayBuffer(4))
    Atomics.wait(shared, 0, 0, ms)
  } catch {
    const until = Date.now() + ms
    while (Date.now() < until) { /* пассивное ожидание: запасной путь без SharedArrayBuffer */ }
  }
}

const REGISTRY_RETRIES = 25

function registryRevision(registry) {
  return typeof registry.revision === 'number' ? registry.revision : 0
}

/**
 * Реестр - один JSON-файл на машину, и пишут его несколько процессов: `dsh web`
 * плюс CLI/headless-сессия, два профиля, два веб-хоста. Замер до починки: 4 процесса
 * по 8 записей -> в файле 8 записей из 32, три писателя падают на `renameSync`.
 * Потерянная запись = план не находится по сессии планировщика (`findPlanBySession`),
 * то есть после рестарта хоста этот план не возобновляется и `/stepflow-status` по
 * его сессии его не видит.
 *
 * `withRegistry` - оптимистичная CAS по полю `revision`: читаем, меняем, перечитываем;
 * если версия сдвинулась - повторяем с чистой перечитанной копией, и изменения
 * чужого процесса сливаются по `planId` (идемпотентная upsert-семантика). Ограниченная
 * серия повторов с джиттером закрывает и гонку rename (transient-ошибки записи), и
 * окно между проверкой версии и записью: если запись не появилась на диске, цикл
 * повторяется. Переносимой блокировки у JSON-файла нет - окно не равно нулю, оно
 * сокращено и самоисцеляется перечитыванием.
 */
const LOCK_STALE_MS = 15_000
const LOCK_TIMEOUT_MS = 5_000

/**
 * Эксклюзивный замок записи реестра: `fs.open(..., 'wx')` создаёт файл-замок
 * атомарно, второй писатель получает EEXIST и ждёт. Чужой замок старше
 * LOCK_STALE_MS снимается (владелец упал). Это единственный способ переносимо
 * исключить «последний писатель вытеснил чужие записи»: CAS с повторами снял
 * падения писателей, но при 8 конкурентах терял 34 записи из 80 (замер), потому
 * что окно между перечитыванием версии и rename остаётся всегда.
 *
 * Замок не получен за LOCK_TIMEOUT_MS - бросок (PlanRegistryBusyError) доходит до пользователя
 * («реестр занят другим процессом»), молча потерять запись плана хуже.
 */
function withRegistryLock(mutate, options = {}) {
  const file = registryFile()
  const lockPath = `${file}.lock`
  const timeoutMs = options.timeoutMs ?? LOCK_TIMEOUT_MS
  const deadline = Date.now() + timeoutMs
  let acquired = false
  for (;;) {
    try {
      ensureDir(dirname(lockPath))
      const fd = openSync(lockPath, 'wx')
      try {
        writeSync(fd, `${process.pid} ${new Date().toISOString()}`)
      } finally {
        closeSync(fd)
      }
      acquired = true
      break
    } catch (error) {
      if (error?.code !== 'EEXIST' && error?.code !== 'EPERM' && error?.code !== 'EACCES') throw error
      try {
        const stamp = statSync(lockPath)
        if (Date.now() - stamp.mtimeMs > LOCK_STALE_MS) unlinkSync(lockPath)
      } catch {
        // замка уже нет: попробуем создать снова
      }
      if (Date.now() > deadline) {
        throw new PlanRegistryBusyError(`реестр планов занят другим процессом: ${lockPath} (ждал ${timeoutMs} мс)`)
      }
      sleepSync(10 + Math.floor(Math.random() * 40))
    }
  }
  try {
    return mutate()
  } finally {
    try {
      unlinkSync(lockPath)
    } catch {
      // замок уже снят другим путём: нормальное завершение
    }
  }
}

export class PlanRegistryBusyError extends Error {
  constructor(message) {
    super(message)
    this.name = 'PlanRegistryBusyError'
    this.code = 'REGISTRY_BUSY'
  }
}

/**
 * Публичная запись реестра: эксклюзивный замок + оптимистичная CAS внутри.
 * Замер после починки: 8 писателей по 10 записей в один файл - 80 на диске, 12 по 12 - 144,
 * падения писателей нет (было: 46 из 80 и три падающих процесса до замка).
 */
function withRegistry(mutate, options = {}) {
  return withRegistryLock(() => withRegistryCas(mutate, options))
}
function withRegistryCas(mutate, { attempts = REGISTRY_RETRIES, verify = null } = {}) {
  const file = registryFile()
  let lastError
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const base = readRegistry()
    const baseRevision = registryRevision(base)
    const next = mutate(structuredClone(base))
    if (next === null) return base
    const fresh = readRegistry()
    if (registryRevision(fresh) !== baseRevision) {
      lastError = new RevisionConflict(baseRevision, registryRevision(fresh))
      sleepSync(5 + Math.floor(Math.random() * 25))
      continue
    }
    const candidate = { schema: 1, ...next, revision: baseRevision + 1, updatedAt: new Date().toISOString() }
    try {
      writeFileAtomic(file, `${JSON.stringify(candidate, null, 2)}\n`)
      if (verify === null) return candidate
      if (verify(readRegistry())) return candidate
      lastError = new RevisionConflict(baseRevision + 1, registryRevision(readRegistry()))
    } catch (error) {
      lastError = error
    }
    sleepSync(5 + Math.floor(Math.random() * 25))
  }
  throw lastError ?? new RevisionConflict(0, 0)
}

/** Записывает запись плана в реестр (idempotent по planId). */
export function registerPlan(entry) {
  const record = {
    planId: entry.planId,
    workspace: entry.workspace,
    statePath: entry.statePath ?? statePathOf(entry.workspace),
    plannerSessionId: entry.plannerSessionId ?? null,
    updatedAt: new Date().toISOString(),
  }
  withRegistry((registry) => {
    const index = registry.plans.findIndex((plan) => plan.planId === record.planId)
    if (index === -1) {
      registry.plans.push(record)
    } else {
      // Планировщика не затираем: пустой вход сохраняет записанного.
      record.plannerSessionId = record.plannerSessionId ?? registry.plans[index].plannerSessionId ?? null
      registry.plans[index] = { ...registry.plans[index], ...record }
    }
    return registry
  }, {
    verify: (registry) => registry.plans.some((plan) => plan.planId === record.planId),
  })
  return record
}

/** Plans, отсортированные по свежести; панель и возобновление берут их отсюда. */
export function listPlans() {
  return readRegistry()
    .plans.slice()
    .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
}

export function findPlanBySession(sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return null
  const plans = listPlans()
  const direct = plans.find((plan) => plan.plannerSessionId === sessionId)
  if (direct !== undefined) return direct
  // Шаг-сессия тоже должна находить свой план: сверяем по id шаговых сессий.
  for (const plan of plans) {
    const state = loadState(plan.workspace)
    if (state === null) continue
    const hit = state.steps.some((step) => step.sessionId === sessionId)
    if (hit) return plan
  }
  return null
}

/**
 * Чистит реестр от планов, чей файл состояния удалён (явное удаление воркспейса),
 * и от записей, чей state.json принадлежит другому плану. Архив завершённого плана
 * оставляет `statePath` указывать на текущий `state.json` воркспейса: в нём уже
 * лежит новый план, запись-«призрак» проходит проверку существования и при
 * возобновлении после рестарта обрабатывается «за» новый план — тот всплывает в
 * списке возобновлённых дважды, а старая сессия планировщика резолвится в новый план.
 */
export function pruneRegistry() {
  return withRegistry((registry) => {
    const kept = registry.plans.filter((plan) => {
      const file = plan.statePath ?? statePathOf(plan.workspace)
      if (!existsSync(file)) return false
      const raw = readJsonSafe(file)
      if (raw !== null && typeof raw.planId === 'string' && raw.planId !== plan.planId) return false
      return true
    })
    if (kept.length === registry.plans.length) return null
    return { ...registry, plans: kept }
  })
}
