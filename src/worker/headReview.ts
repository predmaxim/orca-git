import { t } from '../shared/i18n.ts'
import type { HeadReview, ReviewCursor, ReviewPage } from '../shared/protocol.ts'
import { buildFileTree, orderedFiles } from '../shared/filetree.ts'
import type { Git } from './git.ts'
import { parseRaw } from './log.ts'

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
    const [log, files] = await Promise.all([
      git.out(['rev-list', head, '^' + tip, '--']),
      reviewFilesBetween(git, from, head)
    ])
    return { branch, base, head, from, hashes: log.trim().split('\n').filter(Boolean), files }
  })()
  cache.set(git, { key, snapshot })
  try { return await snapshot } catch (error) {
    if (cache.get(git)?.snapshot === snapshot) cache.delete(git)
    throw error
  }
}

/** Orca caps responses at 1 MiB. Page both arrays without splitting a filename or passing a hash selection back to the worker. */
export function reviewPage(review: HeadReview, id: string, cursor?: ReviewCursor): ReviewPage {
  let h = cursor?.hashes ?? 0
  let f = cursor?.files ?? 0
  if (![h, f].every(n => Number.isSafeInteger(n) && n >= 0) || h > review.hashes.length || f > review.files.length) throw new Error(t('reviewRangeChanged'))
  const hashes = review.hashes.slice(h, h + 8000)
  h += hashes.length
  const files = []
  let size = Buffer.byteLength(JSON.stringify(hashes))
  while (f < review.files.length) {
    size += Buffer.byteLength(JSON.stringify(review.files[f])) + 1
    if (size > 900_000) break
    files.push(review.files[f++])
  }
  if (!hashes.length && !files.length && f < review.files.length) throw new Error(t('reviewPathTooLarge'))
  const next = h < review.hashes.length || f < review.files.length ? { id, hashes: h, files: f } : undefined
  return { branch: review.branch, base: review.base, head: review.head, from: review.from, hashes, files, ...(next ? { next } : {}) }
}
