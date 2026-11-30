/**
 * Контракт шаг-сессии (дизайн §6, §7): пролог, ремонтный тур, отчёт `step_done`,
 * записи о поломке и сводки. Чистые функции: плагин и тесты собирают один и тот же текст.
 *
 * Правило экономии (§7): пролог не пересказывает сводки, только даёт пути и ссылки —
 * каждый запуск оплачивает пролог заново.
 */
import { sessionMention } from './state.js'

/** Верхняя граница текста, который мы отправляем в шаг (вывод verify в ремонтном туре). */
export const MAX_VERIFY_ECHO_CHARS = 4000

/** Схема отчёта `step_done` (§6): вызывается шаг-сессией; валидация двойная. */
export const STEP_REPORT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    status: { type: 'string', enum: ['done', 'blocked'] },
    summary: { type: 'string' },
    evidence: { type: 'array', items: { type: 'string' } },
    verifyOutput: { type: 'string' },
    touchedFiles: { type: 'array', items: { type: 'string' } },
  },
  required: ['status', 'summary', 'evidence', 'verifyOutput', 'touchedFiles'],
}

const isNormalizedText = (value) => typeof value === 'string' && value.length > 0 && value === value.trim()
const isNormalizedList = (value) => Array.isArray(value) && value.every(isNormalizedText)

/**
 * Валидация отчёта шаг-сессии: схема + нормализованные строки + лимит `maxReportChars`
 * (по образцу ralph `maxHandoffChars = 16384`) с явным провалом, а не подрезанием.
 * @returns {{ ok: boolean, errors: string[], normalized: object|null, chars: number }}
 */
export function validateStepReport(report, maxReportChars = 16384) {
  const errors = []
  if (report === null || typeof report !== 'object' || Array.isArray(report)) {
    return { ok: false, errors: ['отчёт должен быть объектом'], normalized: null, chars: 0 }
  }
  const keys = Object.keys(report).sort().join(',')
  if (keys !== 'evidence,status,summary,touchedFiles,verifyOutput') {
    errors.push('отчёт должен содержать ровно status, summary, evidence, verifyOutput, touchedFiles')
  }
  if (report.status !== 'done' && report.status !== 'blocked') {
    errors.push('status обязан быть done или blocked')
  }
  if (!isNormalizedText(report.summary)) errors.push('summary обязан быть непустой нормализованной строкой')
  if (!isNormalizedList(report.evidence)) errors.push('evidence обязан быть списком непустых нормализованных строк')
  if (!isNormalizedList(report.touchedFiles)) errors.push('touchedFiles обязан быть списком непустых нормализованных строк')
  if (typeof report.verifyOutput !== 'string' || report.verifyOutput !== report.verifyOutput.trim()) {
    errors.push('verifyOutput обязан быть нормализованной строкой (пустая строка допустима)')
  }
  if (report.status === 'blocked' && !isNormalizedText(report.verifyOutput) && report.evidence.length === 0) {
    errors.push('blocked обязан содержать доказательство: непустой verifyOutput или хотя бы одну строку evidence')
  }
  const chars = JSON.stringify(report).length
  if (chars > maxReportChars) errors.push(`отчёт превышает maxReportChars (${chars} > ${maxReportChars})`)
  if (errors.length > 0) return { ok: false, errors, normalized: null, chars }
  return {
    ok: true,
    errors: [],
    chars,
    normalized: {
      status: report.status,
      summary: report.summary,
      evidence: [...report.evidence],
      verifyOutput: report.verifyOutput,
      touchedFiles: [...report.touchedFiles],
    },
  }
}

/**
 * Пролог шаг-сессии (§7, фиксированный и стабильный по токенам).
 * @param {object} input {
 *   state, step, cwd, prevSessionId|null, summaries: string[], failures: string[],
 *   roadmapPath, taskPath, summaryPath, verifyCommand|null, planId, total
 * }
 */
export function buildPrologue(input) {
  const {
    objective, total, n, title, cwd,
    prevSessionId = null,
    summaries = [],
    failures = [],
    roadmapPath = '.plan/ROADMAP.md',
    taskPath = null,
    summaryPath = `.plan/summaries/${String(input.n).padStart(2, '0')}.md`,
    verifyCommand = null,
  } = input
  const lines = [
    `Ты — шаг ${n} из ${total} плана «${objective}». Рабочий каталог: ${cwd}. Авторитет — файлы и git.`,
    'Тело шага ниже — дословное требование пользователя.',
    `Прочитай: AGENTS.md (если есть), ${roadmapPath}${taskPath ? `, ${taskPath}` : ''}.`,
  ]
  if (summaries.length > 0) lines.push(`Сводки предыдущих шагов: ${summaries.join(', ')}.`)
  if (prevSessionId) lines.push(`Ссылка на сессию предыдущего шага: ${sessionMention(`Шаг ${n - 1}`, prevSessionId)}.`)
  if (failures.length > 0) {
    lines.push(`Известные поломки предыдущих шагов: ${failures.join(', ')}. Не чини их молча и не расширяй объём — они зафиксированы.`)
  }
  lines.push(
    'Режим: полная автономия в воркспейсе, подтверждения инструментов внутри воркспейса не запрашиваются.',
    '`verify` запускает плагин вне вашей сессии: итог приёмки — его код возврата; ваш собственный прогон в помощь, но не приёмка.',
    'Завершение: выполни ровно тело шага; не редактируй .plan/state.json.',
  )
  lines.push(verifyCommand
    ? `Выполни: ${verifyCommand}. Запиши ${summaryPath}. Вызови step_done с отчётом.`
    : `verify в этом шаге нет: модуль останется непроверенным. Запиши ${summaryPath}. Вызови step_done с отчётом.`)
  lines.push('')
  lines.push(`--- тело шага ${n}${title ? ` (${title})` : ''} ---`)
  lines.push(input.body ?? '')
  return lines.join('\n')
}

/** Подрезка вывода verify для ремонтного тура: ограниченный вывод, критичное — до действия. */
export function boundVerifyOutput(text, maxChars = MAX_VERIFY_ECHO_CHARS) {
  const value = String(text ?? '')
  if (value.length <= maxChars) return value
  const head = value.slice(0, Math.floor(maxChars * 0.6))
  const tail = value.slice(value.length - Math.floor(maxChars * 0.4))
  return `${head}\n… [пропущено ${value.length - head.length - tail.length} символов] …\n${tail}`
}

/** Ремонтный тур (§8): один на шаг, объём не расширяем. */
export function buildRepairPrompt(input) {
  const { verifyCommand, verifyOutput, stepBody, n } = input
  return [
    `Шаг ${n}: \`verify\` провален — почини проверку, не расширяя объём.`,
    `Команда приёмки: ${verifyCommand}`,
    'Критично: не добавляй новых требований, не трогай чужие модули, не редактируй .plan/state.json.',
    'Вывод проверки (обрезан при необходимости):',
    '```',
    boundVerifyOutput(verifyOutput),
    '```',
    'Тело шага (напоминание):',
    String(stepBody ?? '').trim(),
    '',
    'Исправь причину провала так, чтобы та же команда стала зелёной, обнови сводку и вызови step_done с отчётом.',
  ].join('\n')
}

/** Скелет сводки (§5 summaries): что сделано, что проверено, какие файлы тронуты. */
export function buildSummaryScaffold(input) {
  const { n, title, objective } = input
  return [
    `# Сводка шага ${n}${title ? `: ${title}` : ''}`,
    '',
    `План: ${objective}`,
    '',
    '## Что сделано',
    '',
    '- ',
    '## Что проверено',
    '',
    '- ',
    '## Файлы',
    '',
    '- ',
    '',
  ].join('\n')
}

/**
 * Запись о поломке (§5 failures): что проверялось, вывод `verify`, затронутые файлы —
 * источник для пролога следующего шага и для `plan_retry`. VCS-опора (§13.10):
 * откат предлагается, решение за пользователем; статус от этого не становится принятым.
 */
export function buildFailureRecord(input) {
  const { n, title, verifyCommand, verifyOutput, reason, detail, touchedFiles = [], lastCommitSha = null, flags = [] } = input
  const lines = [
    `# Поломка шага ${n}${title ? `: ${title}` : ''}`,
    '',
    `- причина: \`${reason}\`${flags.length > 0 ? ` · пометки: ${flags.join(', ')}` : ''}`,
    `- что проверялось: \`${verifyCommand ?? 'verify не задавался'}\``,
    `- код возврата: ${String(input.exitCode ?? 'n/a')}${input.timedOut === true ? ' (таймаут)' : ''}`,
    detail ? `- подробности: ${detail}` : null,
    lastCommitSha ? `- опора для отката: последний принятый коммит \`${lastCommitSha}\` (\`git restore .\` до него — решение за вами)\`` : '- git-опоры нет: воркспейс не репозиторий или коммитов не было',
    '',
    '## Вывод проверки',
    '',
    '```',
    boundVerifyOutput(verifyOutput),
    '```',
    '',
    '## Затронутые файлы',
    '',
    touchedFiles.length > 0 ? touchedFiles.map((file) => `- ${file}`).join('\n') : '- (шаг не сообщил список; см. `git status`)',
    '',
    'Шаг помечен `failed`, конвейер идёт дальше. Починка модуля — отдельно по `plan_retry`.',
    '',
  ].filter((line) => line !== null)
  return lines.join('\n')
}

/** Текст, который публикуется в чате планировщика (§3.11): ссылка + одна строка итога. */
export function buildStepAnnouncement(input) {
  const { n, total, title, status, sessionId, detail, flags = [], verifyLine = null } = input
  const mark = flags.length > 0 ? ` (${flags.join(', ')})` : ''
  const verifyPart = verifyLine ? ` · ${verifyLine}` : ''
  return [
    `stepflow: шаг ${n}/${total} ${title ?? ''} → \`${status}\`${mark}${verifyPart}`,
    `${sessionMention(`Шаг ${n}`, sessionId)}`,
    detail ? detail : null,
  ].filter((line) => line !== null && line !== '').join('\n')
}
