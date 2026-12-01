/**
 * Тесты гейта §8 (приёмку считает плагин по коду возврата verify), потолка
 * подряд идущих failed и бюджетов v1.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { decide, consecutiveFailureHalt, budgetHalt, verifyIsGreen } from '../lib/gate.js'

const GREEN = { exitCode: 0, timedOut: false, output: 'ok' }
const RED = { exitCode: 1, timedOut: false, output: 'fail: expected 1 got 0' }

test('verifyIsGreen: зелёный/красный/таймаут/нет команды', () => {
  assert.equal(verifyIsGreen('npm test', GREEN), true)
  assert.equal(verifyIsGreen('npm test', RED), false)
  assert.equal(verifyIsGreen('npm test', { exitCode: 0, timedOut: true, output: '' }), false)
  assert.equal(verifyIsGreen(null, GREEN), null, 'без команды приёмки нет — не «зелено»')
})

test('completed + зелёный verify ⇒ done и следующий шаг', () => {
  const d = decide({ reason: 'completed', verifyCommand: 'npm test', verifyResult: GREEN })
  assert.equal(d.action, 'done')
  assert.equal(d.status, 'done')
  assert.equal(d.halt, null)
  assert.equal(d.sendRepair, false)
})

test('completed + команды verify нет ⇒ unverified и следующий шаг (v1.1)', () => {
  const d = decide({ reason: 'completed', verifyCommand: null, verifyResult: null })
  assert.equal(d.action, 'unverified')
  assert.equal(d.status, 'unverified')
  assert.equal(d.halt, null)
  assert.equal(d.sendRepair, false)
})

test('completed + красный, починка не израсходована ⇒ один ремонтный тур в ту же сессию', () => {
  const d = decide({ reason: 'completed', verifyCommand: 'npm test', verifyResult: RED, repairTries: 0, turnsUsed: 1 })
  assert.equal(d.action, 'repair')
  assert.equal(d.status, 'repairing')
  assert.equal(d.sendRepair, true)
  assert.match(d.detail, /ремонтный тур/)
})

test('completed + красный после починки ⇒ failed с фиксацией и продолжением', () => {
  const d = decide({ reason: 'completed', verifyCommand: 'npm test', verifyResult: RED, repairTries: 1, turnsUsed: 2 })
  assert.equal(d.action, 'failed')
  assert.equal(d.halt, null)
  assert.match(d.detail, /фиксация/)
})

test('починка ограничена maxTurnsPerStep=2: третий красный тур уже не отправляется', () => {
  const d = decide({ reason: 'completed', verifyCommand: 'npm test', verifyResult: RED, repairTries: 0, turnsUsed: 2, maxTurnsPerStep: 2 })
  assert.equal(d.action, 'failed')
  assert.equal(d.sendRepair, false)
})

test('blocked ⇒ остановка конвейера с blocked (шаг ждёт вас)', () => {
  const d = decide({ reason: 'blocked', verifyCommand: 'npm test', verifyResult: null })
  assert.equal(d.action, 'halt')
  assert.equal(d.status, 'blocked')
  assert.equal(d.halt, 'blocked')
})

test('blocked/aborted не теряют причину шва: она уходит в detail состояния', () => {
  const stalled = decide({ reason: 'blocked', verifyCommand: null, verifyResult: null, outcomeDetail: 'шаг 1: сессия молчит 600 с без событий' })
  assert.equal(stalled.status, 'blocked')
  assert.match(stalled.detail, /сессия молчит 600 с/, 'причина шва видна в .plan/state.json, а не «шаг ждёт вас» без объяснений')
  const aborted = decide({ reason: 'aborted', abortKind: 'user', verifyCommand: null, outcomeDetail: 'turn/end aborted: user' })
  assert.match(aborted.detail, /turn\/end aborted: user/)
  const bare = decide({ reason: 'blocked', verifyCommand: null })
  assert.ok(!bare.detail.includes('Причина шва'), 'без причины шва заглушка остаётся чистой')
})

test('aborted ⇒ halted paused: ручная остановка = план paused, плагин ничего не решает', () => {
  const d = decide({ reason: 'aborted', abortKind: 'user', verifyCommand: 'npm test' })
  assert.equal(d.action, 'halt')
  assert.equal(d.status, 'aborted')
  assert.equal(d.halt, 'paused')
  assert.match(d.detail, /paused/)
})

test('error ⇒ failed с кодом и сообщением из reason.error', () => {
  const d = decide({ reason: 'error', error: { code: 'E_SCHEMA', message: 'bad json' }, verifyCommand: 'npm test' })
  assert.equal(d.action, 'failed')
  assert.equal(d.status, 'failed')
  assert.match(d.detail, /E_SCHEMA/)
  assert.match(d.detail, /bad json/)
})

test('max-tokens + зелёный ⇒ done с пометкой truncated', () => {
  const d = decide({ reason: 'max-tokens', verifyCommand: 'npm test', verifyResult: GREEN })
  assert.equal(d.action, 'done')
  assert.ok(d.flags.includes('truncated'))
})

test('max-tokens + красный ⇒ ремонтный тур; после починки ⇒ фиксация и продолжение', () => {
  const first = decide({ reason: 'max-tokens', verifyCommand: 'npm test', verifyResult: RED, repairTries: 0, turnsUsed: 1 })
  assert.equal(first.action, 'repair')
  assert.ok(first.flags.includes('truncated'))
  const second = decide({ reason: 'max-tokens', verifyCommand: 'npm test', verifyResult: RED, repairTries: 1, turnsUsed: 2 })
  assert.equal(second.action, 'failed')
  assert.ok(second.flags.includes('truncated'))
})

test('completed без step_done, зелёный ⇒ done с пометкой reportMissing', () => {
  const d = decide({ reason: 'completed', verifyCommand: 'npm test', verifyResult: GREEN, reportMissing: true })
  assert.equal(d.action, 'done')
  assert.ok(d.flags.includes('reportMissing'))
})

test('interrupted/forked: решение по факту verify, починку не назначаем, метка turnUnstable', () => {
  const green = decide({ reason: 'interrupted', verifyCommand: 'npm test', verifyResult: GREEN })
  assert.equal(green.action, 'done')
  assert.ok(green.flags.includes('turnUnstable'))
  assert.equal(green.sendRepair, false)
  const red = decide({ reason: 'forked', verifyCommand: 'npm test', verifyResult: RED, repairTries: 0, turnsUsed: 1 })
  assert.equal(red.action, 'failed')
  assert.equal(red.sendRepair, false)
})

test('неизвестная причина ⇒ failed с фиксацией (merge-расширяемый список причин)', () => {
  const d = decide({ reason: 'plugin-custom', verifyCommand: 'npm test', verifyResult: GREEN })
  assert.equal(d.action, 'failed')
  assert.match(d.detail, /plugin-custom/)
})

test('потолок failed: три подря́д ⇒ остановка; unverified в счётчик не входит', () => {
  const three = consecutiveFailureHalt([{ status: 'failed' }, { status: 'failed' }, { status: 'failed' }], 3)
  assert.equal(three.stopReason, 'consecutive_failures')
  const withUnverified = consecutiveFailureHalt([{ status: 'failed' }, { status: 'unverified' }, { status: 'failed' }], 3)
  assert.equal(withUnverified, null, 'unverified — не поломка, серия не растёт')
  const reset = consecutiveFailureHalt([{ status: 'failed' }, { status: 'failed' }, { status: 'done' }, { status: 'failed' }], 3)
  assert.equal(reset, null, 'done сбрасывает серию')
  assert.equal(consecutiveFailureHalt([{ status: 'failed' }], 0), null, 'потолок 0 = выключен')
})

test('бюджеты: потолок токенов и потолок шагов', () => {
  const state = { steps: [{ tokensIn: 60000, tokensOut: 10000 }, { tokensIn: 0, tokensOut: 0 }] }
  assert.equal(budgetHalt(state, { tokenBudgetPlan: 0 }), null, 'бюджет 0 = выключен, шагов меньше потолка')
  const halt = budgetHalt(state, { tokenBudgetPlan: 50000, maxSteps: 50 })
  assert.equal(halt.stopReason, 'token_budget')
  const many = { steps: Array.from({ length: 6 }, () => ({ tokensIn: 0, tokensOut: 0 })) }
  assert.equal(budgetHalt(many, { tokenBudgetPlan: 0, maxSteps: 5 }).stopReason, 'max_steps')
})
