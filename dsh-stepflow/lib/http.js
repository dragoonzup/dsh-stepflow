/**
 * Точка чтения для панели и карточек чата (§9): один exact-роут `GET /stepflow/state`.
 *
 * Ресурсный роут (dsh-host-webserver: `resource(request, peer)`), только GET/HEAD:
 * мутаций нет ⇒ нет ни cookie-записи, ни same-origin проверок на запись.
 * Наружу отдаём только то, что и так видно в интерфейсе: статусы шагов, id сессий,
 * заголовки, код возврата verify. Никаких тел сводок, вывода verify и путей файлов —
 * плагином читается локально, браузеру это не нужно (§9, §13.12).
 */
const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
}

const json = (payload, status = 200) => new Response(JSON.stringify(payload), { status, headers: JSON_HEADERS })

/** Публичная форма шага: минимум, достаточный для строк панели и карточки. */
function publicStep(step) {
  return {
    n: step.n,
    title: step.title ?? null,
    status: step.status,
    verify: step.verify ?? null,
    sessionId: step.sessionId ?? null,
    attempt: step.attempt ?? 0,
    flags: step.flags ?? [],
    hasSummary: Boolean(step.summary),
    hasFailure: Boolean(step.failure),
    commitSha: step.commitSha ?? null,
    reason: step.reason ?? null,
    detail: step.detail ?? null,
    turns: step.turns ?? 0,
    repairTries: step.repairTries ?? 0,
  }
}

/**
 * @param {object} ctx контекст плагина (webServer)
 * @param {object} service сервис планов
 * @returns {() => void} снятие регистрации
 */
export function registerStepflowRoute(ctx, service) {
  const dispose = ctx.webServer.register({
    kind: 'exact',
    path: '/stepflow/state',
    resource: (request) => {
      const url = new URL(request.url, 'http://localhost')
      const session = url.searchParams.get('session')
      const plan = typeof session === 'string' && session !== '' ? service.forSession(session) : null
      const recent = plan === null ? service.recentPlans(3) : []
      return json({
        ok: true,
        plugin: 'stepflow',
        plan,
        recent,
        serverTime: new Date().toISOString(),
      })
    },
  })
  return () => {
    try { dispose() } catch { /* уже снято */ }
  }
}
