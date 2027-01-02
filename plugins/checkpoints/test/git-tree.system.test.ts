import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, type Scope } from 'effect'
import { makeGit } from '../src/git.ts'
import { makeJj } from '../src/jj.ts'
import { git as runGit, initGitRepoAt, initRepoAt, jjEnvironment } from './harness.ts'

/**
 * The tree a checkpoint records of a git checkout. Every turn waits for it, so it is bounded: nothing is copied into the
 * person's repository once the changed files pass the limits, and a slow git is stopped.
 */

const inRepo = <A, E>(
  init: typeof initGitRepoAt | typeof initRepoAt,
  use: (repo: {
    readonly root: string
    readonly at: (name: string) => string
    readonly fs: FileSystem.FileSystem
  }) => Effect.Effect<A, E, Scope.Scope | NodeServices.NodeServices>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-checkpoint-tree-' }), 'app')
    yield* init(root)
    return yield* use({ root, at: name => path.join(root, name), fs })
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

const limits = { maxFiles: 3, maxFileBytes: 1_000, maxTotalBytes: 1_500, timeoutMs: 20_000 }

describe('the tree of a git checkout', () => {
  it.live.each([
    { over: 'one file too large', files: [['large.bin', 1_001]] as const },
    { over: 'too much in all', files: [['a', 800] as const, ['b', 800] as const] },
    { over: 'too many files', files: ['a', 'b', 'c', 'd'].map(name => [name, 1] as const) },
    { over: 'a tracked file grown too large', files: [['README.md', 1_001]] as const },
  ])('$over: refused before git copies anything', ({ files }) =>
    inRepo(initGitRepoAt, ({ root, at, fs }) =>
      Effect.gen(function* () {
        const git = yield* makeGit({ tree: limits })
        assert.match(yield* git.tree(root), /^[0-9a-f]{40}$/u)
        yield* Effect.forEach(files, ([name, size]) => fs.writeFileString(at(name), 'x'.repeat(size)))
        const objects = fs.readDirectory(at('.git/objects'), { recursive: true })
        const before = yield* objects

        assert.strictEqual((yield* Effect.flip(git.tree(root)))._tag, 'CheckpointDiffInvalid')
        assert.deepStrictEqual(yield* objects, before)
      }),
    ),
  )

  it.live('what git ignores or keeps as a link does not count, however large', () =>
    inRepo(initGitRepoAt, ({ root, at, fs }) =>
      Effect.gen(function* () {
        const git = yield* makeGit({ tree: limits })
        yield* fs.writeFileString(at('.gitignore'), 'large.bin\n')
        yield* fs.writeFileString(at('large.bin'), 'x'.repeat(5_000))
        yield* fs.symlink('large.bin', at('link'))
        yield* fs.symlink('nowhere', at('dangling'))
        assert.match(yield* git.tree(root), /^[0-9a-f]{40}$/u)
      }),
    ),
  )

  it.live('a git that takes too long is stopped at the tree’s own deadline', () =>
    inRepo(initGitRepoAt, ({ root, at, fs }) =>
      Effect.gen(function* () {
        const slow = at('.git/slow-git')
        yield* fs.writeFileString(slow, '#!/bin/sh\n[ "$1" = add ] && exec sleep 15\nexec git "$@"\n')
        yield* fs.chmod(slow, 0o755)
        const git = yield* makeGit({ command: slow, tree: { ...limits, timeoutMs: 500 } })
        const refused = yield* Effect.flip(git.tree(root)).pipe(Effect.timeout('8 seconds'))
        assert.strictEqual(refused._tag, 'CheckpointDiffInvalid')
      }),
    ),
  )

  it.live('knows a tree it holds from one that was removed', () =>
    inRepo(initGitRepoAt, ({ root, at, fs }) =>
      Effect.gen(function* () {
        const git = yield* makeGit()
        yield* fs.writeFileString(at('new.txt'), 'new\n')
        const tree = yield* git.tree(root)
        assert.isTrue(yield* git.holds(root, tree))
        yield* runGit(['gc', '--quiet', '--prune=now'], root)
        assert.isFalse(yield* git.holds(root, tree))
      }),
    ),
  )
})

// A reader matches these names with those of the patch, to find the files the patch leaves out.
describe('the names of changed files', () => {
  it.live('git: a name it would quote is given as it is', () =>
    inRepo(initGitRepoAt, ({ root, at, fs }) =>
      Effect.gen(function* () {
        const git = yield* makeGit()
        const { commitId } = yield* git.state(root)
        yield* fs.writeFileString(at('café "new".md'), 'new\n')
        yield* fs.rename(at('README.md'), at('LISEZ-MOI é.md'))
        const added = { path: 'café "new".md', change: 'added' }
        assert.deepStrictEqual(yield* git.diff(root, commitId, yield* git.tree(root)), [added, { path: 'LISEZ-MOI é.md', change: 'modified' }])
        assert.deepInclude(yield* git.diff(root, commitId), added)
      }),
    ),
  )

  it.live('jj: a moved file is named by where it is now', () =>
    inRepo(initRepoAt, ({ root, at, fs }) =>
      Effect.gen(function* () {
        const jj = yield* makeJj({ environment: jjEnvironment })
        yield* fs.makeDirectory(at('src/old'), { recursive: true })
        yield* fs.writeFileString(at('src/old/a.ts'), 'a\nb\nc\n')
        const from = (yield* jj.state(root)).commitId
        yield* fs.makeDirectory(at('src/new'))
        yield* fs.rename(at('src/old/a.ts'), at('src/new/a.ts'))
        yield* fs.rename(at('README.md'), at('src/README.md'))
        assert.deepStrictEqual(
          (yield* jj.diff(root, from)).map(change => change.path),
          ['src/README.md', 'src/new/a.ts'],
        )
        const nested = (yield* jj.state(root)).commitId
        yield* fs.rename(at('src/new/a.ts'), at('src/a.ts'))
        assert.deepStrictEqual(yield* jj.diff(root, nested), [{ path: 'src/a.ts', change: 'modified' }])
      }),
    ),
  )
})
