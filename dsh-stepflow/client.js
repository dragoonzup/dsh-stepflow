/**
 * stepflow — клиентская половина (дизайн §9, M4): панель правого сайдбара и
 * карточка в хвосте хода чата планировщика.
 *
 * Правила, которые здесь держатся:
 *  - React из таблицы модулей браузера (`require('react')`), второго React нет;
 *  - регистрируемое принадлежит `ctx.effect`, очистка на выгрузку;
 *  - никаких DOM-вставок вне слотов; стили — элемент внутри дерева компонентов;
 *  - цвета только из токенов темы `--dsw-alias-*` (наследуются, включая тёмную тему);
 *  - текст интерфейса через клиентскую локаль, со словарём-страховкой;
 *  - панель читает только GET `/stepflow/state` (мутирующего пути нет);
 *  - клик по строке: пробуем открыть сессию через доступные клиентские сервисы;
 *    если открытия нет — canonical-mention копируется, панель честно это говорит.
 */
/* global window */
window.__ModuleLoader__.load({
  id: '@local/dsh-stepflow',
  factory(require) {
    const React = require('react')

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
`

    /**
     * @param {string[]} required обязательные сервисы клиентского контекста
     */
    return {
      inject: ['slots'],
      apply(ctx) {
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
            ctx.sidebarRight?.tab?.contentId,
            ctx.sidebarRight?.current?.contentId,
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

        /** Открыть сессию шага: feature-detection клиентских сервисов; откат — буфер обмена. */
        const openSession = async (id) => {
          const attempts = [
            () => ctx.sessions?.select?.(id),
            () => ctx.sessions?.open?.(id),
            () => ctx.sessionNavigation?.open?.(id),
            () => ctx.uiSession?.select?.(id),
            () => ctx.session?.select?.(id),
          ]
          for (const attempt of attempts) {
            try {
              const result = attempt()
              if (result === undefined) continue
              await result
              ctx.layout?.openRightbar?.(false)
              return { opened: true }
            } catch { /* следующий сервис */ }
          }
          try {
            await navigator.clipboard.writeText(mentionOf('шаг', id))
            return { opened: false, copied: true }
          } catch {
            return { opened: false, copied: false }
          }
        }

        async function loadState(sessionId) {
          const url = sessionId === null ? '/stepflow/state' : `/stepflow/state?session=${encodeURIComponent(sessionId)}`
          const response = await fetch(url, { credentials: 'same-origin', headers: { accept: 'application/json' } })
          if (response.ok !== true) throw new Error(`HTTP ${response.status}`)
          return await response.json()
        }

        const Chip = ({ status }) => {
          const tone = STATUS_TONE[status] ?? 'muted'
          return React.createElement('span', { className: `stepflow-chip stepflow-chip--${tone}` }, statusLabel(status))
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

        const Panel = (props) => {
          const [data, setData] = React.useState(null)
          const [note, setNote] = React.useState(null)
          const [failed, setFailed] = React.useState(false)
          const sessionId = sessionIdFrom(props)

          React.useEffect(() => {
            let disposed = false
            const tick = async () => {
              try {
                const payload = await loadState(sessionId)
                if (disposed) return
                setData(payload)
                setFailed(false)
              } catch (error) {
                if (disposed) return
                setFailed(true)
                setNote(String(error?.message ?? error))
              }
            }
            void tick()
            const timer = setInterval(() => {
              if (typeof document !== 'undefined' && document.hidden === true) return
              void tick()
            }, 2500)
            return () => {
              disposed = true
              clearInterval(timer)
            }
          }, [sessionId])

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
            note === null ? null : React.createElement('div', { className: failed === true ? 'stepflow-panel__note' : 'stepflow-panel__hint' }, note))
        }

        const TurnCard = (props) => {
          const [data, setData] = React.useState(null)
          const sessionId = sessionIdFrom(props)

          React.useEffect(() => {
            if (sessionId === null) return undefined
            let disposed = false
            const tick = async () => {
              try {
                const payload = await loadState(sessionId)
                if (disposed) return
                setData(payload)
              } catch {
                if (disposed) return
                setData(null)
              }
            }
            void tick()
            const timer = setInterval(() => {
              if (typeof document !== 'undefined' && document.hidden === true) return
              void tick()
            }, 4000)
            return () => {
              disposed = true
              clearInterval(timer)
            }
          }, [sessionId])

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
          try {
            const handle = run()
            disposers.push(typeof handle === 'function' ? handle : () => {})
          } catch (error) {
            console.warn(`stepflow client: регистрация не удалась: ${String(error?.message ?? error)}`)
          }
        }

        // Панель правого сайдбара: вкладка + тело на keyed-сиденье (precedent: dsh-client-ui-sidebar-right).
        if (typeof ctx.sidebarRightTabs?.register === 'function') {
          register(() => ctx.sidebarRightTabs.register({
            id: '@local/dsh-stepflow',
            kind: 'stepflow',
            title: t('panel.title'),
            guide: [{ title: t('panel.guide.title'), detail: t('panel.guide.detail'), order: 40, priority: 40 }],
          }))
          register(() => ctx.slots.register({ name: 'sidebar.right.pane.tab', key: '@local/dsh-stepflow', order: 40, label: t('panel.title') }, Panel))
        }

        // Карточка в хвосте хода планировщика: списковый слот через inject
        // (форма регистрации — шаблон decoration/client.js и precedent dsh-client-ui-deliverables).
        register(() => ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
          name: 'conversation.chat.turnTail',
          id: '@local/dsh-stepflow/turn-card',
          order: 40,
        }, TurnCard)))

        ctx.effect(() => () => {
          for (const dispose of disposers.reverse()) {
            try {
              dispose()
            } catch { /* очистка не роняет выгрузку */ }
          }
        }, 'stepflow client: панель и карточка')
      },
    }
  },
})
