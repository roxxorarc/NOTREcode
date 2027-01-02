import { processState } from '@notrecode/kernel/process-state'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { PersonGate, type PersonGateStep } from '@notrecode/runtime-contracts/person-only'
import { Effect, Stream } from 'effect'
import { DeviceCockpitPersonOnly } from '../domain/device-errors.ts'

/**
 * When the owner is told that their own agent in full access took a page step: a change every time, a live session once,
 * a read or a watch never.
 */
type Notice = 'none' | 'each' | 'once-per-viewer'

/** What the owner is told about a page step in full access: what it did, and how to undo it. */
interface PageStep {
  readonly step: string
  readonly undo: string
  readonly notice: Notice
}

const readOnly = 'nothing to undo: it only reads'

const read = (step: string): PageStep => ({ step, undo: readOnly, notice: 'none' })
const watch = (step: string): PageStep => ({ step, undo: 'stop watching in the Device panel', notice: 'none' })
const change = (step: string, undo: string): PageStep => ({ step, undo, notice: 'each' })

/**
 * Every page call, with the step the owner's own agent in full access takes in their place. Another person's agent is refused
 * for every one. The kernel types an operation id as a plain string, so a page call with no step here is not a compile error:
 * `pageStepOf` dies on it, and a test walks every device operation to catch it before it ships.
 */
const pageSteps = {
  'deviceCockpit.accessibility.read': read('read a device’s accessibility tree in the Device panel'),
  'deviceCockpit.detail.read': read('read a device’s details in the Device panel'),
  'deviceCockpit.screenshot': read('take a screenshot of a device in the Device panel'),
  'deviceCockpit.eventLog.watch': watch('watch a device’s event log in the Device panel'),
  'deviceCockpit.foreground.watch': watch('watch a device’s foreground app in the Device panel'),
  'deviceCockpit.state.watch': watch('watch the Device panel’s state'),
  'deviceCockpit.state.refresh': read('refresh the Device panel’s device list'),
  'deviceCockpit.live.ticket': change('open a live view of a device', 'it expires on its own; close the live view in the Device panel'),
  'deviceCockpit.live.video': watch('watch a device’s live video'),
  'deviceCockpit.live.input': {
    step: 'send input to a device’s live view',
    undo: 'the input is already on the device; undo it on the device itself',
    notice: 'once-per-viewer',
  },
  'deviceCockpit.action.run': change('run an action on a device', 'run the reverse action on the device, or ask the person to'),
  'deviceCockpit.settings.read': read('read the Device settings'),
  'deviceCockpit.settings.save': change('save the Device settings', 'save the previous Device settings again'),
  'deviceCockpit.tools.plan': read('read the device tools plan'),
  'deviceCockpit.tools.install': change('install a device tool', 'cancel it in the Device panel, or remove the tool there'),
  'deviceCockpit.tools.cancel': change('cancel a device tool install', 'install the tool again in the Device panel'),
  'deviceCockpit.open': change('open a device session', 'close the session in the Device panel'),
  'deviceCockpit.close': change('close a device session', 'open the session again in the Device panel'),
  'deviceCockpit.shutdown': change('shut down a device', 'start the device again on the device itself'),
  'deviceCockpit.service.status': read('read the Device service status'),
} satisfies Record<string, PageStep>

type PageOperationId = keyof typeof pageSteps

const isPageOperation = (id: string): id is PageOperationId => Object.hasOwn(pageSteps, id)

/** The page call's step; a call with none is a programming error, so it dies rather than passing unchecked. */
const pageStepOf = (id: string): Effect.Effect<PageStep> =>
  isPageOperation(id) ? Effect.succeed(pageSteps[id]) : Effect.die(new Error(`No person-gate step for the page call ${id}.`))

/** The person gate's step for one page call. */
const stepOf = (id: string) => Effect.map(pageStepOf(id), (page): PersonGateStep => ({ operation: id, step: page.step, undo: page.undo }))

/** The live sessions the owner was already told about, so one live session tells once. */
const toldViewers = processState({ key: '@notrecode/device-cockpit/person-guard#toldViewers', make: () => new Set<string>() })

/** Tells the owner of a page step, when its notice asks for it. Nobody else's call tells (`PersonGate.tell`). */
const tell = Effect.fn('device person gate tell')(function* (id: string, viewer: string | undefined) {
  const { notice } = yield* pageStepOf(id)
  if (notice === 'none') return

  if (notice === 'once-per-viewer') {
    const key = `${id}\n${viewer ?? ''}`
    if (toldViewers.has(key)) return
    if ((yield* PersonGate.decides) === 'full-access') toldViewers.add(key)
  }

  yield* PersonGate.tell(yield* stepOf(id))
})

/** Lets the call through for a person, or for the owner's own agent in full access; refuses everyone else with the step to ask for. */
const admit = Effect.fn('device person gate admit')(function* (id: string) {
  const step = yield* stepOf(id)
  if (yield* PersonGate.allows(step)) return

  const message = yield* PersonGate.refusal(step)
  return yield* Effect.fail(new DeviceCockpitPersonOnly({ message }))
})

/**
 * Runs a unary page call after the gate: the call's input is decoded and run, then the owner is told as its notice asks.
 * `viewerOf` names the live session of a step that tells once per session.
 */
const guardUnary = Effect.fn('device person gate')(function* <I, A, E, R, DE>(
  id: string,
  decode: Effect.Effect<I, DE>,
  run: (decoded: I) => Effect.Effect<A, E, R>,
  viewerOf?: (decoded: I) => string | undefined,
) {
  yield* admit(id)
  const decoded = yield* decode
  const value = yield* run(decoded)

  yield* tell(id, viewerOf?.(decoded))

  return value
})

/** Opens a stream page call after the gate; a watch tells nobody, so the owner is told only what the notice asks. */
const guardStream = <A, E, R>(id: string, stream: Stream.Stream<A, E, R>): Stream.Stream<A, E | DeviceCockpitPersonOnly, R> =>
  Stream.unwrap(
    Effect.gen(function* () {
      yield* admit(id)
      yield* tell(id, undefined)

      return stream
    }),
  )

/** The same as `guardStream`, and the device service's own calls (service participants) pass without a check. */
const guardServiceStream = <A, E, R>(id: string, stream: Stream.Stream<A, E, R>): Stream.Stream<A, E | DeviceCockpitPersonOnly, R> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const { participant } = yield* CurrentInvocation

      if (participant.kind === 'service') return stream

      yield* admit(id)
      yield* tell(id, undefined)

      return stream
    }),
  )

/**
 * The Device panel's person gate: the page handler guards every call through the three guards, by operation id. `stepIds` lists
 * every id that has a step, for the test that checks each device operation has one.
 */
export const DevicePersonGate = { guardUnary, guardStream, guardServiceStream, stepIds: Object.keys(pageSteps) } as const
