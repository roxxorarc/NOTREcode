import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { exposureOf, defaultExposure } from '@notrecode/runtime-contracts/exposure-groups'
import { notifyPublish, type NotificationEvent } from '@notrecode/runtime-contracts/notifications'
import { personGateFullAccess } from '@notrecode/runtime-contracts/person-only'
import { Effect, Stream } from 'effect'
import { deviceCockpitOperations } from '../../src/contracts/device-cockpit-operations.ts'
import { deviceCockpitScreenshot } from '../../src/contracts/operations/screenshot.ts'
import { deviceCockpitEventLogWatch } from '../../src/contracts/operations/event-log.ts'
import { deviceCockpitLiveInput } from '../../src/contracts/operations/live-input.ts'
import { deviceCockpitLiveTicket } from '../../src/contracts/operations/live-ticket.ts'
import { deviceCockpitOpen } from '../../src/contracts/operations/sessions.ts'
import { asDeviceId } from '../../src/domain/device-values.ts'
import { DevicePersonGate } from '../../src/server/person-guard.ts'
import { pageContributions } from '../../src/server/plugin-contributions.ts'
import { pageHandlerEntries } from '../../src/server/handlers/index.ts'
import { makeFakeDeviceService } from '../support/fake-device-service.ts'
import type { FakeDeviceServiceShape } from '../support/fake-device-service.ts'

/**
 * The owner's own agent in full access may take the Device panel's steps the owner can take, and the owner is told what
 * it did. Another person's agent stays refused, and a refused call tells nobody.
 */

const owner = 'local'
const thread = 'thread-1'
const iosPhone = asDeviceId('fake-ios-phone')
const openInput = { threadId: thread, deviceId: iosPhone, platform: 'ios' as const }
const target = { threadId: thread, deviceId: iosPhone }

const agentFor = (onBehalfOf: string): Invocation => ({
  participant: { id: 'agent:test', kind: 'agent', onBehalfOf: { id: onBehalfOf, kind: 'human' } },
  scope: { thread },
  correlationId: `corr-${onBehalfOf}`,
})

/** The approval plugin's answer: the agents of `owner` in full access, and no others; the notices are kept. */
const fullAccessFor = (notices: Array<NotificationEvent>) =>
  definePlugin({
    id: 'stand-in-owner',
    version: '1.0.0',
    operations: [personGateFullAccess, notifyPublish],
    setup: Effect.succeed([
      contribute(personGateFullAccess).impl({
        name: 'fixed',
        run: () => Effect.map(CurrentInvocation, ({ participant }) => participant.kind === 'agent' && participant.onBehalfOf?.id === owner),
      }),
      contribute(notifyPublish).impl({
        name: 'keep',
        run: event =>
          Effect.sync(() => {
            notices.push(event)
            return { _tag: 'Accepted' as const }
          }),
      }),
    ]),
  })

const deviceCockpitFixture = (service: FakeDeviceServiceShape) =>
  definePlugin({
    id: 'device-cockpit-fixture',
    version: '1.0.0',
    operations: deviceCockpitOperations,
    setup: Effect.succeed(pageContributions(pageHandlerEntries(service))),
  })

const setup = Effect.gen(function* () {
  const service = yield* makeFakeDeviceService()
  yield* service.saveSettings({ useDevices: true, agentAccess: true })
  const notices: Array<NotificationEvent> = []
  const kernel = yield* makeKernel([deviceCockpitFixture(service), fullAccessFor(notices)])

  return { kernel, notices }
})

describe('the owner’s agent in full access on the Device panel', () => {
  it.effect('opens a device session, and the owner is told once', () =>
    Effect.gen(function* () {
      const { kernel, notices } = yield* setup
      const session = yield* withInvocation(agentFor(owner))(kernel.invoke(deviceCockpitOpen, openInput))
      assert.strictEqual(session.deviceId, iosPhone)
      assert.lengthOf(notices, 1)
      assert.include(notices[0]?.body ?? '', 'open a device session')
    }),
  )

  it.effect('takes a screenshot and a watch the owner can see, and tells the owner of neither', () =>
    Effect.gen(function* () {
      const { kernel, notices } = yield* setup
      yield* withInvocation(agentFor(owner))(kernel.invoke(deviceCockpitOpen, openInput))
      const png = yield* withInvocation(agentFor(owner))(kernel.invoke(deviceCockpitScreenshot, target))
      assert.isDefined(png)
      yield* withInvocation(agentFor(owner))(Stream.runCollect(Stream.take(kernel.stream(deviceCockpitEventLogWatch, target), 1)))
      assert.lengthOf(notices, 1)
      assert.include(notices[0]?.body ?? '', 'open a device session')
    }),
  )

  it.effect('sends live input, and the owner is told once per live session', () =>
    Effect.gen(function* () {
      const { kernel, notices } = yield* setup
      yield* withInvocation(agentFor(owner))(kernel.invoke(deviceCockpitOpen, openInput))
      const viewer = () =>
        withInvocation(agentFor(owner))(kernel.invoke(deviceCockpitLiveTicket, { threadId: thread, deviceId: iosPhone, media: 'jpeg' as const }))
      const first = (yield* viewer()).viewerId
      const second = (yield* viewer()).viewerId
      const batch = (viewerId: string, batchSeq: number) => ({ viewerId, batchSeq, events: [{ _tag: 'text' as const, text: 'a' }] })
      yield* withInvocation(agentFor(owner))(kernel.invoke(deviceCockpitLiveInput, batch(first, 0)))
      yield* withInvocation(agentFor(owner))(kernel.invoke(deviceCockpitLiveInput, batch(first, 1)))
      yield* withInvocation(agentFor(owner))(kernel.invoke(deviceCockpitLiveInput, batch(second, 0)))
      // open, two live views (each a change), then one notice per live session, not per batch
      assert.lengthOf(notices, 5)
      assert.include(notices[3]?.body ?? '', 'send input to a device’s live view')
      assert.include(notices[4]?.body ?? '', 'send input to a device’s live view')
    }),
  )

  it('exposes the page operations to agents and MCP under their own names', () => {
    const exposed = exposureOf({ expose: [defaultExposure], operations: deviceCockpitOperations })
    assert.include(exposed, deviceCockpitOpen.id)
    assert.include(exposed, deviceCockpitScreenshot.id)
    assert.include(exposed, deviceCockpitLiveInput.id)
  })

  it('has a person-gate step for every device operation, so none reaches an agent unchecked', () => {
    const ids = deviceCockpitOperations.map(operation => operation.id).sort()
    assert.deepStrictEqual([...DevicePersonGate.stepIds].sort(), ids)
  })

  it.effect('refuses another person’s agent, and tells nobody', () =>
    Effect.gen(function* () {
      const { kernel, notices } = yield* setup
      const refused = yield* Effect.flip(withInvocation(agentFor('stranger'))(kernel.invoke(deviceCockpitOpen, openInput)))
      assert.include(JSON.stringify(refused), 'DeviceCockpitPersonOnly')
      assert.lengthOf(notices, 0)
    }),
  )
})
