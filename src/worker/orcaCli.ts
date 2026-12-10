import { execFile } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { posix, win32 } from 'node:path'
import { findExecutable } from './launch.ts'

/** An agent kind as Orca names it (claude, codex…): a name, never an option or a path. */
export const AGENT_KIND = /^[a-z0-9][a-z0-9._-]{0,63}$/i

/** An Orca session id of a chat. */
export const CHAT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** A chat of a workspace: its Orca session id, agent kind and the start of its title. */
export interface Chat {
  id: string
  agent: string
  title: string
}

/**
 * Orca's CLI: the plugin's Orca CLI setting (a full path, `~/…`, or a name looked up in the absolute folders of PATH; a relative path is
 * refused), else `ORCA_CLI_COMMAND` when Orca passes it (stablyai/orca#55770), else `orca-ide` on Linux, where `orca` is GNOME's
 * screen reader, `orca` elsewhere, in PATH. An AppImage's PATH starts with the app's own folder, whose `orca-ide` is Orca itself,
 * so there the lookup by name finds no CLI and the setting is the way (stablyai/orca#55758).
 */
export function orcaCliPath(env: Record<string, string | undefined> = process.env, platform: string = process.platform, setting = ''): string | null {
  const path = platform === 'win32' ? win32 : posix
  const named = setting.trim().replace(/^~(?=[\\/])/, homedir())
  if (named) return path.isAbsolute(named) ? findExecutable(path.normalize(named), env, platform) : /[\\/]/.test(named) ? null : findExecutable(named, env, platform)
  const command = env.ORCA_CLI_COMMAND
  if (command && path.isAbsolute(command)) {
    const found = findExecutable(command, env, platform)
    if (found) return found
  }
  return findExecutable(platform === 'linux' ? 'orca-ide' : 'orca', env, platform)
}

/** `text` on one line: each run of whitespace one space, cut to `max` characters with `…`. */
export function oneLine(text: string, max = 60): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

const parsed = (stdout: string): any => {
  try {
    return JSON.parse(stdout)
  } catch {
    return null
  }
}

/** The chats of `orca agent list --json`: valid ids and kinds only, newest first. Anything else gives none. */
export function parseChats(stdout: string): Chat[] {
  const answer = parsed(stdout)
  const rows = answer?.result?.agents
  if (answer?.ok !== true || !Array.isArray(rows)) return []
  return rows
    .filter((row) => row?.kind === 'chat' && typeof row.orcaSessionId === 'string' && CHAT_ID.test(row.orcaSessionId) && typeof row.agent === 'string' && AGENT_KIND.test(row.agent))
    .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
    .map((row) => ({ id: row.orcaSessionId, agent: row.agent, title: oneLine(typeof row.title === 'string' ? row.title : '') }))
}

/** Why the CLI failed: its JSON error's message, else the first line of stderr, else the error itself; at most 300 characters. */
export function cliFailure(stdout: string, stderr: string, error: unknown): string {
  const message = parsed(stdout)?.error?.message
  const line = stderr.split(/\r?\n/).find((l) => l.trim())
  const text = typeof message === 'string' && message ? message : line ?? (error instanceof Error ? error.message : String(error))
  return text.trim().slice(0, 300)
}

const run = (cli: string, args: string[], timeout: number): Promise<{ error: Error | null; stdout: string; stderr: string }> =>
  new Promise((resolve) => {
    execFile(cli, args, { cwd: tmpdir(), env: process.env, encoding: 'utf8', timeout, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024, windowsHide: true }, (error, stdout, stderr) =>
      resolve({ error, stdout: String(stdout), stderr: String(stderr) })
    )
  })

// shortcut: no host API sends to a chat (stablyai/orca#43729); use it when Orca adds one.
/** The chats of the workspace at `workspacePath`; none when the CLI fails, answers otherwise or takes longer than `timeoutMs`. */
export async function listChats(cli: string, workspacePath: string, timeoutMs = 5000): Promise<Chat[]> {
  const { error, stdout } = await run(cli, ['agent', 'list', '--worktree', `path:${workspacePath}`, '--json'], timeoutMs)
  return error ? [] : parseChats(stdout)
}

/** Why the CLI `cli` cannot send to a chat (Orca 1.4.271's has no `agent send`; an old registration in `~/.local/bin` can still point at one), or null when it can. */
export async function chatSendRefusal(cli: string, timeoutMs = 5000): Promise<string | null> {
  const { error, stdout, stderr } = await run(cli, ['agent', 'send', '--help'], timeoutMs)
  return error ? cliFailure(stdout, stderr, error) : null
}

// shortcut: no host API sends to a chat (stablyai/orca#43729); use it when Orca adds one.
/** Sends `text` to the chat `id`; resolves only when the chat accepted it, otherwise throws with the CLI's reason. */
export async function sendToChat(cli: string, id: string, text: string, timeoutMs = 20000): Promise<void> {
  const { error, stdout, stderr } = await run(cli, ['agent', 'send', '--id', id, '--text', text, '--json'], timeoutMs)
  const answer = parsed(stdout)
  if (!error && answer?.ok === true && answer.result?.status === 'accepted') return
  throw new Error(cliFailure(stdout, stderr, error ?? new Error('not accepted')))
}
