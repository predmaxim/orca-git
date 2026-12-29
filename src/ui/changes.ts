// The Changes section: the uncommitted files with a checkbox each, and the form that commits what is in the index.
import type { ActionResult, ChangedFile, ChangesResult } from '../shared/protocol.ts'
import { buildFileTree, orderedFiles, type FileNode } from '../shared/filetree.ts'
import { t } from '../shared/i18n.ts'
import { api, errorMessage } from './api.ts'
import { boxOf, commitMessage, indexMoves, indexOf, known, type Index, type IndexMoves } from './changesmodel.ts'
import { h, icon, mountTree, pathLabel, setAction } from './dom.ts'
import { fileIcon, folderIcon } from './fileicons.ts'
import { folderOf } from './filetree.ts'
import { statusName } from './format.ts'
import type { Section } from './sections.ts'

export interface ChangesHost {
  /** The repository the panel shows. */
  root(): string | null
  folded(): boolean
  /** Runs a change with `button` off until git ends, however long its hooks take, and shows what came of it. */
  run(button: HTMLButtonElement, call: (id: string) => Promise<ActionResult>, show: (result: ActionResult) => void): Promise<void>
  /** Says in the panel's banner how a commit in `root` ended. */
  report(root: string, result: ActionResult): void
  open(root: string, path: string): void
  /** Whether the files stand in their folders, as the user left it. */
  folders(): boolean
  setFolders(on: boolean): void
}

export interface ChangesView {
  /** Reads the list again; a folded section only once it opens. */
  load(): Promise<void>
  /** The sections were folded or opened. */
  unfolded(): void
  /** A commit with this message went through in `root`, asked by this frame or by the one before it. */
  committed(root: string, message: string): void
  /** The review notes changed: how many stand in each file is read again. */
  notes(): void
  /** A new worker: what the one before ran is never reported. */
  restarted(): void
  /** The file the Diff tab shows from this list; null: it shows something else. */
  current(path: string | null): void
}

interface Draft { title: string; body: string }
const draftKey = (root: string) => `git-log.commit.${root}`
const foldedKey = (root: string) => `git-log.changes-folded.${root}`

/** What localStorage keeps under `key` as JSON; null when nothing or not JSON. */
function readJson(key: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null')
  } catch {
    return null
  }
}

export function mountChanges(section: Section, host: ChangesHost): ChangesView {
  let root: string | null = null
  let list: ChangesResult | null = null
  /** The index as the user knows it: what they saw before they began to write, and their own ticks since. Null: they have seen none yet. */
  let base: Index | null = null
  /** What another hand did to the index while the form has text. */
  let moves: IndexMoves | null = null
  let currentPath: string | null = null
  /** Paths of the folders the user has folded. */
  let foldedDirs = new Set<string>()
  let stale = false
  /** Threads not resolved, by the path of their file. */
  let threads: Record<string, number> = {}
  let reads = 0
  /** The first press of Commit after `moves`: the next one commits. */
  let armed = false
  /** The repositories whose commit is under way: its hooks may take minutes, and the panel may show another one meanwhile. */
  const running = new Set<string>()
  const busy = () => root !== null && running.has(root)
  /** Ticks go to git one after another: two at once would meet the lock of the index. */
  let ticks: Promise<unknown> = Promise.resolve()

  const files = h('div', { class: 'ch-list' })
  const title = h('input', { class: 'field', type: 'text', placeholder: t('changesTitle'), 'aria-label': t('changesTitle'), oninput: () => typed() })
  const body = h('textarea', { class: 'field', rows: 2, placeholder: t('changesBody'), 'aria-label': t('changesBody'), oninput: () => typed() })
  const notice = h('div', { class: 'warning ch-notice', role: 'status', hidden: true })
  const error = h('div', { class: 'ch-error', role: 'alert' })
  const count = h('span', { class: 'muted' })
  const commitButton = h('button', { class: 'btn primary', onclick: () => void commit(), onblur: () => arm(false) }, t('changesCommit'))
  const form = h('div', { class: 'ch-form', hidden: true, onkeydown: (event: KeyboardEvent) => {
    if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey)) return
    event.preventDefault()
    void commit()
  } }, title, body, notice, error, h('div', { class: 'ch-foot' }, count, commitButton))
  section.body.append(files, form)
  const foldersButton = h('button', {
    class: 'tool', onclick: () => {
      host.setFolders(!host.folders())
      draw()
      files.querySelector('.current')?.scrollIntoView({ block: 'nearest' })
    }
  })
  section.header.append(foldersButton)

  const written = () => Boolean(title.value.trim() || body.value.trim())

  function typed(): void {
    error.textContent = ''
    arm(false)
    keepDraft()
    sync()
  }

  function keepDraft(): void {
    if (!root) return
    try {
      if (written()) localStorage.setItem(draftKey(root), JSON.stringify({ title: title.value, body: body.value } satisfies Draft))
      else localStorage.removeItem(draftKey(root))
    } catch {
      // A refused localStorage only costs the text after the panel closes.
    }
  }

  /** The panel shows another repository: its own list and its own text. */
  function enter(next: string | null): void {
    root = next
    list = null
    moves = null
    base = null
    currentPath = null
    threads = {}
    const draft = (next && readJson(draftKey(next))) as Partial<Draft> | null
    const kept = next && readJson(foldedKey(next))
    foldedDirs = new Set(Array.isArray(kept) ? kept : [])
    title.value = typeof draft?.title === 'string' ? draft.title : ''
    body.value = typeof draft?.body === 'string' ? draft.body : ''
    error.textContent = ''
    arm(false)
    draw()
  }

  /** Why Commit is off, or null. */
  function blocked(): string | null {
    if (!list?.staged) return t('changesNothing')
    if (list.conflicts) return t('changesConflicts')
    return title.value.trim() ? null : t('changesNeedTitle')
  }

  function arm(on: boolean): void {
    if (armed === on) return
    armed = on
    sync()
  }

  /** The form and the header, from the state. */
  function sync(): void {
    section.setSummary(list?.total ? t('changesSummary', { staged: list.staged, total: list.total }) : '')
    form.hidden = foldersButton.hidden = !list?.total
    setAction(foldersButton, host.folders() ? 'list' : 'folders', t(host.folders() ? 'foldersHide' : 'foldersShow'))
    // What is typed now would go with the text of the commit under way.
    title.readOnly = body.readOnly = busy()
    section.setSlim(!list?.total)
    count.textContent = t('changesCount', { count: list?.staged ?? 0 })
    const why = blocked()
    commitButton.disabled = busy() || why !== null
    commitButton.title = why ?? t('changesCommitTip')
    commitButton.textContent = armed ? t('changesCommitSure', { count: list?.staged ?? 0 }) : t('changesCommit')
    notice.hidden = !moves
    if (!moves) return
    const said = [['changesCame', moves.came], ['changesWent', moves.went], ['changesRestaged', moves.changed]] as const
    notice.replaceChildren(
      icon('warning'),
      h('div', null, h('b', null, t('changesOther')), ...said.flatMap(([key, paths]) => (paths.length ? [h('div', null, t(key, { paths: paths.join(', ') }))] : []))),
      h('button', { class: 'tool', title: t('dismiss'), 'aria-label': t('dismiss'), onclick: () => settle() }, icon('close'))
    )
  }

  /** The user has seen the index as it is. */
  function settle(): void {
    base = indexOf(list?.files ?? [])
    moves = null
    armed = false
    sync()
  }

  /** Shows `next`; `ticked`: it came of the user's own tick of these paths (null: all). */
  function show(next: ChangesResult, ticked?: string[] | null): void {
    const now = indexOf(next.files)
    if (ticked !== undefined) base = known(indexOf(list?.files ?? []), now, ticked)
    // A box that was clicked is drawn again even when git changed nothing.
    const same = ticked === undefined && JSON.stringify(list) === JSON.stringify(next)
    list = next
    // While the commit runs, the index empties by its hand: its end says what is news.
    if (busy()) return same ? sync() : draw()
    const found = base && written() ? indexMoves(base, now) : null
    if (!found) base = now
    if (JSON.stringify(found) !== JSON.stringify(moves)) armed = false
    moves = found
    if (same) sync()
    else draw()
  }

  function box(state: 'on' | 'part' | 'off', name: { put: string; take: string; part: string }, of: ChangedFile[] | null): HTMLInputElement {
    const label = state === 'on' ? name.take : state === 'part' ? name.part : name.put
    const input = h('input', { type: 'checkbox', tabIndex: -1, title: label, 'aria-label': label, checked: state === 'on', onclick: (event: Event) => {
      event.stopPropagation()
      // The box shows what the index holds: it changes with the list that comes back.
      event.preventDefault()
      input.classList.add('ch-busy')
      tick(of, state !== 'on')
    } })
    input.indeterminate = state === 'part'
    return input
  }

  function row(key: string, cls: string, input: HTMLElement | null, open: (() => void) | null, tip: string, ...parts: (Node | string)[]): HTMLElement {
    return h('div', {
      class: `ft-row ch-row ${cls}`, dataset: { key }, role: 'treeitem', title: tip, onclick: () => (open ? open() : input?.click()),
      // Space on the row is its checkbox, as in a list of checkboxes.
      onkeydown: (event: KeyboardEvent) => {
        if (event.key !== ' ' || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return
        event.preventDefault()
        input?.click()
      }
    }, input ?? h('span', { class: 'ch-nobox' }), ...parts)
  }

  const namesOf = (path: string) => ({ put: t('changesPut', { path }), take: t('changesTake', { path }), part: t('changesPartTip', { path }) })

  function toggleDir(path: string): void {
    if (!foldedDirs.delete(path)) foldedDirs.add(path)
    keepFolded()
    draw()
  }

  function keepFolded(): void {
    if (!root) return
    try {
      localStorage.setItem(foldedKey(root), JSON.stringify([...foldedDirs]))
    } catch {
      // A refused localStorage only costs the folded folders after the panel closes.
    }
  }

  function dirRow(node: Extract<FileNode<ChangedFile>, { kind: 'dir' }>): HTMLElement {
    const inside = orderedFiles(node.children)
    const open = !foldedDirs.has(node.path)
    const el = row(
      `/${node.path}`, 'ft-dir', inside.some((file) => file.staged !== 'conflict') ? box(boxOf(inside), namesOf(`${node.path}/`), inside) : null, () => toggleDir(node.path), node.path,
      icon(open ? 'chevronDown' : 'chevronRight'),
      folderIcon(),
      pathLabel(node.name, 'name', false),
      h('span', { class: 'ft-count' }, String(node.count))
    )
    el.setAttribute('aria-expanded', String(open))
    return el
  }

  const fileRow = (file: ChangedFile): HTMLElement => {
    const { path } = file
    const conflict = file.staged === 'conflict'
    return row(
      `/${path}`,
      `st-${file.status === '?' ? 'N' : file.status}${currentPath === path ? ' current' : ''}`,
      conflict ? null : box(boxOf([file]), namesOf(path), [file]),
      () => {
        current(path)
        if (root) host.open(root, path)
      },
      conflict ? t('changesConflictTip') : `${statusName(file.status) ?? file.status}: ${file.oldPath ? `${file.oldPath} → ` : ''}${path}`,
      h('span', { class: 'status-letter' }, file.status),
      fileIcon(path),
      h('span', { class: 'name' }, path.slice(path.lastIndexOf('/') + 1)),
      host.folders() ? '' : folderOf(path),
      threads[path] ? h('span', { class: 'ft-count ft-notes', title: `${t('notesButton')}: ${threads[path]}` }, icon('note'), String(threads[path])) : ''
    )
  }

  function draw(): void {
    sync()
    if (!list) return files.replaceChildren(...(root ? [h('div', { class: 'sec-note' }, t('diffLoading'))] : []))
    if (!list.total) return files.replaceChildren(h('div', { class: 'sec-note' }, t('changesNone')))
    const names = { put: t('changesPutAll'), take: t('changesTakeAll'), part: t('changesPutAll') }
    const state = list.total > list.files.length ? (list.staged ? 'part' : 'off') : boxOf(list.files)
    const all = list.files.some((file) => file.staged !== 'conflict') ? [row('', 'ch-all', box(state, names, null), null, '', t('changesAll'))] : []
    const rows = [...all]
    const depths = rows.map(() => 0)
    const add = (el: HTMLElement, depth: number) => {
      el.style.paddingLeft = `${6 + depth * 14}px`
      rows.push(el)
      depths.push(depth)
    }
    const walk = (nodes: FileNode<ChangedFile>[], depth: number): void => {
      for (const node of nodes) {
        add(node.kind === 'dir' ? dirRow(node) : fileRow(node.file), depth)
        if (node.kind === 'dir' && !foldedDirs.has(node.path)) walk(node.children, depth + 1)
      }
    }
    if (host.folders()) walk(buildFileTree(list.files), 0)
    else for (const file of list.files) add(fileRow(file), 0)
    mountTree(files, rows, depths, 'ft')
    if (list.total > list.files.length) files.append(h('div', { class: 'sec-note' }, t('changesMore', { count: list.total - list.files.length })))
  }

  /** `of` null: all of them. */
  function tick(of: ChangedFile[] | null, on: boolean): void {
    const at = root
    if (!at) return
    const paths = of && of.filter((file) => file.staged !== 'conflict').map((file) => file.path)
    const own = of && of.flatMap((file) => [file.path, ...(file.oldPath ? [file.oldPath] : [])])
    ticks = ticks.then(async () => {
      // A read under way is of the index before the tick.
      ++reads
      try {
        const result = await api.changesStage(at, paths, on)
        if (at !== root) return
        error.textContent = result.ok ? '' : result.message
        if (result.changes) return show(result.changes, own)
      } catch (caught) {
        if (at !== root) return
        error.textContent = errorMessage(caught)
      }
      list = null
      await read()
    })
  }

  async function commit(): Promise<void> {
    const at = root
    if (!at || !list || busy() || blocked()) return
    if (moves && !armed) {
      arm(true)
      commitButton.focus()
      return
    }
    const { stamp } = list
    const text = commitMessage(title.value, body.value)
    armed = false
    running.add(at)
    error.textContent = ''
    sync()
    // Not the form's own button: that one is for the repository shown.
    const lock = h('button')
    await host.run(lock, (id) => api.changesCommit(at, text, stamp, id), (result) => {
      running.delete(at)
      if (result.ok) committed(at, text)
      // Another repository is shown by now, or it went well: the banner says it. A refusal stands by the form it is about.
      if (result.ok || at !== root) host.report(at, result)
      if (at !== root) return
      if (!result.ok) error.textContent = result.message
      sync()
      void load()
    })
    // Also after a failure of the request itself, which the host has shown; past Orca's time limit git still runs, and the lock stays.
    if (!lock.disabled) running.delete(at)
    sync()
  }

  /** The text of a commit that went through is done with, here or in the form kept for another repository; other text stays. */
  function committed(at: string, message: string): void {
    if (at === root) {
      if (commitMessage(title.value, body.value) !== message) return
      title.value = body.value = ''
      keepDraft()
      settle()
      // The list shown is of before the commit.
      base = null
      return
    }
    try {
      const draft = JSON.parse(localStorage.getItem(draftKey(at)) ?? 'null')
      if (draft && commitMessage(draft.title, draft.body) === message) localStorage.removeItem(draftKey(at))
    } catch {
      // The text shows again with its repository.
    }
  }

  async function load(): Promise<void> {
    if (host.root() !== root) enter(host.root())
    // After the ticks: a list that has one before its own answer would take it for another hand's.
    for (let last; last !== ticks; ) await (last = ticks)
    await read()
  }

  async function read(): Promise<void> {
    const at = root
    if (!at) return
    stale = host.folded()
    if (stale) return section.setSummary('')
    const mine = ++reads
    try {
      const next = await api.changes(at)
      if (mine !== reads || at !== root) return
      show(next)
      void readThreads()
    } catch (caught) {
      if (mine !== reads || at !== root) return
      list = null
      sync()
      files.replaceChildren(h('div', { class: 'sec-note' }, errorMessage(caught)))
    }
  }

  async function readThreads(): Promise<void> {
    const at = root
    if (!at || !list?.total || host.folded()) return
    const next = await api.changesNotes(at).catch(() => threads)
    if (at !== root || JSON.stringify(next) === JSON.stringify(threads)) return
    threads = next
    draw()
  }

  function current(path: string | null): void {
    if (path === currentPath) return
    currentPath = path
    // Its folders open for it, as in Files.
    const closed = path !== null && host.folders() ? [...foldedDirs].filter((dir) => path.startsWith(`${dir}/`)) : []
    if (closed.length && list?.files.some((file) => file.path === path)) {
      for (const dir of closed) foldedDirs.delete(dir)
      keepFolded()
      draw()
    }
    for (const el of Array.from(files.querySelectorAll<HTMLElement>('.ch-row:not(.ft-dir)'))) el.classList.toggle('current', path !== null && el.dataset.key === `/${path}`)
    files.querySelector('.current')?.scrollIntoView({ block: 'nearest' })
  }

  // One line tall until there is a list, also when the panel finds no repository.
  sync()
  return {
    load,
    committed,
    notes: () => void readThreads(),
    restarted: () => {
      running.clear()
      sync()
    },
    unfolded: () => {
      if (stale && !host.folded()) void load()
    },
    current
  }
}
