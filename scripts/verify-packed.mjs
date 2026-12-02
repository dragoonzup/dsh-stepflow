/**
 * Проверка **опубликованного артефакта**: распакованный `npm pack`-tarball поднимается
 * и прогоняет конвейер ровно так же, как дерево гита. Tarball не содержит `tests/`,
 * поэтому тестовая обвязка (mock Cordis) берётся из дерева репозитория, а проверяемый
 * код — из распакованного пакета. Закрывает вопрос «скачал tarball → поставил →
 * поднимается ли он и крутится ли конвейер» без запущенного DSH.
 *
 * Запуск из корня репозитория (PowerShell):
 *   npm pack --pack-destination "$env:TEMP\stepflow-pack"
 *   tar -xzf "$env:TEMP\stepflow-pack\local-dsh-stepflow-<ver>.tgz" -C "$env:TEMP\stepflow-pack"
 *   node scripts/verify-packed.mjs "$env:TEMP\stepflow-pack\package"
 *
 * Код 0 = артефакт поднимается и конвейер проходит; 1 = нет (причины в stdout).
 * Реестр планов уводится во временный файл, воркспейс — временный git-репозиторий:
 * машина пользователя остаётся нетронутой.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { makeCtx, emit, waitFor } from '../tests/helpers/mock-cordis.mjs'

const TARGET_TOOL_NAMES = ['plan_declare', 'plan_status', 'plan_stop', 'plan_resume', 'plan_retry', 'plan_pool', 'step_done']
const problems = []
const result = {}

function git(cwd, args) {
  const run = spawnSync('git', args, { cwd, windowsHide: true, encoding: 'utf8' })
  if (run.status !== 0) throw new Error(`git ${args.join(' ')} → ${run.status}: ${String(run.stderr ?? run.stdout ?? '').trim()}`)
  return String(run.stdout ?? '').trim()
}

const readState = (workspace) => {
  const file = join(workspace, '.plan', 'state.json')
  if (!existsSync(file)) return null
  return JSON.parse(readFileSync(file, 'utf8'))
}

async function main() {
  const dir = process.argv[2]
  if (!dir) throw new Error('укажи каталог распакованного пакета (…/package)')
  const entry = join(dir, 'index.js')
  if (!existsSync(entry)) throw new Error(`в распакованном пакете нет index.js: ${entry}`)
  result.manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))

  const mod = await import(pathToFileURL(entry).href)
  if (mod.inject.includes('webServer')) {
    problems.push('webServer sits in the static inject: cordis keeps a plugin fiber INACTIVE until every injected service is active (_refresh -> _setEpoch), so on a host without a web server the plugin would never activate')
  }
  result.exportedName = mod.name
  result.inject = mod.inject
  if (mod.name !== 'stepflow') problems.push(`экспорт name = ${JSON.stringify(mod.name)}, ожидался "stepflow"`)
  for (const key of ['sessionController', 'commands', 'workingDirectory', 'tools']) {
    if (!mod.inject.includes(key)) problems.push(`inject не хватает: ${key}`)
  }

  // Воркспейс и реестр — во временном каталоге: ничего в профиле и home не пишется.
  const root = mkdtempSync(join(tmpdir(), 'stepflow-packed-'))
  const workspace = join(root, 'repo')
  mkdirSync(workspace, { recursive: true })
  process.env.STEPFLOW_REGISTRY_FILE = join(root, 'plans.json')
  writeFileSync(process.env.STEPFLOW_REGISTRY_FILE, '[]', 'utf8')
  git(workspace, ['init', '-q', '-b', 'master'])
  git(workspace, ['config', 'user.name', 'stepflow-packed'])
  git(workspace, ['config', 'user.email', 'stepflow-packed@example.invalid'])
  git(workspace, ['config', 'commit.gpgsign', 'false'])
  writeFileSync(join(workspace, 'README.md'), '# packed artifact workspace\n', 'utf8')
  git(workspace, ['add', '-A'])
  git(workspace, ['commit', '-q', '-m', 'baseline'])

  const { ctx, calls } = makeCtx(workspace)
  mod.apply(ctx, {})

  result.commands = calls.commands.map((definition) => definition.name)
  result.tools = calls.tools.map((definition) => definition.name)
  for (const name of TARGET_TOOL_NAMES) if (!result.tools.includes(name)) problems.push(`инструмент не зарегистрирован: ${name}`)
  if (calls.commands.length !== 7) problems.push(`команд зарегистрировано ${calls.commands.length}, ожидалось 7: ${result.commands.join(', ')}`)
  const badDefinition = calls.commands.filter((definition) => !/^@local\/dsh-stepflow\/[\w-]+$/.test(String(definition.definitionId ?? '')))
  if (badDefinition.length) problems.push(`definitionId вне контракта: ${badDefinition.map((entry) => entry.definitionId).join(', ')}`)

  const routes = calls.routes.filter((route) => route.kind === 'exact' && route.path === '/stepflow/state')
  result.route = routes.length === 1 ? routes[0].path : null
  if (routes.length !== 1) problems.push(`exact-роут /stepflow/state: ${routes.length}, ожидался 1`)
  if (calls.listeners.filter((entry) => entry.topic === 'session/event').length < 1) problems.push('слушатель session/event не зарегистрирован')
  const mainEffects = calls.effects.filter((entry) => !entry.fromInject)
  if (mainEffects.length !== 1) problems.push(`ctx.effect (main) вызван ${calls.effects.length} раз, ожидался 1`)

  // Конвейер из распакованного пакета: сообщение человека -> план -> шаг -> turn/end -> приёмка.
  emit(calls, { id: 'planner-packed' }, {
    type: 'user/message',
    source: { kind: 'user' },
    content: ['Цель: проверить опубликованный артефакт.', '', '%%1 Проверка артефакта: ничего не менять.', 'verify: node -e "process.exit(0)"'].join('\n'),
  })

  const declared = await waitFor(() => readState(workspace), { timeoutMs: 10000, label: '.plan/state.json появился' })
  result.planId = declared.planId
  result.title = declared.steps[0]?.title ?? null
  if (declared.steps[0]?.title !== 'Проверка артефакта') problems.push(`заголовок шага = ${JSON.stringify(declared.steps[0]?.title)}`)

  const stepSession = `stepflow-${declared.planId}-1`
  await waitFor(() => calls.created.some((spec) => spec.sessionId === stepSession), { timeoutMs: 10000, label: `шаговая сессия ${stepSession} создана` })
  if (calls.created.length !== 1) problems.push(`сессий создано ${calls.created.length}, ожидалась одна`)
  await waitFor(() => calls.prompted.some((req) => req.sessionId === stepSession), { timeoutMs: 10000, label: 'шаг получил промпт' })

  emit(calls, { id: stepSession }, { type: 'turn/end' })
  const final = await waitFor(
    () => {
      const state = readState(workspace)
      return state !== null && state.cursor > state.steps.length && state.steps.every((step) => ['done', 'failed', 'skipped'].includes(step.status)) ? state : null
    },
    { timeoutMs: 20000, label: 'план дошёл до конца' },
  )
  result.stepStatuses = final.steps.map((step) => step.status)
  result.cursor = final.cursor
  if (final.steps[0]?.status !== 'done') problems.push(`шаг = ${final.steps[0]?.status}, ожидался done (приёмка по коду возврата)`)
  result.commits = git(workspace, ['log', '--format=%s']).split(/\r?\n/).slice(0, 4)
  if (!git(workspace, ['log', '--format=%s']).includes('step 1:')) problems.push('коммита «step 1: …» в истории нет')

  // Панель: тот же план по сессии планировщика.
  const response = await routes[0].resource(new Request('http://x/stepflow/state?session=planner-packed'))
  result.routeStatus = response.status
  result.routeContentType = response.headers.get('content-type')
  if (response.status !== 200) problems.push(`роут ответил ${response.status}`)
  const payload = await response.json()
  result.routePlugin = payload?.plugin
  result.routeSteps = payload?.plan?.steps?.map((step) => step.status) ?? null
  result.routeRunning = payload?.plan?.running
  if (payload?.plugin !== 'stepflow') problems.push(`тело роута: plugin = ${JSON.stringify(payload?.plugin)}`)

  // Выгрузка снимает всё, что зарегистрировал артефакт.
  calls.effects.find((entry) => !entry.fromInject).dispose()
  for (const entry of calls.effects.filter((item) => item.fromInject)) entry.dispose?.()
  result.cleanup = {
    routes: calls.routeDisposed,
    listeners: calls.listenerOff,
    commands: calls.commandDisposed,
    tools: calls.toolDisposed,
  }
  if (calls.routeDisposed !== routes.length) problems.push(`дизпозер снял роутов: ${calls.routeDisposed}/${routes.length}`)
  if (calls.listenerOff < 1) problems.push('дизпозер не снял слушателей')
  if (calls.commandDisposed !== calls.commands.length) problems.push(`дизпозер снял команд: ${calls.commandDisposed}/${calls.commands.length}`)
  if (calls.toolDisposed !== calls.tools.length) problems.push(`дизпозер снял инструментов: ${calls.toolDisposed}/${calls.tools.length}`)

  // Activation on a host without a web server (the 0.3.16 fix), measured on the packed artifact.
  const ws2 = join(root, 'repo2')
  mkdirSync(ws2, { recursive: true })
  const { ctx: bareCtx, calls: bareCalls } = makeCtx(ws2, { without: ['webServer'] })
  mod.apply(bareCtx, {})
  result.withoutWebServer = {
    commands: bareCalls.commands.length,
    tools: bareCalls.tools.length,
    listeners: bareCalls.listeners.length,
    routes: bareCalls.routes.length,
    routeInjectRan: bareCalls.injects[0]?.ran ?? null,
  }
  if (bareCalls.commands.length !== 7) problems.push(`host without webServer: commands ${bareCalls.commands.length}, expected 7`)
  if (bareCalls.tools.length !== 7) problems.push(`host without webServer: tools ${bareCalls.tools.length}, expected 7`)
  if (bareCalls.listeners.filter((entry) => entry.topic === 'session/event').length < 1) problems.push('host without webServer: session/event listener missing')
  if (bareCalls.routes.length !== 0) problems.push(`host without webServer: route registered (${bareCalls.routes.length})`)
  if (bareCalls.injects[0]?.ran !== false) problems.push('host without webServer: the route sub-fiber ran although no web server exists')
  bareCalls.effects.find((entry) => !entry.fromInject)?.dispose?.()
  for (const entry of bareCalls.effects.filter((item) => item.fromInject)) entry.dispose?.()

  delete process.env.STEPFLOW_REGISTRY_FILE
  rmSync(root, { recursive: true, force: true })

  const ok = problems.length === 0
  console.log(JSON.stringify({ ok, problems, ...result }, null, 2))
  if (!ok) process.exitCode = 1
}

main().catch((error) => {
  console.log(JSON.stringify({ ok: false, problems: [String(error?.stack ?? error)], ...result }, null, 2))
  process.exitCode = 1
})
