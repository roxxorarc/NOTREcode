import { boundedOutput } from '@notrecode/kernel/bounded-output'
import { ToCompletion } from '@notrecode/kernel/command-to-completion'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { Duration, Effect, FileSystem, Option, Path, type PlatformError } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { type BlobLimits, defaultLimits } from './blobs.ts'
import { CheckpointDiffInvalid, CheckpointRepoFailed, type FileChange } from './contracts.ts'

/** What a read may answer, like the jj adapter's runner: the changed files of a large repository pass 64 KiB. */
const output = boundedOutput({ maxBytes: 4 * 1024 * 1024 })
/** stderr is a message for a person: its end says why. */
const report = boundedOutput({ maxBytes: 64 * 1024 })

interface GitResult {
  readonly stdout: string
  /** stdout passed its bound, so its start is gone. */
  readonly cut: boolean
  readonly stderr: string
  readonly exitCode: number
}

export interface GitOptions {
  /** The executable; `git` on `PATH` by default. */
  readonly command?: string
  /** Extra environment on top of the host's, for example `GIT_AUTHOR_NAME` / `GIT_AUTHOR_EMAIL`. */
  readonly environment?: Readonly<Record<string, string | undefined>>
  /** A command still running after this long is killed; default 60 s. */
  readonly timeoutMs?: number
  /** Bounds of `tree`, which every turn waits for; the file snapshot's limits and 5 s by default. */
  readonly tree?: Partial<TreeLimits>
}

/** How much changed content a tree may copy into the repository, and how long all of it may take. */
interface TreeLimits extends Pick<BlobLimits, 'maxFiles' | 'maxFileBytes' | 'maxTotalBytes'> {
  readonly timeoutMs: number
}

interface GitCheckpointState {
  /** Git has no operation log: null, kept so the checkpoint row has the same shape as the jj one. */
  readonly operationId: null
  /** A commit hash is Git's stable name for one revision. */
  readonly changeId: string
  /** The commit id `checkpoints.rewind` restores the working tree from. */
  readonly commitId: string
}

export interface Git {
  readonly state: (cwd: string) => Effect.Effect<GitCheckpointState, CheckpointRepoFailed>
  /**
   * The tree of every file git would commit now, uncommitted and untracked ones included: what a turn's own changes are
   * read between. HEAD, the person's index and the files stay as they are. Changed files over the limits are refused
   * before git copies any of them into the repository, and a git past the deadline is stopped.
   */
  readonly tree: (cwd: string) => Effect.Effect<string, CheckpointRepoFailed | CheckpointDiffInvalid>
  /** Whether the repository still has this tree: no commit names it, so git's cleanup removes it in time. */
  readonly holds: (cwd: string, tree: string) => Effect.Effect<boolean, CheckpointRepoFailed>
  /** Files that differ from `from` in the working copy, untracked and deleted ones included; or in the tree `to`. */
  readonly diff: (cwd: string, from: string, to?: string) => Effect.Effect<ReadonlyArray<FileChange>, CheckpointRepoFailed>
  /** The unified patch of the tracked changes since `from`, untracked files left out; or from `from` to the tree `to`, whole. `context` is the unchanged lines around each change, git's own when left out. */
  readonly patch: (cwd: string, from: string, to?: string, context?: number) => Effect.Effect<string, CheckpointRepoFailed>
  /** Puts every tracked file back at `commit` and removes files that appeared after it. */
  readonly restore: (cwd: string, commit: string) => Effect.Effect<void, CheckpointRepoFailed>
  /** Whether the working copy holds an unresolved merge or rebase. */
  readonly conflicted: (cwd: string) => Effect.Effect<boolean, CheckpointRepoFailed>
}

/**
 * Runs the installed `git` through Effect's `ChildProcess` (never a shell), with bounded output and a timeout.
 * Ported in shape from this plugin's jj adapter: it needs its own error type and timeout, and the package boundary
 * keeps it here rather than importing @notrecode/workspace's implementation.
 */
export const makeGit = Effect.fn('git make')(function* (options: GitOptions = {}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const command = options.command ?? 'git'
  const timeoutMs = options.timeoutMs ?? 60_000
  const treeLimits: TreeLimits = { ...defaultLimits, timeoutMs: 5_000, ...options.tree }
  const env = options.environment ?? {}
  const commandLine = (args: ReadonlyArray<string>) => [command, ...args].join(' ')

  const failure = (args: ReadonlyArray<string>, exitCode: number, stderr: string, hint: string) =>
    new CheckpointRepoFailed({ command: commandLine(args), exitCode, stderr, hint })

  const spawned = (args: ReadonlyArray<string>, cwd: string, extra: GitOptions['environment'] = {}): Effect.Effect<GitResult, CheckpointRepoFailed> =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(command, args, { cwd, env: { ...env, ...extra }, extendEnv: true, stdin: 'ignore', forceKillAfter: '1 second' }),
        )
        return yield* Effect.all([handle.exitCode, output.captureTail(handle.stdout), report.capture(handle.stderr)], { concurrency: 'unbounded' }).pipe(
          Effect.map(([exitCode, stdout, stderr]): GitResult => ({ stdout: stdout.text, cut: stdout.truncated, stderr, exitCode: Number(exitCode) })),
        )
      }),
    ).pipe(
      Effect.mapError((error: PlatformError.PlatformError) =>
        failure(args, -1, error.message, 'Check that `git` is installed (`git --version`) and that the repository folder exists.'),
      ),
    )

  /** A restore (`reset`, `clean`) is left to finish past its deadline: cut halfway, the folder is neither state. */
  const run = (args: ReadonlyArray<string>, cwd: string, extra?: GitOptions['environment']): Effect.Effect<GitResult, CheckpointRepoFailed> =>
    (args[0] === 'reset' || args[0] === 'clean'
      ? ToCompletion.within(spawned(args, cwd), Duration.millis(timeoutMs))
      : Effect.timeoutOption(spawned(args, cwd, extra), Duration.millis(timeoutMs))
    ).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              failure(
                args,
                -1,
                '',
                `Git did not finish within ${timeoutMs} ms; raise the plugin's \`timeoutMs\` or run the command in a terminal to see what it waits on.`,
              ),
            ),
          onSome: Effect.succeed,
        }),
      ),
      Effect.withSpan(`checkpoints git ${args[0] ?? 'run'}`, { attributes: { cwd } }),
    )

  const raw = (args: ReadonlyArray<string>, cwd: string, extra?: GitOptions['environment']) =>
    Effect.flatMap(run(args, cwd, extra), result => {
      // A list without its start would read as every changed file, or as no conflict. A restore already happened, and a
      // patch is shown with its cut (`clipPatch`).
      if (result.cut && result.exitCode === 0 && (args.includes('--name-status') || args[0] === 'ls-files' || args[0] === 'status'))
        return Effect.fail(
          failure(
            args,
            0,
            '',
            'Git printed more than the 4 MiB read here, so files would be missing from the answer. Run the command in a terminal to see all of it.',
          ),
        )

      return result.exitCode === 0
        ? Effect.succeed(result.stdout)
        : Effect.fail(
            failure(
              args,
              result.exitCode,
              result.stderr,
              'The repository may need a commit, or the folder may not be a working tree; run the command in a terminal for the full output.',
            ),
          )
    })

  const text = (args: ReadonlyArray<string>, cwd: string, extra?: GitOptions['environment']) => Effect.map(raw(args, cwd, extra), stdout => stdout.trim())

  /** The fields of a `-z` listing: names as they are, where a listing by line quotes the ones it finds odd. */
  const fields = (args: ReadonlyArray<string>, cwd: string, extra?: GitOptions['environment']) =>
    Effect.map(raw(args, cwd, extra), stdout => stdout.split('\0').filter(field => field !== ''))

  const unread = (why: string) =>
    new CheckpointDiffInvalid({
      message: `git's files were not recorded: ${why}`,
      hint: `${why} Commit such files or have git ignore them, or raise the limits of the checkpoints plugin. The thread's whole changes still hold them.`,
    })

  /** Refuses the changed files `git add` would copy into the repository when they pass the limits. */
  const withinLimits = Effect.fn('checkpoints tree limits')(function* (cwd: string, index: string) {
    const listing = yield* run(['ls-files', '-z', '--modified', '--others', '--exclude-standard', '--', ':/'], cwd, { GIT_INDEX_FILE: index })
    const names = [...new Set(listing.stdout.split('\0').filter(name => name !== ''))]
    if (listing.cut || names.length > treeLimits.maxFiles)
      return yield* unread(`More than ${String(treeLimits.maxFiles)} files are changed, too many to record.`)
    const sizes = yield* Effect.forEach(
      names,
      name => {
        const file = path.resolve(cwd, name)
        // Git keeps a link as its target's name, and a removed file has nothing to copy.
        return fs.readLink(file).pipe(
          Effect.as(0),
          Effect.catch(() => Effect.map(fs.stat(file), info => (info.type === 'File' ? Number(info.size) : 0))),
          Effect.orElseSucceed(() => 0),
        )
      },
      { concurrency: 16 },
    )
    const large = sizes.findIndex(size => size > treeLimits.maxFileBytes)
    if (large !== -1) return yield* unread(`${names[large] ?? 'A file'} is too large to record (over ${TextKit.bytes(treeLimits.maxFileBytes)}).`)
    if (sizes.reduce((total, size) => total + size, 0) > treeLimits.maxTotalBytes)
      return yield* unread(`The changed files are too large to record (over ${TextKit.bytes(treeLimits.maxTotalBytes)} in all).`)
  })

  const status = (cwd: string) => text(['status', '--porcelain'], cwd)

  return {
    state: (cwd: string) =>
      Effect.gen(function* () {
        const commitId = yield* text(['rev-parse', 'HEAD'], cwd)

        return { operationId: null, changeId: commitId, commitId } satisfies GitCheckpointState
      }),
    // As `@notrecode/workspace` reads a checkout's uncommitted files: `add -A` into a copy of the index. The copy keeps the
    // index's age in whole seconds, never later, or git would take an edit made right after a commit for no change.
    tree: (cwd: string) =>
      Effect.scoped(
        Effect.gen(function* () {
          const scratch = yield* fs
            .makeTempDirectoryScoped({ prefix: 'notrecode-git-index-' })
            .pipe(
              Effect.mapError(error => failure(['write-tree'], -1, error.message, 'Check that TMPDIR is writable and has room for a copy of the git index.')),
            )
          const index = path.join(scratch, 'index')
          const own = yield* text(['rev-parse', '--path-format=absolute', '--git-path', 'index'], cwd)
          yield* Effect.gen(function* () {
            const modified = Option.getOrThrow((yield* fs.stat(own)).mtime)
            const wholeSecond = Math.floor(modified.getTime() / 1000)
            yield* fs.copyFile(own, index)
            yield* fs.utimes(index, wholeSecond, wholeSecond)
          }).pipe(Effect.catchCause(() => text(['read-tree', 'HEAD'], cwd, { GIT_INDEX_FILE: index })))
          yield* withinLimits(cwd, index)
          yield* text(['add', '-A'], cwd, { GIT_INDEX_FILE: index })

          return yield* text(['write-tree'], cwd, { GIT_INDEX_FILE: index })
        }),
      ).pipe(
        Effect.timeoutOption(Duration.millis(treeLimits.timeoutMs)),
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.fail(unread(`Git took more than ${String(treeLimits.timeoutMs / 1000)} s to read the changed files.`)),
            onSome: Effect.succeed,
          }),
        ),
      ),
    holds: (cwd: string, tree: string) => {
      const args = ['cat-file', '-e', tree]
      return Effect.flatMap(run(args, cwd), result =>
        // 1 is a missing object; anything else is a repository git cannot read.
        result.exitCode === 0 || result.exitCode === 1
          ? Effect.succeed(result.exitCode === 0)
          : Effect.fail(failure(args, result.exitCode, result.stderr, 'Check that the directory is still a git repository.')),
      )
    },
    diff: (cwd: string, from: string, to?: string) =>
      Effect.gen(function* () {
        // Two trees hold every file. `git diff <commit>` covers commits made since the checkpoint plus the working-copy edits of tracked files;
        // untracked files are listed separately because a diff never shows them.
        const tracked = yield* fields(['diff', '--name-status', '-z', from, ...(to === undefined ? [] : [to]), '--'], cwd)
        const changes: Array<FileChange> = []
        // A code, then its path; a rename or a copy has two, the new one last.
        for (let at = 0; at < tracked.length;) {
          const code = tracked[at] ?? 'M'
          const last = at + (/^[RC]/u.test(code) ? 2 : 1)
          changes.push({ path: tracked[last] ?? '', change: code.startsWith('A') ? 'added' : code.startsWith('D') ? 'removed' : 'modified' })
          at = last + 1
        }
        const untracked = to === undefined ? yield* fields(['ls-files', '-z', '--others', '--exclude-standard'], cwd) : []

        for (const path of untracked) changes.push({ path, change: 'added' })
        return changes.sort((left, right) => left.path.localeCompare(right.path))
      }),
    patch: (cwd: string, from: string, to?: string, context?: number) =>
      text(['diff', ...(context === undefined ? [] : [`-U${String(context)}`]), from, ...(to === undefined ? [] : [to]), '--'], cwd),
    restore: (cwd: string, commit: string) =>
      Effect.asVoid(
        Effect.gen(function* () {
          yield* text(['reset', '--hard', commit], cwd)
          // Untracked files appeared after the checkpoint, so the tree it recorded did not have them. Ignored files stay:
          // they are not part of the snapshot either.
          yield* text(['clean', '-fdq'], cwd)
        }),
      ),
    conflicted: (cwd: string) => Effect.map(status(cwd), output => /^(UU|AA|DD|AU|UA|DU|UD) /mu.test(output)),
  } satisfies Git
})
