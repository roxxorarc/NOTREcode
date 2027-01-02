import { Kernel } from '@notrecode/kernel/kernel-service'
import { type Message, messagesList, threadsTurns } from '@notrecode/threads/contracts'
import { workspacesDiff } from '@notrecode/workspace/contracts'
import { Effect, Hash, Option, Schema } from 'effect'
import type { ChangeSet, CommandRun, DiffFile } from './contracts.ts'
import type { ThreadDiff } from './thread-diff.ts'
import { ReviewsFailure } from './contracts.ts'
import { parseGitPatch } from './diff.ts'
import { EnvelopeScopes } from './scope.ts'
import { TurnCheckpoint, TurnRanges } from './turn-range.ts'

const StepMeta = Schema.Struct({ runId: Schema.String })
const decodeStep = Schema.decodeUnknownOption(StepMeta)
const ShellResult = Schema.Struct({ _tag: Schema.Literal('Completed'), exitCode: Schema.Int })
const decodeShellResult = Schema.decodeUnknownOption(ShellResult)

const commandTools = new Set(['shell.run', 'processes.start'])
const readOnlyTools = new Set(['fs.read', 'fs.glob', 'fs.grep', 'workspace.root'])
const testCommand = /\b(vitest|jest|pytest|mocha|playwright|ava|tap)\b|\b(cargo|go|deno|bun|npm|pnpm|yarn|mix|dotnet|mvn|gradle)\b[^|;&]*\btest\b|\btest:/

/** The messages one run of the agent loop posted: each carries an `agent.step` part with its run id. */
const runMessages = Effect.fn('messages run')(function* (threadId: string, runId: string) {
  const kernel = yield* Kernel
  const page = yield* kernel.invoke(messagesList, { thread: threadId, order: 'desc', limit: 500 })

  return page.messages
    .filter(message =>
      message.parts.some(
        part =>
          part._tag === 'Extension' && part.kind === 'agent.step' && Option.isSome(decodeStep(part.data).pipe(Option.filter(step => step.runId === runId))),
      ),
    )
    .toReversed()
})

/** Shell commands the run ran, with their exit codes, in order. */
const commandsOf = (messages: ReadonlyArray<Message>): ReadonlyArray<CommandRun> => {
  const results = new Map<string, unknown>()
  for (const message of messages) for (const part of message.parts) if (part._tag === 'ToolResult') results.set(part.callId, part.output)
  return messages.flatMap(message =>
    message.parts.flatMap(part => {
      if (part._tag !== 'ToolCall' || !commandTools.has(part.tool)) return []
      const command = EnvelopeScopes.fields(part.input).commands[0]
      if (command === undefined) return []
      const exit = decodeShellResult(results.get(part.callId))
      return [{ command, isTest: testCommand.test(command), exitCode: Option.isSome(exit) ? exit.value.exitCode : null }]
    }),
  )
}

/** The agent's last prose of the run: what it says it did. */
const summaryOf = (messages: ReadonlyArray<Message>) =>
  messages
    .flatMap(message => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])))
    .at(-1)
    ?.trim() ?? ''

/** Files the run's writing tool calls named, when no VCS diff is available. */
const touchedFiles = (messages: ReadonlyArray<Message>): ReadonlyArray<DiffFile> => {
  const paths = new Set<string>()
  for (const message of messages)
    for (const part of message.parts)
      if (part._tag === 'ToolCall' && !readOnlyTools.has(part.tool) && !commandTools.has(part.tool))
        for (const path of EnvelopeScopes.fields(part.input).paths) paths.add(path)
  return [...paths].map(path => ({ path, oldPath: null, status: 'modified', additions: 0, deletions: 0, binary: false, hunks: [] }))
}

/** One repository's files of a workspace that spans several, each under the repository's name. */
const repoFiles = (repo: { readonly name: string; readonly patch: string }): ReadonlyArray<DiffFile> =>
  parseGitPatch(repo.patch).map(file => ({
    ...file,
    path: `${repo.name}/${file.path}`,
    oldPath: file.oldPath === null ? null : `${repo.name}/${file.oldPath}`,
  }))

const checkpointDiffId = 'checkpoints.diff'
const checkpointListId = 'checkpoints.list'
const CheckpointEntry = Schema.Struct({ id: Schema.String, runId: Schema.NullOr(Schema.String) })
const decodeCheckpointEntries = Schema.decodeUnknownOption(Schema.Array(CheckpointEntry))
const CheckpointDiff = Schema.Struct({
  files: Schema.Array(Schema.Struct({ path: Schema.String, change: Schema.Literals(['added', 'modified', 'removed']) })),
  patch: Schema.String,
  patchTruncated: Schema.Boolean,
})
const decodeCheckpointDiff = Schema.decodeUnknownOption(CheckpointDiff)

/**
 * The diff since the checkpoint recorded at this very run's turn. A checkpoint of another run is never used: an older
 * one would show another turn's lines as this one's. Any failure answers `Option.none()` so the caller falls back to
 * the tool calls; an empty file list is an answer (nothing changed), not a reason to look at the tool calls.
 */
const checkpointChanges = Effect.fn('checkpoint changes')(function* (input: {
  readonly threadId: string
  readonly runId: string
  readonly maxBytes: number
}): Effect.fn.Return<Option.Option<ChangeSet>, never, Kernel> {
  const kernel = yield* Kernel
  if (Option.isNone(yield* Effect.option(kernel.operation(checkpointDiffId)))) return Option.none()
  const listed = yield* Effect.result(kernel.invokeEncoded(checkpointListId, { threadId: input.threadId, limit: 500 }))
  if (listed._tag === 'Failure') return Option.none()
  const entries = decodeCheckpointEntries(listed.success)
  if (Option.isNone(entries)) return Option.none()
  const row = entries.value.find(entry => entry.runId === input.runId)
  if (row === undefined) return Option.none()
  const diff = yield* Effect.result(kernel.invokeEncoded(checkpointDiffId, { checkpointId: row.id, maxBytes: input.maxBytes }))
  if (diff._tag === 'Failure') return Option.none()
  const decoded = decodeCheckpointDiff(diff.success)
  if (Option.isNone(decoded)) return Option.none()
  if (decoded.value.files.length === 0) return Option.some({ source: 'none', files: [], truncated: false } satisfies ChangeSet)

  return Option.some({ source: 'checkpoint', files: parseGitPatch(decoded.value.patch), truncated: decoded.value.patchTruncated } satisfies ChangeSet)
})

/** The default `reviews.changes`: the JJ workspace diff when the thread has one, else the checkpoint at this run's turn, else the files its tool calls wrote. */
const defaultChanges = Effect.fn('default changes')(function* (input: { readonly threadId: string; readonly runId: string; readonly maxBytes: number }) {
  const kernel = yield* Kernel
  const hasJj = Option.isSome(yield* Effect.option(kernel.operation(workspacesDiff.id)))
  if (hasJj) {
    const diff = yield* kernel.invoke(workspacesDiff, { thread: input.threadId, maxBytes: input.maxBytes }).pipe(
      Effect.map(Option.some),
      Effect.catchTag('WorkspaceNotFound', () => Effect.succeedNone),
    )
    if (Option.isSome(diff)) {
      // A multi-repo workspace reports one patch per repository: its files are prefixed with the repository name, which
      // is also their path under the thread workspace root, so line comments and quote checks still resolve.
      const value = diff.value
      const files = value.repos.length > 0 ? value.repos.flatMap(repoFiles) : parseGitPatch(value.patch)
      return { source: 'jj', files, truncated: value.truncated } satisfies ChangeSet
    }
  }
  const checkpoint = yield* checkpointChanges(input)
  if (Option.isSome(checkpoint)) return checkpoint.value
  const files = touchedFiles(yield* runMessages(input.threadId, input.runId))

  return { source: files.length === 0 ? 'none' : 'tool-calls', files, truncated: false } satisfies ChangeSet
})

type ChangedFile = DiffFile & { readonly cut?: boolean }

/** What a workspace says about a thread's change set, before the comments and Viewed marks are added to it. */
type ThreadChanges = Omit<ThreadDiff, 'threadId' | 'comments' | 'files'> & { readonly files: ReadonlyArray<ChangedFile> }

const noFiles: ThreadDiff['stats'] = { files: 0, additions: 0, deletions: 0, binary: 0 }

/** Totals over a change set: file count, added and removed lines, and how many files are binary. */
const statsOf = (files: ReadonlyArray<DiffFile>): ThreadDiff['stats'] => ({
  files: files.length,
  additions: files.reduce((total, file) => total + file.additions, 0),
  deletions: files.reduce((total, file) => total + file.deletions, 0),
  binary: files.filter(file => file.binary).length,
})

/**
 * The whole change set of a thread's workspace against the base it branched from, with no run to narrow it: the files
 * grouped by path, their hunks, renames, binary markers and totals. `source: 'none'` carries what to do about it.
 */
const threadChanges = Effect.fn('thread changes')(function* (input: {
  readonly threadId: string
  readonly maxBytes: number
  readonly revision?: string | undefined
}) {
  const kernel = yield* Kernel
  const empty = { base: '', files: [], stats: noFiles, repos: [], truncated: false } as const
  if (Option.isNone(yield* Effect.option(kernel.operation(workspacesDiff.id))))
    return {
      ...empty,
      source: 'none',
      note: 'workspace is not loaded: a thread needs its own workspace, so its changes cannot be read.',
    } satisfies ThreadChanges
  const outcome = yield* Effect.result(
    kernel.invoke(workspacesDiff, {
      thread: input.threadId,
      maxBytes: input.maxBytes,
      ...(input.revision === undefined ? {} : { revision: input.revision }),
    }),
  )
  if (outcome._tag === 'Failure') {
    if (outcome.failure._tag === 'WorkspaceNotFound')
      return {
        ...empty,
        source: 'none',
        note: 'This thread has no workspace yet: create one with `notre workspaces create --thread <thread> --project <path>` (or let the agent create one) and its changes appear here.',
      } satisfies ThreadChanges
    return yield* Effect.fail(
      new ReviewsFailure({
        message: `reading the thread's changes failed: ${outcome.failure._tag}`,
        hint: 'Check the thread workspace (`notre workspaces status --thread <thread>`), then retry.',
      }),
    )
  }

  const value = outcome.success
  // A multi-repo workspace reports one patch per repository: its files are prefixed with the repository name, which is
  // also their path under the thread workspace root, so line comments and quote checks still resolve.
  const files = value.repos.length > 0 ? value.repos.flatMap(repoFiles) : parseGitPatch(value.patch)
  const repos: ThreadDiff['repos'] = value.repos.map(repo => ({ name: repo.name, base: repo.base }))
  return {
    base: value.base,
    source: 'jj',
    files,
    stats: statsOf(files),
    repos,
    truncated: value.truncated,
    ...(value.revision === undefined ? {} : { revision: value.revision }),
    note: null,
  } satisfies ThreadChanges
})

const decodeTurnCheckpoints = Schema.decodeUnknownEffect(Schema.Array(TurnCheckpoint))
/** What `checkpoints.diff` refuses for good: the checkpoints hold no answer, so a retry changes nothing. */
const RefusedDiff = Schema.Struct({ _tag: Schema.Literals(['CheckpointDiffInvalid', 'CheckpointWorkspaceUnavailable']), hint: Schema.String })
const decodeRefusedDiff = Schema.decodeUnknownOption(RefusedDiff)

/** The files of a checkpoint's patch: one of several repositories opens each repository's part with `# <name>`. */
const checkpointFiles = (patch: string): ReadonlyArray<DiffFile> =>
  patch.startsWith('# ')
    ? patch.split(/^# /mu).flatMap(part => {
        const end = part.indexOf('\n')
        return end === -1 ? [] : repoFiles({ name: part.slice(0, end), patch: part.slice(end + 1) })
      })
    : parseGitPatch(patch)

/** The changed files a patch has no section for, named without their lines: a file too large to show did change. */
const unshownFiles = (diff: typeof CheckpointDiff.Type, shown: ReadonlyArray<DiffFile>): ReadonlyArray<ChangedFile> => {
  const paths = new Set(shown.map(file => file.path))
  return diff.files
    .filter(file => !paths.has(file.path))
    .map(file => ({
      path: file.path,
      oldPath: null,
      status: file.change === 'removed' ? 'deleted' : file.change,
      additions: 0,
      deletions: 0,
      binary: false,
      hunks: [],
      ...(diff.patchTruncated ? { cut: true } : {}),
    }))
}

const alsoHolds = (numbers: ReadonlyArray<number>) =>
  numbers.length === 0
    ? null
    : numbers.length === 1
      ? `Turn ${String(numbers[0])} took no checkpoint, so its changes are in here too.`
      : `Turns ${numbers.join(', ')} took no checkpoint, so their changes are in here too.`

/** What one turn of the thread changed: the diff between the checkpoint its run took first and the next turn's, or the files now. */
const turnChanges = Effect.fn('turn changes')(function* (input: { readonly threadId: string; readonly maxBytes: number; readonly turn: string }) {
  const kernel = yield* Kernel
  const without = (note: string, turn?: ThreadDiff['turn']) =>
    ({
      base: '',
      source: 'none',
      files: [],
      stats: noFiles,
      repos: [],
      truncated: false,
      ...(turn === undefined ? {} : { turn }),
      note,
    }) satisfies ThreadChanges
  const failed = (what: string) => (error: { readonly _tag: string }) =>
    new ReviewsFailure({ message: `reading ${what} failed: ${error._tag}`, hint: 'Retry; `notre checkpoints list` shows what the thread recorded.' })

  if (Option.isNone(yield* Effect.option(kernel.operation(checkpointDiffId))))
    return without('Checkpoints are off, and a turn’s changes are read from them. Turn the checkpoints plugin on: the turns after that show here.')
  const { turns } = yield* kernel.invoke(threadsTurns, { thread: input.threadId }).pipe(Effect.mapError(failed('the thread’s turns')))
  const checkpoints = yield* kernel
    .invokeEncoded(checkpointListId, { threadId: input.threadId, limit: 500 })
    .pipe(Effect.flatMap(decodeTurnCheckpoints), Effect.mapError(failed('the thread’s checkpoints')))
  const range = TurnRanges.of({ turns, checkpoints, turn: input.turn })
  if (range._tag === 'Unknown')
    return without(
      turns.length === 0 ? 'This thread has no turn yet.' : 'This thread has no such turn: it may have been removed, or the link is of another thread.',
    )
  const turn = { seq: range.turn.seq, number: range.number, label: range.turn.label, current: range._tag === 'Range' && range.until === 'now' }
  if (range._tag === 'Unanswered') return without('This turn has no answer yet, so it changed nothing.', turn)
  if (range._tag === 'NoCheckpoint')
    return without('No checkpoint was taken when this turn started, so what it changed cannot be told apart. All changes still holds it.', turn)

  const diff = yield* Effect.result(kernel.invokeEncoded(checkpointDiffId, { checkpointId: range.from, until: range.until, maxBytes: input.maxBytes }))
  if (diff._tag === 'Failure') {
    const refused = diff.failure._tag === 'OperationFailed' ? decodeRefusedDiff(diff.failure.error) : Option.none()
    if (Option.isSome(refused)) return without(`This turn’s changes cannot be read from its checkpoint. ${refused.value.hint}`, turn)
    return yield* failed('the turn’s changes')(diff.failure)
  }
  const changed = yield* Schema.decodeUnknownEffect(CheckpointDiff)(diff.success).pipe(Effect.mapError(failed('the turn’s changes')))
  const shown = checkpointFiles(changed.patch)
  const files = [...shown, ...unshownFiles(changed, shown)].sort((left, right) => left.path.localeCompare(right.path))

  return {
    base: '',
    source: 'checkpoint',
    files,
    stats: statsOf(files),
    repos: [],
    truncated: changed.patchTruncated,
    turn,
    note: alsoHolds(range.also),
  } satisfies ThreadChanges
})

/**
 * The hash of one file's hunks: its path, status and every hunk header and line, hashed with its length. A Viewed mark
 * is keyed by it, so the next change of the file's diff (a new hash) reads as not viewed again. A binary file's patch
 * carries no content, so its hash moves only with its status or path.
 */
const hunkHashOf = (file: DiffFile): string => {
  const text = [
    file.status,
    file.oldPath ?? '',
    file.path,
    ...file.hunks.flatMap(hunk => [hunk.header, ...hunk.lines.map(line => `${line.kind[0]}${line.text}`)]),
  ].join('\n')
  return `${(Hash.string(text) >>> 0).toString(16)}-${text.length.toString(16)}`
}

/** A unified rendering of the files, for a reviewer agent's prompt. Capped at `limit` characters. */
const renderChanges = (changes: ChangeSet, limit = 60_000) => {
  const out: Array<string> = []
  for (const file of changes.files) {
    out.push(`--- ${file.oldPath ?? file.path}`, `+++ ${file.path} (${file.status})`)
    for (const hunk of file.hunks) {
      out.push(hunk.header)
      for (const line of hunk.lines) {
        const marker = line.kind === 'add' ? '+' : line.kind === 'delete' ? '-' : ' '
        out.push(`${marker}${String(line.newLine ?? line.oldLine ?? '').padStart(5)} ${line.text}`)
      }
    }
  }
  const text = out.join('\n')
  return text.length <= limit ? text : `${text.slice(0, limit)}\n… (cut; read the files for the rest)`
}

/** What a run changed and did: its messages, commands, summary and diff (the default `reviews.changes`). */
export class RunChanges {
  static readonly messages = runMessages
  static readonly commands = commandsOf
  static readonly summary = summaryOf
  static readonly diff = defaultChanges
  static readonly thread = threadChanges
  static readonly turn = turnChanges
  static readonly stats = statsOf
  static readonly render = renderChanges
  static readonly hunkHash = hunkHashOf
}
