import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { withInvocation } from '@notrecode/kernel/invocation'
import { ModelsConfig } from '@notrecode/models'
import { messagesSend, threadsArchive, threadsCreate, threadsList, threadsTree } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Layer } from 'effect'
import { workspacesCreate, workspacesGet, workspacesStartDefault, workspacesStartOptions, workspacesStartThread } from '../src/contracts.ts'
import { agentWorkspaceKernel, autoWorkspaceKernel, conflictMain, initGitRepo, initRepo, publishOrigin, services } from './harness.ts'

describe.concurrent('new-thread start options', () => {
  it.live(
    'a jj project offers its bookmarks, defaults to the folder and remembers a new workspace',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        yield* jj.text(['bookmark', 'create', 'feature', '-r', '@-'], { cwd: root })
        const kernel = yield* autoWorkspaceKernel()
        const first = yield* kernel.invoke(workspacesStartOptions, { project: root })
        assert.strictEqual(first.vcs, 'jj')
        assert.strictEqual(first.mode, 'folder')
        assert.strictEqual(first.base, 'main')
        assert.deepStrictEqual(first.bases.map(entry => entry.base).sort(), ['feature', 'main'])
        assert.strictEqual(first.bases[0]?.base, 'main', 'the default base leads the list')
        yield* kernel.invoke(workspacesStartDefault, { project: root, mode: 'workspace', base: 'feature' })
        const remembered = yield* kernel.invoke(workspacesStartOptions, { project: root })
        assert.strictEqual(remembered.mode, 'workspace')
        assert.strictEqual(remembered.base, 'feature')
        assert.strictEqual(remembered.bases[0]?.base, 'feature')
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'a git project lists its branches; a plain folder can only run in place',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const gitRoot = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-start-git-' })
        yield* initGitRepo(gitRoot)
        const plain = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-start-plain-' })
        const kernel = yield* autoWorkspaceKernel()
        const git = yield* kernel.invoke(workspacesStartOptions, { project: gitRoot })
        assert.strictEqual(git.vcs, 'git')
        assert.deepStrictEqual(
          git.bases.map(entry => entry.base),
          ['main'],
        )
        const folder = yield* kernel.invoke(workspacesStartOptions, { project: plain })
        assert.deepStrictEqual(
          { vcs: folder.vcs, bases: folder.bases, workspaces: folder.workspaces, mode: folder.mode },
          { vcs: null, bases: [], workspaces: [], mode: 'folder' },
        )
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    "a jj project names each bookmark's last revision, its remote bookmarks and its other workspaces",
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const fs = yield* FileSystem.FileSystem
        const remote = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-start-remote-' })
        const { git } = yield* initGitRepo(`${remote}/seed`)
        yield* git.text(['init', '--bare', `${remote}/origin.git`], { cwd: remote })
        yield* jj.text(['git', 'remote', 'add', 'origin', `${remote}/origin.git`], { cwd: root })
        yield* jj.text(['git', 'push', '--bookmark', 'main'], { cwd: root })
        const other = `${root}-threads/other`
        yield* fs.makeDirectory(`${root}-threads`, { recursive: true })
        yield* jj.text(['workspace', 'add', other, '--name', 'other', '-r', 'main'], { cwd: root })
        yield* jj.text(['workspace', 'add', `${root}-threads/thread-t1`, '--name', 'thread-t1', '-r', 'main'], { cwd: root })
        const kernel = yield* autoWorkspaceKernel()
        const options = yield* kernel.invoke(workspacesStartOptions, { project: root })
        const main = options.bases.find(entry => entry.base === 'main')
        assert.deepStrictEqual(
          { name: main?.name, remote: main?.remote, description: main?.description, dated: typeof main?.date },
          { name: 'main', remote: null, description: 'base', dated: 'number' },
        )
        assert.isAbove(main?.author.length ?? 0, 0, 'a bookmark names who wrote its revision')
        const remotes = options.bases.filter(entry => entry.remote !== null)
        assert.deepStrictEqual(
          remotes.map(entry => ({ base: entry.base, name: entry.name, remote: entry.remote })),
          [{ base: 'main@origin', name: 'main', remote: 'origin' }],
          'a remote bookmark is offered as its revset; the colocated git remote is not',
        )
        assert.deepStrictEqual(
          options.workspaces.map(entry => ({ name: entry.name, path: entry.path, description: entry.description })),
          [{ name: 'other', path: yield* fs.realPath(other), description: '' }],
          'the project checkout itself is "In the folder", not one of its workspaces; another thread\'s own workspace is no place to start',
        )
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'a git project names its remote branches and its other worktrees',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const gitRoot = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-start-git-' })
        const { git } = yield* initGitRepo(gitRoot)
        yield* git.text(['update-ref', 'refs/remotes/origin/main', 'HEAD'], { cwd: gitRoot })
        const tree = `${gitRoot}-trees/fix`
        yield* Effect.addFinalizer(() => fs.remove(`${gitRoot}-trees`, { recursive: true, force: true }).pipe(Effect.ignore))
        yield* git.text(['worktree', 'add', '-b', 'fix', tree], { cwd: gitRoot })
        yield* git.text(['worktree', 'add', '-b', 'thread-t1', `${gitRoot}-trees/thread-t1`], { cwd: gitRoot })
        const kernel = yield* autoWorkspaceKernel()
        const options = yield* kernel.invoke(workspacesStartOptions, { project: gitRoot })
        assert.deepStrictEqual(
          options.bases.map(entry => ({ base: entry.base, name: entry.name, remote: entry.remote, description: entry.description })),
          [
            { base: 'main', name: 'main', remote: null, description: 'base' },
            { base: 'fix', name: 'fix', remote: null, description: 'base' },
            { base: 'origin/main', name: 'main', remote: 'origin', description: 'base' },
          ],
        )
        assert.deepStrictEqual(
          options.workspaces.map(entry => ({ name: entry.name, path: entry.path, description: entry.description })),
          [{ name: 'fix', path: yield* fs.realPath(tree), description: 'base' }],
        )
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'names the open threads that work in an existing worktree, lists as many places as asked, and none for limit 0',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const gitRoot = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-start-git-' }))
        const { git } = yield* initGitRepo(gitRoot)
        const trees = `${gitRoot}-trees`
        for (const made of [trees, `${gitRoot}-threads`])
          yield* Effect.addFinalizer(() => fs.remove(made, { recursive: true, force: true }).pipe(Effect.ignore))
        for (const name of ['used', 'free', 'gone']) yield* git.text(['worktree', 'add', '-b', name, `${trees}/${name}`], { cwd: gitRoot })
        yield* fs.remove(`${trees}/gone`, { recursive: true })
        // One fetch from the repository itself makes two hundred branches in one process.
        yield* git.text(['fetch', '-q', '.', ...Array.from({ length: 200 }, (_, at) => `main:topic-${at}`)], { cwd: gitRoot })
        const kernel = yield* agentWorkspaceKernel(gitRoot)
        const thread = yield* kernel.invoke(threadsCreate, { title: 'Finish the fix', project: `${trees}/used` })
        const archived = yield* kernel.invoke(threadsCreate, { title: 'Old work', project: `${trees}/free` })
        yield* kernel.invoke(threadsArchive, { thread: archived.id })
        // A thread's own worktree is left out by its branch name; renamed, it is listed, and still says whose it is.
        const owner = yield* kernel.invoke(threadsCreate, { title: 'Owner', project: gitRoot })
        const own = yield* kernel.invoke(workspacesCreate, { thread: owner.id, project: gitRoot })
        yield* git.text(['branch', '-m', 'renamed'], { cwd: own.path })

        const all = yield* kernel.invoke(workspacesStartOptions, { project: gitRoot, limit: 500 })
        assert.deepStrictEqual(
          all.workspaces.map(entry => ({ name: entry.name, threads: entry.threads })).toSorted((left, right) => left.name.localeCompare(right.name)),
          [
            { name: 'free', threads: [] },
            { name: 'renamed', threads: [{ id: owner.id, title: 'Owner' }] },
            { name: 'used', threads: [{ id: thread.id, title: 'Finish the fix' }] },
          ],
          'an archived thread uses nothing, and a worktree whose folder is gone is no place to start',
        )
        assert.strictEqual(all.bases.length, 205, 'every branch is there to search')
        assert.isAtMost((yield* kernel.invoke(workspacesStartOptions, { project: gitRoot })).bases.length, 51)
        const none = yield* kernel.invoke(workspacesStartOptions, { project: gitRoot, limit: 0 })
        assert.deepStrictEqual(none, { project: gitRoot, vcs: 'git', bases: [], workspaces: [], base: 'main', mode: 'folder' })
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'an existing worktree is in use however its threads spelled the folder, below it included, and past the first page of threads',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const top = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-start-spelled-' }))
        const root = `${top}/repo`
        const { git } = yield* initGitRepo(root)
        for (const name of ['quiet', 'linked', 'outer', 'sub', 'sub-free', 'busy'])
          yield* git.text(['worktree', 'add', '-b', name, `${top}/trees/${name}`], { cwd: root })
        // One worktree inside another: what works in the inner one does not use the outer one, whoever's it is.
        yield* git.text(['worktree', 'add', '-b', 'inner', `${top}/trees/outer/inner`], { cwd: root })
        yield* git.text(['worktree', 'add', '-b', 'thread-t1', `${top}/trees/outer/own`], { cwd: root })
        yield* fs.symlink(top, `${top}/alias`)
        yield* fs.makeDirectory(`${top}/trees/sub/pkg`)
        const kernel = yield* agentWorkspaceKernel(root)
        for (const [title, project] of [
          ['Quiet', `${top}/trees/quiet`],
          ['Linked', `${top}/alias/trees/linked`],
          ['Package', `${top}/trees/sub/pkg`],
          ['Inner', `${top}/trees/outer/inner`],
          ['Own', `${top}/trees/outer/own`],
          ['Main', root],
        ] as const)
          yield* kernel.invoke(threadsCreate, { title, project })
        // A thread's own worktree, made through another spelling of the repository and renamed, so it is listed.
        const owner = yield* kernel.invoke(threadsCreate, { title: 'Owner', project: `${top}/alias/repo` })
        const own = yield* kernel.invoke(workspacesCreate, { thread: owner.id, project: `${top}/alias/repo` })
        yield* git.text(['branch', '-m', 'renamed'], { cwd: own.path })
        yield* Effect.forEach(Array.from({ length: 201 }), (_, at) => kernel.invoke(threadsCreate, { title: `Busy ${at}`, project: `${top}/trees/busy` }))

        const { workspaces } = yield* kernel.invoke(workspacesStartOptions, { project: root })
        const used = workspaces.map(({ name, threads }) => [name, name === 'busy' ? threads.length : threads.map(thread => thread.title)] as const)
        assert.deepStrictEqual(Object.fromEntries(used), {
          quiet: ['Quiet'],
          linked: ['Linked'],
          outer: [],
          inner: ['Inner'],
          sub: ['Package'],
          'sub-free': [],
          busy: 201,
          renamed: ['Owner'],
        })
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'a locked git worktree or a jj workspace whose folder is gone is no place to start',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const top = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-start-gone-' })
        const { git } = yield* initGitRepo(`${top}/repo`)
        for (const name of ['kept', 'gone']) yield* git.text(['worktree', 'add', '--lock', '-b', name, `${top}/trees/${name}`], { cwd: `${top}/repo` })
        yield* fs.remove(`${top}/trees/gone`, { recursive: true })
        const { root, jj } = yield* initRepo
        yield* fs.makeDirectory(`${root}-threads`)
        for (const name of ['kept', 'gone']) yield* jj.text(['workspace', 'add', `${root}-threads/${name}`, '--name', name], { cwd: root })
        yield* fs.remove(`${root}-threads/gone`, { recursive: true })
        const kernel = yield* autoWorkspaceKernel()
        const listed = (project: string) =>
          Effect.map(kernel.invoke(workspacesStartOptions, { project }), options => options.workspaces.map(entry => entry.name))
        assert.deepStrictEqual({ git: yield* listed(`${top}/repo`), jj: yield* listed(root) }, { git: ['kept'], jj: ['kept'] })
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'starts a thread in a fresh workspace of the project, from the picked base',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        yield* jj.text(['bookmark', 'create', 'feature', '-r', '@-'], { cwd: root })
        const fs = yield* FileSystem.FileSystem
        const kernel = yield* autoWorkspaceKernel()
        const started = yield* kernel.invoke(workspacesStartThread, { title: 'Fix the login', project: root, base: 'feature' })
        assert.strictEqual(started.thread.project, root)
        assert.strictEqual(started.workspace.thread, started.thread.id)
        assert.strictEqual(started.workspace.base, 'feature')
        assert.notStrictEqual(started.workspace.path, root)
        assert.isTrue(yield* fs.exists(`${started.workspace.path}/README.md`), 'the workspace is a checkout of the project')
        // A git thread branch is the thread's own, never a base the next thread is offered.
        const gitRoot = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-start-git-' })
        yield* initGitRepo(gitRoot)
        yield* Effect.addFinalizer(() => fs.remove(`${gitRoot}-threads`, { recursive: true, force: true }).pipe(Effect.ignore))
        yield* kernel.invoke(workspacesStartThread, { title: 'In git', project: gitRoot })
        assert.deepStrictEqual(
          (yield* kernel.invoke(workspacesStartOptions, { project: gitRoot })).bases.map(entry => entry.base),
          ['main'],
        )
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'a named parent nests the started thread under it; a missing parent starts nothing',
    () =>
      Effect.gen(function* () {
        const { root } = yield* initRepo
        const kernel = yield* autoWorkspaceKernel()
        const lead = yield* kernel.invoke(threadsCreate, { title: 'Lead' })
        const started = yield* kernel.invoke(workspacesStartThread, { title: 'Fix (r3)', project: root, parent: lead.id })
        const tree = yield* kernel.invoke(threadsTree, { threadId: started.thread.id })
        assert.strictEqual(tree.nodes.find(node => node.thread.id === started.thread.id)?.parent?.threadId, lead.id)
        const refused = yield* Effect.flip(kernel.invoke(workspacesStartThread, { title: 'Orphan', project: root, parent: 'f'.repeat(36) }))
        assert.strictEqual(refused._tag, 'ThreadNotFound')
        const all = yield* kernel.invoke(threadsList, { project: root, includeArchived: true })
        assert.deepStrictEqual(
          all.threads.map(thread => thread.id),
          [started.thread.id],
          'a refused parent creates no thread, archived or not',
        )
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'starts a thread in the requested project when the caller runs in another repository',
    () =>
      Effect.gen(function* () {
        const caller = yield* initRepo
        const requested = yield* initRepo
        const fs = yield* FileSystem.FileSystem
        // autoWorkspace names the caller's repository: the server's own project is another repo's workspace.
        const kernel = yield* autoWorkspaceKernel(caller.root)
        const started = yield* kernel.invoke(workspacesStartThread, { title: 'In another repo', project: requested.root, base: 'main' })
        assert.strictEqual(started.thread.project, requested.root)
        assert.strictEqual(started.workspace.project, requested.root, 'the workspace belongs to the requested project')
        assert.strictEqual(started.workspace.path, `${requested.root}-threads/thread-${started.thread.id}`)
        assert.isTrue(yield* fs.exists(`${started.workspace.path}/README.md`), 'the workspace is a checkout of the requested repo')
        const names = yield* caller.jj.text(['workspace', 'list', '-T', 'name ++ "\\n"'], { cwd: caller.root })
        assert.notInclude(names, started.workspace.name, 'the caller repository holds no workspace for this thread')
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    "a subagent sub-thread gets its workspace in its parent thread's project, not the caller's repository",
    () =>
      Effect.gen(function* () {
        const caller = yield* initRepo
        const parentProject = yield* initRepo
        const fs = yield* FileSystem.FileSystem
        const kernel = yield* agentWorkspaceKernel(caller.root)
        const parent = yield* kernel.invoke(threadsCreate, { title: 'Parent', project: parentProject.root })
        // What agent-runtimes does for a CLI subagent: a thread created from the parent's scope, in the parent's project.
        const child = yield* kernel.invoke(threadsCreate, { title: 'Subagent', project: parentProject.root }).pipe(
          withInvocation({
            participant: { id: 'agent:claude-code', kind: 'agent' },
            scope: { thread: parent.id },
            correlationId: 'subagent',
          }),
        )
        // The workspace is made before the sub-thread's first turn runs, in the project the thread records.
        yield* kernel.invoke(messagesSend, { thread: child.id, parts: [{ _tag: 'Text', text: 'Report back.' }] })
        const run = yield* kernel.invoke(agentRun, { threadId: child.id, wait: true })
        assert.strictEqual(run.state, 'completed')
        const workspace = yield* kernel.invoke(workspacesGet, { thread: child.id })
        assert.strictEqual(workspace.project, parentProject.root, "the workspace belongs to the parent thread's project")
        assert.strictEqual(workspace.path, `${parentProject.root}-threads/thread-${child.id}`)
        assert.isTrue(yield* fs.exists(`${workspace.path}/README.md`), 'the workspace is a checkout of the parent project repo')
        const names = yield* caller.jj.text(['workspace', 'list', '-T', 'name ++ "\\n"'], { cwd: caller.root })
        assert.notInclude(names, workspace.name, "the caller's repository holds no workspace for the sub-thread")
      }).pipe(Effect.provide(Layer.mergeAll(services, Layer.succeed(ModelsConfig, {})))),
    30_000,
  )

  it.live(
    'a new thread first send runs when local main is conflicted across lines, starting from main@origin',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const originCommit = yield* publishOrigin({ root, jj })
        yield* conflictMain(root, jj, true)
        const kernel = yield* agentWorkspaceKernel(root)
        const thread = yield* kernel.invoke(threadsCreate, { title: 'First send', project: root })
        yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Go.' }] })
        const run = yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })
        assert.strictEqual(run.state, 'completed')
        const workspace = yield* kernel.invoke(workspacesGet, { thread: thread.id })
        assert.strictEqual(workspace.base, 'main@origin')
        assert.strictEqual(yield* jj.text(['log', '--no-graph', '-r', '@-', '-T', 'commit_id'], { cwd: workspace.path }), originCommit)
      }).pipe(Effect.provide(Layer.mergeAll(services, Layer.succeed(ModelsConfig, {})))),
    30_000,
  )

  it.live(
    'a failed workspace start returns the repository problem and keeps the new thread visible',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const plain = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-start-plain-' })
        const kernel = yield* autoWorkspaceKernel()
        const error = yield* Effect.flip(kernel.invoke(workspacesStartThread, { title: 'Nowhere', project: plain }))
        assert.strictEqual(error._tag, 'WorkspaceProjectNotFound')
        const open = yield* kernel.invoke(threadsList, { project: plain })
        assert.deepStrictEqual(
          open.threads.map(thread => thread.title),
          ['Nowhere'],
        )
      }).pipe(Effect.provide(services)),
    30_000,
  )
})
