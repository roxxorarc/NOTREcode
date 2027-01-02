import { turnRunKind } from '@notrecode/agent-loop/contracts'
import { type InvokeError } from '@notrecode/kernel/errors'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { runsGet } from '@notrecode/runs/contracts'
import { messagesList, ThreadNotFound, ThreadsStorageFailure } from '@notrecode/threads/contracts'
import { MessagePages } from '@notrecode/threads/message-pages'
import { Effect, Option, Schema } from 'effect'
import { type BlobDeps, captureTree, restoreTree } from './blobs.ts'
import {
  type Checkpoint,
  type CheckpointRepo,
  type CheckpointDiffResult,
  CheckpointDiffInvalid,
  CheckpointForkFailed,
  CheckpointForkUnavailable,
  CheckpointIoFailure,
  CheckpointNotFound,
  CheckpointNothingToRewind,
  CheckpointRepoFailed,
  CheckpointSinceUnavailable,
  CheckpointStorageFailure,
  CheckpointTreeTruncated,
  CheckpointWorkspaceUnavailable,
  type ConversationRewind,
  type DiffFile,
  type FileChange,
  type FileRewind,
  RepoRewind,
  type RewindResult,
} from './contracts.ts'
import type { Git } from './git.ts'
import type { Jj } from './jj.ts'
import { blobLineDiff } from './line-diff.ts'
import { clipPatch, defaultMaxPatchBytes, diffFiles } from './patch.ts'
import type { CheckpointStore } from './store.ts'

/** Every failure `checkpoints.diff` can produce. */
export type CheckpointDiffError =
  | CheckpointDiffInvalid
  | CheckpointSinceUnavailable
  | CheckpointNotFound
  | CheckpointStorageFailure
  | CheckpointWorkspaceUnavailable
  | CheckpointRepoFailed
  | CheckpointIoFailure
  | ThreadNotFound
  | ThreadsStorageFailure
  | InvokeError

/** Every failure `checkpoints.rewind` can produce: the diff-side failures that restoring the files can hit. */
export type CheckpointRewindError =
  | Exclude<CheckpointDiffError, CheckpointDiffInvalid | CheckpointSinceUnavailable>
  | CheckpointNotFound
  | CheckpointNothingToRewind
  | CheckpointTreeTruncated
  | CheckpointForkUnavailable
  | CheckpointForkFailed

export interface RewinderDeps {
  readonly store: CheckpointStore
  readonly jj: Jj
  readonly git: Git
  readonly blobs: BlobDeps
  /** Operation id that forks a thread; `threads` contributes `threads.fork`. Resolved at runtime, so a plugin set without it fails with a hint. */
  readonly forkOperationId: string
}

export interface RewindInput {
  readonly checkpointId: string
  readonly files: boolean
  readonly conversation: boolean
}

/** What a `checkpoints.diff` call reads: one baseline (a checkpoint id, or a `since` reference), its end and a patch bound. */
interface DiffInput {
  readonly checkpointId?: string | undefined
  /** The thread a `since.message` belongs to. */
  readonly threadId?: string | undefined
  readonly since?: { readonly message?: string | undefined; readonly turn?: string | undefined } | undefined
  /** A checkpoint id of the same thread, or `now`. */
  readonly until?: string | undefined
  readonly maxBytes?: number | undefined
}

/** Where a diff ends: `rewind` the files a rewind would undo, `now` every file as it is, or a later checkpoint. */
type DiffEnd = 'rewind' | 'now' | Checkpoint

/**
 * Unchanged lines a patch keeps around each change. A diff that ends somewhere (`until`) is drawn from its patch alone,
 * as no revision holds its two sides: with six, the lines it lacks always sit in a run the code renderer folds.
 */
const contextOf = (end: DiffEnd): number | undefined => (end === 'rewind' ? undefined : 6)

/** One page of messages, for `messagesAfter` and the bounded message-id lookup. */
const messagePages = 20

const pageLimit = 500

/** Messages posted after the checkpoint's seq, in order, one page. */
const messagesAfter = Effect.fn('messages after')(function* (threadId: string, seq: number) {
  const kernel = yield* Kernel
  return yield* kernel.invoke(messagesList, { thread: threadId, cursor: seq, order: 'asc', limit: pageLimit })
})

/** Existence check with the plugin's error type: a raw `PlatformError` never leaks out of a checkpoint operation. */
const fileExists = (deps: Pick<BlobDeps, 'fs'>, absolute: string) =>
  deps.fs
    .exists(absolute)
    .pipe(Effect.mapError(cause => new CheckpointIoFailure({ path: absolute, message: cause.message, hint: 'Check that the path is readable, then retry.' })))

const missingWorkspace = (threadId: string, checkpoint: Checkpoint) =>
  new CheckpointWorkspaceUnavailable({
    threadId,
    hint: `The folder ${checkpoint.workspacePath ?? '(none)'} recorded by this checkpoint is gone. Rewind the messages instead, or recreate the workspace and remove the checkpoint.`,
  })

const truncatedCheckpoint = (checkpointId: string) =>
  new CheckpointTreeTruncated({
    checkpointId,
    hint: 'This checkpoint hit the snapshot limits, so rewinding it would delete files it never recorded. Raise the plugin limits (maxFiles/maxFileBytes/maxTotalBytes) and take a new checkpoint, or use a JJ workspace.',
  })

const changedFiles = (
  recorded: ReadonlyArray<{ readonly path: string; readonly hash: string }>,
  current: ReadonlyArray<{ readonly path: string; readonly hash: string }>,
): ReadonlyArray<FileChange> => {
  const previous = new Map(recorded.map(file => [file.path, file.hash]))
  const next = new Map(current.map(file => [file.path, file.hash]))
  const changes: Array<FileChange> = []
  for (const [path, hash] of next) {
    const before = previous.get(path)
    if (before === undefined) changes.push({ path, change: 'added' })
    else if (before !== hash) changes.push({ path, change: 'modified' })
  }
  for (const path of previous.keys()) if (!next.has(path)) changes.push({ path, change: 'removed' })
  return changes.sort((left, right) => left.path.localeCompare(right.path))
}

/**
 * A message's seq in its thread. No operation reads a message by id, so this pages newest first over a bounded number of
 * pages; a message older than that is refused with the recovery rather than guessed.
 */
const messageSeq = Effect.fn('message seq')(function* (threadId: string, messageId: string): Effect.fn.Return<number, CheckpointDiffError, Kernel> {
  const kernel = yield* Kernel
  const { found } = yield* MessagePages.upTo(input => kernel.invoke(messagesList, input), {
    query: { thread: threadId, order: 'desc' },
    atMost: messagePages * pageLimit,
    until: message => message.id === messageId,
  })
  if (Option.isSome(found)) return found.value.seq
  return yield* new CheckpointSinceUnavailable({
    since: 'message',
    reference: messageId,
    message: `message ${messageId} is not in thread ${threadId}`,
    hint: 'Check the id (`notre threads export <thread>` lists message ids), or pass a checkpoint id from `checkpoints.list`.',
  })
})

const noBaseline = () =>
  new CheckpointDiffInvalid({
    message: 'checkpoints.diff has no baseline',
    hint: 'Pass `checkpointId`, `since: { message }` (with `threadId`), or `since: { turn }`; `checkpoints.list` has the ids.',
  })

const elsewhere = () =>
  new CheckpointDiffInvalid({
    message: 'the two checkpoints cover different folders',
    hint: 'The thread moved to another folder or repository between them: diff each checkpoint alone, without `until`.',
  })

const removedTree = (repo: string) =>
  new CheckpointDiffInvalid({
    message: `the files recorded of ${repo} are no longer in its git repository`,
    hint: "Git removed this snapshot, as its cleanup does after about two weeks. The thread's whole changes still hold the work.",
  })

const forkOutput = Schema.Struct({ id: Schema.String })
const decodeForkOutput = Schema.decodeUnknownEffect(forkOutput)

/** The parts of a run a `since.turn` fallback needs: which turn it was, on which thread, and when it started. */
const TurnReference = Schema.Struct({ kind: Schema.String, threadId: Schema.NullOr(Schema.String), createdAt: Schema.Number })
const decodeTurnReference = Schema.decodeUnknownEffect(TurnReference)

const describeFailure = (error: { readonly _tag: string }) =>
  'message' in error && typeof error.message === 'string' ? `${error._tag}: ${error.message}` : error._tag

/** The changed files plus the bounded unified patch a diff reports. */
interface ContentDiff {
  readonly files: ReadonlyArray<DiffFile>
  readonly patch: string
  readonly patchTruncated: boolean
}

/**
 * Reads what changed since a checkpoint and rewinds a thread to one. Files are restored through JJ when the thread has
 * a workspace (the recorded commit id is exact) and through the blob store otherwise; the conversation half forks the
 * thread at the checkpoint's seq, so nothing is ever deleted from the source thread.
 */
export const makeRewinder = (deps: RewinderDeps) => {
  /** The checkpoint a diff starts from: the id given, the one at or before a message, or the one a turn's start recorded. */
  const resolveBaseline = (input: DiffInput): Effect.Effect<Checkpoint, CheckpointDiffError, Kernel> =>
    Effect.gen(function* () {
      if (input.checkpointId !== undefined && input.since !== undefined)
        return yield* new CheckpointDiffInvalid({
          message: 'checkpoints.diff takes a checkpoint id or a since target, not both',
          hint: 'Pass `checkpointId`, or one of `since.message` / `since.turn`.',
        })
      if (input.checkpointId !== undefined) return yield* deps.store.get(input.checkpointId)
      const since = input.since
      if (since === undefined) return yield* noBaseline()
      const asksMessage = since.message !== undefined
      const asksTurn = since.turn !== undefined
      if (asksMessage === asksTurn)
        return yield* new CheckpointDiffInvalid({
          message: 'a since target names a message or a turn, never both or neither',
          hint: 'Pass exactly one of `since.message` or `since.turn`.',
        })
      if (asksMessage) {
        const messageId = since.message ?? ''
        if (input.threadId === undefined)
          return yield* new CheckpointDiffInvalid({
            message: 'since.message needs the thread it belongs to',
            hint: 'Pass `threadId` with the message id; inside an agent turn the CLI reads NOTRE_THREAD_ID.',
          })
        const seq = yield* messageSeq(input.threadId, messageId)
        const found = yield* deps.store.latestAtOrBefore(input.threadId, seq)
        if (Option.isNone(found))
          return yield* new CheckpointSinceUnavailable({
            since: 'message',
            reference: messageId,
            message: `no checkpoint was taken at or before message ${messageId} (seq ${seq})`,
            hint: 'Checkpoints are recorded at every agent turn start: run a turn after this message, or pass a checkpoint id from `checkpoints.list`.',
          })
        return found.value
      }
      const turnId = since.turn ?? ''
      return yield* turnCheckpoint(turnId)
    })

  /** The checkpoint `until` names: one of the baseline's own thread, or it is not found, whoever's it is. */
  const resolveEnd = (checkpoint: Checkpoint, until: string | undefined): Effect.Effect<DiffEnd, CheckpointDiffError> =>
    Effect.gen(function* () {
      if (until === undefined) return 'rewind'
      if (until === 'now') return 'now'
      const end = yield* deps.store.get(until)
      if (end.threadId !== checkpoint.threadId)
        return yield* new CheckpointNotFound({ checkpointId: until, hint: 'Pass a checkpoint of the same thread (`checkpoints.list { threadId }`).' })
      if (end.kind !== checkpoint.kind || end.workspacePath !== checkpoint.workspacePath) return yield* elsewhere()

      return end
    })

  /** The two revisions one repository is compared between; no `to` is the working copy as a rewind would undo it. */
  const repoEnds = (repo: CheckpointRepo, commit: string, end: DiffEnd): Effect.Effect<{ readonly from: string; readonly to?: string }, CheckpointDiffError> =>
    Effect.gen(function* () {
      if (end === 'rewind' || (end === 'now' && repo.vcs === 'jj')) return { from: commit }
      const later = end === 'now' ? undefined : end.repos.find(each => each.name === repo.name && each.workspacePath === repo.workspacePath)
      if (end !== 'now' && later === undefined) return yield* elsewhere()
      const from = repo.vcs === 'jj' ? commit : repo.treeId
      if (repo.vcs === 'git')
        for (const tree of [from, later?.treeId])
          if (tree !== undefined && !(yield* deps.git.holds(repo.workspacePath, tree))) return yield* removedTree(repo.name)
      const to = repo.vcs === 'jj' ? later?.commitId : end === 'now' ? yield* deps.git.tree(repo.workspacePath) : later?.treeId
      if (from === undefined || to === undefined || to === null)
        return yield* new CheckpointDiffInvalid({
          message: `the checkpoint holds only the commit of ${repo.name}, not its uncommitted files`,
          hint: "It was taken before checkpoints recorded them, or the changed files were too large to record. The thread's whole changes still hold them.",
        })

      return { from, to }
    })

  /** The file list with line counts and the unified patch: JJ meta or a git member use their own patch; a blob checkpoint diffs its recorded blobs against the files now, or those of the checkpoint it ends at. */
  const fileDiff = (checkpoint: Checkpoint, maxBytes: number, end: DiffEnd): Effect.Effect<ContentDiff, CheckpointDiffError> =>
    Effect.gen(function* () {
      if (checkpoint.kind === 'repos') {
        const path = checkpoint.workspacePath
        if (path === null) return yield* missingWorkspace(checkpoint.threadId, checkpoint)
        const exists = yield* fileExists(deps.blobs, path)
        if (!exists) return yield* missingWorkspace(checkpoint.threadId, checkpoint)
        const prefixed = checkpoint.repos.length > 1
        const perRepo = yield* Effect.forEach(
          checkpoint.repos,
          repo =>
            Effect.gen(function* () {
              const commit = repo.commitId
              if (commit === null)
                return yield* new CheckpointStorageFailure({
                  message: `checkpoint ${checkpoint.id} records repository ${repo.name} without a commit id`,
                  hint: 'Take a new checkpoint; this row was written by an older or broken version.',
                })
              const { from, to } = yield* repoEnds(repo, commit, end)
              const vcs = repo.vcs === 'git' ? deps.git : deps.jj
              const changes = yield* vcs.diff(repo.workspacePath, from, to)
              const raw = yield* vcs.patch(repo.workspacePath, from, to, contextOf(end))

              const clipped = clipPatch(raw, maxBytes)
              return { name: repo.name, files: diffFiles(changes, clipped.patch), patch: clipped.patch, truncated: clipped.truncated }
            }),
          { concurrency: 1 },
        )
        const files = perRepo
          .flatMap(entry => entry.files.map(file => (prefixed ? { ...file, path: `${entry.name}/${file.path}` } : file)))
          .sort((left, right) => left.path.localeCompare(right.path))
        const joined = prefixed ? perRepo.map(entry => `# ${entry.name}\n${entry.patch}`).join('\n') : (perRepo[0]?.patch ?? '')
        const clipped = clipPatch(joined, maxBytes)
        return { files, patch: clipped.patch, patchTruncated: clipped.truncated || perRepo.some(entry => entry.truncated) } satisfies ContentDiff
      }

      if (checkpoint.kind === 'blobs') {
        const root = checkpoint.workspacePath
        if (root === null) return yield* missingWorkspace(checkpoint.threadId, checkpoint)
        const exists = yield* fileExists(deps.blobs, root)
        if (!exists) return yield* missingWorkspace(checkpoint.threadId, checkpoint)
        const recorded = yield* deps.store.files(checkpoint.id)
        const tree = typeof end === 'string' ? yield* captureTree(deps.blobs, root) : { files: yield* deps.store.files(end.id), truncated: end.truncated }
        const current = tree.files
        const compared = changedFiles(recorded, current)
        // The limits left files out of this side: one that is still in the folder was skipped, not removed.
        const changes = tree.truncated
          ? yield* Effect.filter(compared, change =>
              change.change === 'removed'
                ? Effect.map(fileExists(deps.blobs, deps.blobs.path.join(root, change.path)), exists => !exists)
                : Effect.succeed(true),
            )
          : compared
        const recordedByPath = new Map(recorded.map(file => [file.path, file]))
        const currentByPath = new Map(current.map(file => [file.path, file]))
        /** One side's bytes: read with the files now, or kept under their hash. */
        const bytesOf = (file: { readonly path: string; readonly hash: string; readonly bytes?: Uint8Array } | undefined) =>
          Effect.gen(function* () {
            if (file === undefined) return null
            if (file.bytes !== undefined) return file.bytes
            const blob = yield* deps.store.blob(file.hash)
            if (Option.isNone(blob))
              return yield* new CheckpointIoFailure({
                path: file.path,
                message: `the checkpoint blob ${file.hash} is missing from storage`,
                hint: 'Take a new checkpoint; the stored snapshot for this checkpoint is incomplete.',
              })

            return blob.value
          })
        const diffed = yield* Effect.forEach(
          changes,
          change =>
            Effect.gen(function* () {
              const before = yield* bytesOf(recordedByPath.get(change.path))
              const after = yield* bytesOf(currentByPath.get(change.path))

              return blobLineDiff({ path: change.path, change: change.change, before, after, context: contextOf(end) })
            }),
          { concurrency: 1 },
        )
        const sections: Array<string> = []
        let diffTruncated = checkpoint.truncated || tree.truncated
        for (const entry of diffed) {
          if (entry.truncated) diffTruncated = true
          if (entry.section !== '') sections.push(entry.section)
        }
        const clipped = clipPatch(sections.join(''), maxBytes)
        return {
          files: diffFiles(changes, clipped.patch),
          patch: clipped.patch,
          patchTruncated: clipped.truncated || diffTruncated,
        } satisfies ContentDiff
      }

      const path = checkpoint.workspacePath
      const commit = checkpoint.jjCommitId
      if (path === null || commit === null)
        return yield* new CheckpointStorageFailure({
          message: `checkpoint ${checkpoint.id} is a JJ checkpoint without a workspace path or commit id`,
          hint: 'Take a new checkpoint; this row was written by an older or broken version.',
        })
      const exists = yield* fileExists(deps.blobs, path)
      if (!exists) return yield* missingWorkspace(checkpoint.threadId, checkpoint)
      const to = typeof end === 'string' ? undefined : (end.jjCommitId ?? undefined)
      const changes = yield* deps.jj.diff(path, commit, to)
      const clipped = clipPatch(yield* deps.jj.patch(path, commit, to, contextOf(end)), maxBytes)

      return { files: diffFiles(changes, clipped.patch), patch: clipped.patch, patchTruncated: clipped.truncated }
    })

  /** A turn's checkpoint: the row recorded at its start, else the newest checkpoint taken before the run started. */
  const turnCheckpoint = (turnId: string): Effect.Effect<Checkpoint, CheckpointDiffError, Kernel> =>
    Effect.gen(function* () {
      const exact = yield* deps.store.findByRun(turnId)
      if (Option.isSome(exact)) return exact.value
      const kernel = yield* Kernel
      const operation = yield* Effect.option(kernel.operation(runsGet.id))
      if (Option.isNone(operation))
        return yield* new CheckpointSinceUnavailable({
          since: 'turn',
          reference: turnId,
          message: `no checkpoint records turn ${turnId}, and no runs plugin can resolve it`,
          hint: 'Load @notrecode/runs (it serves runs.get), or pass the checkpoint id from `checkpoints.list`.',
        })
      const detail = yield* kernel.invokeEncoded(runsGet.id, { runId: turnId }).pipe(
        Effect.mapError(
          cause =>
            new CheckpointSinceUnavailable({
              since: 'turn',
              reference: turnId,
              message: `turn ${turnId} cannot be read: ${describeFailure(cause)}`,
              hint: 'Check the id with `runs.list { kind: "agent.turn", threadId }`, or pass a checkpoint id from `checkpoints.list`.',
            }),
        ),
      )
      const reference = yield* decodeTurnReference(detail).pipe(
        Effect.mapError(
          () =>
            new CheckpointSinceUnavailable({
              since: 'turn',
              reference: turnId,
              message: `runs.get returned no turn ${turnId} with a thread and start time`,
              hint: 'Load a @notrecode/runs version whose `runs.get` reports `kind`, `threadId` and `createdAt`.',
            }),
        ),
      )
      if (reference.kind !== turnRunKind)
        return yield* new CheckpointSinceUnavailable({
          since: 'turn',
          reference: turnId,
          message: `${turnId} is a \`${reference.kind}\` run, not an agent turn`,
          hint: 'Pass the runId of an `agent.turn` run (runs.list { kind: "agent.turn" }), or a message id with `since.message`.',
        })
      if (reference.threadId === null)
        return yield* new CheckpointSinceUnavailable({
          since: 'turn',
          reference: turnId,
          message: `turn ${turnId} records no thread`,
          hint: 'Show the changes from a checkpoint id (`checkpoints.list`) or a message (`since.message`).',
        })
      const fallback = yield* deps.store.latestBefore(reference.threadId, reference.createdAt)
      if (Option.isNone(fallback))
        return yield* new CheckpointSinceUnavailable({
          since: 'turn',
          reference: turnId,
          message: `no checkpoint was taken at or before turn ${turnId}`,
          hint: 'Checkpoints begin at the first agent turn start: run one, or pass a checkpoint id from `checkpoints.list`.',
        })

      return fallback.value
    })

  const diff = (input: DiffInput): Effect.Effect<CheckpointDiffResult, CheckpointDiffError, Kernel> =>
    Effect.gen(function* () {
      const checkpoint = yield* resolveBaseline(input)
      const end = yield* resolveEnd(checkpoint, input.until)
      const content = yield* fileDiff(checkpoint, input.maxBytes ?? defaultMaxPatchBytes, end)
      const page = yield* messagesAfter(checkpoint.threadId, checkpoint.messageSeq)

      return {
        checkpointId: checkpoint.id,
        threadId: checkpoint.threadId,
        messageSeq: checkpoint.messageSeq,
        files: content.files.slice(0, pageLimit),
        truncated: content.files.length > pageLimit,
        patch: content.patch,
        patchTruncated: content.patchTruncated,
        conversation: {
          newMessages: page.messages.length,
          latestSeq: page.messages.at(-1)?.seq ?? null,
          truncated: page.next !== null,
        },
      } satisfies CheckpointDiffResult
    })

  const rewind = (input: RewindInput): Effect.Effect<RewindResult, CheckpointRewindError, Kernel> =>
    Effect.gen(function* () {
      const checkpoint = yield* deps.store.get(input.checkpointId)
      if (!input.files && !input.conversation)
        return yield* new CheckpointNothingToRewind({
          checkpointId: input.checkpointId,
          hint: 'Set `files`, `conversation`, or both: a rewind of neither target does nothing.',
        })

      const files = input.files ? yield* rewindFiles(checkpoint) : null
      const conversation = input.conversation ? yield* rewindConversation(checkpoint) : null

      return { checkpointId: checkpoint.id, files, conversation }
    })

  const rewindFiles = (checkpoint: Checkpoint): Effect.Effect<FileRewind | null, CheckpointRewindError, Kernel> =>
    Effect.gen(function* () {
      const path = checkpoint.workspacePath
      if (path === null) return yield* missingWorkspace(checkpoint.threadId, checkpoint)
      const exists = yield* fileExists(deps.blobs, path)
      if (!exists) return yield* missingWorkspace(checkpoint.threadId, checkpoint)

      if (checkpoint.kind === 'repos') {
        if (checkpoint.repos.length === 0)
          return yield* new CheckpointStorageFailure({
            message: `checkpoint ${checkpoint.id} records no repository state`,
            hint: 'Take a new checkpoint; this row was written by an older or broken version.',
          })
        const rewound = yield* Effect.forEach(
          checkpoint.repos,
          repo =>
            Effect.gen(function* () {
              const commit = repo.commitId
              if (commit === null)
                return yield* new CheckpointStorageFailure({
                  message: `checkpoint ${checkpoint.id} records repository ${repo.name} without a commit id`,
                  hint: 'Take a new checkpoint; this row was written by an older or broken version.',
                })
              const stuck = (after: ReadonlyArray<FileChange>) =>
                new CheckpointRepoFailed({
                  command: `restore ${repo.name} to ${commit}`,
                  exitCode: 0,
                  stderr: after.map(entry => `${entry.change} ${entry.path}`).join('\n'),
                  hint: 'The repository left differences after the restore (a conflicted parent, or a concurrent edit in this workspace). Inspect it with `jj st` / `git status` and retry once it is quiet.',
                })
              if (repo.vcs === 'git') {
                const before = yield* deps.git.diff(repo.workspacePath, commit)
                yield* deps.git.restore(repo.workspacePath, commit)
                const after = yield* deps.git.diff(repo.workspacePath, commit)
                if (after.length > 0) return yield* stuck(after)
                return {
                  name: repo.name,
                  restored: before.filter(entry => entry.change !== 'added').length,
                  removed: before.filter(entry => entry.change === 'added').length,
                  conflicted: yield* deps.git.conflicted(repo.workspacePath),
                } satisfies typeof RepoRewind.Type
              }
              const before = yield* deps.jj.diff(repo.workspacePath, commit)
              yield* deps.jj.restore(repo.workspacePath, commit)
              const after = yield* deps.jj.diff(repo.workspacePath, commit)
              if (after.length > 0) return yield* stuck(after)

              return {
                name: repo.name,
                restored: before.filter(entry => entry.change !== 'added').length,
                removed: before.filter(entry => entry.change === 'added').length,
                conflicted: yield* deps.jj.conflicted(repo.workspacePath),
              } satisfies typeof RepoRewind.Type
            }),
          { concurrency: 1 },
        )
        return {
          threadId: checkpoint.threadId,
          kind: 'repos',
          workspacePath: path,
          restored: rewound.reduce((total, repo) => total + repo.restored, 0),
          removed: rewound.reduce((total, repo) => total + repo.removed, 0),
          conflicted: rewound.some(repo => repo.conflicted),
          repos: rewound,
        }
      }

      if (checkpoint.kind === 'jj') {
        const commit = checkpoint.jjCommitId
        if (commit === null)
          return yield* new CheckpointStorageFailure({
            message: `checkpoint ${checkpoint.id} is a JJ checkpoint without a commit id`,
            hint: 'Take a new checkpoint; this row was written by an older or broken version.',
          })
        const before = yield* deps.jj.diff(path, commit)
        yield* deps.jj.restore(path, commit)
        const after = yield* deps.jj.diff(path, commit)
        if (after.length > 0)
          return yield* new CheckpointRepoFailed({
            command: `jj diff --from ${commit} --to @ --summary`,
            exitCode: 0,
            stderr: after.map(entry => `${entry.change} ${entry.path}`).join('\n'),
            hint: 'JJ left differences after the restore (a conflicted parent, or a concurrent edit in this workspace). Inspect with `jj st` and retry once the workspace is quiet.',
          })
        return {
          threadId: checkpoint.threadId,
          kind: 'jj',
          workspacePath: path,
          restored: before.filter(entry => entry.change !== 'added').length,
          removed: before.filter(entry => entry.change === 'added').length,
          conflicted: yield* deps.jj.conflicted(path),
          repos: [],
        }
      }

      if (checkpoint.truncated) return yield* truncatedCheckpoint(checkpoint.id)
      const recorded = yield* deps.store.files(checkpoint.id)
      const restored = yield* restoreTree(deps.blobs, {
        root: path,
        recorded: recorded.map(file => ({ path: file.path, hash: file.hash })),
        readBlob: hash => deps.store.blob(hash),
      })

      return {
        threadId: checkpoint.threadId,
        kind: 'blobs',
        workspacePath: path,
        restored: restored.restored,
        removed: restored.removed,
        conflicted: false,
        repos: [],
      }
    })

  const rewindConversation = (checkpoint: Checkpoint): Effect.Effect<ConversationRewind, CheckpointRewindError, Kernel> =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const operation = yield* Effect.option(kernel.operation(deps.forkOperationId))
      if (Option.isNone(operation))
        return yield* new CheckpointForkUnavailable({
          threadId: checkpoint.threadId,
          hint: `No plugin contributes \`${deps.forkOperationId}\`. Load @notrecode/threads (it defines the fork), or rewind \`files\` only.`,
        })
      const output = yield* kernel.invokeEncoded(deps.forkOperationId, { threadId: checkpoint.threadId, atSeq: checkpoint.messageSeq }).pipe(
        Effect.mapError(
          cause =>
            new CheckpointForkFailed({
              threadId: checkpoint.threadId,
              message: describeFailure(cause),
              hint: `Check that \`${deps.forkOperationId}\` exists in the loaded threads plugin and that the thread still exists, then retry.`,
            }),
        ),
      )
      const forked = yield* decodeForkOutput(output).pipe(
        Effect.mapError(
          () =>
            new CheckpointForkFailed({
              threadId: checkpoint.threadId,
              message: `\`${deps.forkOperationId}\` returned a value without a string \`id\``,
              hint: 'Load a @notrecode/threads version whose `threads.fork` returns the new thread (with its `id`).',
            }),
        ),
      )

      return { sourceThreadId: checkpoint.threadId, threadId: forked.id, messageSeq: checkpoint.messageSeq }
    })

  return { diff, rewind }
}

export type Rewinder = ReturnType<typeof makeRewinder>
