/**
 * Бут-тест хост-половины: плагин поднимается на mock-Cordis без DSH.
 *
 * Это закрывает дыру, которую не закрывали юнит-тесты модулей: они разбирали
 * парсер, состояние, швы, контракты — но никто не доказывал, что
 * целый `apply(ctx)` исполняется от начала до конца, что команды, инструменты,
 * HTTP-роут и слушатель durable-событий действительно регистрируются, и что
 * выгрузка (effect-дизпозер) снимает всё зарегистрированное. Для установщика
 * «скачал с гита → поставил → работает» это и есть проверка «поставил»:
 * профиль-установка не даёт плагину официальных пакетов в рантайме, значит
 * любая ссылка на `@deepseek-ai/*` ломает установку у всех — за это тоже
 * стоит тест. Вторым сканом тот же тест держит закрытым класс дефектов, который
 * порождает сам автор прозы: иероглифы, проскакивающие в кириллический текст.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, inject, name as pluginName } from '../index.js'
import { makeCtx } from './helpers/mock-cordis.mjs'

test('inject и имя: обязательные сервисы объявлены статически', () => {
  assert.equal(pluginName, 'stepflow')
  // Статический inject - только сервисы, доступные хосту любого вида. `webServer`
  // сюда вписывать нельзя: cordis держит fiber INACTIVE, пока не собраны все
  // инжектируемые сервисы, и на headless/TUI/desktop плагин не активировался бы.
  assert.deepEqual(inject, ['sessionController', 'commands', 'workingDirectory', 'tools'])
  assert.ok(!inject.includes('webServer'), 'webServer вне статического inject: панель опциональна')
})

test('apply(ctx) на mock-Cordis: команды, инструменты, роут и слушатель регистрируются', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stepflow-boot-'))
  const workspace = join(dir, 'ws')
  mkdirSync(workspace, { recursive: true })
  process.env.STEPFLOW_REGISTRY_FILE = join(dir, 'plans.json')
  writeFileSync(process.env.STEPFLOW_REGISTRY_FILE, '[]', 'utf8')

  const { ctx, calls } = makeCtx(workspace)
  apply(ctx, {})

  // Команды: семь, у каждой description/definitionId/handler.
  const commandNames = calls.commands.map((def) => def.name)
  for (const expected of [
    'stepflow-m0',
    'stepflow-plan',
    'stepflow-status',
    'stepflow-stop',
    'stepflow-resume',
    'stepflow-retry',
    'stepflow-pool',
  ]) {
    assert.ok(commandNames.includes(expected), `команда ${expected} зарегистрирована`)
  }
  for (const def of calls.commands) {
    assert.match(def.definitionId, /^@local\/dsh-stepflow\/[\w-]+$/)
    assert.ok(def.description.length > 10, `${def.name}: описание не пустое`)
    assert.equal(typeof def.handler, 'function', `${def.name}: handler — функция`)
  }

  // Инструменты: семь, у каждого description/execute/схема вывода.
  const toolNames = calls.tools.map((def) => def.name)
  for (const expected of [
    'plan_declare',
    'plan_status',
    'plan_stop',
    'plan_resume',
    'plan_retry',
    'plan_pool',
    'step_done',
  ]) {
    assert.ok(toolNames.includes(expected), `инструмент ${expected} зарегистрирован`)
  }
  for (const def of calls.tools) {
    assert.ok(def.description.length > 10, `${def.name}: описание не пустое`)
    assert.equal(typeof def.execute, 'function', `${def.name}: execute — функция`)
    assert.equal(def.output?.schema?.type, 'object', `${def.name}: схема вывода object`)
    if (def.parameters !== undefined) {
      assert.equal(typeof def.parameters, 'object', `${def.name}: parameters — карта полей`)
    }
  }

  // Роут состояния: один exact-роут, отвечает JSON с ok/plugin/plan/recent.
  assert.equal(calls.routes.length, 1)
  const route = calls.routes[0]
  assert.equal(route.kind, 'exact')
  assert.equal(route.path, '/stepflow/state')
  const response = await route.resource(new Request('http://x/stepflow/state?session=stepflow-2026-01-01-aaaa-1'))
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type'), /application\/json/)
  const payload = await response.json()
  assert.equal(payload.ok, true)
  assert.equal(payload.plugin, 'stepflow')
  assert.ok(Array.isArray(payload.recent))
  assert.equal(typeof payload.serverTime, 'string')

  // Слушатель durable-событий зарегистрирован (прямое сообщение человека = план).
  assert.ok(calls.listeners.some((entry) => entry.topic === 'session/event'))

  // Владелец регистраций — один effect; его выгрузка снимает всё.
  const mainEffects = calls.effects.filter((entry) => !entry.fromInject)
  assert.equal(mainEffects.length, 1, 'владелец базовых регистраций - один effect')
  assert.equal(calls.injects.length, 1, 'роут запрашивает сервис отдельным ctx.inject')
  assert.deepEqual(calls.injects[0].names, ['webServer'], 'роут ждёт именно webServer')
  assert.equal(calls.injects[0].ran, true, 'в веб-профиле webServer есть - тело обязано исполниться')
  const disposer = mainEffects[0].dispose
  assert.equal(typeof disposer, 'function', 'effect возвращает дизпозер')
  disposer()
  // Cordis при выгрузке родителя снимает и дочерние fibers; мока это делает тест.
  for (const entry of calls.effects.filter((item) => item.fromInject)) entry.dispose?.()
  assert.equal(calls.routeDisposed, 1, 'роут снят')
  assert.ok(calls.listenerOff >= calls.listeners.length, 'слушатели сняты')
  assert.ok(calls.commandDisposed >= calls.commands.length, 'команды сняты')
  assert.ok(calls.toolDisposed >= calls.tools.length, 'инструменты сняты')

  delete process.env.STEPFLOW_REGISTRY_FILE
  rmSync(dir, { recursive: true, force: true })
})

test('хост без webServer (headless/TUI/desktop): конвейер активен, роута нет, падения нет', () => {
  // Дефект, закрытый этим тестом: `webServer` в статическом inject глушил активацию
  // всего плагина на хосте без веб-сервера (cordis/lib/index.js: fiber INACTIVE, пока
  // не собраны все инжектируемые сервисы). Теперь роут запрашивается отдельно.
  const dir = mkdtempSync(join(tmpdir(), 'stepflow-nows-'))
  const workspace = join(dir, 'ws')
  mkdirSync(workspace, { recursive: true })
  process.env.STEPFLOW_REGISTRY_FILE = join(dir, 'plans.json')
  writeFileSync(process.env.STEPFLOW_REGISTRY_FILE, '[]', 'utf8')

  const { ctx, calls } = makeCtx(workspace, { without: ['webServer'] })
  apply(ctx, {})

  assert.equal(calls.commands.length, 7, 'команды регистрируются и без веб-сервера')
  assert.equal(calls.tools.length, 7, 'инструменты планировщика регистрируются и без веб-сервера')
  assert.ok(calls.listeners.some((entry) => entry.topic === 'session/event'), 'слушатель durable-событий живёт')
  assert.equal(calls.injects.length, 1, 'роут запрошен отдельным ctx.inject')
  assert.deepEqual(calls.injects[0].missing, ['webServer'], 'недостающий сервис зафиксирован')
  assert.equal(calls.injects[0].ran, false, 'без веб-сервера тело роута не исполняется')
  assert.equal(calls.routes.length, 0, 'роута нет: вешать панель некуда')
  assert.equal(calls.effects.filter((entry) => entry.fromInject).length, 0, 'дочерний fiber не заведён')

  calls.effects.find((entry) => !entry.fromInject).dispose()
  assert.ok(calls.commandDisposed >= calls.commands.length, 'команды сняты')
  assert.ok(calls.toolDisposed >= calls.tools.length, 'инструменты сняты')
  assert.equal(calls.routeDisposed, 0, 'снимать нечего: роут не регистрировался')

  delete process.env.STEPFLOW_REGISTRY_FILE
  rmSync(dir, { recursive: true, force: true })
})

test('дымоход установки: tools и команды отвечают кодом на пустом воркспейсе', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stepflow-smoke-'))
  const workspace = join(dir, 'ws')
  mkdirSync(workspace, { recursive: true })
  process.env.STEPFLOW_REGISTRY_FILE = join(dir, 'plans.json')
  writeFileSync(process.env.STEPFLOW_REGISTRY_FILE, '[]', 'utf8')

  const { ctx, calls } = makeCtx(workspace)
  apply(ctx, {})

  const tool = (name) => calls.tools.find((def) => def.name === name)
  const command = (name) => calls.commands.find((def) => def.name === name)

  // README обещает этот дымоход: `plan_status` в воркспейсе без плана = PLAN_NOT_FOUND.
  const invocation = { agent: { session: { id: 'planner-1' } } }
  const statusTool = tool('plan_status')
  await assert.rejects(
    () => statusTool.execute({}, invocation),
    /PLAN_NOT_FOUND/,
    'plan_status на пустом воркспейсе отдаёт код PLAN_NOT_FOUND',
  )

  // Команда /stepflow-status на том же воркспейсе — не бросок, а текст с тем же кодом.
  const statusResult = await command('stepflow-status').handler(invocation)
  assert.equal(statusResult.kind, 'error')
  assert.match(statusResult.text, /PLAN_NOT_FOUND/)

  // Команда /stepflow-rety без номера шага — подсказка, а не падение.
  const retryResult = await command('stepflow-retry').handler({ ...invocation, rawInput: '' })
  assert.equal(retryResult.kind, 'error')
  assert.match(retryResult.text, /номер шага/)

  calls.effects.find((entry) => !entry.fromInject).dispose()
  for (const entry of calls.effects.filter((item) => item.fromInject)) entry.dispose?.()
  delete process.env.STEPFLOW_REGISTRY_FILE
  rmSync(dir, { recursive: true, force: true })
})

test('портативность: в рантайме нет ни одного импорта официальных пакетов', () => {
  const root = new URL('../', import.meta.url)
  const files = ['index.js', 'client.js', ...readdirSync(new URL('lib/', root)).filter((f) => f.endsWith('.js')).map((f) => `lib/${f}`)]
  assert.ok(files.includes('lib/tools.js') && files.includes('lib/http.js'), 'список охватывает инструменты и роут')
  for (const file of files) {
    const text = readFileSync(new URL(file, root), 'utf8')
    const patterns = [/from\s+['"]@deepseek-ai\//g, /require\(\s*['"]@deepseek-ai\//g, /import\(\s*['"]@deepseek-ai\//g]
    for (const pattern of patterns) {
      const hits = text.match(pattern) ?? []
      assert.equal(hits.length, 0, `${file}: нет ссылок ${pattern.source.replace(/\\/g, '')} в рантайме`)
    }
  }
})

test('проза без иероглифики: в коде, тестах, docs и locale нет CJK-символов', () => {
  // Класс дефектов, который я сам же и производил: в кириллическую прозу проскакивали
  // иероглифы (в комментарии драйвера, в разделе LIVE-RUN про рестарт). Примеры не
  // приводим — сам скан на них и споткнётся. Скан держит класс закрытым.
  const root = new URL('../', import.meta.url)
  const files = ['index.js', 'client.js', 'README.md']
  const walk = (dir, filter) => {
    for (const entry of readdirSync(new URL(dir, root), { withFileTypes: true })) {
      if (entry.isFile() && filter.test(entry.name)) files.push(`${dir}${entry.name}`)
    }
  }
  walk('lib/', /\.js$/)
  walk('locale/', /\.json$/)
  walk('docs/', /\.md$/)
  walk('tests/', /\.mjs$/)
  walk('scripts/', /\.mjs$/)
  assert.ok(files.length >= 25, `скан идёт по ${files.length} файлам, а не по одному`)
  const cjk = /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}/u
  const offenders = []
  for (const file of files) {
    const lines = readFileSync(new URL(file, root), 'utf8').split('\n')
    for (let i = 0; i < lines.length; i += 1) {
      if (cjk.test(lines[i])) offenders.push(`${file}:${i + 1}`)
    }
  }
  assert.deepEqual(offenders, [], `CJK в кириллической прозе: ${offenders.join(', ')}`)
})

test('нет мёртвых импортов: каждое имя из node:* используется в файле', () => {
  // Мёртвый импорт — это не косметика: он читается как «модуль зависит от node:os»,
  // сужает круг переносимости и врёт читателю про зависимости. Первый прогон скана
  // нашёл такой в lib/state.js (`tmpdir`).
  const root = new URL('../', import.meta.url)
  const files = ['index.js', 'client.js', ...readdirSync(new URL('lib/', root)).filter((f) => f.endsWith('.js')).map((f) => `lib/${f}`)]
  const offenders = []
  for (const file of files) {
    const text = readFileSync(new URL(file, root), 'utf8')
    const named = /import\s*\{([^}]+)\}\s*from\s*['"]node:[^'"]+['"]/g
    const bare = /import\s+([A-Za-z_$][\w$]*)\s+from\s*['"]node:[^'"]+['"]/g
    const star = /import\s*\*\s*as\s*([A-Za-z_$][\w$]*)\s*from/g
    const names = new Set()
    for (const match of text.matchAll(named)) {
      for (const part of match[1].split(',')) {
        const name = part.trim().split(/\s+as\s+/).pop()?.trim()
        if (name) names.add(name)
      }
    }
    for (const match of text.matchAll(bare)) names.add(match[1])
    for (const match of text.matchAll(star)) names.add(match[1])
    const body = text.replace(named, '').replace(bare, '').replace(star, '')
    for (const name of names) {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const used = new RegExp(`\\b${escaped}\\b`, 'g').test(body)
      if (!used) offenders.push(`${file}: ${name}`)
    }
  }
  assert.deepEqual(offenders, [], `мёртвые импорты node:*: ${offenders.join(', ')}`)
})

test('проза без склеек: кириллическая буква не прилипает к латинской', () => {
  // Тот же класс, что CJK-скан: в кириллический текст вставлялись латинские слова без
  // разделителя (прилипание кириллицы к латинице посередине слова). Примеры не приводим —
  // скан ловит собственные примеры. Экранированные последовательности (обратный слэш перед
  // латиницей) не трогаем; латинский корень с русским окончанием легален и не наказывается,
  // потому что направление скана одностороннее.
  const root = new URL('../', import.meta.url)
  const files = ['index.js', 'client.js', 'README.md']
  const walk = (dir, filter) => {
    for (const entry of readdirSync(new URL(dir, root), { withFileTypes: true })) {
      if (entry.isFile() && filter.test(entry.name)) files.push(`${dir}${entry.name}`)
    }
  }
  walk('lib/', /\.(js|md)$/)
  walk('locale/', /\.json$/)
  walk('docs/', /\.md$/)
  walk('tests/', /\.mjs$/)
  walk('scripts/', /\.mjs$/)
  assert.ok(files.length >= 25, `скан идёт по ${files.length} файлам`)
  const offenders = []
  for (const file of files) {
    const lines = readFileSync(new URL(file, root), 'utf8').split('\n')
    for (let i = 0; i < lines.length; i += 1) {
      for (const match of lines[i].matchAll(/[\u0400-\u04FF][A-Za-z]/g)) {
        if (match.index > 0 && lines[i][match.index - 1] === '\\') continue
        offenders.push(`${file}:${i + 1}`)
      }
    }
  }
  assert.deepEqual(offenders, [], `прилипание латиницы к кириллице: ${offenders.join(', ')}`)
})
