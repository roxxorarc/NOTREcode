import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { type Invocation, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { makePresencePlugin, presenceSetStatus, presenceVisibility } from '@notrecode/presence'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { sharedPanelsSeen } from '@notrecode/runtime-contracts/shared-panels'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, FileSystem, Layer, Path } from 'effect'

/**
 * "See others" (verdict `.tmp/megacook/2027-01-02/panel-faces/verdict.md`, point 8): a person's own choice to see who
 * else is here in shared views, on by default, stored on the server beside "Who sees you". It is about what the person
 * sees, never about who sees them: turning it off hides nobody, and hiding changes nothing of what one sees.
 */

const as = (participant: Participant): Invocation => ({ participant, scope: {}, correlationId: `corr-${participant.id}` })
const kim = as({ id: 'kim', kind: 'human' })
const alex = as({ id: 'alex', kind: 'human' })

const database = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    return SqlitePlatform.node({ filename: path.join(yield* fs.makeTempDirectoryScoped(), 'see-others.db') })
  }),
).pipe(Layer.provideMerge(NodeServices.layer))

/** The shared panels plugin asks the question and, on its own, shows nobody and lets everyone see others. */
const panels = definePlugin({
  id: 'shared-panels-stand-in',
  version: '1',
  operations: [sharedPanelsSeen],
  setup: Effect.succeed([
    contribute(sharedPanelsSeen).impl({
      name: 'nobody',
      strength: 'default',
      run: () => Effect.succeed({ seen: false, name: null, seesOthers: true }),
    }),
  ]),
})

describe('See others', () => {
  it.effect('is on by default, turns off on its own, and holds when the status changes after it', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([panels, makePresencePlugin()])
      const seen = (who: Invocation) => kernel.invoke(sharedPanelsSeen, {}).pipe(withInvocation(who))
      const read = (who: Invocation) => kernel.invoke(presenceVisibility, {}).pipe(withInvocation(who))
      assert.isTrue((yield* seen(kim)).seesOthers, 'on by default')
      assert.isTrue((yield* read(kim)).seeOthers)

      const off = yield* kernel.invoke(presenceSetStatus, { seeOthers: false }).pipe(withInvocation(kim))
      assert.deepStrictEqual(off, { where: true, agents: 'grouped', status: 'visible', showIdle: true, seeOthers: false })
      assert.deepStrictEqual(yield* read(kim), off, 'stored on the server')
      const answer = yield* seen(kim)
      assert.isTrue(answer.seen, 'not seeing others hides nobody')
      assert.isFalse(answer.seesOthers)

      yield* kernel.invoke(presenceSetStatus, { status: 'invisible' }).pipe(withInvocation(kim))
      const after = yield* seen(kim)
      assert.isFalse(after.seen)
      assert.isFalse(after.seesOthers, 'a status change leaves See others as it was')

      assert.isTrue((yield* seen(alex)).seesOthers, 'alex keeps their own')
    }).pipe(Effect.provide(database)),
  )

  it.effect('hiding where you are leaves See others on', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([panels, makePresencePlugin()])
      yield* kernel.invoke(presenceSetStatus, { status: 'hide-where' }).pipe(withInvocation(alex))
      const answer = yield* kernel.invoke(sharedPanelsSeen, {}).pipe(withInvocation(alex))
      assert.isFalse(answer.seen)
      assert.isTrue(answer.seesOthers)
    }).pipe(Effect.provide(database)),
  )
})
