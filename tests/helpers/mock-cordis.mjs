/**
 * Общий mock контекста Cordis для бут-теста и end-to-end теста конвейера.
 *
 * Это ровно те сервисы, что перечислены в `inject` хост-половины
 * (`sessionController`, `commands`, `workingDirectory`, `tools`, `webServer`) плюс
 * `on`/`effect`/`get`. Записи create/rename/prompt сохраняются, `turn/end` эмитится
 * вызовом `emit(calls, session, event)` — то есть тест проходит тот же путь
 * `session/event`, по которому идёт настоящая сессия шага; без DSH тест исполняется
 * целиком.
 */

export function makeCtx(workspace, options = {}) {
  const calls = {
    commands: [],
    tools: [],
    routes: [],
    listeners: [],
    effects: [],
    created: [],
    renamed: [],
    prompted: [],
    resolved: [],
    listenerOff: 0,
    routeDisposed: 0,
    toolDisposed: 0,
    commandDisposed: 0,
    injects: [],
  }
  const ctx = {
    on(topic, handler) {
      calls.listeners.push({ topic, handler })
      return () => {
        calls.listenerOff += 1
      }
    },
    effect(fn, label) {
      // Cordis: effect is invoked at registration time, its disposer is kept.
      const dispose = fn()
      calls.effects.push({ fn, label, dispose: typeof dispose === 'function' ? dispose : null })
    },
    get(name) {
      if (name === 'workspaceRegistry' && options.workspaceRegistry) return options.workspaceRegistry
      return undefined
    },
    workingDirectory: {
      get: () => workspace,
    },
    sessionController: {
      async create(spec) {
        calls.created.push(spec)
        return { sessionId: spec.sessionId }
      },
      async resolveAgent(sessionId) {
        calls.resolved.push(sessionId)
        return { agent: { id: options.presetId ?? 'preset-step-worker' } }
      },
      async rename(spec) {
        calls.renamed.push(spec)
        return {}
      },
      async prompt(req) {
        calls.prompted.push(req)
        return {}
      },
      async close(spec) {
        return {}
      },
    },
    commands: {
      register(definition) {
        calls.commands.push(definition)
        return () => {
          calls.commandDisposed += 1
        }
      },
    },
    tools: {
      register(definition) {
        calls.tools.push(definition)
        return () => {
          calls.toolDisposed += 1
        }
      },
    },
    webServer: {
      register(definition) {
        calls.routes.push(definition)
        return () => {
          calls.routeDisposed += 1
        }
      },
    },
    /**
     * Повторяет семантику `ctx.inject(names, callback)` из Cordis: тело исполняется только когда все
     * запрошенные сервисы есть; без них fiber остаётся INACTIVE, и тест видит
     * `ran: false` - ровно то, что делает хост без веб-сервера (headless/TUI/desktop).
     */
    inject(names, callback) {
      const record = { names: [...names], ran: false, missing: [] }
      calls.injects.push(record)
      const missing = names.filter((name) => ctx[name] === undefined)
      if (missing.length > 0) {
        record.missing = missing
        return () => {}
      }
      const child = { get: (name) => ctx.get(name) }
      for (const name of names) child[name] = ctx[name]
      child.effect = (fn, label) => {
        const dispose = fn()
        calls.effects.push({ fn, label, fromInject: true, dispose: typeof dispose === 'function' ? dispose : null })
      }
      record.ran = true
      callback(child)
      return () => {}
    },
  }
  if (Array.isArray(options.without)) {
    for (const name of options.without) delete ctx[name]
  }
  return { ctx, calls }
}

/**
 * Эмит `session/event` во все подписки, что набрал `ctx.on`.
 * Снимок списка: подписчик, заведённый внутри этой же доставки (шаговый watcher
 * открывается прямо во время старта плана), не должен получить уже доставленное
 * событие — иначе он читает сообщение планировщика как своё.
 */
export function emit(calls, session, event) {
  for (const entry of [...calls.listeners]) {
    if (entry.topic !== 'session/event') continue
    entry.handler(session, event)
  }
}

export async function waitFor(predicate, { timeoutMs = 10000, intervalMs = 25, label = 'условие' } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    let value
    try {
      value = await predicate()
    } catch {
      value = false
    }
    if (value) return value
    if (Date.now() > deadline) throw new Error(`не дождались: ${label} за ${timeoutMs} мс`)
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}

/**
 * Счётчик взведённых таймеров процесса на время теста: обёртка над `setTimeout`,
 * которая снимает запись, когда таймер сработал или снят. Тест поднимает плагин,
 * прогоняет конвейер, выгружает его и требует `pending() === []`: плагин не имеет
 * права оставить в event loop хоста живой таймер (окно тишины шага по умолчанию
 * 600 с — это десять минут лишнего живого таймера на каждый шаг).
 */
export function trackPendingTimers() {
  const realSetTimeout = globalThis.setTimeout
  const realClearTimeout = globalThis.clearTimeout
  const pending = new Map()
  let installed = false
  return {
    install() {
      if (installed) return
      installed = true
      globalThis.setTimeout = (fn, ms, ...rest) => {
        const id = realSetTimeout((...args) => {
          pending.delete(id)
          return fn(...args)
        }, ms, ...rest)
        pending.set(id, { ms: Number(ms) || 0, stack: new Error().stack })
        return id
      }
      globalThis.clearTimeout = (id) => {
        pending.delete(id)
        return realClearTimeout(id)
      }
    },
    uninstall() {
      if (!installed) return
      installed = false
      globalThis.setTimeout = realSetTimeout
      globalThis.clearTimeout = realClearTimeout
    },
    /** Взведённые таймеры с стеком установки (для внятного провала). */
    list() {
      return [...pending.values()].map((entry) => ({ ms: entry.ms, stack: String(entry.stack ?? '').split(/\r?\n/).slice(1, 4).join(' | ') }))
    },
    pending() {
      return pending.size
    },
  }
}
