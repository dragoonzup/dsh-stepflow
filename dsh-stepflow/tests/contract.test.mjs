/**
 * Тесты контрактного слоя: двойная валидация отчёта step_done (§6),
 * фиксированный пролог §7 (стабильный по токенам, без пересказа сводок),
 * ремонтный тур, запись о поломке и анонс в чат планировщика.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  validateStepReport,
  buildPrologue,
  buildRepairPrompt,
  buildSummaryScaffold,
  buildFailureRecord,
  buildStepAnnouncement,
  boundVerifyOutput,
  STEP_REPORT_SCHEMA,
  MAX_VERIFY_ECHO_CHARS,
} from '../lib/contract.js'

const GOOD_REPORT = {
  status: 'done',
  summary: 'перенесены вызовы login и refresh, тесты обновлены',
  evidence: ['npm test: 42 passed', 'grep "v1" src/net.js → пусто'],
  verifyOutput: 'ok',
  touchedFiles: ['src/net.js', 'tests/net.test.js'],
}

test('STEP_REPORT_SCHEMA совпадает с §6: пять полей, status enum done|blocked', () => {
  assert.deepEqual(STEP_REPORT_SCHEMA.required, ['status', 'summary', 'evidence', 'verifyOutput', 'touchedFiles'])
  assert.deepEqual(STEP_REPORT_SCHEMA.properties.status.enum, ['done', 'blocked'])
})

test('валидный отчёт проходит двойную проверку (схема + нормализованные строки)', () => {
  const res = validateStepReport(GOOD_REPORT)
  assert.equal(res.ok, true, JSON.stringify(res.errors))
  assert.deepEqual(res.normalized.evidence, GOOD_REPORT.evidence)
})

test('отчёт проваливается: лишнее поле, не-нормализованные строки, неверный status', () => {
  const extra = validateStepReport({ ...GOOD_REPORT, note: 'x' })
  assert.equal(extra.ok, false)
  const untrimmed = validateStepReport({ ...GOOD_REPORT, summary: ' хвост ' })
  assert.equal(untrimmed.ok, false)
  const badStatus = validateStepReport({ ...GOOD_REPORT, status: 'complete' })
  assert.equal(badStatus.ok, false)
})

test('отчёт больше maxReportChars проваливается явно, а не подрезается', () => {
  const huge = { ...GOOD_REPORT, summary: 'x'.repeat(20000) }
  const res = validateStepReport(huge, 16384)
  assert.equal(res.ok, false)
  assert.match(res.errors.join(' '), /maxReportChars/)
})

test('blocked обязан привести доказательство', () => {
  const bare = validateStepReport({ ...GOOD_REPORT, status: 'blocked', verifyOutput: '', evidence: [] })
  assert.equal(bare.ok, false)
  const withProof = validateStepReport({ ...GOOD_REPORT, status: 'blocked', verifyOutput: 'нет доступа к registry', evidence: [] })
  assert.equal(withProof.ok, true)
})

test('prolog §7: цель, номер, cwd, пути, ссылки на сводки, mention предыдущего шага, поломки, verify, тело дословно', () => {
  const prologue = buildPrologue({
    objective: 'перевести сервис на API v2',
    total: 3,
    n: 2,
    title: 'Миграция',
    cwd: 'C:\\work\\repo',
    body: 'перенести вызовы\nи обновить тесты',
    prevSessionId: 'stepflow-2026-11-30-a1b2-1',
    summaries: ['.plan/summaries/01.md'],
    failures: ['.plan/failures/01.md'],
    roadmapPath: '.plan/ROADMAP.md',
    taskPath: '.plan/tasks/02.md',
    verifyCommand: 'npm test',
  })
  assert.ok(prologue.includes('шаг 2 из 3 плана «перевести сервис на API v2»'))
  assert.ok(prologue.includes('C:\\work\\repo'))
  assert.ok(prologue.includes('.plan/ROADMAP.md'))
  assert.ok(prologue.includes('.plan/tasks/02.md'))
  assert.ok(prologue.includes('.plan/summaries/01.md'))
  assert.ok(prologue.includes('@[Шаг 1](dsh-session:'))
  assert.ok(prologue.includes('.plan/failures/01.md'))
  assert.ok(prologue.includes('Не чини их молча и не расширяй объём'))
  assert.ok(prologue.includes('итог приёмки — его код возврата'))
  assert.ok(prologue.includes('Выполни: npm test'))
  assert.ok(prologue.includes('Вызови step_done'))
  assert.ok(prologue.includes('перенести вызовы\nи обновить тесты'), 'тело шага передано дословно')
})

test('prolog: без предыдущего шага, без поломки и без verify — компактный вариант и «verify нет»', () => {
  const prologue = buildPrologue({ objective: 'цель', total: 1, n: 1, title: null, cwd: '/tmp/x', body: 'тело', verifyCommand: null })
  assert.ok(!prologue.includes('dsh-session:'))
  assert.ok(!prologue.includes('Известные поломки'))
  assert.ok(prologue.includes('verify в этом шаге нет'))
  assert.ok(prologue.includes('Запиши .plan/summaries/01.md'))
})

test('пролог не пересказывает сводки: в тексте только пути (§7 правило экономии)', () => {
  const prologue = buildPrologue({ objective: 'цель', total: 2, n: 2, cwd: '/tmp/x', body: 'тело', summaries: ['.plan/summaries/01.md'] })
  assert.ok(prologue.includes('.plan/summaries/01.md'))
  assert.ok(!/Сводки предыдущих шагов: (?!\.plan)/.test(prologue))
})

test('ремонтный тур: команда приёмки, вывод, напоминание тела, запрет расширять объём', () => {
  const repair = buildRepairPrompt({ verifyCommand: 'npm test', verifyOutput: 'fail: 3 tests failed', stepBody: 'перенести вызовы', n: 2 })
  assert.ok(repair.includes('npm test'))
  assert.ok(repair.includes('fail: 3 tests failed'))
  assert.ok(repair.includes('не расширяя объём'))
  assert.ok(repair.includes('перенести вызовы'))
  assert.ok(repair.includes('step_done'))
})

test('boundVerifyOutput: короткий вывод без изменений, длинный — с явной отметкой пропуска', () => {
  const short = 'ok'
  assert.equal(boundVerifyOutput(short), short)
  const long = 'a'.repeat(MAX_VERIFY_ECHO_CHARS * 2)
  const bounded = boundVerifyOutput(long)
  assert.ok(bounded.length < long.length)
  assert.ok(bounded.includes('пропущено'))
})

test('сводка-скелет: три раздела (§5)', () => {
  const scaffold = buildSummaryScaffold({ n: 2, title: 'Миграция', objective: 'цель' })
  for (const section of ['Что сделано', 'Что проверено', 'Файлы']) assert.ok(scaffold.includes(section))
})

test('запись о поломке: что проверялось, вывод, файлы, git-опора и plan_retry (§5, §13.10)', () => {
  const record = buildFailureRecord({
    n: 2,
    title: 'Миграция',
    verifyCommand: 'npm test',
    verifyOutput: 'fail: 3 tests failed',
    reason: 'verify',
    detail: 'verify красный после починки',
    touchedFiles: ['src/net.js'],
    lastCommitSha: 'abc1234',
    exitCode: 1,
    flags: ['reportMissing'],
  })
  assert.ok(record.includes('что проверялось: `npm test`'))
  assert.ok(record.includes('fail: 3 tests failed'))
  assert.ok(record.includes('abc1234'))
  assert.ok(record.includes('src/net.js'))
  assert.ok(record.includes('reportMissing'))
  assert.ok(record.includes('plan_retry'))
  assert.ok(!/шаг принят|принят шаг|приёмка пройдена/i.test(record), 'запись о поломке не объявляет шаг принятым')
})

test('анонс в чат планировщика: строка статуса + canonical mention', () => {
  const text = buildStepAnnouncement({
    n: 2,
    total: 3,
    title: 'Миграция',
    status: 'done',
    sessionId: 'stepflow-2026-11-30-a1b2-2',
    detail: 'verify зелёный (код плагина)',
    flags: ['truncated'],
    verifyLine: 'verify: npm test → 0',
  })
  assert.ok(text.includes('шаг 2/3 Миграция → `done` (truncated)'))
  assert.ok(text.includes('@[Шаг 2](dsh-session:'))
  assert.ok(text.includes('verify зелёный'))
})
