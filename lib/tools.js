/**
 * Инструменты модели (§6): план строит планировщик, приёмку решает плагин.
 *
 * Определения пишутся руками (без `defineTool` и без импортов `@deepseek-ai/*`):
 * профиль-установка третьему плагину официальные пакеты не даёт — тот же приём,
 * что в dsh-github-connect. Форма `parameters` — карта полей, как в dsh-tools.
 *
 * Ошибки — бросок с кодом в тексте (`PLAN_ALREADY_ACTIVE: …`): модель видит код
 * и следует правилу, а молча «симулировать» приёмку не может (§6, §13.7).
 */
import { validateStepReport } from './contract.js'
import { findPlanBySession, loadState } from './state.js'

const TOOL_OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      text: { type: 'string', description: 'Человекочитаемый ответ инструмента.' },
      isError: { type: 'boolean', description: 'Признак ошибки (кода) в ответе.' },
    },
    required: ['text'],
  },
  render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
}

const codeError = (code, message) => {
  const error = new Error(`${code}: ${message}`)
  error.code = code
  return error
}

/**
 * Признак «объявить и ждать» (`ack`) из аргумента инструмента. Значение приходит
 * по-разному: настоящий boolean, строка с регистром из Web-композера (`'True'`),
 * число (`1`), модельные вариации (`'yes'`, `'да'`). Прежняя строгая сверка
 * `args.ack === true` на `'True'` давала молчаливый запуск конвейера там, где
 * планировщик просил план «объявить и подтвердить». Отрицание принимается только
 * явное; пустота и мусор — это «не просили», то есть false.
 */
export function acknowledgeRequested(value) {
  if (value === true || value === 1) return true
  if (typeof value !== 'string') return false
  const norm = value.trim().toLowerCase()
  return norm === 'true' || norm === '1' || norm === 'yes' || norm === 'y' || norm === 'да'
}

/**
 * Регистрация инструментов планировщика и шаг-исполнителя.
 * @param {object} ctx контекст плагина
 * @param {object} service сервис планов (lib/plans.js)
 * @param {object} deps живые швы (lib/seams.js)
 * @param {() => object} getConfig текущая конфигурация строки ряда
 */
export function registerStepflowTools(ctx, service, deps, getConfig) {
  const workspaceOf = (exec) => {
    const session = exec?.agent?.session
    const cwd = ctx.workingDirectory?.get(session)
    if (typeof cwd !== 'string' || cwd === '') throw codeError('PLAN_NOT_FOUND', 'не удалось определить рабочий каталог вызывающей сессии')
    return { cwd, session }
  }

  const stepOfSession = (sessionId) => {
    const entry = findPlanBySession(sessionId)
    if (entry === null) return null
    const state = loadState(entry.workspace)
    if (state === null) return null
    const step = state.steps.filter((s) => s.sessionId === sessionId).at(-1)
    if (step === undefined) return null
    return { workspace: entry.workspace, planId: state.planId, step, state }
  }

  const defs = [
    {
      name: 'plan_declare',
      description: 'Строит план из текста планировщика с маркерами %%N и запускает конвейер: каждый шаг — отдельная сессия, приёмка по verify. Текст должен совпадать с одним из последних прямых сообщений человека этой сессии.',
      parameters: {
        text: { type: 'string', required: true, description: 'Полный текст плана: цель + строки «%%N Заголовок: тело шага», опционально `verify: команда` в конце тела.' },
        ack: { type: 'boolean', description: 'true — объявить план и не запускать: он будет ждать подтверждения plan_resume.' },
      },
      output: TOOL_OUTPUT,
      async execute(args, exec) {
        const { cwd, session } = workspaceOf(exec)
        const text = String(args?.text ?? '')
        if (text.trim() === '') throw codeError('PLAN_MARKER_INVALID', 'text пуст')
        if (!service.verifyDeclaredText(session?.id, text)) {
          throw codeError('PLAN_TEXT_MISMATCH', 'PLAN_TEXT_MISMATCH: текст плана не совпадает ни с одним из последних сообщений человека в этой сессии. plan_declare принимает только то, что сказал человек, дословно.')
        }
        // ack доходит и настоящим boolean, и строкой, и числом: строгий кодек инструмента
        // не гарантирован, а Web-композер маршалирует параметр как строку с регистром
        // (`'True'`, `'YES'`). Прежняя сверка `args.ack === true` на `'True'` давала
        // молчаливый запуск конвейера там, где планировщик просил план «объявить и ждать».
        const ack = acknowledgeRequested(args?.ack)
        const result = await service.declare({ workspace: cwd, text, plannerSessionId: session?.id, ack, source: 'tool:plan_declare' })
        return { text: result.text }
      },
    },
    {
      name: 'plan_status',
      description: 'Показывает состояние плана: шаги, статусы, курсор, сводки и поломки (текст из .plan/state.json).',
      parameters: {
        planId: { type: 'string', description: 'Необязательный id плана; по умолчанию план этого воркспейса.' },
      },
      output: TOOL_OUTPUT,
      async execute(args, exec) {
        const { cwd } = workspaceOf(exec)
        const result = await service.status({ workspace: cwd, planId: args?.planId })
        return { text: result.text }
      },
    },
    {
      name: 'plan_stop',
      description: 'Останавливает конвейер по вашей команде: план уходит в paused, новые сессии не создаются. Продолжение — plan_resume с вашими указаниями.',
      parameters: {
        planId: { type: 'string', description: 'Необязательный id плана.' },
        reason: { type: 'string', description: 'Причина остановки (попадает в lastNote состояния).' },
      },
      output: TOOL_OUTPUT,
      async execute(args, exec) {
        const { cwd } = workspaceOf(exec)
        const result = await service.stop({ workspace: cwd, reason: args?.reason, planId: args?.planId })
        return { text: result.text }
      },
    },
    {
      name: 'plan_resume',
      description: 'Снимает paused/awaiting_ack/blocked и продолжает план с курса; снимает также статусы aborted/blocked у шагов.',
      parameters: {
        planId: { type: 'string', description: 'Необязательный id плана.' },
      },
      output: TOOL_OUTPUT,
      async execute(args, exec) {
        const { cwd } = workspaceOf(exec)
        const result = await service.resume({ workspace: cwd, planId: args?.planId })
        return { text: result.text }
      },
    },
    {
      name: 'plan_retry',
      description: 'Повторяет шаг из терминального статуса (failed/unverified/done/skipped/blocked/aborted) в чистой сессии stepflow-<planId>-<n>-r<k>; в пролог попадают задача шага и последний отчёт.',
      parameters: {
        n: { type: 'number', required: true, description: 'Номер шага (маркер %%N).' },
        note: { type: 'string', description: 'Что вы исправили (попадает в журнал шага и в ремонтный пролог).' },
        planId: { type: 'string', description: 'Необязательный id плана.' },
      },
      output: TOOL_OUTPUT,
      async execute(args, exec) {
        const { cwd } = workspaceOf(exec)
        const result = await service.retry({ workspace: cwd, n: args?.n, note: args?.note, planId: args?.planId })
        return { text: result.text }
      },
    },
    {
      name: 'plan_pool',
      description: 'Создаёт болванки сессий для пути sessionSource=pool (экономия на create внутри шага); пул привязан к плану воркспейса.',
      parameters: {
        size: { type: 'number', required: true, description: 'Сколько болванок создать (0-50).' },
      },
      output: TOOL_OUTPUT,
      async execute(args, exec) {
        const { cwd } = workspaceOf(exec)
        const result = await service.pool({ workspace: cwd, size: args?.size })
        return { text: result.text }
      },
    },
    {
      name: 'step_done',
      description: 'Шаг-исполнитель сообщает итог работы: status done|blocked, сводку, доказательства, вывод verify и тронутые файлы. Это СПРАВКА для плагина: приёмку решает код возврата verify, а не этот вызов.',
      parameters: {
        status: { type: 'string', required: true, enum: ['done', 'blocked'], description: 'done — работа закончена; blocked — нечем продолжать (нужно доказательство в verifyOutput).' },
        summary: { type: 'string', required: true, description: 'Что сделано (попадёт в .plan/summaries/NN.md). Без ведущих/конечных пробелов.' },
        evidence: { type: 'array', required: true, items: { type: 'string' }, description: 'Доказательства: команды и наблюдения (обязательно при status=blocked).' },
        verifyOutput: { type: 'string', required: true, description: 'Последние строки вывода проверки (для blocked — доказательство невозможности).' },
        touchedFiles: { type: 'array', required: true, items: { type: 'string' }, description: 'Относительные пути тронутых файлов (для git-опоры отката).' },
      },
      output: TOOL_OUTPUT,
      async execute(args, exec) {
        const sessionId = exec?.agent?.session?.id
        const found = stepOfSession(sessionId)
        if (found === null) {
          return { text: 'STEP_NOT_FOUND: эта сессия не является шаг-сессией плана stepflow — step_done доступен только исполнителю шага.', isError: true }
        }
        const report = {
          status: args?.status,
          summary: args?.summary,
          evidence: args?.evidence,
          verifyOutput: args?.verifyOutput,
          touchedFiles: args?.touchedFiles,
        }
        const cfg = getConfig()
        const validated = validateStepReport(report, cfg.maxReportChars)
        if (validated.ok !== true) {
          return { text: `PLAN_REPORT_INVALID: ${validated.errors.join('; ')} — вызови step_done заново с исправленными полями (приёмку решает verify, отчёт должен пройти форму).`, isError: true }
        }
        deps.writeStepReport(found.workspace, found.step.n, validated.normalized)
        const summaryPath = found.state.steps.find((s) => s.n === found.step.n)?.summary
        const lines = [
          `отчёт шага ${found.step.n} записан (${found.planId}).`,
          'приёмку решает плагин по коду возврата verify — не объявляй шаг принятым.',
          summaryPath ? `сводка уже есть: ${summaryPath}` : `сводку запиши сам в .plan/summaries/${String(found.step.n).padStart(2, '0')}.md (три раздела: что сделано, что проверено, файлы).`,
        ]
        return { text: lines.join('\n') }
      },
    },
  ]

  const disposers = []
  for (const def of defs) {
    const handle = ctx.tools.register(def)
    disposers.push(typeof handle === 'function' ? handle : () => ctx.tools?.unregister?.(def.name))
  }
  return () => {
    for (const dispose of disposers) {
      try { dispose() } catch { /* очистка не должна ронять выгрузку */ }
    }
  }
}
