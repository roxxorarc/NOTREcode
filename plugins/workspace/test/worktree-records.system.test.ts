import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, FileSystem, Option, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { WorkspaceStorageFailure, workspacesCreate, workspacesList } from '../src/contracts.ts'
import type { Git } from '../src/git.ts'
import { makeJj } from '../src/jj.ts'
import { leftWorktreeRecord } from '../src/worktree-records.ts'
import { executable, initGitRepo, jjEnvironment, services, testGit, workspaceKernel } from './harness.ts'

/** What `gitProject` answers: the project's files, its repository, and the thread folder a workspace of it gets. */
type Project = Effect.Success<ReturnType<typeof gitProject>>

/** A git project at a scratch folder of its own, and the thread folder a workspace of it gets. */
const gitProject = (subject: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: `notrecode-locked-${subject}-` })
    const repo = yield* initGitRepo(path.join(root, 'app'))
    const rootThreads = path.join(root, 'app-threads')

    return { fs, path, repo, rootThreads, folderOf: (thread: string) => path.join(rootThreads, `thread-${thread}`) }
  })

/**
 * The state a `git worktree add` killed halfway leaves: git locked the record of the folder it was making, on the branch
 * the thread's own name gives it, and the folder went with it. `work` adds a commit there first, as a turn in that
 * workspace would. Made for real, with git.
 */
const lockedRecordAt = (input: {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly repo: { readonly root: string }
  readonly folder: string
  readonly work?: boolean
}) =>
  Effect.gen(function* () {
    const git = yield* testGit
    yield* input.fs.makeDirectory(input.path.dirname(input.folder), { recursive: true })
    yield* git.text(['worktree', 'add', '-b', input.path.basename(input.folder), input.folder, 'main'], { cwd: input.repo.root })
    if (input.work === true) {
      yield* input.fs.writeFileString(input.path.join(input.folder, 'work.txt'), 'work\n')
      yield* git.text(['add', '-A'], { cwd: input.folder })
      yield* git.text(['-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', 'work'], { cwd: input.folder })
    }
    // The reason git writes while it makes a worktree: the one a killed creation leaves.
    yield* git.text(['worktree', 'lock', '--reason', 'initializing', input.folder], { cwd: input.repo.root })
  })

/**
 * A second thread folder whose worktree folder is moved aside for a while, as an external disk or a moved folder does. Its
 * record stays prunable the whole time, and the index and HEAD git knows for it live in that record.
 */
const movedAside = (project: Project, thread: string) =>
  Effect.gen(function* () {
    const folder = project.folderOf(thread)
    yield* project.repo.git.text(['worktree', 'add', '-b', `thread-${thread}`, folder, 'main'], { cwd: project.repo.root })
    const aside = `${folder}-aside`
    yield* project.fs.rename(folder, aside)

    return { folder, aside }
  })

/**
 * The records git still holds locked, as `git worktree list --porcelain` prints them: a line of its own, since a folder's
 * name can hold the word.
 */
const lockedRecords = (repo: { readonly git: Git }, root: string) =>
  Effect.map(repo.git.text(['worktree', 'list', '--porcelain'], { cwd: root }), output =>
    output.split('\n').filter(line => line === 'locked' || line.startsWith('locked ')),
  )

/**
 * A process that holds `file` open, and says so: the shell opens fd 3 before it prints the marker, and fd 3 survives every
 * exec, so the line is a signal that the file is held. It then blocks on stdin until the scope ends.
 */
const holding = (file: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const holder = yield* spawner.spawn(
      ChildProcess.make('/bin/sh', ['-c', 'exec 3<"$0"; printf "held\\n"; read x', file], { stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' }),
    )
    const line = yield* holder.stdout.pipe(Stream.decodeText, Stream.splitLines, Stream.runHead)
    assert.strictEqual(Option.getOrNull(line), 'held', 'the holder opened the file')

    return holder
  })

/** Everything `leftWorktreeRecord` reads: real git behind the records, a real kernel behind the thread records. */
const recordsDeps = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const git = yield* testGit
  const jj = yield* makeJj({ command: yield* executable('jj'), environment: jjEnvironment })

  return { fs, path, spawner, git, jj }
})

/** A kernel whose `workspaces.list` cannot answer: which thread owns a folder is then unknown, not nobody. */
const unreadableList = definePlugin({
  id: 'test-unreadable-list',
  version: '1',
  setup: Effect.succeed([
    contribute(workspacesList).impl({
      name: 'unreadable',
      overrides: ['workspace/sqlite'],
      run: () => Effect.fail(new WorkspaceStorageFailure({ message: 'the list could not be read', hint: 'Try again in a moment.' })),
    }),
  ]),
})

describe('the git worktree record a killed creation leaves', () => {
  it.live('a creation of that folder is made once nothing holds it, and the record is gone', () =>
    Effect.gen(function* () {
      const project = yield* gitProject('cleared')
      const folder = project.folderOf('cleared')
      yield* lockedRecordAt({ ...project, folder })
      yield* project.fs.remove(folder, { recursive: true })

      const created = yield* (yield* workspaceKernel()).invoke(workspacesCreate, { thread: 'cleared', project: project.repo.root })
      assert.strictEqual(created.path, folder)
      assert.strictEqual(yield* project.fs.readFileString(project.path.join(created.path, 'README.md')), 'app base\n')
      assert.deepStrictEqual(yield* lockedRecords(project.repo, project.repo.root), [])
    }).pipe(Effect.provide(services)),
  )

  it.live('a creation names the thread that still has that folder as its workspace, and clears nothing', () =>
    Effect.gen(function* () {
      const project = yield* gitProject('named')
      const kernel = yield* workspaceKernel()
      const held = yield* kernel.invoke(workspacesCreate, { thread: 'held', project: project.repo.root })
      yield* project.fs.remove(held.path, { recursive: true })
      yield* project.repo.git.text(['worktree', 'lock', '--reason', 'initializing', held.path], { cwd: project.repo.root })

      const refused = yield* Effect.flip(kernel.invoke(workspacesCreate, { thread: 'named', project: project.repo.root, directory: held.path }))
      assert.strictEqual(refused._tag, 'GitCommandFailed')
      if (refused._tag !== 'GitCommandFailed') return
      assert.include(refused.hint, 'thread held still has it as its workspace')
      assert.include(refused.hint, 'notre workspaces remove --thread held')
      // Nothing was cleared: the record stays for the person who owns that folder.
      assert.isNotEmpty(yield* lockedRecords(project.repo, project.repo.root))
    }).pipe(Effect.provide(services)),
  )

  it.live('a process that still holds a file in the folder keeps the record, and the refusal names it', () =>
    Effect.gen(function* () {
      const project = yield* gitProject('held')
      const folder = project.folderOf('held')
      yield* lockedRecordAt({ ...project, folder })
      // The system names the folder by its real path, which is what `lsof` lists.
      const held = project.path.join(yield* project.fs.realPath(project.rootThreads), 'thread-held', 'README.md')
      const holder = yield* holding(held)
      yield* project.fs.remove(folder, { recursive: true })

      const refused = yield* Effect.flip((yield* workspaceKernel()).invoke(workspacesCreate, { thread: 'held', project: project.repo.root }))
      assert.strictEqual(refused._tag, 'GitCommandFailed')
      if (refused._tag !== 'GitCommandFailed') return
      // Linux appends ` (deleted)` to a path nobody can reach any more, macOS does not: the file it holds is what counts.
      assert.include(refused.hint, `sh (process ${String(holder.pid)}) has ${held}`)
      assert.include(refused.hint, 'End it, then create the workspace again')
      assert.isNotEmpty(yield* lockedRecords(project.repo, project.repo.root))
    }).pipe(Effect.scoped, Effect.provide(services)),
  )

  it.live('a record whose folder holds files is never unlocked', () =>
    Effect.gen(function* () {
      const project = yield* gitProject('files')
      const folder = project.folderOf('files')
      yield* lockedRecordAt({ ...project, folder })

      const verdict = yield* leftWorktreeRecord(yield* recordsDeps, { project: project.repo.root, folder, vcs: 'git' }).pipe(
        Effect.provideService(Kernel, yield* workspaceKernel()),
      )
      assert.strictEqual(verdict.tag, 'kept')
      if (verdict.tag !== 'kept') return
      assert.include(verdict.holder, `${folder}, and that folder holds files`)
      assert.strictEqual(yield* project.fs.readFileString(project.path.join(folder, 'README.md')), 'app base\n')
      assert.isNotEmpty(yield* lockedRecords(project.repo, project.repo.root))
    }).pipe(Effect.provide(services)),
  )

  it.live('clearing the record of a missing folder keeps the record of a worktree whose folder is only away', () =>
    Effect.gen(function* () {
      const project = yield* gitProject('away')
      const folder = project.folderOf('away')
      yield* lockedRecordAt({ ...project, folder })
      const apart = yield* movedAside(project, 'elsewhere')
      yield* project.fs.remove(folder, { recursive: true })

      const verdict = yield* leftWorktreeRecord(yield* recordsDeps, { project: project.repo.root, folder, vcs: 'git' }).pipe(
        Effect.provideService(Kernel, yield* workspaceKernel()),
      )
      assert.strictEqual(verdict.tag, 'cleared')

      // Back where it was: git still knows that folder, so its index and HEAD are there.
      yield* project.fs.rename(apart.aside, apart.folder)
      assert.strictEqual(yield* project.repo.git.text(['status', '--short', '--branch'], { cwd: apart.folder }), '## thread-elsewhere')
      assert.include(yield* project.repo.git.text(['worktree', 'list', '--porcelain'], { cwd: project.repo.root }), apart.folder)
      assert.deepStrictEqual(yield* lockedRecords(project.repo, project.repo.root), [])
      assert.isFalse(yield* project.fs.exists(folder))
    }).pipe(Effect.provide(services)),
  )

  it.live('clearing the record of a folder a creation just made, which is empty, keeps the same ones', () =>
    Effect.gen(function* () {
      const project = yield* gitProject('empty')
      const folder = project.folderOf('empty')
      yield* lockedRecordAt({ ...project, folder })
      const apart = yield* movedAside(project, 'elsewhere')
      yield* project.fs.remove(folder, { recursive: true })
      // What a creation does before git sees the folder: it makes it, and nothing is in it yet.
      yield* project.fs.makeDirectory(folder)

      const verdict = yield* leftWorktreeRecord(yield* recordsDeps, { project: project.repo.root, folder, vcs: 'git' }).pipe(
        Effect.provideService(Kernel, yield* workspaceKernel()),
      )
      assert.strictEqual(verdict.tag, 'cleared')
      assert.isFalse(yield* project.fs.exists(folder), 'an empty folder nothing else accounts for goes with the record')

      yield* project.fs.rename(apart.aside, apart.folder)
      assert.strictEqual(yield* project.repo.git.text(['status', '--short', '--branch'], { cwd: apart.folder }), '## thread-elsewhere')
      assert.include(yield* project.repo.git.text(['worktree', 'list', '--porcelain'], { cwd: project.repo.root }), apart.folder)
      assert.deepStrictEqual(yield* lockedRecords(project.repo, project.repo.root), [])
    }).pipe(Effect.provide(services)),
  )

  it.live('a branch an earlier attempt left is freed when it holds nothing, and named when it holds commits', () =>
    Effect.gen(function* () {
      const project = yield* gitProject('branch')
      const folder = project.folderOf('branch')
      // A turn ran in the killed workspace: its commit is on that branch and nowhere else.
      yield* lockedRecordAt({ ...project, folder, work: true })
      yield* project.fs.remove(folder, { recursive: true })

      const refused = yield* Effect.flip((yield* workspaceKernel()).invoke(workspacesCreate, { thread: 'branch', project: project.repo.root }))
      assert.strictEqual(refused._tag, 'GitCommandFailed')
      if (refused._tag !== 'GitCommandFailed') return
      assert.include(refused.hint, 'thread-branch')
      assert.include(refused.hint, 'holds 1 commit')
      // Kept: nothing deletes a commit a person made.
      assert.strictEqual(yield* project.repo.git.text(['rev-list', '--count', 'main..refs/heads/thread-branch'], { cwd: project.repo.root }), '1')
      assert.isFalse(yield* project.fs.exists(folder))
    }).pipe(Effect.provide(services)),
  )

  it.live('a list of workspaces that cannot be read keeps the record', () =>
    Effect.gen(function* () {
      const project = yield* gitProject('unread')
      const folder = project.folderOf('unread')
      yield* lockedRecordAt({ ...project, folder })
      yield* project.fs.remove(folder, { recursive: true })

      const verdict = yield* leftWorktreeRecord(yield* recordsDeps, { project: project.repo.root, folder, vcs: 'git' }).pipe(
        Effect.provideService(Kernel, yield* workspaceKernel({ plugins: [unreadableList] })),
      )
      assert.strictEqual(verdict.tag, 'kept')
      if (verdict.tag !== 'kept') return
      assert.include(verdict.holder, 'could not be read')
      assert.isNotEmpty(yield* lockedRecords(project.repo, project.repo.root))
    }).pipe(Effect.provide(services)),
  )

  it.live('a record a person locked with their own reason is kept, and its worktree works once the folder is back', () =>
    Effect.gen(function* () {
      const project = yield* gitProject('person')
      const folder = project.folderOf('person')
      yield* project.fs.makeDirectory(project.path.dirname(folder), { recursive: true })
      yield* project.repo.git.text(['worktree', 'add', '-b', 'thread-person', folder, 'main'], { cwd: project.repo.root })
      // Git's own way to keep a worktree whose disk is unplugged: a reason of the person's.
      yield* project.repo.git.text(['worktree', 'lock', '--reason', 'unplugged disk', folder], { cwd: project.repo.root })
      const aside = `${folder}-aside`
      yield* project.fs.rename(folder, aside)

      const verdict = yield* leftWorktreeRecord(yield* recordsDeps, { project: project.repo.root, folder, vcs: 'git' }).pipe(
        Effect.provideService(Kernel, yield* workspaceKernel()),
      )
      assert.strictEqual(verdict.tag, 'kept')
      if (verdict.tag !== 'kept') return
      assert.include(verdict.holder, 'unplugged disk')

      // Back where it was: git still knows that folder, so its index and HEAD are there.
      yield* project.fs.rename(aside, folder)
      assert.strictEqual(yield* project.repo.git.text(['status', '--short', '--branch'], { cwd: folder }), '## thread-person')
      assert.isNotEmpty(yield* lockedRecords(project.repo, project.repo.root))
    }).pipe(Effect.provide(services)),
  )
})
