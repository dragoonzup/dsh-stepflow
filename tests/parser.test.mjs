/**
 * Тесты парсера по таблице §2 и мобильному контракту §2.1.
 * Запуск: `npm test` / `node --test` (из каталога пакета); путь-каталог (`node --test tests/`)
 * на Node ≥ 22 не работает — трактуйте путь как файл, а не как каталог.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { parsePlan, extendPlan, hasMarker, isDirectHumanMessage, textOfUserMessage } from '../lib/parser.js'

const CANONICAL = [
  'Goal: move the service to API v2. %%1 Recon: list the API calls in src/net.js.',
  '%%2 Migration: port the calls to v2 and update the tests, verify: npm test.',
  '%%3 Removal: drop the v1 branches, update README, verify: npm test',
].join('\n')

test('канонический пример (§2.1): цель + три шага с titles и verify', () => {
  const result = parsePlan(CANONICAL)
  assert.equal(result.ok, true, JSON.stringify(result.errors))
  assert.equal(result.objective, 'move the service to API v2')
  assert.equal(result.steps.length, 3)
  assert.deepEqual(result.steps.map((s) => s.n), [1, 2, 3])
  assert.equal(result.steps[0].title, 'Recon')
  assert.equal(result.steps[0].body, 'list the API calls in src/net.js.')
  assert.equal(result.steps[0].verify, null)
  assert.equal(result.steps[1].title, 'Migration')
  assert.equal(result.steps[1].verify, 'npm test')
  assert.ok(result.steps[1].body.includes('update the tests'))
  assert.equal(result.steps[2].title, 'Removal')
  assert.equal(result.steps[2].verify, 'npm test')
})

test('заголовок с точкой внутри снимается формой `Title: rest` (найдено e2e-тестом конвейера)', () => {
  const text = 'Цель: собрать файл.\n\n%%1 Создать note.txt: Создай файл note.txt со строкой hello.\nverify: node -e "process.exit(0)"\n'
  const result = parsePlan(text)
  assert.equal(result.ok, true, JSON.stringify(result.errors))
  assert.equal(result.steps.length, 1)
  assert.equal(result.steps[0].title, 'Создать note.txt', 'точка в заголовке не ломает форму Title: rest')
  assert.match(result.steps[0].body, /Создай файл note\.txt/)
  assert.equal(result.steps[0].verify, 'node -e "process.exit(0)"')
})

test('тело без двоеточия заголовком не считается; длинный заголовок не снимается', () => {
  const noColon = parsePlan('Цель: x\n\n%%1 Примечание. Дальше текст.\n')
  assert.equal(noColon.steps[0].title, null)
  const longTitle = parsePlan(`Цель: x\n\n%%1 ${'а'.repeat(90)}: тело.\n`)
  assert.equal(longTitle.steps[0].title, null, 'заголовок длиннее потолка не снимается')
})

test('маркеры работают в одну строку без переносов (§2.1)', () => {
  const text = 'Цель: переехать на v2. %%1 Разведка: список вызовов. %%2 Миграция: перенести вызовы, verify: npm test'
  const result = parsePlan(text)
  assert.equal(result.ok, true)
  assert.equal(result.steps.length, 2)
  assert.equal(result.steps[0].title, 'Разведка')
  assert.equal(result.steps[1].verify, 'npm test')
})

test('`%%10Migration` = шаг 10 с телом Migration, разделитель после цифр не нужен', () => {
  const result = parsePlan('Шаги. %%10Migration', { numbering: 'sequence' })
  assert.equal(result.ok, true)
  assert.equal(result.steps[0].requested ?? result.steps[0].n, 10)
  assert.equal(result.steps[0].body, 'Migration')
})

test('цифры считываются жадно: `%%10` = шаг 10, а не два шага', () => {
  const result = parsePlan('цель. %%10 Десятий шаг', { numbering: 'sequence' })
  assert.equal(result.ok, true)
  assert.equal(result.steps.length, 1)
  assert.equal(result.steps[0].requested, 10)
})

test('`%%` без цифр = предупреждение, шаг не создаётся', () => {
  const result = parsePlan('проверка на %% опечатку')
  assert.equal(result.ok, false)
  assert.ok(result.errors.some((e) => e.code === 'PLAN_NO_MARKERS'))
  assert.ok(result.warnings.some((w) => w.code === 'MARKER_WITHOUT_DIGITS'))
})

test('одинарный `%` и `50%%` без цифр маркерами не становятся', () => {
  const result = parsePlan('Нас интересует 100% покрытие и 50%% роста. Работа. %%1 Первый шаг: сделать дело')
  assert.equal(result.ok, true)
  assert.equal(result.steps.length, 1)
  assert.equal(result.steps[0].n, 1)
  assert.ok(result.objective.includes('100%'))
  assert.ok(result.objective.includes('50%%'))
})

test('strict: дубль номера = PLAN_MARKER_INVALID с позицией и следующим свободным номером', () => {
  const result = parsePlan('цель. %%1 Первый. %%1 Снова первый')
  assert.equal(result.ok, false)
  const error = result.errors.find((e) => e.code === 'PLAN_MARKER_INVALID')
  assert.ok(error, 'ожидалась типизированная ошибка')
  assert.equal(error.step, 1)
  assert.equal(typeof error.position, 'number')
  assert.equal(error.nextFree, 2)
  assert.equal(result.steps.length, 0, 'план не создаётся')
})

test('strict: пропуск номера = ошибка с подсказкой следующего свободного номера', () => {
  const result = parsePlan('цель. %%1 Первый. %%3 Третий без второго')
  assert.equal(result.ok, false)
  const error = result.errors.find((e) => e.code === 'PLAN_MARKER_INVALID')
  assert.equal(error.nextFree, 2)
})

test('strict: план не создаётся и при убывающей нумерации', () => {
  const result = parsePlan('цель. %%2 Второй. %%1 Первый')
  assert.equal(result.ok, false)
})

test('sequence: каждая `%%` = шаг по порядку, номер — подсказка (предупреждение)', () => {
  const result = parsePlan('цель. %%7 Семой назван. %%3 Третий назван', { numbering: 'sequence' })
  assert.equal(result.ok, true)
  assert.deepEqual(result.steps.map((s) => s.n), [1, 2])
  assert.ok(result.warnings.some((w) => w.code === 'NUMBERING_HINT'))
})

test('`verify:` берётся из последней непустой строки; `verify: -` = команды нет', () => {
  const result = parsePlan('цель. %%1 Шаг: сделать. пояснение\nverify: -')
  assert.equal(result.ok, true)
  assert.equal(result.steps[0].verify, null)
  const withCmd = parsePlan('цель. %%1 Шаг: сделать.\nverify: npm test')
  assert.equal(withCmd.steps[0].verify, 'npm test')
})

test('неизвестный ключ в последней строке = предупреждение, строка остаётся текстом', () => {
  const result = parsePlan('цель. %%1 Шаг: сделать.\ndeps: 2')
  assert.equal(result.ok, true)
  assert.ok(result.warnings.some((w) => w.code === 'UNKNOWN_KEY'))
  assert.equal(result.steps[0].verify, null)
  assert.ok(result.steps[0].body.includes('deps: 2'))
})

test('точки и проценты внутри тела не границы: decimals, `../config`, `1.5` в verify', () => {
  const text = 'цель. %%1 Шаг: обновить ../config на 1.5. verify: node -e "console.log(1.5)" 100%'
  const result = parsePlan(text)
  assert.equal(result.ok, true)
  assert.equal(result.steps.length, 1)
  assert.ok(result.steps[0].body.includes('../config'))
  assert.equal(result.steps[0].verify, 'node -e "console.log(1.5)" 100%')
})

test('`@@N` по умолчанию не принимается; legacyAtAt принимает с пробелом и не ест @label/@path', () => {
  const plain = parsePlan('цель. @@1 Первый')
  assert.equal(plain.ok, false)
  const legacy = parsePlan('цель. @@1 Первый. @@2 Второй', { legacyAtAt: true })
  assert.equal(legacy.ok, true)
  assert.equal(legacy.steps.length, 2)
  const mention = parsePlan('цель. @[Чат](dsh-session:abc) и @config.yml. %%1 Шаг', { legacyAtAt: true })
  assert.equal(mention.ok, true)
  assert.equal(mention.steps.length, 1)
})

test('алиас `%%шаг N` включается списком markerAliases и по умолчанию выключен', () => {
  const off = parsePlan('цель. %%шаг 1 Первый')
  assert.equal(off.ok, false)
  const on = parsePlan('цель. %%шаг 1 Первый. %%шаг 2 Второй', { markerAliases: ['%%шаг'] })
  assert.equal(on.ok, true)
  assert.equal(on.steps.length, 2)
})

test('aliase `..N` парсер не принимает (решение пользователя)', () => {
  const result = parsePlan('цель. ..1 Первый')
  assert.equal(result.ok, false)
})

test('потолок maxSteps', () => {
  const text = `цель. ${[1, 2, 3].map((n) => `%%${n} Шаг ${n}`).join('. ')}`
  const result = parsePlan(text, { maxSteps: 2 })
  assert.equal(result.ok, false)
  assert.ok(result.errors.some((e) => e.code === 'PLAN_TOO_MANY_STEPS'))
})

test('цель снимается с префиксов Goal:/Цель:/Objective:', () => {
  for (const prefix of ['Goal: ', 'Цель: ', 'objective: ', 'Задача — ']) {
    const result = parsePlan(`${prefix}сделать дело. %%1 Шаг`)
    assert.equal(result.ok, true, prefix)
    assert.equal(result.objective, 'сделать дело', prefix)
  }
})

test('шаг с пустым телом = предупреждение EMPTY_STEP_BODY', () => {
  const result = parsePlan('цель. %%1 %%2 Второй: тело')
  assert.equal(result.ok, true)
  assert.ok(result.warnings.some((w) => w.code === 'EMPTY_STEP_BODY' && w.step === 1))
})

test('extendPlan: `%%3` следующим сообщением продлевает strict-план; чужой номер = ошибка с подсказкой', () => {
  const base = parsePlan('цель. %%1 Первый. %%2 Второй')
  assert.equal(base.ok, true)
  const ok = extendPlan(base.steps, '%%3 Третий: тело', { numbering: 'strict' })
  assert.equal(ok.ok, true)
  assert.equal(ok.additions.length, 1)
  assert.equal(ok.additions[0].n, 3)
  const bad = extendPlan(base.steps, '%%7 Седьмой', { numbering: 'strict' })
  assert.equal(bad.ok, false)
  assert.equal(bad.errors.find((e) => e.code === 'PLAN_MARKER_INVALID').nextFree, 3)
})

test('extendPlan в sequence принимает любой номер как подсказку', () => {
  const base = parsePlan('цель. %%1 Первый', { numbering: 'sequence' })
  const res = extendPlan(base.steps, '%%9 Десятый по счёту', { numbering: 'sequence' })
  assert.equal(res.ok, true)
  assert.equal(res.additions[0].n, 2)
  assert.ok(res.warnings.some((w) => w.code === 'NUMBERING_HINT'))
})

test('hasMarker: быстрая проверка наличия маркеров', () => {
  assert.equal(hasMarker('обычный текст без маркеров'), false)
  assert.equal(hasMarker('работа. %%2 Шаг'), true)
  assert.equal(hasMarker('100% успеха'), false)
})

test('textOfUserMessage защищает от разных форм содержимого', () => {
  assert.equal(textOfUserMessage({ content: 'привет' }), 'привет')
  assert.equal(textOfUserMessage({ content: [{ type: 'text', text: 'а' }, { type: 'text', text: 'б' }] }), 'аб')
  assert.equal(textOfUserMessage({ message: { content: [{ text: 'в' }] } }), 'в')
  assert.equal(textOfUserMessage(null), '')
})

test('isDirectHumanMessage отличает человека от инжекта модели и продолжения цели', () => {
  assert.equal(isDirectHumanMessage({ source: { kind: 'user', rpcId: 'x' } }), true)
  assert.equal(isDirectHumanMessage({}), true)
  assert.equal(isDirectHumanMessage({ source: { kind: 'user', injected: true } }), false)
  assert.equal(isDirectHumanMessage({ source: { kind: 'user', goal: true } }), false)
  assert.equal(isDirectHumanMessage({ source: { kind: 'model' } }), false)
})
