import { t } from '../shared/i18n.ts'
import { REVIEW_CHAIN } from '../shared/notes.ts'
import type { HeadReview, ReviewCursor, ReviewPage, ReviewView } from '../shared/protocol.ts'
import { buildFileTree, orderedFiles } from '../shared/filetree.ts'
import type { Git } from './git.ts'
import { parseRaw } from './log.ts'
import { isAncestor } from './notePlace.ts'

/** null for a missing ref. A killed git is a read error, even if a fallback ref exists. */
async function ref(git: Git, args: string[]): Promise<string | null> {
  const result = await git.run(args)
  if (result.stopped || result.code === null) throw new Error(t('gitStopped', { command: args[0] }))
  return result.ok ? result.stdout.trim() : null
}

async function defaultRef(git: Git): Promise<string> {
  const remoteHead = (remote: string) => ref(git, ['symbolic-ref', '-q', `refs/remotes/${remote}/HEAD`])
  let base = await remoteHead('origin')
  if (!base) {
    const remotes = (await git.out(['remote'])).trim().split('\n')
    if (remotes.length === 1 && remotes[0] && remotes[0] !== 'origin') base = await remoteHead(remotes[0])
  }
  if (!base?.startsWith('refs/remotes/')) throw new Error(t('reviewNoBase'))
  return base
}

const cache = new WeakMap<Git, { key: string; snapshot: Promise<HeadReview> }>()
export async function reviewFilesBetween(git: Git, from: string, to: string): Promise<HeadReview['files']> {
  if (![from, to].every(hash => /^[0-9a-f]{40}$/.test(hash))) throw new Error(t('invalidCommit'))
  const raw = await git.out(['diff', '--no-ext-diff', '--raw', '--no-abbrev', '-z', '-M', from, to, '--'])
  return orderedFiles(buildFileTree(parseRaw(raw).map(change => ({ ...change, from, to }))))
}

// Pin the named branch itself, so a checkout between the two reads never pairs a branch name with another branch's tip.
export async function readHeadReview(git: Git): Promise<HeadReview> {
  const [headRef, baseRef] = await Promise.all([ref(git, ['symbolic-ref', '-q', 'HEAD']), defaultRef(git)])
  const commit = (name: string) => ref(git, ['rev-parse', '--verify', '--quiet', name + '^{commit}'])
  const [head, tip] = await Promise.all([commit(headRef ?? 'HEAD'), commit(baseRef)])
  if (!head) throw new Error(t('reviewNoHead'))
  if (!tip) throw new Error(t('reviewNoBase'))
  const base = baseRef.slice('refs/remotes/'.length)
  const branch = headRef?.replace(/^refs\/heads\//, '') ?? `HEAD@${head}`
  const key = JSON.stringify([branch, base, head, tip])
  const cached = cache.get(git)
  if (cached?.key === key) return cached.snapshot
  const snapshot = (async () => {
    const from = await ref(git, ['merge-base', tip, head])
    if (!from) throw new Error(t('reviewNoAncestor', { base }))
    const [log, chain, files] = await Promise.all([
      git.out(['rev-list', head, '^' + tip, '--']),
      // shortcut: the first-parent chain stops at REVIEW_CHAIN commits, more than a review holds; past it the panel falls back to its log rows.
      git.out(['rev-list', '--first-parent', `--max-count=${REVIEW_CHAIN}`, head, '^' + tip, '--']),
      reviewFilesBetween(git, from, head)
    ])
    return { branch, base, head, from, hashes: log.trim().split('\n').filter(Boolean), chain: chain.trim().split('\n').filter(Boolean), files }
  })()
  cache.set(git, { key, snapshot })
  try { return await snapshot } catch (error) {
    if (cache.get(git)?.snapshot === snapshot) cache.delete(git)
    throw error
  }
}

const views = new WeakMap<HeadReview, { key: string; shown: Promise<HeadReview | null> }>()
/**
 * `review` showing the view `view`: its files and commits. null for anything but `{from, to}` of 40 hex with `to` a commit of
 * the branch and `from` an ancestor of `to`: `from` itself is not checked against the branch, since the first parent of a
 * commit after a merge of the base is neither in it nor its merge base. The same object for the same view of the same review.
 */
export async function readReviewView(git: Git, review: HeadReview, view: unknown): Promise<HeadReview | null> {
  const { from, to } = (view ?? {}) as Partial<ReviewView>
  const hex = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value)
  if (!hex(from) || !hex(to) || !review.hashes.includes(to)) return null
  const key = from + to
  const cached = views.get(review)
  if (cached?.key === key) return cached.shown
  const shown = (async () => {
    if ((await isAncestor(git, from, to)) !== true) return null
    const [log, files] = await Promise.all([git.out(['rev-list', '--max-count=8001', to, '^' + from, '--']), reviewFilesBetween(git, from, to)])
    const hashes = log.trim().split('\n').filter(Boolean)
    // shortcut: a view of more than 8000 commits is not shown; page its commits when one is needed.
    if (hashes.length > 8000) return null
    const subject = hashes.length === 1 ? (await git.out(['log', '-1', '--encoding=UTF-8', '--format=%s', to, '--'])).trim() : undefined
    return { ...review, files, view: { from, to, hashes, ...(subject === undefined ? {} : { subject }) } }
  })()
  views.set(review, { key, shown })
  // A refusal of git (a commit it no longer has, say) may pass, so neither it nor an error is kept.
  const forget = () => { if (views.get(review)?.shown === shown) views.delete(review) }
  try {
    const result = await shown
    if (!result) forget()
    return result
  } catch (error) {
    forget()
    throw error
  }
}

/** Orca caps responses at 1 MiB. Page both arrays without splitting a filename or passing a hash selection back to the worker. */
export function reviewPage(review: HeadReview, id: string, cursor?: ReviewCursor): ReviewPage {
  let h = cursor?.hashes ?? 0
  let f = cursor?.files ?? 0
  if (![h, f].every(n => Number.isSafeInteger(n) && n >= 0) || h > review.hashes.length || f > review.files.length) throw new Error(t('reviewRangeChanged'))
  // The view and the first-parent chain go with the first page only, in place of branch hashes: at most 16000 hashes a page.
  const view = cursor ? undefined : review.view
  const chain = cursor ? undefined : review.chain
  const hashes = review.hashes.slice(h, h + Math.max(0, Math.min(8000, 16000 - (view?.hashes.length ?? 0) - (chain?.length ?? 0))))
  h += hashes.length
  const files = []
  let size = Buffer.byteLength(JSON.stringify([hashes, view ?? null, chain ?? null]))
  while (f < review.files.length) {
    size += Buffer.byteLength(JSON.stringify(review.files[f])) + 1
    if (size > 900_000) break
    files.push(review.files[f++])
  }
  if (!hashes.length && !files.length && f < review.files.length) throw new Error(t('reviewPathTooLarge'))
  const next = h < review.hashes.length || f < review.files.length ? { id, hashes: h, files: f } : undefined
  return { branch: review.branch, base: review.base, head: review.head, from: review.from, hashes, files, ...(view ? { view } : {}), ...(chain ? { chain } : {}), ...(next ? { next } : {}) }
}
