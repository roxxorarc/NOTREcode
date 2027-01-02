import { Kernel } from '@notrecode/kernel/kernel-service'
import { shellWord } from '@notrecode/runtime-contracts/notre-command'
import { Effect, type FileSystem, Option, type Path } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import { workspacesList } from './contracts.ts'
import { FolderProcesses } from './folder-processes.ts'
import type { Git } from './git.ts'
import type { Jj } from './jj.ts'

type Deps = {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  readonly git: Git
  readonly jj: Jj
}

/** The folder a creation wants, and the repository whose git records it lands in. */
interface LeftRecordInput {
  readonly project: string
  readonly folder: string
  readonly vcs: 'git' | 'jj'
}

/**
 * One record git keeps of a worktree, as `git worktree list --porcelain` prints it: its folder, and its lock's reason,
 * which is `null` for a record git does not hold locked and empty for one it holds locked with no reason at all.
 */
interface WorktreeRecord {
  readonly path: string
  readonly lock: string | null
}

/** The reason git writes while it makes a worktree, and the only lock a creation may clear: a killed one leaves it. */
const initializing = 'initializing'

/**
 * What a creation learns from the record its folder already has. `none` is any other failure: no locked record names
 * that folder. `cleared` means the folder is free again. `kept` names who keeps it, and the one next step.
 */
type LeftRecordVerdict = { readonly tag: 'none' } | { readonly tag: 'cleared' } | { readonly tag: 'kept'; readonly holder: string; readonly hint: string }

/**
 * Every record of the repository, one per blank-line separated block. A locked worktree git cannot find prints `locked`
 * alone, and the same line carries the reason (`locked initializing`) of one a creation, or a person, is holding.
 */
const parse = (output: string): ReadonlyArray<WorktreeRecord> =>
  output
    .split('\n\n')
    .flatMap(block => {
      const lines = block.split('\n')
      const where = lines.find(line => line.startsWith('worktree '))
      if (where === undefined) return []
      const lock = lines.find(line => line === 'locked' || line.startsWith('locked '))

      return [{ path: where.slice('worktree '.length).trim(), lock: lock === undefined ? null : lock.slice('locked'.length).trim() }]
    })
    .filter(record => record.path.length > 0)

/**
 * The folder as the system names it: git records the real path, and a folder that is gone can only be named through the
 * folder that holds it. `/var` and `/private/var` are one folder on a Mac, and a plain comparison would miss the record.
 */
const systemNameOf = (deps: Pick<Deps, 'fs' | 'path'>, folder: string) =>
  deps.fs
    .realPath(deps.path.dirname(folder))
    .pipe(Effect.orElseSucceed(() => deps.path.dirname(folder)))
    .pipe(Effect.map(parent => deps.path.join(parent, deps.path.basename(folder))))

/**
 * What the folder holds. A creation makes it before it calls git, so an empty one stands for a missing one: nothing in it
 * is lost. A folder nobody can read may hold anything, which is not the same as holding nothing.
 */
const holdsOf = Effect.fn('workspace left worktree record folder')(function* (deps: Pick<Deps, 'fs'>, folder: string) {
  const files = yield* deps.fs.readDirectory(folder).pipe(Effect.option)
  if (Option.isSome(files)) return files.value.length > 0 ? ('files' as const) : ('empty' as const)

  return (yield* deps.fs.exists(folder).pipe(Effect.orElseSucceed(() => true))) ? ('unknown' as const) : ('missing' as const)
})

/** The words a person needs to look at one record, or to clear it themselves. */
const inWords = (project: string, folder: string) => {
  const worktree = `git -C ${shellWord(project)} worktree`

  return { worktree, clear: `\`${worktree} remove --force --force ${shellWord(folder)}\`` }
}

/**
 * The threads that still have one of these names as their workspace: what `workspaces.remove` counts as working in it.
 * `none` is a list nobody could read, which is not a list of nobody.
 */
const ownersOf = Effect.fn('workspace left worktree record owners')(function* (names: ReadonlyArray<string>) {
  const kernel = yield* Kernel
  const recorded = yield* kernel.invoke(workspacesList, {}).pipe(Effect.option)
  if (Option.isNone(recorded)) return Option.none<ReadonlyArray<string>>()
  const named = (path: string) => names.some(name => path === name || name.startsWith(`${path}/`))

  return Option.some(recorded.value.filter(workspace => named(workspace.path)).map(workspace => workspace.thread))
})

/** The two verdicts with nothing to say, typed so the generator's own union stays `LeftRecordVerdict`. */
const noRecord: LeftRecordVerdict = { tag: 'none' }
const clearedRecord: LeftRecordVerdict = { tag: 'cleared' }

const kept = (holder: string, hint: string): LeftRecordVerdict => ({ tag: 'kept', holder, hint })

/**
 * A `jj workspace add` or `git worktree add` killed while git registered its worktree leaves a locked record with no
 * folder, and the next creation of that name is refused. This clears that one record when nothing can still own it: the
 * folder is gone or empty, no process works in it or holds a file open there (`lsof`, the same reading a removal
 * trusts), and no thread has it as its workspace. Anything else is refused in words that name the holder and the one next
 * step, and a record whose folder holds files is never unlocked: only the person who sees those files decides what
 * happens to them.
 */
export const leftWorktreeRecord = Effect.fn('workspace left worktree record')(function* (deps: Deps, input: LeftRecordInput) {
  const words = inWords(input.project, input.folder)
  // A jj repository keeps its git directory of its own, beside the checkout rather than in it.
  const gitDir =
    input.vcs === 'jj' ? yield* deps.jj.text(['git', 'root'], { cwd: input.project, ignoreWorkingCopy: true }).pipe(Effect.option) : Option.none<string>()
  const prefix = Option.isSome(gitDir) && gitDir.value.trim().length > 0 ? [`--git-dir=${gitDir.value.trim()}`] : []
  const listed = yield* deps.git.text([...prefix, 'worktree', 'list', '--porcelain'], { cwd: input.project }).pipe(Effect.option)
  if (Option.isNone(listed))
    return kept(
      `Git keeps a locked record of ${input.folder}, and its records could not be read.`,
      `Look at them with \`${words.worktree} list --porcelain\` in ${input.project}: ${words.clear} clears that one record when nothing works there.`,
    )

  const folder = yield* systemNameOf(deps, input.folder)
  const record = parse(listed.value).find(each => each.path === folder || each.path === input.folder)
  if (record === undefined || record.lock === null) return noRecord
  // Only the reason git writes as it makes a worktree, which a killed creation leaves. A person's own reason keeps a
  // worktree whose folder is only away for a while — an unplugged disk — and clearing it would break that folder when it
  // comes back: git then says its gitfile does not point to a valid repository, and its index and HEAD are gone.
  if (record.lock !== initializing)
    return kept(
      `Git keeps a locked record of ${input.folder}, locked ${record.lock === '' ? 'with no reason' : `with the reason \`${record.lock}\``}, which no creation writes.`,
      `Clear it yourself with ${words.clear} once that folder is gone for good, then create the workspace again.`,
    )

  const holds = yield* holdsOf(deps, input.folder)
  if (holds === 'files' || holds === 'unknown')
    return kept(
      holds === 'files'
        ? `Git keeps a locked record of ${input.folder}, and that folder holds files.`
        : `Git keeps a locked record of ${input.folder}, and what that folder holds could not be read.`,
      `Look at what is there before anything is cleared: ${words.clear} clears that one record once nothing works in that folder.`,
    )
  // The real name, not the caller's: `lsof` names a folder by the file system's own path.
  const processes = yield* FolderProcesses.workingIn(deps, folder)
  if (processes.length > 0)
    return kept(
      `Git keeps a locked record of ${folder}, and ${processes.join('; ')}.`,
      'End it, then create the workspace again: nothing is cleared while a process works there.',
    )
  const owners = yield* ownersOf([folder, input.folder])
  if (Option.isNone(owners))
    return kept(
      `Git keeps a locked record of ${input.folder}, and which thread has it as its workspace could not be read.`,
      'Run `notre workspaces list` in a moment, then create the workspace again: nothing is cleared while nobody can tell who owns that folder.',
    )
  const [first] = owners.value
  if (first !== undefined)
    return kept(
      `Git keeps a locked record of ${input.folder}, and thread ${owners.value.join(', ')} still has it as its workspace.`,
      `Remove that workspace first with \`notre workspaces remove --thread ${first} --force --confirm\`, then create this one again.`,
    )

  // The folder a creation just made is empty and goes first: `git worktree remove` wants the folder gone, and nothing in
  // an empty one is lost. Then that one record: `git worktree prune` also drops a worktree whose folder is only away for
  // a while — an external disk, a moved folder — and its index and HEAD with it.
  if (holds === 'empty') {
    const emptied = yield* Effect.result(deps.fs.remove(input.folder))
    if (emptied._tag === 'Failure')
      return kept(
        `Git keeps a locked record of ${input.folder}, and the empty folder could not be removed (${emptied.failure.message}).`,
        `${words.clear} clears it, then create the workspace again.`,
      )
  }
  const cleared = yield* Effect.result(deps.git.text([...prefix, 'worktree', 'remove', '--force', '--force', input.folder], { cwd: input.project }))
  if (cleared._tag === 'Failure')
    return kept(
      `Git keeps a locked record of ${input.folder}, and clearing it failed (${cleared.failure.stderr.trim()}).`,
      `${words.clear} clears it, then create the workspace again.`,
    )

  return clearedRecord
})
