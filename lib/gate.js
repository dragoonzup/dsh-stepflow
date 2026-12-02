/**
 * Гейт приёмки шага (дизайн §8, версия v1.1): чистая функция, без ввода-вывода.
 * Приёмку считает ПЛАГИН по коду возврата `verify`; вывод шаг-сессии в step_done —
 * справка, не основание (§13.7).
 *
 * Таблица решений (§8 v1.1):
 *   completed   | зелёный (код плагина)             | done        ⇒ следующий шаг
 *   completed   | команды verify нет                | unverified  ⇒ следующий шаг, чинится позже по plan_retry
 *   completed   | красный, починка не израсходована | repair: один ремонтный тур в ту же сессию
 *   completed   | красный после починки             | failed: фиксация ⇒ следующий шаг
 *   blocked     | любой                             | halted 'blocked'
 *   error       | любой                             | failed с кодом и сообщением ⇒ фиксация ⇒ следующий шаг
 *   aborted     | любой                             | halted 'paused' (ручная остановка = ваше решение)
 *   max-tokens  | зелёный                           | done + flag 'truncated'
 *   max-tokens  | красный                           | ремонтный тур; после починки — фиксация и продолжение
 *   completed без step_done, зелёный                | done + flag 'reportMissing'
 *
 * Тормоза v1: maxTurnsPerStep = 2 (шаг + одна починка), maxConsecutiveFailures = 3
 * (три `failed` подря́д ⇒ план встаёт с stopReason; `unverified` в счётчик не входит).
 */

export const GATE_ACTIONS = ['done', 'unverified', 'repair', 'failed', 'halt']

/** `verify` зелёный? Отсутствие команды — не провал: отдельный статус `unverified`. */
export function verifyIsGreen(verifyCommand, verifyResult) {
  if (verifyCommand === null || verifyCommand === undefined || verifyCommand === '') return null
  if (verifyResult === null || verifyResult === undefined) return false
  if (verifyResult.timedOut === true) return false
  return verifyResult.exitCode === 0
}

/**
 * @param {object} input {
 *   reason: строка TurnEndReason.kind,
 *   error?: {code, message} для reason==='error',
 *   abortKind?: строка для reason==='aborted',
 *   verifyCommand: string|null,
 *   verifyResult: {exitCode, timedOut, output}|null (null = verify не запускался),
 *   report: валидный отчёт step_done|null (справка),
 *   repairTries: число использованных починок,
 *   repairTriesMax: 1,
 *   turnsUsed: сколько туров израсходовано на шаг (включая текущий),
 *   maxTurnsPerStep: 2,
 *   reportMissing: bool,
 *   outcomeDetail: строка из `turn/end`/шовной причины — её нельзя терять: «blocked»
 *   без пояснения в `.plan/state.json` означает «плаксу смотрим в логи», а не причину.
 * }
 * @returns {{ action: string, status: string|null, flags: string[], reason: string,
 *             detail: string, halt: string|null, sendRepair: boolean }}
 */
export function decide(input) {
  const {
    reason,
    error = null,
    abortKind = null,
    verifyCommand = null,
    verifyResult = null,
    repairTries = 0,
    repairTriesMax = 1,
    turnsUsed = 1,
    maxTurnsPerStep = 2,
    reportMissing = false,
    outcomeDetail = null,
  } = input

  const hasVerify = verifyCommand !== null && verifyCommand !== undefined && verifyCommand !== ''
  const green = verifyIsGreen(verifyCommand, verifyResult)
  const flags = []
  if (reportMissing) flags.push('reportMissing')
  // Причина шва («молчит 600 с», «потолок исчерпан», «aborted: user») доходит до
  // `.plan/state.json` в `detail`; без неё halt неотличим от заглушки.
  const seamNote = typeof outcomeDetail === 'string' && outcomeDetail.trim() !== '' ? ` Причина шва: ${outcomeDetail.trim()}.` : ''

  const repairBudgetLeft = repairTries < repairTriesMax && turnsUsed < maxTurnsPerStep

  const repair = (detailBasis) => ({
    action: 'repair',
    status: 'repairing',
    flags,
    reason: 'verify',
    detail: `${detailBasis}; отправлен один ремонтный тур «почини проверку, не расширяя объём».`,
    halt: null,
    sendRepair: true,
  })

  switch (reason) {
    case 'completed': {
      if (!hasVerify) {
        return {
          action: 'unverified',
          status: 'unverified',
          flags,
          reason: 'no_verify',
          detail: 'модуль закрыт, приёмки нет (у шага нет команды verify) ⇒ следующий шаг; чинится позже по plan_retry.',
          halt: null,
          sendRepair: false,
        }
      }
      if (green === true) {
        return { action: 'done', status: 'done', flags, reason: 'verify', detail: 'verify зелёный (код плагина) ⇒ следующий шаг.', halt: null, sendRepair: false }
      }
      if (repairBudgetLeft) return repair(`verify красный (код ${String(verifyResult?.exitCode ?? 'unknown')})`)
      return {
        action: 'failed',
        status: 'failed',
        flags,
        reason: 'verify',
        detail: 'verify красный после починки ⇒ фиксация .plan/failures и следующий шаг; модуль остаётся починяемым по plan_retry.',
        halt: null,
        sendRepair: false,
      }
    }
    case 'max-tokens': {
      flags.push('truncated')
      if (!hasVerify || green === true) {
        return { action: 'done', status: 'done', flags, reason: 'max-tokens', detail: 'max-tokens при зелёном verify ⇒ done с пометкой truncated.', halt: null, sendRepair: false }
      }
      if (repairBudgetLeft) return repair('max-tokens при красном verify')
      return { action: 'failed', status: 'failed', flags, reason: 'max-tokens', detail: 'max-tokens, verify красный после починки ⇒ фиксация и продолжение.', halt: null, sendRepair: false }
    }
    case 'blocked':
      return { action: 'halt', status: 'blocked', flags, reason: 'blocked', detail: `шаг ждёт вас: конвейер встал.${seamNote}`, halt: 'blocked', sendRepair: false }
    case 'aborted':
      return { action: 'halt', status: 'aborted', flags, reason: 'aborted', detail: `шаг остановлен вручную (${String(abortKind ?? 'user')}) — план в paused, плагин ничего не создаёт и не решает.${seamNote}`, halt: 'paused', sendRepair: false }
    case 'error': {
      const code = error?.code ?? 'UNKNOWN'
      const message = error?.message ?? ''
      return { action: 'failed', status: 'failed', flags, reason: 'error', detail: `turn/end error ${code}: ${message} ⇒ фиксация ⇒ следующий шаг.`, halt: null, sendRepair: false }
    }
    case 'interrupted':
    case 'forked':
      // Осиротевший тур после краха (interrupted) и форк-сиды (forked) — не приёмка:
      // решаем по факту verify, починку не назначаем.
      if (green === true) {
        return { action: 'done', status: 'done', flags: [...flags, 'turnUnstable'], reason: String(reason), detail: `turn/end ${String(reason)} при зелёном verify ⇒ done с пометкой turnUnstable.`, halt: null, sendRepair: false }
      }
      return { action: 'failed', status: 'failed', flags: [...flags, 'turnUnstable'], reason: String(reason), detail: `turn/end ${String(reason)} без зелёного verify ⇒ фиксация; шаг починяем отдельно.`, halt: null, sendRepair: false }
    default:
      return { action: 'failed', status: 'failed', flags, reason: String(reason ?? 'unknown'), detail: `неизвестная причина завершения ${String(reason)} ⇒ фиксация.${seamNote}`, halt: null, sendRepair: false }
  }
}

/**
 * Потолок подряд идущих `failed` (§8): три ⇒ план встаёт. `unverified` — не поломка,
 * в счётчик не входит.
 */
export function consecutiveFailureHalt(steps, maxConsecutiveFailures = 3) {
  if (!(maxConsecutiveFailures > 0)) return null
  let streak = 0
  for (const step of steps) {
    if (step.status === 'failed') streak += 1
    else if (step.status === 'unverified') continue
    else streak = 0
    if (streak >= maxConsecutiveFailures) {
      return {
        stopReason: 'consecutive_failures',
        detail: `${streak} шагов failed подряд (потолок ${maxConsecutiveFailures}) — конвейер остановлен, чтобы не строить этажи на треснувшем фундаменте.`,
      }
    }
  }
  return null
}

/**
 * Бюджет токенов на план и потолок шагов: тормоза v1 (§8).
 *
 * Честно о токен-тормозе: он читает `step.tokensIn/tokensOut`, а приходят они только
 * из отчёта `step_done`; схема отчёта (contract.js, `additionalProperties: false`)
 * токены не носит, и драйвер пишет туда `null`. Значит `tokenBudgetPlan` в v1 не
 * срабатывает никогда — включайте его, только когда плагин начнёт брать токены из
 * состояния сессии. `maxSteps` работает всегда.
 */
export function budgetHalt(state, config) {
  const tokenBudget = Number(config.tokenBudgetPlan) > 0 ? Number(config.tokenBudgetPlan) : 0
  if (tokenBudget > 0) {
    let used = 0
    for (const step of state.steps) used += (step.tokensIn ?? 0) + (step.tokensOut ?? 0)
    if (used > tokenBudget) {
      return { stopReason: 'token_budget', detail: `израсходовано ${used} токенов, бюджет плана ${tokenBudget} ⇒ остановка.` }
    }
  }
  const maxSteps = Number(config.maxSteps) > 0 ? Number(config.maxSteps) : 50
  if (state.steps.length > maxSteps) {
    return { stopReason: 'max_steps', detail: `шагов ${state.steps.length}, потолок maxSteps=${maxSteps} ⇒ остановка.` }
  }
  return null
}
