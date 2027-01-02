import { RunWaits } from '@notrecode/runs/follow-contracts'
import { Option, Schema } from 'effect'
import { scheduledLateKind } from './follow-contracts.ts'

/**
 * A scheduled message (`agent.queue.add` with `sendAt`) the queue took only well after its time: every channel reads the
 * same line beside the person's words. It names no reason, since the queue knows the delay and not what caused it.
 */
const ScheduledLate = Schema.Struct({ sendAt: Schema.Finite })
const decodeLate = Schema.decodeUnknownOption(ScheduledLate)

/** The line for a message's parts, `at` being when it was sent; undefined for a message that went out in time. */
const lineOf = (message: {
  readonly at: number
  readonly parts: ReadonlyArray<{ readonly _tag: string; readonly kind?: string; readonly data?: unknown }>
}): string | undefined => {
  const part = message.parts.find(each => each._tag === 'Extension' && each.kind === scheduledLateKind)
  const late = part === undefined ? undefined : Option.getOrUndefined(decodeLate(part.data))
  if (late === undefined) return undefined

  return `Sent late: it was scheduled for ${RunWaits.clock({ at: late.sendAt, now: message.at })}`
}

export const ScheduledLates = { lineOf } as const
