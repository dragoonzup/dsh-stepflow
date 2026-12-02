/**
 * Тесты инструментария (§6): разбор флага `ack` у `plan_declare`.
 *
 * Живой прогон 02.12.2026 (план 2026-12-02-8659) показал третью форму аргумента:
 * Web-композер передаёт параметр строкой с регистром — `'True'`. Прежняя сверка
 * `args.ack === true` (и её правка 0.3.2, знавшая только `'true'`/`'1'`) на `'True'`
 * давала false, и план «объявить и ждать подтверждения» молча стартовал.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// lib/tools.js тянет lib/state.js: реестр планов уводим во временный файл,
// чтобы тест инструментария не трогал настоящий $DSH_HOME.
const SANDBOX = mkdtempSync(join(tmpdir(), 'stepflow-tools-test-'))
process.env.STEPFLOW_REGISTRY_FILE = join(SANDBOX, 'plans.json')
process.on('exit', () => {
  delete process.env.STEPFLOW_REGISTRY_FILE
  rmSync(SANDBOX, { recursive: true, force: true })
})

import { acknowledgeRequested } from '../lib/tools.js'

test('ack ставится на настоящих и маршированных формах «да»', () => {
  const yesCases = [true, 1, 'true', 'True', 'TRUE', ' true ', '1', 'yes', 'YES', 'y', 'да', 'Да', ' ДА ']
  for (const value of yesCases) {
    assert.equal(acknowledgeRequested(value), true, `признак ждущего плана должен ставиться для ${JSON.stringify(value)}`)
  }
})

test('ack молчит на пустоте, явном «нет» и мусоре', () => {
  const noCases = [undefined, null, '', '   ', false, 0, 'false', 'False', 'no', 'нет', '0', 'banana', {}, []]
  for (const value of noCases) {
    assert.equal(acknowledgeRequested(value), false, `признак не должен ставиться для ${JSON.stringify(value)}`)
  }
})

test('регистр и пробелы Web-композера не решают: план ждёт подтверждения именно с ack', () => {
  // Именно эта форма приходила из GUI 02.12.2026; на прежнем коде она равнялась «флага нет».
  assert.equal(acknowledgeRequested('True'), true)
  assert.equal(acknowledgeRequested('False'), false)
})
