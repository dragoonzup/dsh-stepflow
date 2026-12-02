/**
 * stepflow — клиентская половина (дизайн §9, M4): панель правого сайдбара,
 * карточка в хвосте хода чата планировщика и чип-ключ `%%N` в отправленном
 * тексте пользователя.
 *
 * Правила, которые здесь держатся:
 *  - React из таблицы модулей браузера (`require('react')`), второго React нет;
 *  - регистрируемое принадлежит `ctx.effect`, очистка на выгрузку;
 *  - никаких DOM-вставок вне слотов; стили — элемент внутри дерева компонентов;
 *  - цвета только из токенов темы `--dsw-alias-*` (наследуются, включая тёмную тему);
 *  - текст интерфейса через клиентскую локаль, со словарём-страховкой;
 *  - панель, карточка и чипы читают один GET `/stepflow/state` через общий кэш
 *    (один опрос на сессию, а не по таймеру на каждый компонент);
 *  - клик по строке/чипу: `ctx.uiWorkspace.openSession(sessionId)` — тот же путь,
 *    что у панели расписаний, чатов и subagent-панелей; если сервиса нет —
 *    canonical-mention копируется, интерфейс честно это говорит.
 */
/* global window */
window.__ModuleLoader__.load({
  id: '@local/dsh-stepflow',
  factory(require) {
    const React = require('react')
    const dbg = (window.__stepflowClient = { factory: (window.__stepflowClient?.factory ?? 0) + 1, apply: 0, notes: [] })

    const DICTIONARY = {
      en: {
        'panel.title': 'Stepflow pipeline',
        'panel.guide.title': 'One plan, separate sessions',
        'panel.guide.detail': 'The plan lives in the planner chat (markers %%N). Each step runs in its own DSH session; acceptance is the exit code of verify. Rows link to the step session.',
        'panel.empty': 'No plan in this session yet.',
        'panel.emptyHint': 'Declare it in the planner chat: a line `%%1 Title: body`, optional `verify: command`.',
        'panel.objective': 'Goal',
        'panel.cursor': 'cursor',
        'panel.stopped': 'stopped:',
        'panel.running': 'pipeline running',
        'panel.idle': 'pipeline idle',
        'panel.open': 'Open the step session',
        'panel.openHint': 'Click a row to open its session',
        'panel.copyFallback': 'Opening sessions from the panel is not available in this build; the session link was copied.',
        'panel.copyFailed': 'Could not copy the session link.',
        'panel.step': 'step',
        'panel.of': 'of',
        'panel.verify': 'verify',
        'panel.commit': 'commit',
        'panel.repair': 'repair',
        'panel.flags': 'flags',
        'card.openPlan': 'open plan',
        'card.refresh': 'refresh',
        'key.nostep': 'no such step in this plan',
        'key.nosession': 'the step has no session yet',
      },
      ru: {
        'panel.title': 'Конвейер stepflow',
        'panel.guide.title': 'Один план, отдельные сессии',
        'panel.guide.detail': 'План живёт в чате планировщика (маркеры %%N). Каждый шаг — своя сессия DSH; приёмка — код возврата verify. Строки панели ссылаются на сессию шага.',
        'panel.empty': 'В этой сессии плана пока нет.',
        'panel.emptyHint': 'Объявите его в чате планировщика: строка `%%1 Название: тело`, опционально `verify: команда`.',
        'panel.objective': 'Цель',
        'panel.cursor': 'курсор',
        'panel.stopped': 'остановлен:',
        'panel.running': 'конвейер работает',
        'panel.idle': 'конвейер простаивает',
        'panel.open': 'Открыть сессию шага',
        'panel.openHint': 'Клик по строке открывает сессию шага',
        'panel.copyFallback': 'Открытие сессий из панели в этой сборке недоступно — ссылка на сессию скопирована.',
        'panel.copyFailed': 'Ссылка на сессию не скопирована.',
        'panel.step': 'шаг',
        'panel.of': 'из',
        'panel.verify': 'verify',
        'panel.commit': 'коммит',
        'panel.repair': 'починка',
        'panel.flags': 'флаги',
        'card.openPlan': 'план',
        'card.refresh': 'обновить',
        'key.nostep': 'в этом плане нет такого шага',
        'key.nosession': 'у шага ещё нет сессии',
      },
    }

    const STATUS_LABEL = {
      planned: { en: 'planned', ru: 'запланирован' },
      ready: { en: 'ready', ru: 'готов' },
      running: { en: 'running', ru: 'в работе' },
      verifying: { en: 'verifying', ru: 'приёмка' },
      repairing: { en: 'repairing', ru: 'починка' },
      done: { en: 'accepted', ru: 'принят' },
      unverified: { en: 'unverified', ru: 'без приёмки' },
      failed: { en: 'failed', ru: 'провален' },
      skipped: { en: 'skipped', ru: 'пропущен' },
      blocked: { en: 'blocked', ru: 'упёрся' },
      aborted: { en: 'aborted', ru: 'прерван' },
      paused: { en: 'paused', ru: 'пауза' },
    }

    const STATUS_TONE = {
      done: 'ok',
      unverified: 'warn',
      failed: 'bad',
      blocked: 'bad',
      aborted: 'warn',
      paused: 'muted',
      running: 'active',
      verifying: 'active',
      repairing: 'active',
      ready: 'muted',
      planned: 'muted',
      skipped: 'muted',
    }

    const STYLES = `
.stepflow-panel { display: flex; flex-direction: column; gap: 8px; padding: 10px; font-size: 13px; color: var(--dsw-alias-text-primary, inherit); }
.stepflow-panel__head { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
.stepflow-panel__objective { font-weight: 600; line-height: 1.35; }
.stepflow-panel__meta { color: var(--dsw-alias-text-tertiary, currentColor); font-size: 12px; }
.stepflow-panel__hint { color: var(--dsw-alias-text-tertiary, currentColor); font-size: 12px; line-height: 1.4; }
.stepflow-panel__note { font-size: 12px; color: var(--dsw-alias-text-secondary, currentColor); }
.stepflow-step { display: grid; grid-template-columns: auto 1fr auto; gap: 6px 8px; align-items: center; padding: 6px; border: 1px solid var(--dsw-alias-border-subtle, currentColor); border-radius: 8px; background: var(--dsw-alias-surface-raised, transparent); text-align: left; width: 100%; }
.stepflow-step + .stepflow-step { margin-top: 6px; }
.stepflow-step--clickable { cursor: pointer; }
.stepflow-step__title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.stepflow-step__sub { grid-column: 1 / -1; font-size: 11px; color: var(--dsw-alias-text-tertiary, currentColor); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.stepflow-chip { font-size: 11px; padding: 1px 6px; border-radius: 999px; border: 1px solid currentColor; white-space: nowrap; }
.stepflow-chip--ok { color: var(--dsw-alias-success, inherit); }
.stepflow-chip--bad { color: var(--dsw-alias-danger, inherit); }
.stepflow-chip--warn { color: var(--dsw-alias-warning, inherit); }
.stepflow-chip--active { color: var(--dsw-alias-accent, inherit); }
.stepflow-chip--muted { color: var(--dsw-alias-text-tertiary, currentColor); }
.stepflow-panel__cursor { outline: 2px solid var(--dsw-alias-accent, currentColor); outline-offset: 1px; }
.stepflow-card { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; font-size: 12px; padding: 4px 0; }
.stepflow-card__status { font-weight: 600; }
.stepflow-card__detail { color: var(--dsw-alias-text-tertiary, currentColor); flex-basis: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.stepflow-card__link { background: none; border: none; padding: 0; color: var(--dsw-alias-accent, inherit); font: inherit; cursor: pointer; }
.stepflow-key { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.92em; padding: 0 4px; border-radius: 6px; border: 1px solid var(--dsw-alias-border-subtle, currentColor); background: var(--dsw-alias-surface-raised, transparent); white-space: nowrap; }
.stepflow-key--ok { color: var(--dsw-alias-success, inherit); }
.stepflow-key--bad { color: var(--dsw-alias-danger, inherit); }
.stepflow-key--warn { color: var(--dsw-alias-warning, inherit); }
.stepflow-key--active { color: var(--dsw-alias-accent, inherit); }
.stepflow-key--muted { color: var(--dsw-alias-text-secondary, currentColor); }
.stepflow-key--link { cursor: pointer; text-decoration: underline dotted; text-underline-offset: 2px; }
.stepflow-key--link:focus-visible { outline: 2px solid var(--dsw-alias-accent, currentColor); outline-offset: 1px; }
`

    /**
     * @param {string[]} required обязательные сервисы клиентского контекста
     */
    return {
      inject: ['slots', 'locale', 'uiConversation', 'uiWorkspace'],
      apply(ctx) {
        // Самодиагностика: `window.__stepflowClient` — счётчики и исходы регистраций,
        // чтобы установку можно было проверить одной строкой в консоли браузера (README).
        dbg.apply += 1
        dbg.ctxKeys = Object.keys(ctx ?? {}).sort()
        try {
        const locale = ctx.locale
        const lang = (() => {
          const code = String(locale?.code ?? locale?.locale ?? (typeof navigator === 'object' ? navigator.language : 'en') ?? 'en').toLowerCase()
          return code.startsWith('ru') ? 'ru' : 'en'
        })()
        const t = (key) => {
          for (const fn of [locale?.tr, locale?.t, locale?.translate, locale?.get, typeof locale === 'function' ? locale : null]) {
            if (typeof fn !== 'function') continue
            try {
              const value = fn.call(locale, key)
              if (typeof value === 'string' && value !== '' && value !== key) return value
            } catch { /* сервис не ответил — берём словарь */ }
          }
          return DICTIONARY[lang][key] ?? DICTIONARY.en[key] ?? key
        }
        const statusLabel = (status) => (STATUS_LABEL[status] ?? { en: status, ru: status })[lang] ?? status

        /** Сессия, для которой панель показывает план: пробы пропсов слота + адрес вкладки. */
        const sessionIdFrom = (props) => {
          const candidates = [
            props?.sessionId,
            props?.session?.id,
            props?.tab?.contentId,
            props?.contentId,
            props?.page?.contentId,
          ]
          for (const raw of candidates) {
            if (typeof raw !== 'string' || raw === '') continue
            const value = raw.trim()
            if (/^stepflow-/.test(value)) return value
            const session = /(?:^|[:/])session[:/]?([\w-]{4,})/i.exec(value)
            if (session !== null) return session[1]
            if (/^[\w-]{6,}$/.test(value) && !value.includes('/')) return value
          }
          return null
        }

        // DSH ждёт каноничный URI: base64url от JSON-строки id (decode — JSON.parse +
        // проверка каноничности, dsh-session-reference/src/uri.ts:16-19, 26-41).
        const base64url = (id) => {
          const bytes = new TextEncoder().encode(String(id))
          let binary = ''
          for (const byte of bytes) binary += String.fromCharCode(byte)
          return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
        }
        const mentionOf = (label, id) => `@[${label}](dsh-session:${base64url(JSON.stringify(String(id)))})`

        /**
         * Открыть сессию шага: `uiWorkspace.openSession` — штатный путь DSH
         * (precedent: dsh-client-ui-schedule/index.ts:154, dsh-client-ui-subagent,
         * liveshare). Отката три: кликабельный mention, буфер обмена, запись в панель.
         */
        const openSession = async (id) => {
          if (typeof id !== 'string' || id === '') return { opened: false, copied: false }
          // ctx-прокси бросает `cannot get property … without inject` на неинжектённое
          // имя — каждое чтение сервиса обёрнуто, иначе клик по чипу роняет обработчик.
          const safe = (read) => {
            try {
              return read()
            } catch {
              return null
            }
          }
          const ws = safe(() => ctx.uiWorkspace)
          const nav = safe(() => ctx.workspaceNavigation)
          const open = ws?.openSession ?? nav?.openSession
          if (typeof open === 'function') {
            try {
              await open.call(ws ?? nav, id)
              safe(() => ctx.layout?.openRightbar?.(false))
              return { opened: true }
            } catch { /* сервис не открыл — пробу ниже */ }
          }
          try {
            await navigator.clipboard.writeText(mentionOf('шаг', id))
            return { opened: false, copied: true }
          } catch {
            return { opened: false, copied: false }
          }
        }

        /**
         * База HTTP-маршрута плагина. Веб-GUI может стоять за прокси, срезающим префикс
         * (https://host/<prefix>/). Запрос от корня origin — `/stepflow/state` — уходит на
         * https://host/stepflow/state, куда такой прокси не маршрутизирует: живой замер
         * 02.12.2026 на боевом развёртывании дал `https://host/<prefix>/stepflow/state` = 200
         * (полный JSON плана), `https://host/stepflow/state` = 404. Значит путь обязан быть
         * относительным к адресу страницы (`document.baseURI`). GUI без префикса, наоборот,
         * живёт в корне origin — поэтому база выбирается перебором: первая же успешная
         * операция запоминает победившую базу, и дальше ходит только по ней.
         */
        const PAGE_BASE = (typeof document !== 'undefined' && typeof document.baseURI === 'string' && document.baseURI !== '')
          ? document.baseURI
          : '/'
        let winningBase = null

        async function loadState(sessionId) {
          const rel = sessionId === null ? 'stepflow/state' : `stepflow/state?session=${encodeURIComponent(sessionId)}`
          const candidates = []
          if (winningBase !== null) candidates.push(new URL(rel, winningBase).href)
          candidates.push(new URL(rel, PAGE_BASE).href)
          candidates.push(new URL(`/${rel}`, PAGE_BASE).href)
          const tried = new Set()
          let lastError = null
          for (const url of candidates) {
            if (tried.has(url)) continue
            tried.add(url)
            try {
              const response = await fetch(url, { credentials: 'same-origin', headers: { accept: 'application/json' } })
              if (response.ok !== true) {
                lastError = new Error(`HTTP ${response.status}`)
                continue
              }
              winningBase = url.slice(0, url.length - rel.length)
              return await response.json()
            } catch (error) {
              lastError = error
            }
          }
          throw lastError ?? new Error('stepflow: маршрут состояния недоступен')
        }

        /**
         * Общий кэш планов: один опрос на сессию планировщика, подписчики — панель,
         * карточка хода и каждый чип `%%N`. Снимать подписку должен каждый подписчик;
         * таймер живёт, пока есть хотя бы один подписчик.
         */
        const planStore = {
          entries: new Map(),
          subscribers: new Map(),
          timer: null,
          entry(sessionId) {
            const key = typeof sessionId === 'string' && sessionId !== '' ? sessionId : ''
            let entry = this.entries.get(key)
            if (entry === undefined) {
              entry = { data: null, error: null }
              this.entries.set(key, entry)
            }
            return entry
          },
          notify(sessionId) {
            const key = typeof sessionId === 'string' && sessionId !== '' ? sessionId : ''
            const set = this.subscribers.get(key)
            if (set === undefined) return
            for (const fn of set) {
              try {
                fn()
              } catch { /* подписчик не роняет остальных */ }
            }
          },
          async refresh(sessionId) {
            const entry = this.entry(sessionId)
            try {
              const payload = await loadState(sessionId)
              if (payload !== entry.data) {
                entry.data = payload
                entry.error = null
              }
              else if (entry.error !== null) entry.error = null
            } catch (error) {
              entry.error = String(error?.message ?? error)
              this.notify(sessionId)
              return
            }
            this.notify(sessionId)
          },
          subscribe(sessionId, onStoreChange) {
            const key = typeof sessionId === 'string' && sessionId !== '' ? sessionId : ''
            let set = this.subscribers.get(key)
            if (set === undefined) {
              set = new Set()
              this.subscribers.set(key, set)
            }
            set.add(onStoreChange)
            void this.refresh(sessionId)
            if (this.timer === null) {
              this.timer = setInterval(() => {
                if (typeof document !== 'undefined' && document.hidden === true) return
                for (const subKey of [...this.subscribers.keys()]) void this.refresh(subKey === '' ? null : subKey)
              }, 2500)
            }
            return () => {
              set.delete(onStoreChange)
              if (set.size > 0) return
              this.subscribers.delete(key)
              if (this.subscribers.size === 0 && this.timer !== null) {
                clearInterval(this.timer)
                this.timer = null
              }
            }
          },
          snapshot(sessionId) {
            return this.entry(sessionId).data
          },
          error(sessionId) {
            return this.entry(sessionId).error
          },
        }

        const usePlan = (sessionId) => React.useSyncExternalStore(
          React.useCallback((onStoreChange) => planStore.subscribe(sessionId, onStoreChange), [sessionId]),
          React.useCallback(() => planStore.snapshot(sessionId), [sessionId]),
        )

        /**
         * Правило UserText для ключей `%%N` в отправленном тексте пользователя:
         * ближайший кандидат от `from` (контракт `UserTextRule`,
         * dsh-client-ui-conversation/src/client/contract/user-text.ts:53).
         * Regex создаётся на каждый запрос — общие `lastIndex` между запросами
         * недопустимы. Ключ внутри ```-блока не подсвечиваем: там это код, а не ключ.
         */
        const stepKeyRule = {
          id: 'stepflow',
          order: -5,
          match(text, from) {
            const pattern = /%%(\d{1,3})(?!\d)/g
            pattern.lastIndex = Number.isFinite(from) && from > 0 ? Math.floor(from) : 0
            for (;;) {
              const found = pattern.exec(text)
              if (found === null) return undefined
              const start = found.index
              const end = start + found[0].length
              const fences = (text.slice(0, start).match(/```/g) ?? []).length
              if (fences % 2 === 1) continue
              return { id: 'stepflow', start, end, data: { n: Number(found[1]), key: found[0] } }
            }
          },
        }

        const Chip = ({ status }) => {
          const tone = STATUS_TONE[status] ?? 'muted'
          return React.createElement('span', { className: `stepflow-chip stepflow-chip--${tone}` }, statusLabel(status))
        }

        /**
         * Чип-ключ `%%N`: подсветка по статусу шага и переход в сессию шага по ключу.
         * Ключ — это `%%N`, сессия — `stepflow-<planId>-<n>` из состояния плана
         * (для починки — `stepflow-<planId>-<n>-r<k>`, там же).
         */
        const StepKeyChip = ({ node, interactive, sessionId }) => {
          const plan = usePlan(sessionId)
          const n = Number(node?.data?.n)
          const label = typeof node?.data?.key === 'string' && node.data.key !== '' ? node.data.key : `%%${n}`
          const steps = plan?.steps ?? []
          const step = steps.find((row) => row.n === n) ?? null
          const tone = step === null ? 'muted' : (STATUS_TONE[step.status] ?? 'muted')
          const target = step?.sessionId ?? null
          const parts = []
          if (step === null) parts.push(`${t('panel.step')} ${label} · ${t('key.nostep')}`)
          else {
            parts.push(`${t('panel.step')} ${n}/${steps.length}`)
            if (typeof step.title === 'string' && step.title !== '') parts.push(step.title)
            parts.push(statusLabel(step.status))
            if (target === null) parts.push(t('key.nosession'))
            else parts.push(`${t('panel.open')} · ${step.sessionId}`)
          }
          const clickable = interactive === true && target !== null
          return React.createElement('span', {
            className: `stepflow-key stepflow-key--${tone}${clickable ? ' stepflow-key--link' : ''}`,
            title: parts.join(' · '),
            role: clickable ? 'link' : undefined,
            tabIndex: clickable ? 0 : undefined,
            onClick: clickable
              ? (event) => {
                  event.preventDefault()
                  void openSession(target)
                }
              : undefined,
            onKeyDown: clickable
              ? (event) => {
                  if (event.key !== 'Enter' && event.key !== ' ') return
                  event.preventDefault()
                  void openSession(target)
                }
              : undefined,
          }, label)
        }

        const StepRow = ({ step, total, isCursor, onOpen }) => {
          const sub = [
            step.verify === null ? null : `${t('panel.verify')}: ${step.verify}`,
            step.commitSha === null ? null : `${t('panel.commit')} ${step.commitSha}`,
            step.repairTries > 0 ? `${t('panel.repair')} ${step.repairTries}` : null,
            (step.flags ?? []).length > 0 ? `${t('panel.flags')}: ${(step.flags ?? []).join(', ')}` : null,
            step.detail,
          ].filter(Boolean).join(' · ')
          return React.createElement('button', {
            type: 'button',
            className: `stepflow-step${step.sessionId ? ' stepflow-step--clickable' : ''}${isCursor ? ' stepflow-panel__cursor' : ''}`,
            title: step.sessionId ? t('panel.open') : undefined,
            onClick: async (event) => {
              event.preventDefault()
              if (typeof onOpen !== 'function' || step.sessionId === null) return
              await onOpen(step)
            },
          },
          React.createElement('span', { className: 'stepflow-step__n' }, `${step.n}/${total}`),
          React.createElement('span', { className: 'stepflow-step__title' }, step.title ?? `${t('panel.step')} ${step.n}`),
          React.createElement(Chip, { status: step.status }),
          sub === '' ? null : React.createElement('span', { className: 'stepflow-step__sub' }, sub))
        }

        // Подпись вкладки — компонент слота `sidebar.right.pane.tab.title` (живой
        // precedent: TerminalTitle в dsh-client-ui-sidebar-terminal), а не поле регистрации.
        const PanelTitle = () => React.createElement('span', { className: 'stepflow-tab-title' }, t('panel.title'))

        const Panel = (props) => {
          const [note, setNote] = React.useState(null)
          const sessionId = sessionIdFrom(props)
          const data = usePlan(sessionId)

          React.useEffect(() => {
            const error = planStore.error(sessionId)
            if (error !== null) setNote(error)
            else if (data !== null) setNote(null)
          }, [data, sessionId])

          const plan = data?.plan ?? (Array.isArray(data?.recent) && data.recent.length > 0 ? data.recent[0] : null)

          const onOpen = async (step) => {
            const result = await openSession(step.sessionId)
            if (result.opened === true) return
            setNote(result.copied === true ? t('panel.copyFallback') : t('panel.copyFailed'))
          }

          return React.createElement('div', { className: 'stepflow-panel' },
            React.createElement('style', null, STYLES),
            React.createElement('div', { className: 'stepflow-panel__head' },
              React.createElement('span', { className: 'stepflow-panel__objective' }, plan?.objective ?? t('panel.title')),
              plan === null ? null : React.createElement('span', { className: 'stepflow-panel__meta' }, plan.running === true ? t('panel.running') : t('panel.idle'))),
            plan === null
              ? React.createElement(React.Fragment, null,
                  React.createElement('div', null, t('panel.empty')),
                  React.createElement('div', { className: 'stepflow-panel__hint' }, t('panel.emptyHint')))
              : React.createElement(React.Fragment, null,
                  React.createElement('div', { className: 'stepflow-panel__meta' },
                    `${t('panel.cursor')} ${plan.cursor}/${plan.steps.length}${plan.stopReason ? ` · ${t('panel.stopped')} ${plan.stopReason}` : ''}`),
                  React.createElement('div', { className: 'stepflow-panel__hint' }, t('panel.openHint')),
                  plan.steps.map((step) => React.createElement(StepRow, {
                    key: `${step.n}-${step.attempt ?? 0}`,
                    step,
                    total: plan.steps.length,
                    isCursor: step.n === plan.cursor,
                    onOpen,
                  }))),
            note === null ? null : React.createElement('div', { className: data === null ? 'stepflow-panel__note' : 'stepflow-panel__hint' }, note))
        }

        const TurnCard = (props) => {
          const sessionId = sessionIdFrom(props)
          const data = usePlan(sessionId)

          const plan = data?.plan ?? null
          // Карточка есть только у планировщика с планом; у шаг-сессий её нет.
          if (plan === null || plan.kind !== 'planner') return null
          const current = plan.steps.find((step) => step.n === plan.cursor) ?? plan.steps.at(-1)
          return React.createElement('div', { className: 'stepflow-card' },
            React.createElement('style', null, STYLES),
            React.createElement('span', { className: 'stepflow-card__status' }, `${t('card.openPlan')} ${plan.planId}`),
            React.createElement(Chip, { status: current?.status ?? 'planned' }),
            React.createElement('span', null, `${t('panel.step')} ${current?.n ?? '?'}/${plan.steps.length}`),
            React.createElement('span', { className: 'stepflow-card__detail' }, current?.detail ?? plan.stopReason ?? ''),
            current?.sessionId
              ? React.createElement('button', {
                  type: 'button',
                  className: 'stepflow-card__link',
                  onClick: () => void openSession(current.sessionId),
                }, `${t('panel.step')} ${current.n} ↗`)
              : null)
        }

        const disposers = []
        const register = (run) => {
          const label = 'reg#' + dbg.notes.length
          try {
            const handle = run()
            disposers.push(typeof handle === 'function' ? handle : () => {})
            dbg.notes.push(`ok ${label}`)
          } catch (error) {
            dbg.notes.push(`ERR ${label}: ${String(error?.message ?? error)}`)
            console.warn(`stepflow client: регистрация не удалась: ${String(error?.message ?? error)}`)
          }
        }

        // Панель правого сайдбара. Тело и подпись вкладки — keyed-слоты
        // `sidebar.right.pane.tab` и `sidebar.right.pane.tab.title`; регистрировать их
        // нужно через ctx.slots.inject — так делают официальные
        // dsh-client-ui-sidebar-terminal/-files (замер по отдаваемым бандлам этой сборки,
        // rev 60b408d8d569): голый ctx.slots.register сайдбар молча игнорирует. Поле
        // inject отдаёт компоненту идентификатор активной сессии.
        //
        // Кнопку в рейле объявляет сервис sidebarRightTabs.register({id, kind, …}), а kinds
        // сборки 0.2.2-rc.5 закрыты и перечислены живым замером сервиса: guide,
        // subagentchat, plan, changes-review, scheduleTask, files, text, terminal.
        // Своего kind плагину не завести, чужой переиспользовать нельзя — сервис бросает
        // `tab kind "text" is already registered (fallback)` (замер 02.12.2026, живая
        // страница GUI). Значит вкладка в рейле rightbar плагину в этой сборке недоступна;
        // слоты тела и подписи остаются зарегистрированными — как только хост откроет
        // плагинам собственный kind, вкладка появится сама, здесь ничего менять не нужно.
        const tabKey = '@local/dsh-stepflow'
        const tabInject = (sessionId) => ({ sessionId })
        register(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: tabKey,
          locale: tabKey,
          inject: tabInject,
        }, Panel)))
        register(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab.title',
          key: tabKey,
          locale: tabKey,
          inject: tabInject,
        }, PanelTitle)))

        // Карточка в хвосте хода планировщика: списковый слот через inject
        // (форма регистрации — шаблон decoration/client.js и precedent dsh-client-ui-deliverables).
        register(() => ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
          name: 'conversation.chat.turnTail',
          id: '@local/dsh-stepflow/turn-card',
          order: 40,
        }, TurnCard)))

        // Ключи `%%N` в отправленных сообщениях:matcher UserText + его keyed-рендерер
        // (precedent: dsh-client-ui-secret-mask/src/client/index.ts:29-32,
        // dsh-message-quotes/src/client/index.ts:34-52).
        register(() => ctx.uiConversation.userText.register(stepKeyRule))
        register(() => ctx.slots.inject('conversation.user.text.node', () => ctx.slots.register({
          name: 'conversation.user.text.node',
          key: 'stepflow',
          priority: 100,
        }, StepKeyChip)))

        ctx.effect(() => () => {
          if (planStore.timer !== null) {
            clearInterval(planStore.timer)
            planStore.timer = null
          }
          for (const dispose of disposers.reverse()) {
            try {
              dispose()
            } catch { /* очистка не роняет выгрузку */ }
          }
        }, 'stepflow client: панель, карточка и чипы %%N')
        dbg.reached = 'end'
        } catch (error) {
          dbg.applyError = String(error?.message ?? error)
          dbg.applyStack = String(error?.stack ?? '').split('\n').slice(0, 4).join(' | ')
        }
      },
    }
  },
})
