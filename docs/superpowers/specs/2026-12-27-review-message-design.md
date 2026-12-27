# A review note in the chat message, one lasting guide

Date: 2026-12-27. Status: approved by the user and implemented on 2026-12-27; see "Check" for the prototype and
"As built" for what differs.

## Intent

Every send of review notes repeats the same explanation, even a one-line reply to the agent's answer. On 2026-12-17 a
reply of 17 characters went out with a prompt of 964 characters, about 2000 characters of the thread the agent already
had, and one extra model step to open the notes file, in a chat of 582 thousand tokens. The user wants the same features
for fewer tokens: the long explanation once per agent session, after that only the note and where it is.

## Goals, non-goals

- Goal: a chat gets the notes themselves in the message, with no file to open first.
- Goal: the guide is read once per session, and again only when the agent no longer has it (compaction, `/clear`, a new
  agent).
- Everything the user sees stays: places, threads, verdicts, Fixed, images, review skills, outdated marks, undo of a failed
  send.
- Not in this change: taking the answer from the chat text instead of the answer file; a check with Codex (the user's
  decision, 2026-12-27).

## Approaches

1. **The agent decides** (picked by the user, 2026-12-27). The guide lies in one lasting file, every message names it: read
   it unless its full text is in your context. The plugin remembers nothing. Cost: that line in every message; risk: the agent
   skips the guide, so the form of the answer is in every message.
2. The plugin remembers which chat got the long prompt and sends short ones after it. It does not learn of a compaction
   (it subscribes to `agent.status.changed` only), and an Orca chat keeps its id across `/clear`, so the rules would be lost
   without a sign.

## Design

**Message to a chat** (sent with `sendToChat`; several lines, `agent.send` sets no length limit). Per note: the place (path,
lines, side, short commit), the `Reviewed in:`, `Outdated:` and `Changed by:` lines `notes.md` has today, the selected text
as a quote, the new messages with their `Images:` lines, the path of the answer file. When the thread has earlier messages,
one line names `notes.md` and says to open it only if they are not in the context. At the end, once: the form of the answer
file and the guide's path.

```
Review note on src/order.js:3-3 (new side, commit 1a2b3c4d5e6f):
>   return Math.round(total * 100) / 100
А отрицательные суммы, например -1.005, округлит так же?
Answer file: …/review-<id>/answers/<thread id>.md
Earlier messages of this thread: "## Thread <thread id>" in …/review-<id>/notes.md - open it only if they are not in your context.

In each answer file: line 1 "verdict: answered | confirmed | refuted | unclear", line 2 "fixed: yes | no", a blank line, then a very short answer in markdown.
How to work through review notes: …/.orca-git-log/guide-<hash>.md - read it first, unless its full text is in your context. A summary of it does not count.
```

**Message to a terminal or a new agent.** One line without shell metacharacters, as today, because it is typed or passed to
`agent.launch` (at most 4096 characters). It names `notes.md` and the guide; the notes stay in the file.

**Guide.** `.orca-git-log/guide-<first 8 hex of the sha256 of its text>.md`: today's `SKILL.md` text with the repository's
review skills listed at its top. Same text, same path; other skills or a new plugin version give another path, so the agent
reads it again. Its rule 0 changes: the message holds what is new, the file with earlier messages is opened only when they
are not in the context.

**notes.md** is written only when a message names it. In the first prototype run it was always there, and the agent read it
at every note (the guide told it to read the whole thread).

## Left to the builder

- A chat message over 16,000 characters goes as the one-line form with `notes.md`: the CLI takes the text as an argument, and
  Windows limits a command line to 32,767 characters.
- The guide file is created without following links; one whose text does not match its name is written again. Old guides
  stay: a running session may still name them.
- Review folders sent before the change are read as today.
- Tests of the prompt, README ("Send notes to an agent", "Review skills", "Answers under the notes") and row 68 of
  `docs/git-safety.md`.

## Check

Prototype outside the repository, 2026-12-27, Claude Code 2.1.358, Orca 1.4.321. The guide got two test-only rules (an
`evidence:` line in every answer, a `places:` line for a rename) to show whether the agent knows it, not only opens it.

Runs: 4 full ones (3 of Opus 5.6, 1 of Sonnet; 8 sends in 3 sessions each), 2 short ones, 2 in a large context and 3 with
an outdated note (all Opus 5.6). Live: an Orca chat (5 sends through the plugin's `sendToChat`) and an Orca terminal agent (2: one
with the launch, one typed with `orca terminal send`, where the plugin calls `terminal.sendText`).

| What | Prototype runs | Live |
|---|---|---|
| Answer file in the form the plugin reads | 51 of 51 | 9 of 9 |
| Guide read at the first note of a session | 19 of 19 | 2 of 2 |
| Guide read again when the review skills changed (another path) | 4 of 4 | - |
| Guide not read again otherwise | 20 of 20, 4 of them at about 246-251 thousand tokens of context | 4 of 4 |
| Guide read again after compaction | 4 of 4 | 1 of 1 |
| A rule of the guide not used before is followed after compaction, and in the large context | 4 of 4, 2 of 2 | - |
| Thread of another chat: earlier messages opened, "the second variant" done | 4 of 4 | - |
| Image, review skill, quotes and backticks and `$` in the note | 4 of 4 | - |
| `Outdated:` / `Changed by:`: the agent sees the fix is already there and changes nothing | 3 of 3 | - |
| Text reaches the chat unchanged, the longest of 14,309 characters | - | 5 of 5 |

Against today's prompt on the same notes, Opus 5.6, 5 sessions each (median of the input over all steps):

| | Today | New |
|---|---|---|
| Second note | 4 steps, 194 thousand tokens (188-209) | 3 steps, 137 (129-139) |
| Reply in a thread | 4-5 steps, 271 (202-286) | 3 steps, 150 (138-152) |

In the large context a reply took 3 steps in one session and 5 in the other, so the gain of a single send varies.

Not checked: `/clear` in a live chat (the CLI refuses to send it; a new session stands in for it), Codex, a chat of
more than about 250 thousand tokens, the switch to the one-line form past 16,000 characters.

## As built

- **The guide's line is stricter**: "read it first, unless its full text is in your context. A summary of it does not
  count." With the prototype's line ("read it unless its text is already in your context") Sonnet took its own compaction
  summary, which said the guide was read, for the guide. Checked apart from the way the guide was read before the compaction
  (Claude Code adds its own reminder for a file read with Read): 16 Sonnet chats, 4 for each line and each of Bash and Read.
  With the prototype's line 1 of 8 opened the guide after the compaction, with the new one 8 of 8. Opus 5.6 opened it
  with both, 5 of 5 each. The next note in the same chat did not make either read it again (17 of 17).
- A review skill edited in place keeps its path, so the guide keeps its name: the plugin gives an agent
  that has read the skill in this chat no sign to read it again. Claude Code may tell it on its own; not checked.
- `Reviewed in:` goes only with the first send of a thread; a reply names `notes.md`, which has it.
- The head of `notes.md` holds the form of the answer and no more; the rest is in the guide.
- The one-line prompt is checked before anything is written, so a refused path leaves no folder.
- A reply in the same chat may still open `notes.md` (2 of 5 runs of the built version), in the same step as the code, so
  it costs the text of the thread and no step.
- The built version ran the 8 sends of the prototype on Opus 5.6 (3 runs) and Sonnet (2 runs), and the outdated note once: 46 of
  46 answer files read by the plugin.
