# Ревью отдельных коммитов — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** в режиме «Ревью» открыть один коммит ветки или несколько подряд, писать к ним комментарии, пока агент коммитит дальше; итог ветки остаётся правдой для «Устаревших», счётчиков и отправки.

**Architecture:** вид — пара коммитов `ReviewView {from, to}`; «Вся ветка» — отсутствие вида. Панель владеет видом и передаёт его в запросы worker (`review.snapshot`, `notes.review`, `notes.add`, `drafts.place`, `review.diffOpen`, `review.diffRefresh`); worker проверяет вид по текущему снимку ветки и строит файлы через `reviewFilesBetween(from, to)`. Размещение заметки делает `reviewThreads` в два прохода: по ветке (устаревание) и по виду (место, правила «не назад», «нет файла», «изменено в этом коммите»).

**Tech Stack:** TypeScript без сборки (Orca strip types), worker на Node, панель и вкладка Diff — HTML в Chromium; тесты `orca/testing` + `node:test`, браузерные — `test/*.js` через `test/panel-selection.test.mjs`.

**Spec:** `docs/superpowers/specs/2026-12-08-commit-review-design.md`

## Global Constraints

- Рабочая папка — worktree `/home/predmaxim/Projects/orca-git-log/.claude/worktrees/commit-review`, ветка `feat/commit-review`. В `main` и в `~/Projects/orca-git-log-dev` ничего не править.
- Любой прогон тестов — только под лимитом памяти: `systemd-run --user --scope -q -p MemoryMax=8G -p MemorySwapMax=0 -- orca plugin test .` (весь набор ~60 с, 461 тест на старте). Отдельный файл: `systemd-run --user --scope -q -p MemoryMax=8G -p MemorySwapMax=0 -- orca plugin test . 2>&1 | grep -E "✖|fail|<имя теста>"` — `orca plugin test` не принимает фильтр, смотреть вывод. Прогон дольше 2 минут — остановить и искать утечку.
- Окончания строк: CRLF — `src/worker/notePlace.ts`, `src/worker/notes.ts`, `src/worker/review.ts`, `src/worker/testkit.ts`, `src/shared/notes.ts`, `src/ui/notes.ts`, `src/ui/diff-app.ts`, `src/worker/outdated.test.ts`, `src/worker/review.test.ts`, `src/worker/notes.test.ts`. Смешанные — `src/worker/main.test.ts`, `src/worker/notePlace.test.ts` (CRLF 1-209, LF 210-286). После каждой правки: `git diff --stat` (не должно быть замены всего файла) и `git ls-files --eol <файл>`. В смешанный файл вставлять скриптом, сохраняя окончания соседних строк.
- Строки интерфейса — в `src/shared/i18n.ts`, в `en` и в `ru` в том же порядке; русские кавычки «…»; множественное в `ru` — `{one, few, many, other}`.
- Новые команды git — только с входами 40 hex из снимка или хранилища, путь — через `:(literal)` после `--`; каждая — строкой в `docs/git-safety.md` (следующий номер 78).
- Без новых зависимостей. Без ИИ-соавторов в коммитах. Сообщение коммита — одно английское предложение в стиле истории репозитория.
- Хранение заметок не меняется: новые поля `ReviewNote` (`changedHere`, `changedBy`) вычисляются и не сохраняются.

## Review Focus

1. Агент делает amend или rebase коммита вида, пока пользователь пишет комментарий: вид возвращается к «Вся ветка» с сообщением, черновик цел, сохранение по пропавшему виду отклоняется `reviewRangeChanged`, а не пишет заметку с висячим `range`. Тест — Task 2 (`notes.add refuses a view whose commit left the branch`).
2. Зажатая стрелка в «Коммитах» в ревью: вид меняется один раз, когда клавишу отпустили, а не на каждый пройденный коммит; запоздалый ответ старого вида не подменяет новый. Тест — Task 5 (`held arrow loads one view`).
3. Коммит слияния внутри ветки и строки журнала без родителей: вид коммита берёт первого родителя; строка без `parents[0]` не создаёт вид и не роняет панель. Тест — Task 2 (`view of a merge commit uses its first parent`) и Task 5 (`row without parents keeps the view`).
4. Заметка с битым или старым `range` (не hex, нет поля): версия берётся из `rev`, ничего не падает. Тест — Task 1 (`a note with a broken range falls back to rev`).
5. Вид из многих коммитов с большим числом файлов: `review.snapshot` с видом листается страницами, как ветка. Тест — Task 2 (`a view pages its files`).

---

### Task 1: Размещение заметки в виде и коммит, изменивший строки

**Files:**
- Modify: `src/shared/protocol.ts:96-111,182-195` (типы)
- Modify: `src/worker/notePlace.ts` (CRLF)
- Test: `src/worker/notePlace.test.ts` (дописывать в LF-часть, после строки 286)

**Interfaces:**
- Produces (protocol.ts):
  ```ts
  /** A review view: the diff from..to inside the branch. Absent means the whole branch. */
  export interface ReviewView { from: string; to: string }
  // ReviewNote, computed and never stored:
  changedHere?: true   // a new-side note shown on the view's old side: this view rewrote its lines
  changedBy?: string   // for an outdated new-side note: the last commit that stopped its lines from carrying
  ```
- Produces (notePlace.ts):
  - `isAncestor(git: Git, a: string, b: string): Promise<boolean | null>` — `merge-base --is-ancestor a b` через кэш `ancestry` (перенести из `outdatedAtHead` :129-146, правила кэша те же: 0 — всегда, 1 — только не в shallow). `null` — любой другой код. `outdatedAtHead` вызывает его.
  - `carryOnto(git, blob: string, target: string, start: number, end: number, cache): Promise<{start: number; end: number} | null>` — ядро `reviewAnchor` :216-222 (`blobHunks` → `carryLines` → `ambiguousCarry`). `reviewAnchor` вызывает его, поведение `reviewAnchor` не меняется.
  - `oldSideAnchor(git, anchor: NoteAnchor, files: SelectionFile[], cache): Promise<{reviewPath: string; start: NotePoint; end: NotePoint} | null>` — файл по `(f.oldPath ?? f.path) === anchor.path`, цель `noteBlob(file, 'old')`, перенос `carryOnto`; `reviewPath = file.path`. Правило стороны удалений не применяется.
  - `noteVersion(note: ReviewNote): string | undefined` — `range.to`, если это 40 hex, иначе `rev`, если 40 hex.
  - `reviewThreads(git, all, review: {branch; files; hashes}, cache, view?: {to: string; files: SelectionFile[]})` — без `view` поведение прежнее. С `view` для каждой заметки ветки:
    1. `outdated` — по `review.files` (как сейчас);
    2. скрыта (нет `reviewPath`), если `view.to !== noteVersion(n)` и `isAncestor(view.to, noteVersion(n)) === true`;
    3. иначе `reviewAnchor(n, view.files)` → `{reviewPath, start, end}`;
    4. иначе для `side === 'new'` — `oldSideAnchor(n, view.files)` → те же поля и `changedHere: true`;
    5. иначе без `reviewPath`. Нет файла в виде — тоже без `reviewPath`, `outdated` не ставится из-за этого.
    Возврат: `{...n, ...(outdated ? {outdated: true} : {}), ...placement}`. `legacy` — как сейчас.
  - `changedBy(git, notes: ReviewNote[], head: string, cache): Promise<Map<string, string>>` — только для `outdated && side === 'new'` с `noteVersion`. Одна команда на заметку: `git log --encoding=UTF-8 --format=%H --raw --no-abbrev -z -M --diff-merges=first-parent --ancestry-path <head> ^<version> -- :(literal)<path>` (разбор записей — как `src/worker/noteCommit.ts:15-46`). Идти от новых к старым; первый коммит, где `carryOnto(note.blob → oldBlob)` есть, а `newBlob` нет или перенос не удался, — Y. Код git ≠ 0 или нет такого коммита — заметки нет в ответе. Для `side === 'old'` Y не ищется (shortcut: заметка удаления получает «Устарела» без коммита; искать Y для неё, когда это попросят).

- [ ] **Step 1: Write the failing tests** в `notePlace.test.ts` (LF-часть), helper `repo()` из файла (:23): ветка `main`, коммиты `A` (добавляет a.txt с SIX), `B` (переписывает строку 3), `C` (меняет другой файл b.txt), `D` (возвращает строку 3 как в A — только в последнем тесте). Файлы вида — `reviewFilesBetween(git, from, to)` из `./headReview.ts`.

```ts
test('a commit view shows a note on its own commit and hides it on an older one', async () => {
  // note n1 on A new side line 3, range {from: base, to: A}; note n2 written in the whole branch at HEAD=C, range {from: base, to: C}, same lines as B left them
  // view A: n1 placed at line 3 with outdated: true (B rewrote it); n2 has no reviewPath (A is an ancestor of C)
  // view C (only b.txt): n1 and n2 have no reviewPath, neither gets outdated from the view
})
test('a commit that rewrote the noted lines shows the note on its old side', async () => {
  // view B = {from: A, to: B}: n1.reviewPath === 'a.txt', n1.start.line === 3, n1.changedHere === true, n1.side === 'new'
})
test('the whole branch places notes as before', async () => {
  // reviewThreads without view: n1 outdated, no reviewPath, no changedHere — equal to the old result
})
test('changedBy names the last commit that stopped the lines from carrying', async () => {
  // changedBy(git, [n1 with outdated], C) → Map { n1 → B }; after D restores and E rewrites again → E
})
test('a note with a broken range falls back to rev', async () => {
  // range {from: 'x', to: 'not-hex'}, rev = A → noteVersion === A; reviewThreads with view does not throw
})
```

- [ ] **Step 2: Run tests, see them fail** (`isAncestor`/`changedBy`/`view` нет).
- [ ] **Step 3: Implement** типы в protocol.ts и функции выше в notePlace.ts. Кэш для `changedBy` не нужен (вызывается только для устаревших при `notes.review` и отправке).
- [ ] **Step 4: Run the whole suite**, все прежние 461 + новые проходят.
- [ ] **Step 5: Commit** `git add src/shared/protocol.ts src/worker/notePlace.ts src/worker/notePlace.test.ts && git commit -m "Place review notes in a commit view: not before the version they were written on, on the old side when the view rewrote them, and name the commit that outdated a note"`

### Task 2: Вид в worker: снимок, заметки, черновики, проверка HEAD

**Files:**
- Modify: `src/shared/protocol.ts` (`HeadReview`, request map :414-452)
- Modify: `src/worker/headReview.ts`
- Modify: `src/worker/main.ts:580-593` (`review.snapshot`), `:717-722` (`checkedReview`), `:724-733` (`notes.review`), `:743-757` (`drafts.place`), `:843-857` (`notes.add`)
- Modify: `src/worker/notes.ts` только если нужно прочитать `version` черновика (CRLF)
- Modify: `docs/git-safety.md` (строки 78-80)
- Test: `src/worker/headReview.test.ts` (LF)

**Interfaces:**
- Consumes: Task 1 (`ReviewView`, `reviewThreads(..., view)`, `isAncestor`, `noteVersion`, `changedBy`).
- Produces (protocol.ts):
  ```ts
  export interface ViewRange extends ReviewView { hashes: string[]; subject?: string } // rev-list to ^from, newest first; subject of `to` when hashes.length === 1
  // HeadReview gains:
  view?: ViewRange   // present when the request named a valid view; `files` are then the view's files
  gone?: true        // the request named a view that is no longer valid; this page is the whole branch
  // requests:
  'review.snapshot': { input: { root; cursor?: ReviewCursor; view?: ReviewView }; output: ReviewPage }
  'notes.review':    { input: { root; branch; head; view?: ReviewView }; output: … as now }
  'notes.add':       { input: { root; draft; branch?; head?; view?: ReviewView }; output: NoteResult }
  'drafts.place':    { input: { root; branch; head; view?: ReviewView; anchors: { anchor; branch?; version?: string }[] }; output: as now }
  ```
- Produces (headReview.ts): `readReviewView(git: Git, review: HeadReview, view: unknown): Promise<HeadReview | null>` — `null`, если `view` не `{from, to}` из 40 hex, `to` нет в `review.hashes` или `isAncestor(from, to) !== true`. Иначе `{...review, files: await reviewFilesBetween(git, from, to), view: {from, to, hashes: rev-list to ^from, subject?}}`. Тот же объект для того же `[review, from, to]` (кэш как в `readHeadReview`), чтобы `review.snapshot` переиспользовал id страниц. Больше 8000 коммитов в виде — `null` с причиной не нужен: вернуть `null` (shortcut: огромный вид не показывается, поднять предел, когда понадобится).
- Produces (main.ts):
  - `checkedReview(git, branch?, head?, from?)`: `head` подходит, если равен `snapshot.head` или входит в `snapshot.hashes` (показанный HEAD — предок текущего в ветке). Остальное как сейчас. Так перестают падать `notes.include`, `notes.delete`, `drafts.place`, `notes.review` и отправка, когда агент закоммитил.
  - `review.snapshot` с `view`: валидный — страница по `readReviewView`; невалидный — страница ветки и `gone: true`.
  - `notes.review` с `view`: `reviewThreads(git, list, review, blobPairs, viewFiles && {to, files})`, затем `changedBy(git, notes.filter(n => n.outdated), review.head, blobPairs)` → `changedBy` в каждую такую заметку.
  - `notes.add`: файлы для сверки якоря — у вида `readReviewView(...).files` и `range = {from: view.from, to: view.to}`; без вида — `head === review.head ? review.files : await reviewFilesBetween(git, review.from, head)` и `range = {from: review.from, to: head}`. Невалидный вид или нет файла — `reviewRangeChanged`.
  - `drafts.place` с `view`: место по файлам вида; черновик с `version` (40 hex) скрыт (`{branch}` без `at`), если `view.to !== version` и `isAncestor(view.to, version) === true`.

- [ ] **Step 1: Write the failing tests** в `headReview.test.ts`, helpers `fixture()`, `host()`, `base(root)` из файла (ветка `feature` от `HEAD~2`, затем коммиты в тесте):

```ts
test('a view snapshot lists the files of one commit and of a run', async () => {
  // view {from: X^, to: X}: files only of X, view.hashes = [X], view.subject = X's subject; run {from: O^, to: N}: view.hashes = [N, …, O]
})
test('a view whose commit left the branch comes back as the whole branch', async () => {
  // amend X → review.snapshot with old view → gone === true, files = whole branch, no view
})
test('notes.add refuses a view whose commit left the branch', async () => {
  // reviewRangeChanged; no note stored
})
test('a note added in a commit view keeps the view as its range', async () => {
  // notes.add with view {X^, X}, draft on X new side → stored note range {from: X^, to: X}, rev X
})
test('a note added on the shown HEAD survives a new commit', async () => {
  // show head H0, commit E, notes.add with head H0 (whole branch) → ok, range.to === H0; notes.reply and notes.resolve pass too
})
test('notes.review in a view hides newer notes and names the commit that outdated a note', async () => {
  // note from whole branch at HEAD hidden in an older commit view; note from A rewritten by B → in view A placed, outdated, changedBy === B
})
test('view of a merge commit uses its first parent', async () => {
  // merge M inside the branch: view {from: M^1, to: M} valid, view.hashes = rev-list M ^M^1
})
test('a view pages its files', async () => {
  // a run touching enough long paths to pass 900 000 bytes → review.snapshot returns next; second page completes the files; view kept on page 0
})
test('drafts.place in a view hides a draft typed on a newer version', async () => {
  // anchor + version = HEAD; view of an older commit → result {branch} without at
})
```

- [ ] **Step 2: Run tests, see them fail.**
- [ ] **Step 3: Implement** по Interfaces. Строки `docs/git-safety.md`: 78 — `isAncestor` в `reviewThreads`/`readReviewView`; 79 — `rev-list <to> ^<from>` и `log -1 --format=%s <to>` в `readReviewView`; 80 — `changedBy` (`log --ancestry-path … -- :(literal)<path>`). Формат строк — как 75 и 77.
- [ ] **Step 4: Run the whole suite.**
- [ ] **Step 5: Commit** `git add -A src docs/git-safety.md && git commit -m "Let the worker show, place notes on and save notes to a view of one commit or a run, and accept a shown HEAD the branch has grown past"`

### Task 3: Вкладка Diff в worker, отправка и текст для агента

**Files:**
- Modify: `src/shared/protocol.ts` (`DiffTabState`, requests `review.diffOpen`, `review.diffRefresh`, новый `review.whole`, событие `review.view`, `RevealResult.parent`)
- Modify: `src/worker/main.ts:42-55,296-389` (`ReviewTarget`, `syncReviewTab`, `keepReviewTarget`), `:439-447` (`reveal.take`), `:595-602`, `:970-1073` (`sendNotes`, `notes.send`)
- Modify: `src/worker/review.ts:32-36` (CRLF)
- Modify: `src/shared/notes.ts` (CRLF): `neverSent`
- Test: `src/worker/headReview.test.ts`, `src/worker/outdated.test.ts` (CRLF), `src/worker/reveal.test.ts`

**Interfaces:**
- Consumes: Task 2 (`readReviewView`, `ViewRange`, `checkedReview`), Task 1 (`changedBy`).
- Produces:
  - `src/shared/notes.ts`: `neverSent(note: ReviewNote): boolean` — ни одного сообщения пользователя с `sentAt`.
  - `ReviewTarget.view?: ReviewView`; `DiffTabState.view?: ViewRange & { count: number }` (для подписи вкладки).
  - `'review.diffOpen'` input + `view?: ReviewView`: с видом файл должен иметь `from/to` вида; без — как сейчас.
  - `'review.diffRefresh'` input + `view?: ReviewView | null`: `null` или отсутствие — «Вся ветка» (убрать `view` из цели), вид — поставить его. Путь сохраняется, если файл есть в новом наборе, иначе первый файл.
  - `'review.whole': { input: { root: string; id: string }; output: { ok: boolean; reason?: string } }` — убрать вид из цели, открыть вкладку на треде во всей ветке (как `review.diffOpen` с `note`), отправить событие `review.view { root, view: null }`.
  - `RevealResult.parent?: string` — `rev-parse --verify --quiet <hash>^1^{commit}`.
  - `syncReviewTab`: цель с `view` — файлы `readReviewView`; невалидный вид — убрать из цели, показать ветку. Если предыдущая цель показывала тот же вид и тот же путь, `open` переиспользуется (вкладка не пересоздаётся при новом HEAD).
  - `sendNotes`: `eligible = !n.outdated || allowOutdated || neverSent(n)`; перед `writeReview` — `changedBy` для устаревших, поле `changedBy` на объекте заметки. Отправка не падает, если HEAD сдвинулся во время неё (сделано в Task 2 через `checkedReview`), проверка `from` остаётся.
  - `notesFile` (review.ts): после строки `Lines:` — `Reviewed in: git diff <range.from>..<range.to> (git log --oneline <range.from>..<range.to>)`, если оба конца 40 hex; после `Outdated:` — `Changed by: <Y> (git show <Y> -- <path>)`, если есть `changedBy`. Тема коммита в текст не пишется: команда `git log --oneline` даёт её агенту (отступление от спеки ради одной команды git меньше).

- [ ] **Step 1: Write the failing tests:**

```ts
// headReview.test.ts
test('the review tab shows a view and keeps its page when the branch grows', async () => {
  // review.diffRefresh with view {X^, X} → diff.state: files of X, view.count === 1, view.subject; commit E → diff.state.open unchanged, view kept
})
test('review.whole drops the view and opens the thread in the whole branch', async () => {
  // posts { event: 'review.view', payload: { root, view: null } }; diff.state has no view and reveal === id
})
// outdated.test.ts (CRLF, рядом с :116 и :127)
test('the notes file names the review range and the commit that changed the lines', () => {
  // notesFile with n.range and n.changedBy → /Reviewed in: git diff a+\.\.b+/ and /Changed by: c+ \(git show c+ -- a\.txt\)/
})
test('send all takes an outdated thread that was never sent', async () => {
  // notes.send with two ids (no outdated flag): a never-sent outdated note is written with Changed by; an outdated note sent before is not
})
// reveal.test.ts
test('reveal.take gives the commit's first parent', async () => { /* parent === rev-parse hash^1 */ })
```

- [ ] **Step 2: Run tests, see them fail.**
- [ ] **Step 3: Implement** по Interfaces.
- [ ] **Step 4: Run the whole suite.**
- [ ] **Step 5: Commit** `git add -A src && git commit -m "Show a review view in the Diff tab without rebuilding it on new commits, send never-sent outdated threads with the commit that changed them, and tell the agent the range a thread was reviewed in"`

### Task 4: Вкладка Diff: вид, метки, «Не в этом виде», отправка

**Files:**
- Modify: `src/ui/api.ts` (review-функции), `src/ui/diff-app.ts:102-135` (CRLF), `src/ui/diff.ts:15-43,180-208,241-258,287-295`, `src/ui/notes.ts` (CRLF): `265-282, 380-410, 439-454, 470-485, 585-617, 811, 887-961, 1167-1186, 1188-1235, 1276-1311, 338-350`, `src/ui/notemodel.ts`, `src/ui/reviewdrafts.ts:5-13`, `src/shared/i18n.ts`, `src/ui/styles.css`
- Test: `test/review-diff.js`, `src/ui/api.test.ts`, `src/ui/notemodel.test.ts`

**Interfaces:**
- Consumes: Task 2-3 requests and `DiffTabState.view`, `ReviewNote.changedHere/changedBy`, `neverSent`.
- Produces (api.ts, остальные review-функции без изменений):
  ```ts
  reviewSnapshot(root: string, view?: ReviewView): Promise<HeadReview>
  openReviewDiff(root: string, file?: SelectionFile, note?: string, branch?: string, view?: ReviewView)
  refreshReviewDiff(root: string, snapshot?: HeadReview, view?: ReviewView | null)
  reviewNotes(root: string, branch: string, head: string, view?: ReviewView)
  noteAdd(root: string, draft: NoteDraft, branch: string, head: string, view?: ReviewView)
  placeDrafts(root: string, branch: string, head: string, anchors: { anchor; branch?; version? }[], view?: ReviewView)
  reviewWhole(root: string, id: string): Promise<{ ok: boolean; reason?: string }>
  ```
- Produces (notemodel.ts): `placedSide(n: ReviewNote): NoteSide` — `n.changedHere ? 'old' : n.side`.
- Produces (i18n, en / ru):
  - `noteChangedHere`: 'Changed in this commit' / 'Изменено в этом коммите'; `noteChangedHereRun`: 'Changed in these commits' / 'Изменено в этих коммитах'
  - `noteOutdatedBy`: 'Outdated · changed in {rev}' / 'Устарела · изменено в {rev}'; `noteOutdatedByTip`: 'These lines were already changed in {rev}' / 'Эти строки уже изменены в {rev}'
  - `noteNotInView`: 'Not in this view' / 'Не в этом виде'; `noteNotInViewTip`: 'Open in the whole branch' / 'Открыть во всей ветке'
  - `reviewViewCommit`: '{hash} «{subject}»' / '{hash} «{subject}»'; `reviewViewRun`: '{first}…{last} · {commits}' / то же (где `commits` — `t('commitsCount', {count})`)
- Поведение:
  - `DiffTabState.view` → `mountDiff` опция `view` → подпись в `syncHeader` рядом с путём (`reviewViewCommit` / `reviewViewRun`); `mountNotes` опция `view?: ReviewView` уходит во все вызовы выше; `historical` по-прежнему единственный запрет записи.
  - Отбор для файла (`attach`): `options.historical ? …как сейчас… : notes.filter(n => n.reviewPath === nextFile.path)`; `shownIn(n)`: `n.reviewPath ? files.findIndex(f => f.path === n.reviewPath) : -1`.
  - Колонка и отметки: `rowsAfter`, `mark`, `noteMarks` (diff.ts:288) берут `placedSide(n)` вместо `n.side`.
  - Карточка (`card`, после `...labels(n)`): `changedHere` → `noteChangedHere` (`noteChangedHereRun`, если в виде больше одного коммита); `outdated` и есть `reviewPath` → `noteOutdatedBy {rev: short(changedBy)}` с подсказкой `noteOutdatedByTip`, без `changedBy` — существующая `noteOutdated`. Тон `d-label outdated`.
  - Список (`item`): в виде, `!n.outdated && !n.reviewPath` → метка `noteNotInView`, клик → `api.reviewWhole(root, n.id)`; у устаревших подсказка `noteOutdatedByTip`, когда есть `changedBy`.
  - Отправка: `openSend` и счётчик `syncCount` (:346) берут `notes.filter(n => !n.outdated || neverSent(n))`; счётчик активных (:339) не меняется.
  - Черновик: `ReviewDraft.version?: string` = `options.view?.to ?? options.head`, пишется в `keepDraft` и в отделённый черновик (:611), уходит в `placeDrafts`.

- [ ] **Step 1: Write the failing tests:**

```js
// test/review-diff.js — новый mountDiff с view {from, to} и state.view {count: 1, subject: 'Fix parser'}
// 1. шапка содержит `${short(to)} «Fix parser»`
// 2. notes.review отвечает заметкой {side:'new', changedHere:true, reviewPath, start:{line:3}} → карточка стоит в левой колонке (split) и несёт «Changed in this commit»
// 3. заметка {outdated:true, reviewPath, changedBy:'b'.repeat(40)} → карточка с «Outdated · changed in bbbbbbb»
// 4. заметка без reviewPath и без outdated → в списке «Not in this view»; клик шлёт review.whole {root, id}
// 5. «Отправить всё» шлёт ids с никогда не отправленной устаревшей заметкой
// 6. notes.review, notes.add, drafts.place получили view в input
```
```ts
// api.test.ts: payloads of reviewSnapshot/refreshReviewDiff/reviewNotes/noteAdd/placeDrafts with view, and reviewWhole
// notemodel.test.ts: placedSide; neverSent (импорт из shared/notes.ts)
```

- [ ] **Step 2: Run tests, see them fail.**
- [ ] **Step 3: Implement** по Interfaces; вид меток — навык `orca-plugin-ui`.
- [ ] **Step 4: Run the whole suite.**
- [ ] **Step 5: Commit** `git add -A src test && git commit -m "Show the review view in the Diff tab: its caption, notes placed on the old side when the view rewrote them, outdated notes with the commit that changed them, threads not in this view opening the whole branch, and never-sent outdated threads in Send all"`

### Task 5: Панель: выбор вида, плашка, восстановление, команда Workflow

**Files:**
- Modify: `src/ui/app.ts` (`:54-79` состояние, `:143-156` заголовок «Файлов», `:386-436` подсветка, `:491-507` `rememberView`, `:751-807` `setRepo`, `:811-846` `start`, `:1088-1113`, `:1151-1233` мышь и клавиши, `:1257-1268` `drawFiles`, `:1274-1297` `loadReviewNotes`, `:1305-1388` режим и файлы, `:1398-1406` `openFile`, `:2111-2118` события), `src/ui/panelview.ts`, `src/ui/styles.css:769-791`, `src/shared/i18n.ts`
- Create: `test/commit-view.js`
- Modify: `test/panel-selection.test.mjs` (регистрация), `test/panel-selection.js:196-208` (старое поведение клика в ревью)

**Interfaces:**
- Consumes: Task 4 api, Task 3 `review.view` событие и `RevealResult.parent`.
- Produces:
  - `PanelView.view?: ReviewView` (readView: оба поля 40 hex, иначе поле отбрасывается).
  - Состояние app.ts: `reviewView: ReviewView | null`, `viewBase: { head: string; hashes: Set<string> } | null` (снимок ветки в момент выбора вида — для плашки).
  - `setReviewView(view: ReviewView | null): void` — ставит вид, `viewBase = snapshot && view ? {head: snapshot.head, hashes: new Set(snapshot.hashes)} : null`, `rememberView()`, `loadReviewFiles()` с обходом раннего выхода, после загрузки `api.refreshReviewDiff(root, snapshot, view)`.
  - i18n: `reviewWholeBranch`: 'Whole branch' / 'Вся ветка'; `reviewWholeBranchTip`: 'Show the changes of the whole branch' / 'Показать изменения всей ветки'; `reviewNewCommit`: 'New commit {hash} «{subject}»' / 'Новый коммит {hash} «{subject}»'; `reviewNewCommits`: en `{one: 'New commits: {count}', other: …}` / ru `{one: 'Новых коммитов: {count}', few, many, other}`; `reviewShowNew`: 'Show' / 'Показать'; `reviewViewGone`: 'Commit {hash} is no longer in the branch: showing the whole branch' / 'Коммит {hash} больше не в ветке — показана вся ветка'.
- Поведение:
  - Мышь в ревью (`:1163`): коммит не из `reviewHashes` → `selectOnly(index)` без смены вида. Иначе Shift → `selectRange(index, false)`, обычный клик и Ctrl → `selectOnly(index)`; затем вид из `selected`: `to` — самый новый (меньший индекс строки), `from` — `rows[самый старый].parents[0]`; нет родителя — вид не меняется.
  - Клавиши: в ревью стрелки и Shift+стрелки двигают выбор как в журнале; при `event.repeat` вид не ставится; вид ставится на `keyup` стрелки (и на `blur` viewport, если клавиша была зажата) — как `held` во вкладке Diff (`src/ui/diff.ts:336-355`). Esc в ревью при виде → `setReviewView(null)` и снять выбор; без вида — как сейчас.
  - Подсветка (`rowElement`): класс `selected` — `reviewHashes`, как сейчас; новый класс `in-view` и `aria-selected` — `snapshot.view?.hashes`; CSS — рамка `outline` цветом фокуса темы поверх выделения.
  - Заголовок «Файлов»: сводка `filesCount` + ` · ` + подпись вида (`reviewViewCommit`/`reviewViewRun`, тема — из `rows` по хешу, нет строки — только короткий хеш); кнопка `reviewWholeBranch` по образцу `discussionsButton`, видна только при виде.
  - Плашка: элемент в `filesSection.body` **перед** `filesPane` (внутрь `filesPane` нельзя: `filesPane.firstElementChild` — дерево, `src/ui/dom.ts:57`). Видна, когда есть вид и в новом снимке есть коммиты не из `viewBase.hashes`: один — `reviewNewCommit` (тема из `rows`), несколько — `reviewNewCommits`; кнопка `reviewShowNew` → `setReviewView({from, to: snapshot.head})`, где `from` — первый коммит на цепочке первых родителей HEAD, который уже был в ветке при выборе вида (нет в журнале — `viewBase.head`; уточнено после ревью: после amend старый HEAD не предок нового, а влитая боковая ветка не должна добавлять просмотренное).
  - `loadReviewFiles`: запрос `api.reviewSnapshot(root, reviewView ?? undefined)`; ранний выход учитывает и вид; при `gone` — `reviewView = null`, `showBanner(t('reviewViewGone', {hash}), 'info')`, `rememberView()`; при новом HEAD с видом — не вызывать `refreshReviewDiff` (вид закреплён), обновить плашку; без вида — как сейчас.
  - `loadReviewNotes`, `drawFiles`: `api.reviewNotes(root, branch, head, view)`; `host.notes(file) = repoNotes.filter(n => n.reviewPath === file.path)`.
  - `openFile` и `discussionsButton`: передают `reviewView` в `api.openReviewDiff`.
  - Восстановление: `rememberView` пишет `view` в режиме ревью; `setRepo` берёт `pendingView?.view` в `reviewView` до `loadReviewFiles`.
  - Событие `review.view` (рядом с `:2116`): для текущего `repo.root` — `reviewView = null`, `viewBase = null`, `loadReviewFiles()`; вкладку не трогать (её открыл worker).
  - `start()` с reveal: прочитать режим `api.reviewMode(root)`; если включён и `reveal.parent` есть — `api.reviewSnapshot(root)`, хеш в `hashes` → остаться в ревью, `reviewView = {from: parent, to: hash}`, раскрыть «Коммиты», `revealCommit(hash)`. Иначе — как сейчас.

- [ ] **Step 1: Write the failing tests** — `test/commit-view.js` по образцу `test/panel-selection.js` (bridge, `until`, `mouse`, `file`): строки журнала с настоящими `parents`, `from` снимка вне `hashes`, ответ `review.snapshot` по `view` (файлы коммита, `view.hashes`), запись входов `review.diffRefresh` и `review.diffOpen`.

```js
// 1. click a branch commit → review.snapshot got view {from: parents[0], to: hash}; Files summary names the commit; Whole branch visible; row has class in-view
// 2. shift-click two rows → view {from: parent of the older, to: the newer}; ctrl-click acts as click
// 3. click a base commit (not in hashes) → no new view request, details show it
// 4. held arrow loads one view: three keydown with repeat:true then keyup → exactly one review.snapshot with view after the first
// 5. row without parents keeps the view: click a row with parents: [] → no view request, no error banner
// 6. new HEAD with a view → banner "New commit … «…»"; review.diffRefresh not called; Show → view {from: old head, to: new head}
// 7. Esc and Whole branch → review.snapshot without view, review.diffRefresh with view null
// 8. gone: true → banner reviewViewGone, view cleared
// 9. review.view event → view cleared, files of the whole branch
// 10. frame reload restores the view (PanelView.view)
// 11. reveal with parent while review is on and hash in hashes → stays in review with view of that commit; hash not in hashes → journal as before
```
Обновить `test/panel-selection.js:196-208`: клик по коммиту ветки теперь ставит вид; проверку «файл ветки остаётся после нового HEAD» делать без клика по коммиту.

- [ ] **Step 2: Run tests, see them fail.**
- [ ] **Step 3: Implement** по Interfaces; вид рамки, плашки и кнопки — навык `orca-plugin-ui`.
- [ ] **Step 4: Run the whole suite.**
- [ ] **Step 5: Commit** `git add -A src test && git commit -m "Pick a review view by clicking a branch commit or a run with Shift, keep it while the agent commits with a banner to show new commits, restore it per branch, and open a commit the Workflow plugin asks for in its view"`

### Task 6: Документация и приёмка

**Files:**
- Modify: `README.md` (раздел режима ревью), `docs/superpowers/specs/2026-11-28-head-review-mode-design.md` (пометка о заменённых решениях), `docs/superpowers/specs/2026-12-08-commit-review-design.md` (статус: реализовано, ветка, коммиты)

- [ ] **Step 1: README** — выбор коммита и Shift-диапазона в «Ревью», «Вся ветка» и Esc, плашка «Новый коммит», метки «Изменено в этом коммите», «Устарела · изменено в Y», «Не в этом виде», «Отправить всё» с никогда не отправленными устаревшими, команда Workflow в ревью. Английский, стиль соседних пунктов.
- [ ] **Step 2: Спека 2026-11-28** — одна строка в разделах «Какие изменения видны» и «Комментарии»: решения «выбор строки не меняет объём ревью» и «команда Workflow открывает журнал» заменены спекой 2026-12-08 (ссылка).
- [ ] **Step 3: Run** `systemd-run --user --scope -q -p MemoryMax=8G -p MemorySwapMax=0 -- orca plugin test .` → 0 fail; `orca plugin validate .` и `orca plugin check .` → без ошибок.
- [ ] **Step 4: Commit** `git add README.md docs && git commit -m "Describe reviewing single commits and runs in the README and mark the replaced head review decisions"`
