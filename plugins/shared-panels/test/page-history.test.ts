import { assert, describe, it } from '@effect/vitest'
import { EventBus, EventBuses } from '@notrecode/events-bus'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { SharedPanelRefused, sharedPanelsSet } from '@notrecode/runtime-contracts/shared-panel-feed'
import { sharePanel } from '@notrecode/runtime-contracts/shared-panels'
import { temporaryDatabase } from '@notrecode/storage-test/database'
import { Effect } from 'effect'
import { sharedPanelsGet, sharedPanelsHistory, sharedPanelsRestore, sharedPanelsUndo, sharedPanelsValuesAt } from '../src/contracts.ts'
import { sharedPanelsPlugin } from '../src/index.ts'

// What the Changes list and the Restore view of a page read: each write with its values before and after, the page as
// it was at one write, a restore of some items only, and which write an undo took back, so a redo can be offered.

const database = temporaryDatabase('page-history.db')
const sam = human('sam')
const boards = definePlugin({ id: 'boards', version: '1', operations: [], setup: Effect.succeed(sharePanel({ kind: 'board', plugin: 'boards' })) })
const start = Effect.gen(function* () {
  const bus = yield* EventBuses.inProcess()
  return yield* makeKernel([sharedPanelsPlugin(), boards]).pipe(Effect.provideService(EventBus, bus))
})
const panel = { thread: 't1', kind: 'board', id: 'one' }
const address = { ...panel, panel: 'one' }

type Change = (typeof sharedPanelsSet.input.Type)['changes'][number]
const set = (kernel: KernelShape, count: number, changes: ReadonlyArray<Change>) =>
  kernel.invoke(sharedPanelsSet, { ...panel, changes, write: { client: 'laptop', count } }).pipe(withInvocation(sam))
const valuesOf = (kernel: KernelShape) =>
  Effect.map(kernel.invoke(sharedPanelsGet, { thread: 't1' }).pipe(withInvocation(sam)), answer => answer.panels[0]?.values)
const history = (kernel: KernelShape) =>
  kernel.invoke(sharedPanelsHistory, { thread: 't1', kind: 'board', panel: 'one', values: true }).pipe(withInvocation(agent('coder')))
const valuesAt = (kernel: KernelShape, seq: number) =>
  kernel.invoke(sharedPanelsValuesAt, { thread: 't1', kind: 'board', panel: 'one', seq }).pipe(withInvocation(agent('coder')))

/** Date 12 May and Place Hall at seq 2, then Date 19 May and Place removed at seq 4, then Note at seq 5. */
const threeWrites = (kernel: KernelShape) =>
  Effect.gen(function* () {
    yield* set(kernel, 1, [
      { key: 'date', value: '12 May' },
      { key: 'place', value: 'Hall' },
    ])
    yield* set(kernel, 2, [{ key: 'date', value: '19 May' }, { key: 'place' }])
    yield* set(kernel, 3, [{ key: 'note', value: 'Bring cake' }])
  })

describe('page history reads', () => {
  it.effect('lists each write with the value before and after each key when values are asked', () =>
    Effect.gen(function* () {
      const kernel = yield* start
      yield* threeWrites(kernel)
      const { changes } = yield* history(kernel)
      assert.deepStrictEqual(
        changes.map(change => [change.seq, change.values, change.undoes]),
        [
          [5, [{ key: 'note', after: 'Bring cake' }], null],
          [
            4,
            [
              { key: 'date', before: '12 May', after: '19 May' },
              { key: 'place', before: 'Hall' },
            ],
            null,
          ],
          [
            2,
            [
              { key: 'date', after: '12 May' },
              { key: 'place', after: 'Hall' },
            ],
            null,
          ],
        ],
      )
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('gives the page as it was right after a write, removed keys left out, and refuses a write it never had', () =>
    Effect.gen(function* () {
      const kernel = yield* start
      yield* threeWrites(kernel)
      assert.deepStrictEqual(yield* valuesAt(kernel, 2), {
        seq: 2,
        entries: [
          { key: 'date', value: '12 May' },
          { key: 'place', value: 'Hall' },
        ],
      })
      assert.deepStrictEqual(yield* valuesAt(kernel, 4), { seq: 4, entries: [{ key: 'date', value: '19 May' }] })
      assert.deepStrictEqual(yield* valuesAt(kernel, 0), { seq: 0, entries: [] })
      const refused = yield* Effect.flip(valuesAt(kernel, 99))
      assert.instanceOf(refused, SharedPanelRefused)
      assert.isAbove(refused.hint.length, 0)
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('restores only the keys named and leaves every other key as it is now', () =>
    Effect.gen(function* () {
      const kernel = yield* start
      yield* threeWrites(kernel)
      yield* kernel.invoke(sharedPanelsRestore, { ...address, seq: 2, keys: ['date'] }).pipe(withInvocation(sam))
      assert.deepStrictEqual(yield* valuesOf(kernel), { date: '12 May', note: 'Bring cake' })
      const [newest] = (yield* history(kernel)).changes
      assert.deepStrictEqual(newest?.values, [{ key: 'date', before: '19 May', after: '12 May' }])
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('names the write an undo took back, and undoing that undo is the redo', () =>
    Effect.gen(function* () {
      const kernel = yield* start
      yield* set(kernel, 1, [{ key: 'date', value: '12 May' }])
      yield* set(kernel, 2, [{ key: 'date', value: '19 May' }])
      const undone = yield* kernel.invoke(sharedPanelsUndo, { ...address, revision: 2 }).pipe(withInvocation(sam))
      assert.deepStrictEqual(yield* valuesOf(kernel), { date: '12 May' })
      assert.deepStrictEqual(
        (yield* history(kernel)).changes.map(change => [change.seq, change.undoes]),
        [
          [3, 2],
          [2, null],
          [1, null],
        ],
      )
      yield* kernel.invoke(sharedPanelsUndo, { ...address, revision: undone.revision }).pipe(withInvocation(sam))
      assert.deepStrictEqual(yield* valuesOf(kernel), { date: '19 May' })
      const [redo] = (yield* history(kernel)).changes
      assert.deepStrictEqual([redo?.seq, redo?.undoes, redo?.values], [4, 3, [{ key: 'date', before: '12 May', after: '19 May' }]])
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('keeps the short form without values when they are not asked', () =>
    Effect.gen(function* () {
      const kernel = yield* start
      yield* threeWrites(kernel)
      const { changes } = yield* kernel.invoke(sharedPanelsHistory, { thread: 't1', kind: 'board', panel: 'one' }).pipe(withInvocation(sam))
      for (const change of changes) assert.sameMembers(Object.keys(change), ['seq', 'writer', 'runId', 'at', 'keys'])
    }).pipe(Effect.scoped, Effect.provide(database)),
  )
})
