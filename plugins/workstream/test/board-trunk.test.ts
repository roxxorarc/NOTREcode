import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { workstreamBoard } from '../src/contracts.ts'
import { workstreamPlugin } from '../src/plugin.ts'
import { makeScratchRepository } from './work-fixture.ts'

/**
 * A served checkout can be days behind main, so the board read the plan files of whichever copy it found: a plan main
 * deleted still showed its lines. The board reads them at `trunk()`, the newest landed main, as a link's lookup already
 * did, and this checkout only when the repository has no main to read.
 */

const plan = (id: string, title: string, line: string) => ['---', 'work: plan', `id: ${id}`, 'workstream: ws000001', '---', `# ${title}`, line, ''].join('\n')

/** Real jj in the scratch repository, under a config of its own: the fixture's file is its own. */
const jjRunner = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const config = path.join(yield* fs.makeTempDirectoryScoped(), 'jj.toml')
  yield* fs.writeFileString(config, 'user.name = "Test"\nuser.email = "test@example.invalid"\n')

  return (root: string, ...args: ReadonlyArray<string>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(ChildProcess.make('jj', args, { cwd: root, stdin: 'ignore', env: { JJ_CONFIG: config }, extendEnv: true }))
        const [printed, said] = yield* Effect.all(
          [Stream.decodeText(handle.stdout).pipe(Stream.mkString), Stream.decodeText(handle.stderr).pipe(Stream.mkString)],
          {
            concurrency: 2,
          },
        )
        assert.strictEqual(Number(yield* handle.exitCode), 0, `jj ${args.join(' ')}: ${said}`)

        return printed.trim()
      }),
    )
})

const readBoard = (root: string, database: string) =>
  Effect.gen(function* () {
    const kernel = yield* makeKernel([workstreamPlugin()])

    return yield* kernel.invoke(workstreamBoard, { roots: [root], changelog: false, waitMs: 30_000 })
  }).pipe(Effect.provide(SqlitePlatform.node({ filename: database })))

describe('the plan files a board reads', () => {
  it.effect('are the ones on main: a plan main deleted holds no row, though this checkout still holds it', () =>
    Effect.gen(function* () {
      const scratch = yield* makeScratchRepository()
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const jj = yield* jjRunner
      const terminal = path.join(scratch.root, 'plans', 'work', 'terminal.md')
      // main drops the terminal plan; this checkout still holds it, as a checkout behind main does.
      yield* jj(scratch.root, 'config', 'set', '--repo', 'revset-aliases."trunk()"', 'main')
      yield* jj(scratch.root, 'new', 'main')
      yield* fs.remove(terminal)
      yield* jj(scratch.root, 'commit', '-m', 'docs(work): the terminal plan moved')
      yield* jj(scratch.root, 'bookmark', 'set', 'main', '-r', '@-')
      yield* fs.writeFileString(terminal, plan('pn000002', 'Terminal', '- [ ] Paste ^bbbb0001'))

      const board = yield* readBoard(scratch.root, scratch.database)
      const ids = board.rows.map(row => row.id)
      assert.strictEqual(ids.includes('bbbb0001'), false, 'a plan main deleted holds no row')
      assert.strictEqual(ids.includes('aaaa0003'), true, 'the plan files main holds do hold their rows')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('are none when main holds no such folder: a plan folder this checkout only just wrote is no main', () =>
    Effect.gen(function* () {
      const scratch = yield* makeScratchRepository()
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const jj = yield* jjRunner
      yield* jj(scratch.root, 'config', 'set', '--repo', 'revset-aliases."trunk()"', 'main')
      yield* jj(scratch.root, 'new', 'main')
      yield* fs.remove(path.join(scratch.root, 'plans'), { recursive: true })
      yield* jj(scratch.root, 'commit', '-m', 'docs(work): the plans move to their own repository')
      yield* jj(scratch.root, 'bookmark', 'set', 'main', '-r', '@-')
      yield* fs.makeDirectory(path.join(scratch.root, 'plans', 'work'), { recursive: true })
      yield* fs.writeFileString(path.join(scratch.root, 'plans', 'work', 'fresh.md'), plan('pn000004', 'Fresh', '- [ ] New ^ffff0001'))

      const board = yield* readBoard(scratch.root, scratch.database)
      assert.deepStrictEqual(
        board.rows.map(row => row.id),
        [],
        'main holds no work file to make a row of',
      )
      assert.strictEqual(board.projects[0]?.error, null, 'and a folder main lacks is no failure')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('are this checkout’s own when the repository has no main to read', () =>
    Effect.gen(function* () {
      // No remote and no `trunk()` alias: jj names the root commit, so the repository has no landed main.
      const scratch = yield* makeScratchRepository()
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      yield* fs.writeFileString(path.join(scratch.root, 'plans', 'work', 'draft.md'), plan('pn000003', 'Draft', '- [ ] Fresh ^eeee0001'))

      const board = yield* readBoard(scratch.root, scratch.database)
      assert.strictEqual(board.rows.map(row => row.id).includes('eeee0001'), true, 'the checkout is read')
      assert.strictEqual(board.projects[0]?.error, null, 'and nothing is reported as unreadable')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('come from one jj process, and from none while the repository stands still', () =>
    Effect.gen(function* () {
      const scratch = yield* makeScratchRepository()
      const jj = yield* jjRunner
      yield* jj(scratch.root, 'config', 'set', '--repo', 'revset-aliases."trunk()"', 'main')
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const commands: Array<string> = []
      const counting = ChildProcessSpawner.ChildProcessSpawner.of({
        ...spawner,
        spawn: command =>
          Effect.suspend(() => {
            commands.push(command._tag === 'StandardCommand' ? [command.command, ...command.args].join(' ') : command._tag)
            return spawner.spawn(command)
          }),
      })
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([workstreamPlugin()])
        const read = Effect.gen(function* () {
          commands.length = 0
          yield* kernel.invoke(workstreamBoard, { roots: [scratch.root], changelog: false, waitMs: 30_000 })

          return commands
        })
        const first = yield* read
        // Three plan files, one read: the whole set at a revision, never a process for each.
        assert.strictEqual(first.filter(command => command.includes('file show')).length, 1, `one batched read of the work files at main: ${first.join(' | ')}`)
        assert.deepStrictEqual(yield* read, [], 'an unchanged repository starts no process')
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: scratch.database })), Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, counting))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
