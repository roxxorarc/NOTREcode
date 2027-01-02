import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { runsPlugin } from '@notrecode/runs'
import { threadsPlugin } from '@notrecode/threads'
import { toolsCorePlugin } from '@notrecode/tools-core'
import { Effect, FileSystem, Path } from 'effect'
import { checkpointsCreate, checkpointsDiff } from '../src/contracts.ts'
import { checkpointsPlugin, type CheckpointsOptions } from '../src/plugin.ts'
import { asThread, createThread, servicesAt } from './harness.ts'

interface Scratch {
  readonly root: string
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly kernel: KernelShape
  readonly threadId: string
  readonly write: (name: string, content: string) => Effect.Effect<void, unknown>
  readonly writeBytes: (name: string, content: Uint8Array) => Effect.Effect<void, unknown>
  readonly remove: (name: string) => Effect.Effect<void, unknown>
}

const withScratch = <A, E>(options: CheckpointsOptions, use: (scratch: Scratch) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    return yield* fs.makeTempDirectory()
  }).pipe(
    Effect.provide(NodeServices.layer),
    Effect.flatMap(root =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const kernel = yield* makeKernelWithBus([runsPlugin(), threadsPlugin, toolsCorePlugin(), checkpointsPlugin(options)])
        const thread = yield* createThread(kernel, 'blob diff', root)
        const scratch: Scratch = {
          root,
          fs,
          path,
          kernel,
          threadId: thread.id,
          write: (name, content) => fs.writeFileString(path.join(root, name), content),
          writeBytes: (name, content) => fs.writeFile(path.join(root, name), content),
          remove: name => fs.remove(path.join(root, name)),
        }
        return yield* use(scratch)
      }).pipe(Effect.provide(servicesAt(root))),
    ),
  )

const create = (kernel: KernelShape, threadId: string) => kernel.invoke(checkpointsCreate, { threadId }).pipe(withInvocation(asThread(threadId)))

const diffOf = (kernel: KernelShape, checkpointId: string, maxBytes?: number) =>
  kernel.invoke(checkpointsDiff, maxBytes === undefined ? { checkpointId } : { checkpointId, maxBytes })

describe.concurrent('checkpoints.diff of a blob checkpoint', () => {
  it.live(
    'shows added, modified and removed files with their unified patch and line counts',
    () =>
      withScratch({}, scratch =>
        Effect.gen(function* () {
          yield* scratch.write('notes.txt', 'one\ntwo\n')
          yield* scratch.write('gone.txt', 'bye\n')
          yield* scratch.write('plain.txt', 'same\n')
          const checkpoint = yield* create(scratch.kernel, scratch.threadId)
          yield* scratch.write('notes.txt', 'one\nchanged\ntwo\n')
          yield* scratch.write('new.txt', 'hello\n')
          yield* scratch.remove('gone.txt')

          const diff = yield* diffOf(scratch.kernel, checkpoint.id)
          assert.deepStrictEqual(diff.files, [
            { path: 'gone.txt', change: 'removed', additions: 0, deletions: 1 },
            { path: 'new.txt', change: 'added', additions: 1, deletions: 0 },
            { path: 'notes.txt', change: 'modified', additions: 1, deletions: 0 },
          ])
          assert.include(diff.patch, 'diff --git a/gone.txt b/gone.txt\ndeleted file mode 100644\n--- a/gone.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-bye\n')
          assert.include(diff.patch, 'diff --git a/new.txt b/new.txt\nnew file mode 100644\n--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1 @@\n+hello\n')
          assert.include(diff.patch, 'diff --git a/notes.txt b/notes.txt\n--- a/notes.txt\n+++ b/notes.txt\n@@ -1,2 +1,3 @@\n one\n+changed\n two\n')
          assert.isFalse(diff.patchTruncated)
        }),
      ),
    20_000,
  )

  it.live(
    'marks a line that has no final newline on its own side',
    () =>
      withScratch({}, scratch =>
        Effect.gen(function* () {
          yield* scratch.write('eof.txt', 'a\nb')
          const checkpoint = yield* create(scratch.kernel, scratch.threadId)
          yield* scratch.write('eof.txt', 'a\nc')

          const diff = yield* diffOf(scratch.kernel, checkpoint.id)
          assert.deepStrictEqual(diff.files, [{ path: 'eof.txt', change: 'modified', additions: 1, deletions: 1 }])
          assert.include(diff.patch, '@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+c\n\\ No newline at end of file\n')
        }),
      ),
    20_000,
  )

  it.live(
    'keeps null counts and no text hunks for a binary file',
    () =>
      withScratch({}, scratch =>
        Effect.gen(function* () {
          yield* scratch.writeBytes('logo.bin', new Uint8Array([0, 1, 2, 3]))
          const checkpoint = yield* create(scratch.kernel, scratch.threadId)
          yield* scratch.writeBytes('logo.bin', new Uint8Array([0, 9]))
          yield* scratch.writeBytes('pic.bin', new Uint8Array([0, 7, 7]))

          const diff = yield* diffOf(scratch.kernel, checkpoint.id)
          assert.deepStrictEqual(diff.files, [
            { path: 'logo.bin', change: 'modified', additions: null, deletions: null },
            { path: 'pic.bin', change: 'added', additions: null, deletions: null },
          ])
          assert.include(diff.patch, 'diff --git a/logo.bin b/logo.bin\nBinary files a/logo.bin and b/logo.bin differ\n')
          assert.include(diff.patch, 'diff --git a/pic.bin b/pic.bin\nnew file mode 100644\nBinary files /dev/null and b/pic.bin differ\n')
          assert.notInclude(diff.patch, '@@ -')
          assert.isFalse(diff.patchTruncated)
        }),
      ),
    20_000,
  )

  it.live(
    'cuts the patch at a file boundary past maxBytes and nulls the counts after it',
    () =>
      withScratch({}, scratch =>
        Effect.gen(function* () {
          yield* scratch.write('a.txt', 'start\n')
          yield* scratch.write('b.txt', 'start\n')
          const checkpoint = yield* create(scratch.kernel, scratch.threadId)
          yield* scratch.write('a.txt', `${'x'.repeat(500)}\n`)
          yield* scratch.write('b.txt', `${'y'.repeat(500)}\n`)

          const diff = yield* diffOf(scratch.kernel, checkpoint.id, 1_000)
          assert.isTrue(diff.patchTruncated)
          assert.include(diff.patch, 'diff --git a/a.txt b/a.txt')
          assert.notInclude(diff.patch, 'b.txt')
          assert.deepStrictEqual(diff.files, [
            { path: 'a.txt', change: 'modified', additions: 1, deletions: 1 },
            { path: 'b.txt', change: 'modified', additions: null, deletions: null },
          ])
        }),
      ),
    20_000,
  )

  it.live(
    'bounds the line diff of a very large file and reports it through patchTruncated',
    () =>
      withScratch({}, scratch =>
        Effect.gen(function* () {
          const checkpoint = yield* create(scratch.kernel, scratch.threadId)
          const lines = Array.from({ length: 20_001 }, (_, index) => `line ${String(index)}`)
          yield* scratch.write('huge.txt', `${lines.join('\n')}\n`)

          const diff = yield* diffOf(scratch.kernel, checkpoint.id)
          assert.deepStrictEqual(diff.files, [{ path: 'huge.txt', change: 'added', additions: null, deletions: null }])
          assert.strictEqual(diff.patch, '')
          assert.isTrue(diff.patchTruncated)
        }),
      ),
    20_000,
  )

  it.live(
    'with `until` it compares two recorded states, or the recorded one and the files now',
    () =>
      withScratch({}, scratch =>
        Effect.gen(function* () {
          yield* scratch.write('first.txt', 'one\n')
          const start = yield* create(scratch.kernel, scratch.threadId)
          yield* scratch.write('first.txt', 'two\n')
          const end = yield* create(scratch.kernel, scratch.threadId)
          yield* scratch.write('first.txt', 'three\n')
          yield* scratch.write('later.txt', 'later\n')

          const turn = yield* scratch.kernel.invoke(checkpointsDiff, { checkpointId: start.id, until: end.id })
          assert.deepStrictEqual(turn.files, [{ path: 'first.txt', change: 'modified', additions: 1, deletions: 1 }])
          assert.include(turn.patch, '-one\n+two\n')
          assert.notInclude(turn.patch, 'three')

          const now = yield* scratch.kernel.invoke(checkpointsDiff, { checkpointId: end.id, until: 'now' })
          assert.deepStrictEqual(
            now.files.map(file => file.path),
            ['first.txt', 'later.txt'],
          )
        }),
      ),
    20_000,
  )

  it.live(
    'an `until` of another thread is not found, as an unknown one is: the thread asked for is the only one read',
    () =>
      withScratch({}, scratch =>
        Effect.gen(function* () {
          const start = yield* create(scratch.kernel, scratch.threadId)
          const stranger = yield* createThread(scratch.kernel, 'someone else', scratch.root)
          const theirs = yield* create(scratch.kernel, stranger.id)

          for (const until of [theirs.id, 'no-such-checkpoint']) {
            const refused = yield* Effect.flip(scratch.kernel.invoke(checkpointsDiff, { checkpointId: start.id, until }))
            assert.strictEqual(refused._tag, 'CheckpointNotFound')
          }
        }),
      ),
    20_000,
  )

  it.live(
    'with `until` a change keeps six lines around it, so two changes close to each other leave no line out between them',
    () =>
      withScratch({}, scratch =>
        Effect.gen(function* () {
          const lines = (first: string, second: string) => [first, ...Array.from({ length: 8 }, (_, at) => `same ${String(at)}`), second, ''].join('\n')
          yield* scratch.write('close.txt', lines('a', 'b'))
          const start = yield* create(scratch.kernel, scratch.threadId)
          yield* scratch.write('close.txt', lines('A', 'B'))

          const hunks = (patch: string) => patch.split('\n').filter(line => line.startsWith('@@'))
          const turn = yield* scratch.kernel.invoke(checkpointsDiff, { checkpointId: start.id, until: 'now' })
          assert.deepStrictEqual(hunks(turn.patch), ['@@ -1,10 +1,10 @@'])
          assert.include(turn.patch, ' same 4\n')
          const plain = yield* scratch.kernel.invoke(checkpointsDiff, { checkpointId: start.id })
          assert.lengthOf(hunks(plain.patch), 2)
        }),
      ),
    20_000,
  )

  it.live(
    'a file the limits leave out of one side is not called removed while it is there, and the diff says it is partial',
    () =>
      withScratch({ blobs: { maxFiles: 4, maxFileBytes: 100 } }, scratch =>
        Effect.gen(function* () {
          yield* scratch.write('gone.txt', 'bye\n')
          yield* scratch.write('log.txt', 'one\n')
          yield* scratch.write('small.txt', 'same\n')
          const start = yield* create(scratch.kernel, scratch.threadId)
          yield* scratch.write('log.txt', 'x'.repeat(101))
          yield* scratch.remove('gone.txt')

          const diffTo = (checkpointId: string, until?: string) =>
            scratch.kernel.invoke(checkpointsDiff, { checkpointId, ...(until === undefined ? {} : { until }) })
          const gone = [{ path: 'gone.txt', change: 'removed', additions: 0, deletions: 1 }]
          const partial = yield* create(scratch.kernel, scratch.threadId)
          assert.isTrue(partial.truncated)
          for (const until of ['now', undefined, partial.id]) {
            const large = yield* diffTo(start.id, until)
            assert.deepStrictEqual([large.files, large.patchTruncated], [gone, true])
          }
          assert.isTrue((yield* diffTo(partial.id, 'now')).patchTruncated)

          // Four files that sort first fill the walk: it never reaches the untouched one.
          yield* Effect.forEach(['a', 'b', 'c', 'd'], name => scratch.write(name, `${name}\n`))
          const many = yield* diffTo(start.id, 'now')
          assert.deepStrictEqual(
            many.files.map(file => `${file.change} ${file.path}`),
            ['added a', 'added b', 'added c', 'added d', 'removed gone.txt'],
          )
          assert.isTrue(many.patchTruncated)
        }),
      ),
    20_000,
  )
})
