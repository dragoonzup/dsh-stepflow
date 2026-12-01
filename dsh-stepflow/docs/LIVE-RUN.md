# Живой прогон stepflow (M0–M5) — runbook

Воркспейс прогона: `C:\Users\ss\DSHplagins\stepflow-demo` (чистый git, `check.js` по этапам 1–3).
Правила приёмки — чек-листы в конце `README.md`; здесь только порядок действий и где искать доказательства.

## Предварительные условия (проверяются перед прогоном)

1. Дерево воркспейса чистое: `git -C stepflow-demo status --porcelain` пусто (иначе `vcsMode: require_clean`
   даёт `PLAN_DIRTY_TREE`). `.plan/` состоит в репозитории — артефакты плана коммитятся вместе с шагом.
2. Бандл установлен как `link:C:\Users\ss\DSHplagins\NewSessionPlug\dsh-stepflow` (строки `stepflow`
   и `preset-step-worker`) — `plugin_manager list_bundles` показывает `installed: true, enabled: true`.
3. Изменения хост-половины (`index.js`, `lib/*`, `cordis.patch.yml`) процесс подхватывает только на старте:
   нужен рестарт `dsh web` (клиентский бандл — по HMR). Рестарт убивает сессию агента, которая внутри
   этого сервера, поэтому рестарт делается скриптом **извне** дерева процесса:
   `C:\Users\ss\.dsh\web-restart-stepflow.ps1` (одноразовая задача `schtasks`, сама себя удаляет;
   лог `C:\Users\ss\.dsh\web-restart-stepflow.log`, консоль сервера — `web-server-console.log`).

## Шаг 1 — M0: цепочка швов на одной сессии

Команда `/stepflow-m0` в чате планировщика (воркспейс = stepflow-demo). Ожидаем ответ-квитанцию:

```
stepflow M0: сессия stepflow-m0-<planId>
пресет: step-worker · cwd: C:\Users\ss\DSHplagins\stepflow-demo
create: <ms> · activate: <ms> · attach: <ms> (прикреплена) · rename: <ms> · prompt accepted: <ms>
turn/end: completed (turn 1)
события шаговой сессии: user/message, turn/start, …, turn/end
итого: <ms> · лог: .plan/m0-log.jsonl
```

Ключевое: `activate` до `prompt` (холодная сессия prompt не принимает) и `turn/end` в логе.
События пишутся в `.plan/m0-log.jsonl` (`m0/create`, `m0/activate`, `m0/attach`, `m0/rename`,
`m0/prompt`, затем события шаг-сессии).

## Шаг 2 — M1–M3: план из сообщения человека

Текст плана (одним сообщением, дословно; маркеры `%%N` в начале строк):

```
Чиним игрушечное приложение stepflow-demo: три шага по очереди, приёмка по check.js.
%%1 Починить add: в app.js функция add должна возвращать сумму a и b, а не разность. Больше ничего не менять; сводку записать в .plan/summaries/01.md. verify: node check.js 1
%%2 Добавить mul: в app.js добавь экспортируемую функцию mul(a, b) — произведение a и b; ничего лишнего; сводку записать в .plan/summaries/02.md. verify: node check.js 2
%%3 Добавить sum: в app.js добавь экспортируемую функцию sum(arr) — сумму элементов массива; сводку записать в .plan/summaries/03.md. verify: node check.js 3
```

Приёмка: `.plan/state.json` (шаги `done`, курсор 4), `git log` = три коммита `step N: …`,
в чате планировщика по анонсу на шаг с ссылкой `@[Шаг N](dsh-session:…)`, в сайдбаре —
шаговые сессии с именами `1/3 · Починить add` …

## Шаг 3 — M4: панель и карточка

Правый сайдбар → вкладка «Конвейер stepflow»: шаги, статусы, курсор; клик по строке открывает
сессию шага. Карточка хода в чате планировщика отражает текущий шаг; без плана панель пустая.
Данные — только `GET /stepflow/state?session=<id планировщика>` (мутирующего пути нет).

## Шаг 4 — M5: рестарт и архив

После `web-restart-stepflow.ps1` (или любого рестарта `dsh web`) план с незакрытыми шагами
возобновляется с курса (`autoResumeAfterRestart`), шаги `running/verifying/repairing`
возвращаются в `ready` (строка `stepflow: возобновлены после перезапуска планы: …` в консоли).
Сбой шва (активация/архив сессии) = `blocked` + остановка с причиной, а не «успех»;
продолжение — только `/stepflow-resume`.

## Красный verify (ремонтный тур) — отдельная проверка

Для проверки пути «красный verify → один ремонтный тур → `.plan/failures/NN.md` → продолжение»
используются шаги с намеренно красной приёмкой (`verify: node -e "process.exit(1)"`). Отдельный
прогон это делает на отдельном воркспейсе-копии, чтобы не ломать приёмку основного прогона.

## Красная карточка хода: `invalid session reference URI` (исправлено в 0.3.1)

Симптом: каждый шаг после первого гаснет за долю секунды, в чате
«This turn failed — invalid session reference URI "dsh-session:c3RlcGZs…" — Unexpected
token 's', "stepflow-2"… is not valid JSON», в состоянии шаг закрыт с `flags: ["reportMissing"]`,
сводки нет.

Причина: DSH декодирует payload ссылки как `JSON.parse` и требует каноничности URI
(`dsh-session-reference/src/uri.ts:16-19, 26-41`), а резолвер вызывается на **каждом** прямом
сообщении пользователя в `agent/pre-step` (`dsh-session-reference/src/index.ts:128-135, 147-172`).
Плагин кодировал `base64url(сырой id)` — это не JSON, и пролог шага со ссылкой на сессию
предыдущего шага (`lib/contract.js:97`) обрывал ход вместе с ним.

Исправление: `sessionReferenceUri` (`lib/state.js`) и `mentionOf` (`client.js`) кодируют
`base64url(JSON.stringify(id))` — тот же алгоритм, что у DSH (портативный бандл пакет DSH в
рантайме не импортирует). `tests/state.test.mjs` делает round-trip по плоской копии правил
декода DSH и сверяет host и client между собой. Нужен рестарт `dsh web`: хост-половина
подхватывается только на старте.

Приёмка: ссылка в чате планировщика кликабельна и открывает шаг-сессию; DSH переписывает
`@[Шаг N](dsh-session:…)` в читаемый `@Шаг N` и подставляет снапшот ссылки после сообщения;
ходы шагов 2..N не падают, `reportMissing` исчезает.

## Где смотреть доказательства

| Что | Где |
|---|---|
| швы M0 (времена, причины) | `stepflow-demo/.plan/m0-log.jsonl`, квитанция команды |
| состояние и курсор | `stepflow-demo/.plan/state.json`, `/stepflow-status` |
| коммиты шагов | `git -C stepflow-demo log --oneline` (`step N: …`) |
| сводки/поломки/логи | `.plan/summaries/NN.md`, `.plan/failures/NN.md`, `.plan/logs/NN.jsonl`, `.plan/reports/NN.json` |
| реестр планов | `$DSH_HOME/stepflow/plans.json` (вне пакета) |
| монтирование строк бандла | `C:\Users\ss\.dsh\web-server-console.log` (строки `stepflow`) |
