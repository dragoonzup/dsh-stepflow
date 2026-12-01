/**
 * Конфигурация строки `stepflow` (дизайн §10) со значениями по умолчанию.
 * `Config`-схему через schemastery не экспортируем сознательно: профиль-установка
 * не даёт третьему плагину официальный пакет, поэтому значения валидируются
 * свободно (как в dsh-github-connect), а не схемой.
 */
export const DEFAULT_CONFIG = {
  marker: '%%',
  markerAliases: [],
  legacyAtAt: false,
  numbering: 'strict',
  maxSteps: 50,
  maxTurnsPerStep: 2,
  repairTriesMax: 1,
  onVerifyFail: 'record_and_continue',
  maxConsecutiveFailures: 3,
  verifyTimeoutSeconds: 600,
  tokenBudgetPlan: 0,
  maxReportChars: 16384,
  autoOpenSessionOnClick: true,
  requirePlanAck: false,
  titleFormat: '{n}/{N} · {title}',
  vcsMode: 'require_clean',
  stepPresetId: 'step-worker',
  sessionSource: 'create',
  poolSize: 0,
  publishLinks: true,
  // Окно ТИШИНЫ шаг-сессии: продлевается каждым её событием, а не стендовыми часами
  // промпта; seamMaxSeconds — потолок на шаг для активно работающей сессии (§16).
  seamTimeoutSeconds: 600,
  seamMaxSeconds: 7200,
  autoResumeAfterRestart: true,
  allowDirtyTree: false,
}

const clampInt = (value, min, max, fallback) => {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  const int = Math.trunc(n)
  if (int < min || int > max) return fallback
  return int
}

const boolOf = (value, fallback) => {
  if (value === undefined || value === null) return fallback
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') return !(value === 'false' || value === '0' || value === '')
  return Boolean(value)
}

const stringOf = (value, fallback) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback)

/**
 * Свободная валидация конфига строки ряда: известное имя и тип, значения вне
 * диапазона возвращаются к дефолту с предупреждением (не роняем активацию плагина).
 * @returns {{ config: object, warnings: string[] }}
 */
export function resolveConfig(raw) {
  const input = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const warnings = []
  const config = { ...DEFAULT_CONFIG }
  const warn = (text) => { if (!warnings.includes(text)) warnings.push(text) }

  config.marker = stringOf(input.marker, DEFAULT_CONFIG.marker)
  config.titleFormat = stringOf(input.titleFormat, DEFAULT_CONFIG.titleFormat)
  config.stepPresetId = stringOf(input.stepPresetId, DEFAULT_CONFIG.stepPresetId)
  config.onVerifyFail = input.onVerifyFail === 'stop' ? 'stop' : DEFAULT_CONFIG.onVerifyFail
  config.numbering = input.numbering === 'sequence' ? 'sequence' : 'strict'
  config.sessionSource = input.sessionSource === 'pool' ? 'pool' : 'create'
  config.vcsMode = input.vcsMode === 'off' ? 'off' : DEFAULT_CONFIG.vcsMode
  config.markerAliases = Array.isArray(input.markerAliases)
    ? input.markerAliases.filter((alias) => typeof alias === 'string' && alias.trim() !== '').map((alias) => alias.trim())
    : []
  config.legacyAtAt = boolOf(input.legacyAtAt, DEFAULT_CONFIG.legacyAtAt)
  config.requirePlanAck = boolOf(input.requirePlanAck, DEFAULT_CONFIG.requirePlanAck)
  config.autoOpenSessionOnClick = boolOf(input.autoOpenSessionOnClick, DEFAULT_CONFIG.autoOpenSessionOnClick)
  config.publishLinks = boolOf(input.publishLinks, DEFAULT_CONFIG.publishLinks)
  config.autoResumeAfterRestart = boolOf(input.autoResumeAfterRestart, DEFAULT_CONFIG.autoResumeAfterRestart)
  config.allowDirtyTree = boolOf(input.allowDirtyTree, DEFAULT_CONFIG.allowDirtyTree)
  config.maxSteps = clampInt(input.maxSteps, 1, 1000, DEFAULT_CONFIG.maxSteps)
  config.maxTurnsPerStep = clampInt(input.maxTurnsPerStep, 1, 8, DEFAULT_CONFIG.maxTurnsPerStep)
  config.repairTriesMax = clampInt(input.repairTriesMax, 0, 4, DEFAULT_CONFIG.repairTriesMax)
  config.maxConsecutiveFailures = clampInt(input.maxConsecutiveFailures, 0, 20, DEFAULT_CONFIG.maxConsecutiveFailures)
  config.verifyTimeoutSeconds = clampInt(input.verifyTimeoutSeconds, 1, 7200, DEFAULT_CONFIG.verifyTimeoutSeconds)
  config.seamTimeoutSeconds = clampInt(input.seamTimeoutSeconds, 1, 7200, DEFAULT_CONFIG.seamTimeoutSeconds)
  config.seamMaxSeconds = clampInt(input.seamMaxSeconds, 1, 86400, DEFAULT_CONFIG.seamMaxSeconds)
  config.tokenBudgetPlan = clampInt(input.tokenBudgetPlan, 0, Number.MAX_SAFE_INTEGER, DEFAULT_CONFIG.tokenBudgetPlan)
  config.maxReportChars = clampInt(input.maxReportChars, 1024, 1_000_000, DEFAULT_CONFIG.maxReportChars)
  config.poolSize = clampInt(input.poolSize, 0, 50, DEFAULT_CONFIG.poolSize)

  if (config.repairTriesMax >= config.maxTurnsPerStep) {
    warn(`repairTriesMax=${config.repairTriesMax} не даёт починки при maxTurnsPerStep=${config.maxTurnsPerStep}: починка выключена`)
    config.repairTriesMax = Math.max(0, config.maxTurnsPerStep - 1)
  }
  for (const key of Object.keys(input)) {
    if (!(key in DEFAULT_CONFIG)) warn(`неизвестное поле конфигурации \`${key}\` игнорируется`)
  }
  return { config, warnings }
}
