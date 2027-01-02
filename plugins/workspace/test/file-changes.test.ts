import { assert, describe, it } from '@effect/vitest'
import { FileChanges } from '../src/file-changes.ts'

/** One reading of either VCS's changed-file summary, shared by `vcs.show` and `workspaces.status`. */
describe('FileChanges', () => {
  it('reads jj diff --summary lines', () => {
    assert.deepStrictEqual(FileChanges.fromJjSummary('M src/app.ts\nA docs/new.md\nD old.txt\n'), [
      { path: 'src/app.ts', status: 'modified' },
      { path: 'docs/new.md', status: 'added' },
      { path: 'old.txt', status: 'deleted' },
    ])
  })

  it('reads git diff --name-status lines, a rename as old => new', () => {
    assert.deepStrictEqual(FileChanges.fromGitNameStatus('M\tsrc/app.ts\nR087\ta.ts\tb.ts\n'), [
      { path: 'src/app.ts', status: 'modified' },
      { path: 'a.ts => b.ts', status: 'renamed' },
    ])
  })

  it('reads a comparison’s exact paths and counts: a tab in a name, a rename’s two paths, a binary file', () => {
    assert.deepStrictEqual(FileChanges.exactFromGitNames('M\0a\tb c.txt\0R087\0old.ts\0src/new.ts\0'), [
      { path: 'a\tb c.txt', previousPath: null, status: 'modified' },
      { path: 'src/new.ts', previousPath: 'old.ts', status: 'renamed' },
    ])
    assert.deepStrictEqual(FileChanges.exactFromGitNames(''), [])
    assert.deepStrictEqual(
      [...FileChanges.countsFromGitNumstat('3\t1\ta\tb c.txt\0' + '1\t0\t\0old.ts\0src/new.ts\0' + '-\t-\tlogo.png\0')],
      [
        ['a\tb c.txt', { additions: 3, deletions: 1 }],
        ['src/new.ts', { additions: 1, deletions: 0 }],
        ['logo.png', { additions: null, deletions: null }],
      ],
    )
    assert.deepStrictEqual(
      FileChanges.exactFromJjPaths('{"status":"renamed","from":"old.ts","to":"src/new.ts"}\n{"status":"removed","from":"gone.ts","to":"gone.ts"}\n'),
      [
        { path: 'src/new.ts', previousPath: 'old.ts', status: 'renamed' },
        { path: 'gone.ts', previousPath: null, status: 'deleted' },
      ],
    )
  })
})
