/**
 * Парсер маркеров `%%N` (дизайн §2, §2.1) — чистая функция, без ввода-вывода и
 * без импортов DSH: тот же код исполняется в плагине и в тестах `node --test`.
 *
 * Контракт (§2.1, мобильный однострочный):
 *  - `%%` + цифры = всегда новый шаг, в любой позиции строки;
 *  - цифры идут сразу после `%%`, считываются жадно (`%%10` = шаг 10);
 *  - разделитель после цифр не нужен: `%%10Migration` = шаг 10 с телом "Migration";
 *  - одиночный `%` — обычный текст: `100%` и `50%%` (цифр сразу нет) маркерами не становятся;
 *  - алиас `..N` не принимается; `@@N` — только за флагом legacyAtAt и требует
 *    цифры и пробела слева, чтобы не съедать `@label`-упоминания и `@path`-файлы;
 *  - `verify:` — последняя непустая строка тела; `verify: -` = команды нет.
 *
 * Нумерация (§2, решение пользователя):
 *  - `strict` (по умолчанию): номера 1..N уникальны, по возрастанию, без пропусков;
 *    дубль или пропуск = типизированная ошибка с позицией и следующим свободным номером,
 *    план не создаётся;
 *  - `sequence`: каждая `%%` = новый шаг по порядку, номер — подсказка, несовпадение =
 *    предупреждение, план создаётся.
 */

/** Ключи, которые парсер знает в теле шага; неизвестный ключ = предупреждение. */
const KNOWN_KEYS = new Set(['verify'])

/**
 * Заголовок снимается только формой `Title: rest` в начале тела (§1 пример `%%1 Recon: list…`).
 * Точка в заголовке разрешена (найдено e2e-тестом конвейера): в форме `%%1 Создать note.txt:
 * Создай файл…` заголовок раньше не снимался — класс `[^:.]` отвергал всю форму, шаг оставался
 * с `title: null`, и сессия шага называлась `1/1 · шаг 1` вместо имени шага. Разделитель —
 * двоеточие, поиск ленивый до первого двоеточия; точка внутри заголовка больше не мешает.
 * Потолок длины держит заголовок коротким. Тело вида «Примечание. Дальше текст» заголовком
 * не считается (двоеточия нет) — так и задумано.
 */
const TITLE_RE = /^([^\n:]{1,80}?):\s+/

/** Ключ в последней непустой строке тела: `key: value`. */
const KEY_LINE_RE = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/

/**
 * Собирает регулярки маркеров из конфигурации.
 * @param {object} options { marker, markerAliases, legacyAtAt }
 * @returns {{ primary: RegExp, aliases: Array<{alias:string, re:RegExp}>, legacy: RegExp|null }}
 */
function buildMatchers(options = {}) {
  const marker = typeof options.marker === 'string' && options.marker !== '' ? options.marker : '%%'
  const escaped = marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const matchers = {
    primary: { alias: marker, re: new RegExp(`${escaped}(\\d+)`, 'g') },
    aliases: [],
    legacy: null,
  }
  // Алиасы вида `%%шаг N` включаются только списком markerAliases (по умолчанию пусто).
  for (const alias of Array.isArray(options.markerAliases) ? options.markerAliases : []) {
    if (typeof alias !== 'string' || alias === '' || alias === marker) continue
    const aliasEscaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    matchers.aliases.push({ alias, re: new RegExp(`${aliasEscaped}\\s*(\\d+)`, 'g') })
  }
  if (options.legacyAtAt === true) {
    // Требует цифры и пробела (или начала строки) слева: `@label` и `@path` не съедаются.
    matchers.legacy = { alias: '@@', re: /(?:^|(?<=\s))@@(\d+)(?=\s)/g }
  }
  return matchers
}

/** Одна позиция маркера: номер и индекс конца цифр. */
function findMarkers(text, matchers) {
  const found = []
  const collect = (entry) => {
    entry.re.lastIndex = 0
    let match
    while ((match = entry.re.exec(text)) !== null) {
      const digits = match[1]
      if (digits === undefined || digits === '') continue
      found.push({
        n: Number.parseInt(digits, 10),
        start: match.index,
        end: match.index + match[0].length,
        markerText: match[0],
        alias: entry.alias,
      })
      // Защита от нулевой длины совпадения (невозможна при обязательных цифрах).
      if (match[0].length === 0) entry.re.lastIndex += 1
    }
  }
  collect(matchers.primary)
  for (const alias of matchers.aliases) collect(alias)
  if (matchers.legacy !== null) collect(matchers.legacy)
  found.sort((a, b) => a.start - b.start)
  return found
}

/** Предупреждения о гоных `%%` без цифр: похоже на опечатку (§2 таблица). */
function loneMarkerWarnings(text, matchers, markers) {
  const warnings = []
  const marker = matchers.primary.alias
  let from = 0
  for (;;) {
    const at = text.indexOf(marker, from)
    if (at === -1) break
    const digits = /^(\d+)/.exec(text.slice(at + marker.length))
    const insideKnown = markers.some((m) => m.start === at)
    if (digits === null && !insideKnown) {
      warnings.push({
        code: 'MARKER_WITHOUT_DIGITS',
        position: at,
        detail: `\`${marker}\` без цифр рядом не создаёт шаг — похоже на опечатку; нужно \`${marker}N\`.`,
      })
    }
    from = at + marker.length
  }
  return warnings
}

/**
 * Разбор `verify:` из последней непустой строки тела (§2, §2.1: мобильный контракт
 * даёт `… update the tests, verify: npm test.` — ключ стоит в конце строки тела).
 * Ключ обязан стоять в начале строки или после пробела/запятой/точки с запятой:
 * `node -e "verify: ok"` ключом не считается. Ключ ищется первый слева, остаток
 * строки — команда целиком (внутренние двоеточия и кавычки сохраняются).
 */
const VERIFY_INLINE_RE = /verify\s*:\s*(.*)$/gi

function verifyOccurrences(line) {
  const found = []
  VERIFY_INLINE_RE.lastIndex = 0
  let match
  while ((match = VERIFY_INLINE_RE.exec(line)) !== null) {
    const before = match.index === 0 ? '' : line[match.index - 1]
    if (match.index === 0 || /[\s,;]/.test(before)) found.push({ index: match.index, value: match[1], span: match[0].length })
    if (match[0].length === 0) VERIFY_INLINE_RE.lastIndex += 1
  }
  return found
}

/** Одна точка на конце строки = синтаксис предложения (§2.1), снимаем с команды. */
function trimVerifyValue(value) {
  const trimmed = String(value ?? '').trim()
  if (trimmed.endsWith('.')) return trimmed.slice(0, -1).trim()
  return trimmed
}

/** Разбор `verify:` из последней непустой строки тела. Возвращает { verify, body, warnings }. */
function splitVerify(body, position) {
  const warnings = []
  const lines = body.split('\n')
  let lastIndex = -1
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i].trim() !== '') {
      lastIndex = i
      break
    }
  }
  if (lastIndex === -1) return { verify: null, body: body.trim(), warnings }
  const line = lines[lastIndex]
  const occurrences = verifyOccurrences(line)
  if (occurrences.length > 0) {
    const first = occurrences[0]
    const raw = trimVerifyValue(first.value)
    const verify = raw === '-' || raw === '' ? null : raw
    const prefix = line.slice(0, first.index).replace(/[\s,;]+$/, '')
    const kept = lines.slice(0, lastIndex).concat(prefix === '' ? [] : [prefix])
    return { verify, body: kept.join('\n').trim(), warnings }
  }
  const match = KEY_LINE_RE.exec(line.trim())
  if (match === null) return { verify: null, body: body.trim(), warnings }
  const key = match[1]
  if (!KNOWN_KEYS.has(key)) {
    warnings.push({
      code: 'UNKNOWN_KEY',
      position,
      detail: `неизвестный ключ \`${key}:\` в теле шага — известен только \`verify:\`; строка осталась текстом.`,
    })
    return { verify: null, body: body.trim(), warnings }
  }
  // Ключ `verify:` в начале строки уже разобран выше (occurrences его ловят).
  return { verify: null, body: body.trim(), warnings }
}

/** Проверка строгой нумерации: уникальность, возрастание, без пропусков. */
function checkStrictNumbering(steps) {
  const errors = []
  const seen = new Map()
  let expected = 1
  for (const step of steps) {
    if (seen.has(step.n)) {
      errors.push({
        code: 'PLAN_MARKER_INVALID',
        step: step.n,
        position: step.position,
        detail: `шаг ${step.n} повторяется; следующий свободный номер — ${expected}.`,
        nextFree: expected,
      })
      seen.set(step.n, step.position)
      continue
    }
    seen.set(step.n, step.position)
    if (step.n !== expected) {
      errors.push({
        code: 'PLAN_MARKER_INVALID',
        step: step.n,
        position: step.position,
        detail: step.n > expected
          ? `пропуск: ожидался шаг ${expected}, стоит ${step.n}; следующий свободный номер — ${expected}.`
          : `нумерация идёт по возрастанию: ожидался шаг ${expected}, стоит ${step.n}; следующий свободный номер — ${expected}.`,
        nextFree: expected,
      })
    }
    expected = Math.max(expected, step.n) + 1
  }
  return errors
}

/**
 * Полный разбор текста плана.
 * @param {string} text исходное сообщение пользователя дословно
 * @param {object} options { marker='%%', markerAliases=[], legacyAtAt=false,
 *                           numbering='strict'|'sequence', maxSteps=50 }
 * @returns {{ ok: boolean, objective: string, steps: Array, warnings: Array, errors: Array }}
 *          steps: { n, title, body, verify, raw, position }
 */
export function parsePlan(text, options = {}) {
  const source = typeof text === 'string' ? text : ''
  const numbering = options.numbering === 'sequence' ? 'sequence' : 'strict'
  const maxSteps = Number.isSafeInteger(options.maxSteps) && options.maxSteps > 0 ? options.maxSteps : 50
  const matchers = buildMatchers(options)
  const warnings = []
  const errors = []

  if (source.trim() === '') {
    return { ok: false, objective: '', steps: [], warnings, errors: [{ code: 'PLAN_EMPTY', detail: 'пустой текст плана.' }] }
  }

  const markers = findMarkers(source, matchers)
  warnings.push(...loneMarkerWarnings(source, matchers, markers))

  if (markers.length === 0) {
    return {
      ok: false,
      objective: '',
      steps: [],
      warnings,
      errors: [{ code: 'PLAN_NO_MARKERS', detail: `в тексте нет маркеров \`${matchers.primary.alias}N\`.` }],
    }
  }

  const objectiveRaw = source.slice(0, markers[0].start)
  // Снимаем префикс цели и terminating-точку предложения (§2.1: `Goal: … v2. %%1 …`).
  const objective = objectiveRaw
    .replace(/^\s*(goal|objective|цель|задача|план)\s*[:\-–—]\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.。]$/, '')

  const steps = []
  for (let i = 0; i < markers.length; i += 1) {
    const marker = markers[i]
    const next = markers[i + 1]
    const rawBody = source.slice(marker.end, next === undefined ? source.length : next.start)
    const split = splitVerify(rawBody, marker.start)
    warnings.push(...split.warnings)
    let title = null
    let body = split.body
    const titleMatch = TITLE_RE.exec(body)
    if (titleMatch !== null) {
      title = titleMatch[1].trim()
      body = body.slice(titleMatch[0].length).trim()
    }
    steps.push({
      n: marker.n,
      title,
      body,
      verify: split.verify,
      raw: source.slice(marker.start, next === undefined ? source.length : next.start).trim(),
      position: marker.start,
    })
  }

  if (numbering === 'strict') {
    errors.push(...checkStrictNumbering(steps))
  } else {
    steps.forEach((step, index) => {
      if (step.n !== index + 1) {
        warnings.push({
          code: 'NUMBERING_HINT',
          step: step.n,
          position: step.position,
          detail: `в режиме \`sequence\` номер — подсказка: шаг \`%%${step.n}\` стал шагом ${index + 1}.`,
        })
      }
    })
    // Номер становится фактическим порядком; дубликаты больше не ломают план.
    steps.forEach((step, index) => {
      step.requested = step.n
      step.n = index + 1
    })
  }

  if (steps.length > maxSteps) {
    errors.push({
      code: 'PLAN_TOO_MANY_STEPS',
      detail: `шагов ${steps.length}, потолок \`maxSteps\` = ${maxSteps}.`,
    })
  }

  for (const step of steps) {
    if (step.body === '' && step.title === null) {
      warnings.push({
        code: 'EMPTY_STEP_BODY',
        step: step.n,
        position: step.position,
        detail: `у шага ${step.n} пустое тело — исполнителю нечего делать.`,
      })
    }
  }

  return {
    ok: errors.length === 0,
    objective,
    steps: errors.length === 0 ? steps : [],
    warnings,
    errors,
  }
}

/**
 * Продление существующего плана новыми маркерами (вход `%%3` следующим сообщением).
 * @param {Array} existingSteps шаги состояния { n, title, body, verify }
 * @param {string} text новое сообщение
 * @param {object} options те же опции парсера
 */
export function extendPlan(existingSteps, text, options = {}) {
  const numbering = options.numbering === 'sequence' ? 'sequence' : 'strict'
  const parsed = parsePlan(text, { ...options, numbering: 'sequence' })
  const taken = existingSteps.map((s) => s.n)
  const warnings = [...parsed.warnings]
  const errors = [...parsed.errors]
  const additions = []
  for (const step of parsed.steps) {
    const requested = step.requested ?? step.n
    if (numbering === 'strict') {
      const expected = taken.length + 1
      if (requested !== expected) {
        errors.push({
          code: 'PLAN_MARKER_INVALID',
          step: requested,
          position: step.position,
          detail: `строго: ожидался шаг ${expected}, стоит \`%%${requested}\`; следующий свободный номер — ${expected}.`,
          nextFree: expected,
        })
        continue
      }
    }
    const n = taken.length + additions.length + 1
    additions.push({ ...step, n, requested, position: step.position })
    if (numbering === 'sequence' && requested !== n) {
      warnings.push({
        code: 'NUMBERING_HINT',
        step: requested,
        position: step.position,
        detail: `в режиме \`sequence\` номер — подсказка: \`%%${requested}\` стал шагом ${n}.`,
      })
    }
  }
  return {
    ok: errors.length === 0 && additions.length > 0,
    additions: errors.length === 0 ? additions : [],
    warnings,
    errors,
  }
}

/** Есть ли в тексте маркеры (быстрая проверка для слушателя событий). */
export function hasMarker(text, options = {}) {
  const matchers = buildMatchers(options)
  const markers = findMarkers(typeof text === 'string' ? text : '', matchers)
  return markers.length > 0
}

/** Достаёт текст сообщения из события `user/message` (защитное чтение формы). */
export function textOfUserMessage(event) {
  if (event === null || typeof event !== 'object') return ''
  const content = event.content ?? event.message?.content ?? event.text
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
      .join('')
  }
  return ''
}

/** Прямое человеческое сообщение? (отличаем от инжекта модели и продолжения цели) */
export function isDirectHumanMessage(event) {
  if (event === null || typeof event !== 'object') return false
  const source = event.source
  if (source === null || source === undefined) return true
  if (typeof source === 'string') return source === 'user' || source === 'human'
  const kind = source.kind
  if (kind === undefined) return true
  if (kind === 'user' || kind === 'human') {
    // agent.inject() и продолжение цели тоже идут человекоподобным источником —
    // проверяем подсказки, когда они есть.
    if (source.injected === true || source.goal === true || source.agent === true) return false
    return true
  }
  return false
}
