#!/bin/bash
# The demo repository of the pictures, with made-up people and code. $1: where to make it.
set -e; R=$1; rm -rf "$R" "$R-origin.git"; mkdir -p "$R"; cd "$R"; git init -q -b main; git config user.name "Alice Smith"; git config user.email alice@example.com; git config commit.gpgsign false; git config core.hooksPath /dev/null
c() { git add -A; GIT_AUTHOR_NAME="$1" GIT_AUTHOR_EMAIL="$2@example.com" GIT_COMMITTER_NAME="$1" GIT_COMMITTER_EMAIL="$2@example.com" GIT_AUTHOR_DATE="$3" GIT_COMMITTER_DATE="$3" git commit -q --allow-empty -m "$4"; }
m() { GIT_AUTHOR_DATE="$2" GIT_COMMITTER_DATE="$2" git merge -q --no-ff "$1" -m "$3"; }
mkdir -p src/api src/store config docs test
echo '# Uploads' > README.md; printf 'port: 8080\n' > config/app.yml; printf 'FROM node:22\n' > Dockerfile
printf 'export const send = async (path: string, body: unknown) =>\n  fetch(path, { method: "POST", body: JSON.stringify(body) })\n' > src/api/http.ts
printf 'export const legacyUpload = () => {}\n' > src/api/legacy.ts
c "Carol Diaz" carol 2026-12-18T10:12:00 "chore: Set up the service"
cat > src/api/upload.ts <<'T'
import { send } from "./http"

const RETRY_LIMIT = 1

export async function upload(file: string) {
  return send("/upload", { file })
}
T
c "Alice Smith" alice 2026-12-19T20:41:00 "feat(ABC-90): Upload a file"
git switch -q -c feature/search
printf 'export const search = (names: string[], text: string) =>\n  names.filter((name) => name.includes(text))\n' > src/api/search.ts
c "Bob Lee" bob 2026-12-20T21:03:00 "feat(ABC-98): Add search to the list"
printf 'export const search = (names: string[], text: string) =>\n  names.filter((name) => name.toLowerCase().includes(text.toLowerCase()))\n' > src/api/search.ts
c "Bob Lee" bob 2026-12-21T09:17:00 "fix(ABC-98): Ignore case in search"
git switch -q main; printf '# Setup\n\nRun `npm start`.\n' > docs/setup.md
c "Dan Wu" dan 2026-12-21T13:30:00 "docs: Describe the setup"
m feature/search 2026-12-21T16:22:00 "Merge pull request #41 from bob/search"
git switch -q -c fix/ABC-102
cat > src/api/upload.ts <<'T'
import { send } from "./http"

const RETRY_LIMIT = 3

export async function upload(file: string) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await send("/upload", { file })
    } catch (error) {
      if (attempt >= RETRY_LIMIT) throw error
    }
  }
}
T
c "Alice Smith" alice 2026-12-22T14:05:00 "fix(ABC-102): Retry failed uploads"
cat > src/api/upload.ts <<'T'
import { send } from "./http"

const RETRY_LIMIT = 3
const BACKOFF_MS = 500

// Wait longer after each failure
export async function upload(file: string) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await send("/upload", { file })
    } catch (error) {
      if (attempt >= RETRY_LIMIT) throw error
      await new Promise((r) => setTimeout(r, BACKOFF_MS * attempt))
    }
  }
}
T
printf 'port: 8080\nretries: 3\n' > config/app.yml
c "Alice Smith" alice 2026-12-22T17:48:00 "fix(ABC-102): Make retries configurable"
git switch -q main; m fix/ABC-102 2026-12-23T11:20:00 "Merge pull request #42 from alice/retries"
git tag v1.4.0; git branch release-candidate; git branch feature/dark-theme
git rm -q Dockerfile; c "Carol Diaz" carol 2026-12-23T15:36:00 "chore: Drop the Docker image"
git branch fix/ABC-107
git init -q --bare "$R-origin.git"; git remote add origin "$R-origin.git"; git push -q -u origin main release-candidate feature/search fix/ABC-102; git remote set-head origin main
git switch -q -c feature/resume-uploads
cat > src/api/chunks.ts <<'T'
const SIZE = 5 * 1024 * 1024

export function* chunks(size: number) {
  for (let from = 0; from < size; from += SIZE) yield { from, to: Math.min(from + SIZE, size) }
}
T
up() { cat > src/api/upload.ts <<T
import { chunks } from "./chunks"
import { send } from "./http"
$1

const RETRY_LIMIT = 3
const BACKOFF_MS = 500

export async function upload(file: File) {
$2
}

// Wait longer after each failure
async function sendChunk(file: File, from: number, to: number) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await send("/upload", { name: file.name, from, to, body: file.slice(from, to) })
    } catch (error) {
      if (attempt >= RETRY_LIMIT) throw error
      await new Promise((r) => setTimeout(r, BACKOFF_MS * attempt))
    }
  }
}
T
}
up '' '  for (const { from, to } of chunks(file.size)) await sendChunk(file, from, to)'; sed -i '3d' src/api/upload.ts
c "Alice Smith" alice 2026-12-24T09:25:00 "feat(ABC-110): Split an upload into chunks"
cat > src/store/progress.ts <<'T'
const sent = new Map<string, number>()

export function lastSent(name: string) {
  return sent.get(name) ?? 0
}

export function remember(name: string, to: number) {
  sent.set(name, to)
}
T
LOOP='  const start = lastSent(file.name)
  for (const { from, to } of chunks(file.size)) {
    if (to <= start) continue
    await sendChunk(file, from, to)
    remember(file.name, to)
  }'
up 'import { lastSent, remember } from "../store/progress"' "$LOOP"
c "Alice Smith" alice 2026-12-24T13:36:00 "feat(ABC-110): Resume from the last chunk sent"
printf 'import { upload } from "../src/api/upload"\n\ntest("resumes after a dropped connection", async () => {\n  await upload(new File(["a"], "a.txt"))\n})\n' > test/upload.test.ts
c "Alice Smith" alice 2026-12-24T16:47:00 "test(ABC-110): Cover a resume after a dropped connection"
# The working copy: three files in the index, one of them in part, two not.
cat > src/store/progress.ts <<'T'
const KEY = "uploads.progress"
const sent = new Map<string, number>(JSON.parse(localStorage.getItem(KEY) ?? "[]"))

export function lastSent(name: string) {
  return sent.get(name) ?? 0
}

export function remember(name: string, to: number) {
  sent.set(name, to)
  localStorage.setItem(KEY, JSON.stringify([...sent]))
}

export function forget(name: string) {
  sent.delete(name)
}
T
sed -i 's/{ lastSent, remember }/{ forget, lastSent, remember }/' src/api/upload.ts; git rm -q src/api/legacy.ts; git add src/api/upload.ts src/store/progress.ts
sed -i 's/RETRY_LIMIT = 3/RETRY_LIMIT = 5/; s/^    remember(file.name, to)$/&/' src/api/upload.ts
python3 - <<'P'
s=open('src/api/upload.ts').read(); s=s.replace("    remember(file.name, to)\n  }\n","    remember(file.name, to)\n  }\n  forget(file.name)\n"); open('src/api/upload.ts','w').write(s)
P
printf 'port: 8080\nretries: 5\n' > config/app.yml; printf '# Uploads\n\nA closed tab resumes.\n' > docs/uploads.md
