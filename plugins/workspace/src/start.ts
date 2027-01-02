import { contribute, type Contribution } from '@notrecode/kernel/contribution'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { type Thread, threadsCreate, threadsGet, threadsList } from '@notrecode/threads/contracts'
import { workspaceRoot } from '@notrecode/tools-core/contracts'
import { Clock, Effect, Exit, type FileSystem, Option, type Path, Schema, type Types } from 'effect'
import type { SqlClient } from 'effect/sql'
import {
  mostStartPlaces,
  type StartOptions,
  type Workspace,
  workspacesCreate,
  workspacesGet,
  workspacesList,
  workspacesStartDefault,
  workspacesStartOptions,
  workspacesStartThread,
  WorkspaceStorageFailure,
} from './contracts.ts'
import type { Git } from './git.ts'
import type { Jj } from './jj.ts'
import { resolveProject } from './project.ts'

/** What an answer lists when nothing asks for more; the picker asks for `mostStartPlaces`, so its search finds older ones too. */
const usualPlaces = 50

/** One page of the open threads, the most `threads.list` gives at once; every page is read. */
const threadsPage = 200

export interface StartDependencies {
  readonly sql: SqlClient.SqlClient
  readonly jj: Jj
  readonly git: Git
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  /** The plugin's base (`main`): the default when the project has it and nothing else was remembered. */
  readonly base: string
}

type StartBase = StartOptions['bases'][number]
type StartWorkspace = StartOptions['workspaces'][number]
type Checkout = Omit<StartWorkspace, 'threads'>

/** One tab-separated row per line. */
const rows = (text: string) =>
  text
    .split('\n')
    .filter(line => line.trim().length > 0)
    .map(line => line.split('\t'))

/** `<epoch seconds>\t<author>\t<subject…>` from the row's `at`th cell on; a subject may hold tabs of its own. */
const revisionAt = (cells: ReadonlyArray<string>, at: number) => {
  const seconds = Number.parseInt(cells[at] ?? '', 10)
  return {
    date: Number.isNaN(seconds) ? null : seconds * 1000,
    author: cells[at + 1] ?? '',
    description: cells
      .slice(at + 2)
      .join('\t')
      .trim(),
  }
}

/** A thread's own worktree branch or workspace (`thread-<id>`, `workspaces.create`) is no place a person starts from. */
const threadOwned = (name: string) => name.startsWith('thread-')

const startable = (entry: StartBase) => entry.name.length > 0 && !threadOwned(entry.name)

const jjRevision = (target: string) =>
  `${target}.committer().timestamp().format("%s") ++ "\\t" ++ ${target}.author().name() ++ "\\t" ++ ${target}.description().first_line()`

/** Every bookmark, local and remote; a colocated repository's `@git` copies are the local ones again. */
const jjBookmarkTemplate = `if(!(remote == "git"), name ++ "\\t" ++ if(remote, remote, "") ++ "\\t" ++ if(normal_target, ${jjRevision('normal_target')}, "\\t") ++ "\\n")`

const jjWorkspaceTemplate = `name ++ "\\t" ++ root ++ "\\t" ++ ${jjRevision('target')} ++ "\\n"`

const gitRevisionFormat = '%(committerdate:unix)%09%(authorname)%09%(contents:subject)'

const newestFirst = <A extends { readonly date: number | null }>(entries: ReadonlyArray<A>) =>
  entries.toSorted((left, right) => (right.date ?? 0) - (left.date ?? 0))

/**
 * t3code's run context and DSH's own workspace as operations: what a project can start from, the remembered choice per
 * project, and a thread created together with its workspace. The page's start bar reads and writes only these.
 */
const StartDefaultRow = Schema.Struct({ mode: Schema.Literals(['folder', 'workspace']), base: Schema.NullOr(Schema.String) })
const decodeStartDefaults = Schema.decodeUnknownEffect(Schema.Array(StartDefaultRow))

const storageFailure = (cause: { readonly message: string }) =>
  new WorkspaceStorageFailure({
    message: `the remembered start choice could not be read or saved: ${cause.message}`,
    hint: 'Check that the database file is writable and not held by another process, then retry.',
  })

export const startContributions = ({ sql, jj, git, fs, path, base }: StartDependencies): ReadonlyArray<Contribution> => {
  /** Where new threads in a project work, as a person last chose it (`jj_start_defaults`, migration 005). */
  const defaults = {
    find: (project: string) =>
      sql`SELECT mode, base FROM jj_start_defaults WHERE project = ${project}`.pipe(
        Effect.flatMap(decodeStartDefaults),
        Effect.mapError(storageFailure),
        Effect.map(rows => Option.fromIterable(rows)),
      ),
    save: (entry: { readonly project: string; readonly mode: 'folder' | 'workspace'; readonly base: string | null; readonly at: number }) =>
      sql`INSERT INTO jj_start_defaults (project, mode, base, updated_at) VALUES (${entry.project}, ${entry.mode}, ${entry.base}, ${entry.at})
        ON CONFLICT (project) DO UPDATE SET mode = excluded.mode, base = excluded.base, updated_at = excluded.updated_at`.pipe(
        Effect.mapError(storageFailure),
        Effect.asVoid,
      ),
  }
  /** The installation's own workspace root, asked without the thread scope, or `''` when it has none. */
  const installationRoot = Effect.gen(function* () {
    const kernel = yield* Kernel
    const invocation = yield* CurrentInvocation
    const { thread: _scoped, ...scope } = invocation.scope
    const answer = yield* kernel.invoke(workspaceRoot, {}).pipe(withInvocation({ ...invocation, scope }), Effect.exit)

    return Exit.isSuccess(answer) ? answer.value.root : ''
  })

  // A repository whose refs cannot be read still starts a workspace from the plugin's base. The picker lists bookmarks
  // and workspaces, which a working-copy edit never moves: `--ignore-working-copy` keeps opening the New Thread sheet from
  // writing an operation per call.
  const jjBases = (cwd: string): Effect.Effect<ReadonlyArray<StartBase>> =>
    jj
      .text(
        [
          'bookmark',
          'list',
          '--all-remotes',
          '-r',
          `latest(bookmarks() | remote_bookmarks(), ${mostStartPlaces * 2})`,
          '--sort',
          'committer-date-',
          '-T',
          jjBookmarkTemplate,
        ],
        { cwd, ignoreWorkingCopy: true },
      )
      .pipe(
        Effect.map(text =>
          rows(text).map(cells => {
            const name = cells[0] ?? ''
            const remote = cells[1] === undefined || cells[1] === '' ? null : cells[1]
            return { base: remote === null ? name : `${name}@${remote}`, name, remote, ...revisionAt(cells, 2) }
          }),
        ),
        Effect.orElseSucceed(() => []),
      )

  const gitRefs = (cwd: string, refs: `refs/heads${string}` | 'refs/remotes'): Effect.Effect<ReadonlyArray<StartBase>> =>
    git
      .text(['for-each-ref', '--sort=-committerdate', `--count=${mostStartPlaces}`, `--format=%(refname:lstrip=2)%09${gitRevisionFormat}`, refs], { cwd })
      .pipe(
        Effect.map(text =>
          rows(text).flatMap((cells): ReadonlyArray<StartBase> => {
            const ref = cells[0] ?? ''
            if (refs !== 'refs/remotes') return [{ base: ref, name: ref, remote: null, ...revisionAt(cells, 1) }]
            const slash = ref.indexOf('/')
            const name = ref.slice(slash + 1)
            // `origin/HEAD` points at another remote branch; `origin` alone is git's short form of the same.
            return slash <= 0 || name === 'HEAD' ? [] : [{ base: ref, name, remote: ref.slice(0, slash), ...revisionAt(cells, 1) }]
          }),
        ),
        Effect.orElseSucceed(() => []),
      )

  /** Every place read, a thread's own left out before the caller's `limit` cuts: they are often the newest. */
  const basesOf = (vcs: 'jj' | 'git', cwd: string): Effect.Effect<ReadonlyArray<StartBase>> =>
    Effect.map(
      vcs === 'jj' ? jjBases(cwd) : Effect.map(Effect.all([gitRefs(cwd, 'refs/heads'), gitRefs(cwd, 'refs/remotes')]), lists => lists.flat()),
      entries => {
        const kept = entries.filter(startable)
        return [...kept.filter(entry => entry.remote === null), ...kept.filter(entry => entry.remote !== null)]
      },
    )

  /** The base of a project nobody chose one for: the plugin's when the project has it, else the newest. */
  const defaultBase = (vcs: 'jj' | 'git', cwd: string): Effect.Effect<string> =>
    Effect.gen(function* () {
      // Git answers for the one branch most projects have, without reading the others.
      if (vcs === 'git' && (yield* gitRefs(cwd, `refs/heads/${base}`)).some(entry => entry.base === base)) return base
      const names = (yield* basesOf(vcs, cwd)).map(entry => entry.base)

      return names.includes(base) ? base : (names[0] ?? base)
    })

  /** A checkout's real path, so the project's own checkout is recognised however the caller spelled it. */
  const real = (folder: string) => fs.realPath(folder).pipe(Effect.orElseSucceed(() => folder))

  const jjWorkspaces = (cwd: string): Effect.Effect<ReadonlyArray<Checkout>> =>
    jj.text(['workspace', 'list', '-T', jjWorkspaceTemplate], { cwd, ignoreWorkingCopy: true }).pipe(
      Effect.flatMap(text =>
        Effect.forEach(rows(text), cells => Effect.map(real(cells[1] ?? ''), path => ({ name: cells[0] ?? '', path, ...revisionAt(cells, 2) }))),
      ),
      Effect.orElseSucceed(() => []),
    )

  /** `git worktree list --porcelain`: blocks of `worktree <path>`, `HEAD <sha>`, `branch refs/heads/<name>` or `detached`. */
  const gitWorktrees = (cwd: string): Effect.Effect<ReadonlyArray<Checkout>> =>
    Effect.gen(function* () {
      const listed = yield* git.text(['worktree', 'list', '--porcelain'], { cwd })
      const trees = listed
        .split('\n\n')
        // Git calls a worktree prunable when its folder, or the link back in it, is gone: no git command works there.
        .filter(block => !block.split('\n').some(line => line.startsWith('prunable')))
        .map(block => {
          const field = (key: string) =>
            block
              .split('\n')
              .find(line => line.startsWith(`${key} `))
              ?.slice(key.length + 1)
          return { path: field('worktree') ?? '', head: field('HEAD') ?? '', branch: field('branch')?.replace(/^refs\/heads\//, '') }
        })
        .filter(tree => tree.path !== '' && tree.head !== '')
      if (trees.length === 0) return []
      const revisions = yield* git.text(['log', '--no-walk=unsorted', '--format=%H%x09%ct%x09%an%x09%s', ...new Set(trees.map(tree => tree.head))], { cwd })
      const byHead = new Map(rows(revisions).map(cells => [cells[0] ?? '', revisionAt(cells, 1)]))
      return yield* Effect.forEach(trees, tree =>
        Effect.map(real(tree.path), path => ({
          name: tree.branch ?? path.split('/').at(-1) ?? path,
          path,
          ...(byHead.get(tree.head) ?? { date: null, author: '', description: '' }),
        })),
      )
    }).pipe(Effect.orElseSucceed(() => []))

  /** Every open thread the caller reads, last used first: one page alone would show a checkout as free when others are busier. */
  const openThreads: Effect.Effect<ReadonlyArray<Thread>, never, Kernel> = Effect.gen(function* () {
    const kernel = yield* Kernel
    const threads: Array<Thread> = []
    let cursor: string | null | undefined
    while (cursor !== null) {
      const page = yield* kernel.invoke(threadsList, { localOnly: true, limit: threadsPage, ...(cursor === undefined ? {} : { cursor }) })
      threads.push(...page.threads)
      cursor = page.next
    }

    return threads
  }).pipe(Effect.orElseSucceed(() => []))

  /**
   * The open threads that work in each `offered` checkout: the ones started in it or in a folder below it, and the one it
   * was made for. All are asked as the caller, so a thread it does not read is not named. `checkouts` are all of the
   * project's, so what works in one that lies inside another counts for the inner one only.
   */
  const threadsIn = (offered: ReadonlySet<string>, checkouts: ReadonlySet<string>) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const [open, made] = yield* Effect.all([openThreads, kernel.invoke(workspacesList, {}).pipe(Effect.orElseSucceed(() => []))], { concurrency: 2 })
      // Both keep a folder as it was spelled, a link included, while a checkout is listed by its real path.
      const spelled = new Set([...open.flatMap(thread => thread.project ?? []), ...made.map(workspace => workspace.path)])
      const folders = new Map(yield* Effect.forEach(spelled, folder => Effect.map(real(folder), found => [folder, found] as const), { concurrency: 16 }))
      /** The innermost checkout that holds the folder: a worktree may lie inside another. */
      const checkoutOf = (folder: string) => {
        let at = folders.get(folder) ?? folder
        while (!checkouts.has(at)) {
          const parent = path.dirname(at)
          if (parent === at) return undefined
          at = parent
        }
        return at
      }

      const used = new Map<string, Map<string, { readonly id: string; readonly title: string }>>()
      const add = (checkout: string, thread: { readonly id: string; readonly title: string }) => {
        const known = used.get(checkout) ?? new Map()
        used.set(checkout, known.set(thread.id, { id: thread.id, title: thread.title }))
      }
      for (const thread of open) {
        const checkout = thread.project === null ? undefined : checkoutOf(thread.project)
        if (checkout !== undefined && offered.has(checkout)) add(checkout, thread)
      }
      // A thread's own checkout is offered only once its branch was renamed: a few at most, read one by one.
      for (const workspace of made) {
        const checkout = checkoutOf(workspace.path)
        if (checkout === undefined || !offered.has(checkout)) continue
        const thread = Option.getOrUndefined(yield* Effect.option(kernel.invoke(threadsGet, { thread: workspace.thread })))
        if (thread !== undefined && thread.archivedAt === null) add(checkout, thread)
      }

      return used
    })

  /** The project's other checkouts but other threads' own, newest first; its own is "In the folder". */
  const workspacesOf = (vcs: 'jj' | 'git', cwd: string, limit: number): Effect.Effect<ReadonlyArray<StartWorkspace>, never, Kernel> =>
    Effect.gen(function* () {
      const own = yield* real(cwd)
      const known = yield* vcs === 'jj' ? jjWorkspaces(cwd) : gitWorktrees(cwd)
      // One whose folder is gone stays known until it is forgotten or pruned: nothing can start there.
      const listed = yield* Effect.filter(known, entry => fs.exists(entry.path).pipe(Effect.orElseSucceed(() => false)), { concurrency: 16 })

      const others = newestFirst(listed.filter(entry => entry.path !== own && !threadOwned(entry.name))).slice(0, limit)
      if (others.length === 0) return []
      const used = yield* threadsIn(new Set(others.map(entry => entry.path)), new Set([own, ...listed.map(entry => entry.path)]))

      return others.map(entry => ({ ...entry, threads: [...(used.get(entry.path)?.values() ?? [])] }))
    })

  const optionsOf = (requested: string | undefined, limit: number): Effect.Effect<StartOptions, WorkspaceStorageFailure, Kernel> =>
    Effect.gen(function* () {
      const project = requested === undefined ? yield* installationRoot : path.resolve(requested)
      const none: StartOptions = { project, vcs: null, bases: [], workspaces: [], base: '', mode: 'folder' }
      if (project === '') return none
      const resolved = yield* Effect.option(resolveProject({ fs, path }, project))
      if (Option.isNone(resolved)) return none
      const first = resolved.value.repos[0]
      if (first === undefined) return none
      const vcs = resolved.value.kind === 'multi' ? 'multi' : first.vcs
      const remembered = yield* defaults.find(project)
      const mode = Option.match(remembered, { onNone: () => 'folder' as const, onSome: entry => entry.mode })
      const rememberedBase = Option.flatMapNullishOr(remembered, entry => entry.base)
      const fallback = yield* Option.match(rememberedBase, { onNone: () => defaultBase(first.vcs, first.project), onSome: Effect.succeed })
      if (limit === 0) return { project, vcs, bases: [], workspaces: [], base: fallback, mode }
      const [read, workspaces] = yield* Effect.all([basesOf(first.vcs, first.project), workspacesOf(first.vcs, first.project, limit)], { concurrency: 2 })

      const listed = [...read.filter(entry => entry.remote === null).slice(0, limit), ...read.filter(entry => entry.remote !== null).slice(0, limit)]
      const lead = read.find(entry => entry.base === fallback) ?? { base: fallback, name: fallback, remote: null, date: null, author: '', description: '' }
      return {
        project,
        vcs,
        bases: [lead, ...listed.filter(entry => entry.base !== fallback)],
        workspaces,
        base: fallback,
        mode,
      }
    })

  return [
    contribute(workspacesStartOptions).impl({
      name: 'start-options',
      strength: 'default',
      run: input => optionsOf(input.project, input.limit ?? usualPlaces),
    }),
    contribute(workspacesStartDefault).impl({
      name: 'start-default',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const project = path.resolve(input.project)
          const chosen = input.base ?? null
          yield* defaults.save({ project, mode: input.mode, base: chosen, at: yield* Clock.currentTimeMillis })

          return { project, mode: input.mode, base: chosen }
        }),
    }),
    contribute(workspacesStartThread).impl({
      name: 'start-thread',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const create: Types.Mutable<typeof threadsCreate.input.Type> = { title: input.title }
          if (input.project !== undefined) create.project = input.project
          if (input.parent !== undefined) create.parent = input.parent
          const thread = yield* kernel.invoke(threadsCreate, create)
          const request: Types.Mutable<typeof workspacesCreate.input.Type> = { thread: thread.id }
          if (input.project !== undefined) request.project = input.project
          if (input.base !== undefined) request.base = input.base
          // An installation that gives every thread its own workspace already made one in `threads.create`.
          const workspace: Workspace = yield* kernel
            .invoke(workspacesCreate, request)
            .pipe(
              Effect.catchTag('WorkspaceExists', () =>
                kernel
                  .invoke(workspacesGet, { thread: thread.id })
                  .pipe(
                    Effect.catchTag('WorkspaceNotFound', error =>
                      Effect.fail(new WorkspaceStorageFailure({ message: `the thread's workspace could not be read back: ${error._tag}`, hint: error.hint })),
                    ),
                  ),
              ),
            )

          return { thread, workspace }
        }).pipe(Effect.withSpan('workspace start-thread')),
    }),
  ]
}
