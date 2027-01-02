import { Option, Schema } from 'effect'
import type { VcsFileChange } from './vcs-contracts.ts'

/** A changed file as a summary line names it, before its lines are counted. */
type ChangedFile = Omit<VcsFileChange, 'additions' | 'deletions'>

const lines = (output: string) => output.split('\n').filter(line => line.trim().length > 0)

/** Git's status letters (`git diff --name-status`) and jj's (`jj diff --summary`) share their first letter. */
const statusOf = (letter: string): VcsFileChange['status'] => {
  if (letter === 'A') return 'added'
  if (letter === 'D') return 'deleted'
  if (letter === 'R') return 'renamed'
  if (letter === 'C') return 'copied'
  return 'modified'
}

/** `jj diff --summary`: one `M path` line per file. */
const fromJjSummary = (output: string): Array<ChangedFile> => lines(output).map(line => ({ path: line.slice(2), status: statusOf(line.slice(0, 1)) }))

/** `git diff --name-status -M`: a status, a tab, then one path or a rename's two, read as `old => new`. */
const fromGitNameStatus = (output: string): Array<ChangedFile> =>
  lines(output).map(line => {
    const [status = 'M', ...paths] = line.split('\t')
    return { path: paths.join(' => '), status: statusOf(status.slice(0, 1)) }
  })

/** One changed path exactly as the VCS names it: a rename's two endpoints kept apart, never a display summary. */
interface ExactPathChange {
  readonly path: string
  /** The path a rename or a copy moved the file from; null for every other status. */
  readonly previousPath: string | null
  readonly status: VcsFileChange['status']
}

const bracedRename = (path: string): { readonly from: string; readonly to: string } | undefined => {
  const match = /^\{(.*) => (.*)\}$/u.exec(path)
  return match === null || match[1] === undefined || match[2] === undefined ? undefined : { from: match[1], to: match[2] }
}

/**
 * `jj diff --summary`, exactly: a rename line is `R {old => new}`, which a display list keeps as one combined path. A
 * claim check needs both endpoints — the old file it removed and the new one it wrote — so this reads them apart.
 */
const exactFromJjSummary = (output: string): Array<ExactPathChange> =>
  lines(output).map(line => {
    const status = statusOf(line.slice(0, 1))
    const named = line.slice(2)
    const rename = bracedRename(named)
    if (rename !== undefined) return { path: rename.to, previousPath: rename.from, status }
    return { path: named, previousPath: null, status }
  })

/** `git diff --name-status -M`: a rename or copy names its two paths in two tab-separated columns. */
const exactFromGitNameStatus = (output: string): Array<ExactPathChange> =>
  lines(output).map(line => {
    const [status = 'M', ...paths] = line.split('\t')
    if (paths.length >= 2 && (status.startsWith('R') || status.startsWith('C')))
      return { path: paths[1] ?? '', previousPath: paths[0] ?? null, status: statusOf(status.slice(0, 1)) }
    return { path: paths.join(' => '), previousPath: null, status: statusOf(status.slice(0, 1)) }
  })

/** Added and removed lines, as `git diff --numstat` counts them; null for a binary file. */
interface LineCounts {
  readonly additions: number | null
  readonly deletions: number | null
}

/** `git diff --name-status -z`: NUL-separated, so no path is quoted; a rename or a copy names two. */
const exactFromGitNames = (output: string): Array<ExactPathChange> => {
  const fields = output.split('\0')
  const changes: Array<ExactPathChange> = []
  for (let at = 0; at + 1 < fields.length;) {
    const letter = (fields[at] ?? '').slice(0, 1)
    const moved = letter === 'R' || letter === 'C'
    const path = fields[at + (moved ? 2 : 1)] ?? ''
    changes.push({ path, previousPath: moved ? (fields[at + 1] ?? '') : null, status: statusOf(letter) })
    at += moved ? 3 : 2
  }
  return changes
}

/** `git diff --numstat -z`, by the path a file has now: a rename leaves the path field empty and names its two after it. */
const countsFromGitNumstat = (output: string): ReadonlyMap<string, LineCounts> => {
  const fields = output.split('\0')
  const counts = new Map<string, LineCounts>()
  const count = (text: string) => (text === '-' ? null : Number(text))
  for (let at = 0; at + 1 < fields.length;) {
    const [additions = '-', deletions = '-', ...rest] = (fields[at] ?? '').split('\t')
    const named = rest.join('\t')
    counts.set(named === '' ? (fields[at + 2] ?? '') : named, { additions: count(additions), deletions: count(deletions) })
    at += named === '' ? 3 : 1
  }
  return counts
}

const JjChangedPath = Schema.fromJsonString(Schema.Struct({ status: Schema.String, from: Schema.String, to: Schema.String }))
/** How jj's templates name a file's change. */
const jjStatus = (named: string): VcsFileChange['status'] =>
  named === 'removed' ? 'deleted' : named === 'added' || named === 'renamed' || named === 'copied' ? named : 'modified'

/** One JSON line per file (`jj diff -T`): the summary shortens a rename to `src/{a => b}`, which names neither path. */
const jjChangedPathTemplate = '"{\\"status\\":" ++ json(status) ++ ",\\"from\\":" ++ json(source.path()) ++ ",\\"to\\":" ++ json(target.path()) ++ "}\\n"'

const exactFromJjPaths = (output: string): Array<ExactPathChange> =>
  lines(output).flatMap(line =>
    Option.match(Schema.decodeUnknownOption(JjChangedPath)(line), {
      onNone: () => [],
      onSome: ({ from, to, status }) => {
        const named = jjStatus(status)
        return [{ path: to, previousPath: named === 'renamed' || named === 'copied' ? from : null, status: named }]
      },
    }),
  )

/** The changed files of a revision or a workspace, read from either VCS's own summary. */
export const FileChanges = {
  countsFromGitNumstat,
  exactFromGitNames,
  exactFromGitNameStatus,
  exactFromJjPaths,
  exactFromJjSummary,
  fromJjSummary,
  fromGitNameStatus,
  jjChangedPathTemplate,
  statusOf,
}
