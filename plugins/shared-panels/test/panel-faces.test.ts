import { assert, describe, it } from '@effect/vitest'
import { EventBus, EventBuses } from '@notrecode/events-bus'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { type PanelPlace, sharedPanelsLook, sharedPanelsShow } from '@notrecode/runtime-contracts/shared-panel-feed'
import { sharedPanelsSeen, sharedPanelsSeenChanged, sharePanel } from '@notrecode/runtime-contracts/shared-panels'
import { temporaryDatabase } from '@notrecode/storage-test/database'
import { Effect, Fiber, Queue, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { sharedPanelsPlugin } from '../src/index.ts'

// Faces on every shared panel (verdict `.tmp/megacook/2027-01-02/panel-faces/verdict.md`, points 3 and 8): the feed is
// filtered before any view gets it. A reader who turned "See others" off hears nobody else; a place goes out only as far
// as the kind declares it safe, so no view learns which answer somebody is on; a secret ballot carries nobody at all.

const database = temporaryDatabase('panel-faces.db')
const sam = human('sam')
const lee = human('lee')
const names = new Map([
  [sam.participant.id, 'Sam'],
  [lee.participant.id, 'Lee'],
])

/** Stands for presence: everyone is shown by name; who is in `blind` turned "See others" off. */
const presence = (blind: ReadonlySet<string>) =>
  definePlugin({
    id: 'presence-stand-in',
    version: '1',
    operations: [],
    setup: Effect.succeed([
      contribute(sharedPanelsSeen).impl({
        name: 'stand-in',
        strength: 'normal',
        run: () =>
          Effect.map(CurrentInvocation, ({ participant }) => ({
            seen: true,
            name: names.get(participant.id) ?? null,
            seesOthers: !blind.has(participant.id),
          })),
      }),
    ]),
  })

type Options = Parameters<typeof sharePanel>[0]
const start = (options: Partial<Options>, blind: ReadonlySet<string> = new Set()) =>
  Effect.gen(function* () {
    const kind = definePlugin({ id: 'cards', version: '1', operations: [], setup: Effect.succeed(sharePanel({ kind: 'card', plugin: 'cards', ...options })) })
    const bus = yield* EventBuses.inProcess()
    return yield* makeKernel([sharedPanelsPlugin(), kind, presence(blind)]).pipe(Effect.provideService(EventBus, bus))
  })
const panel = { thread: 't1', kind: 'card', id: 'one' }

const look = (kernel: KernelShape, session: string, as: Invocation) =>
  Effect.gen(function* () {
    const heard = yield* Queue.unbounded<typeof sharedPanelsLook.output.Type, unknown>()
    const fiber = yield* kernel.stream(sharedPanelsLook, { ...panel, session }).pipe(
      Stream.provideService(CurrentInvocation, as),
      Stream.runForEach(element => Queue.offer(heard, element)),
      Effect.catch(error => Queue.fail(heard, error)),
      Effect.forkScoped,
    )

    return { next: Queue.take(heard), poll: Queue.poll(heard), leave: Fiber.interrupt(fiber) }
  })
const show = (kernel: KernelShape, session: string, at: PanelPlace | null, as: Invocation) =>
  kernel.invoke(sharedPanelsShow, { ...panel, session, at }).pipe(withInvocation(as))
const read = (element: typeof sharedPanelsLook.output.Type) => (element._tag === 'People' ? element.people.map(each => [each.name, each.at]) : element)

/** Sam then Lee look; both lists are read, so the next element each hears is what comes after. */
const bothLook = (kernel: KernelShape) =>
  Effect.gen(function* () {
    const sams = yield* look(kernel, 'sam-laptop', sam)
    yield* sams.next
    const lees = yield* look(kernel, 'lee-phone-1', lee)

    return { sams, lees, first: yield* lees.next, samHeard: yield* sams.next }
  })

/** The part of the view somebody scrolls: what a kind that declares nothing still sends of a place. */
const everythingView = { x: 0, y: 100, width: 390, height: 600 }
const everything: PanelPlace = {
  item: 'option/b',
  offset: 0.5,
  point: { x: 10, y: 20 },
  view: everythingView,
  selection: ['option/b'],
}

describe('the look feed, filtered before any view', () => {
  it.effect('a reader who turned "See others" off hears only their own views, never another person or their moves', () =>
    Effect.gen(function* () {
      const kernel = yield* start({ places: 'all' }, new Set([lee.participant.id]))
      const { sams, lees, first, samHeard } = yield* bothLook(kernel)
      assert.deepStrictEqual(read(first), [['Lee', null]])
      // Lee is still shown to Sam: not wanting to see others does not hide you.
      assert.deepStrictEqual(read(samHeard), [
        ['Sam', null],
        ['Lee', null],
      ])
      yield* show(kernel, 'sam-laptop', { item: 'row/1' }, sam)
      assert.strictEqual((yield* sams.next)._tag, 'Moved')
      yield* show(kernel, 'lee-phone-1', { item: 'row/2' }, lee)
      assert.deepStrictEqual(yield* lees.next, { _tag: 'Moved', session: 'lee-phone-1', at: { item: 'row/2' } })
      // Sam's move never reached Lee: the next thing Lee heard was Lee's own.
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('a kind that declares nothing sends only where somebody scrolls, never the item, pointer or selection', () =>
    Effect.gen(function* () {
      const kernel = yield* start({})
      const { lees } = yield* bothLook(kernel)
      yield* show(kernel, 'sam-laptop', everything, sam)
      assert.deepStrictEqual(yield* lees.next, { _tag: 'Moved', session: 'sam-laptop', at: { view: everythingView } })
      yield* TestClock.adjust('100 millis')
      yield* show(kernel, 'sam-laptop', { item: 'option/c' }, sam)
      assert.deepStrictEqual(yield* lees.next, { _tag: 'Moved', session: 'sam-laptop', at: null })
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('a kind that declares its safe items sends those items and no others', () =>
    Effect.gen(function* () {
      const kernel = yield* start({ places: { items: ['row/', 'note'] } })
      const { lees } = yield* bothLook(kernel)
      yield* show(kernel, 'sam-laptop', { item: 'row/3', offset: 0.25, point: { x: 1, y: 2 } }, sam)
      assert.deepStrictEqual(yield* lees.next, { _tag: 'Moved', session: 'sam-laptop', at: { item: 'row/3', offset: 0.25 } })
      yield* TestClock.adjust('100 millis')
      yield* show(kernel, 'sam-laptop', everything, sam)
      assert.deepStrictEqual(yield* lees.next, { _tag: 'Moved', session: 'sam-laptop', at: { view: everythingView } })
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('a kind that declares every place safe, as the board does, sends the place as it came', () =>
    Effect.gen(function* () {
      const kernel = yield* start({ places: 'all' })
      const { lees } = yield* bothLook(kernel)
      yield* show(kernel, 'sam-laptop', everything, sam)
      assert.deepStrictEqual(yield* lees.next, { _tag: 'Moved', session: 'sam-laptop', at: everything })
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('a secret ballot carries nobody: each reader hears an empty list and no moves', () =>
    Effect.gen(function* () {
      const kernel = yield* start({ personal: true, secret: true, places: 'all' })
      const { lees, first, samHeard } = yield* bothLook(kernel)
      assert.deepStrictEqual(read(first), [])
      assert.deepStrictEqual(read(samHeard), [])
      assert.deepStrictEqual(yield* show(kernel, 'sam-laptop', everything, sam), { shown: false })
      assert.isTrue((yield* lees.poll)._tag === 'None')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('See others changed while a look is open holds at once: off drops the other person, on brings them back, and they keep seeing you', () =>
    Effect.gen(function* () {
      const blind = new Set<string>()
      const kernel = yield* start({ places: 'all' }, blind)
      const { sams, lees, first, samHeard } = yield* bothLook(kernel)
      const both = [
        ['Sam', null],
        ['Lee', null],
      ]
      assert.deepStrictEqual(read(first), both)
      assert.deepStrictEqual(read(samHeard), both)

      // Lee turns See others off: nobody moved, yet Lee's open look drops Sam, and Sam still sees Lee.
      blind.add(lee.participant.id)
      yield* kernel.invoke(sharedPanelsSeenChanged, {}).pipe(withInvocation(lee))
      assert.deepStrictEqual(read(yield* lees.next), [['Lee', null]])
      assert.deepStrictEqual(read(yield* sams.next), both)

      // And on again: Sam is back for Lee, without a move either.
      blind.delete(lee.participant.id)
      yield* kernel.invoke(sharedPanelsSeenChanged, {}).pipe(withInvocation(lee))
      assert.deepStrictEqual(read(yield* lees.next), both)
      assert.deepStrictEqual(read(yield* sams.next), both)
    }).pipe(Effect.scoped, Effect.provide(database)),
  )
})
