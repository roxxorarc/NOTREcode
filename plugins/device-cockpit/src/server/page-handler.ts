/* oxlint-disable antislop/no-export-bag -- the page handler builders are shared by the device handler modules and the handler test kernel; a namespace class would only wrap them. */
import type { AnyOperation, OperationDef } from '@notrecode/kernel/operation'
import { Effect, Schema, Stream } from 'effect'
import type { DeviceCockpitOperationError } from '../domain/device-errors.ts'
import { DeviceInputInvalid } from '../domain/device-errors.ts'
import { DevicePersonGate } from './person-guard.ts'

export interface UnaryPageHandlerEntry<R = never> {
  readonly kind: 'unary'
  readonly operation: AnyOperation
  readonly invoke: (input: Schema.Json) => Effect.Effect<unknown, DeviceCockpitOperationError, R>
}

export interface StreamPageHandlerEntry<R = never> {
  readonly kind: 'stream'
  readonly operation: AnyOperation
  readonly stream: (input: Schema.Json) => Stream.Stream<unknown, DeviceCockpitOperationError, R>
}

export type PageHandlerEntry<R = never> = UnaryPageHandlerEntry<R> | StreamPageHandlerEntry<R>

type UnaryOperation<I, O> = OperationDef<I, O, DeviceCockpitOperationError, 'query' | 'mutation'>
type StreamingOperation<I, O> = OperationDef<I, O, DeviceCockpitOperationError, 'stream' | 'subscription'>

export const decodePageInput = <I>(
  operation: OperationDef<I, unknown, DeviceCockpitOperationError, 'query' | 'mutation' | 'stream' | 'subscription'>,
  input: unknown,
): Effect.Effect<I, DeviceInputInvalid> =>
  Schema.decodeUnknownEffect(operation.input)(input).pipe(Effect.mapError(() => new DeviceInputInvalid({ message: `Invalid input for ${operation.id}.` })))

/** A unary page call; `viewerOf` names the live session of a step that tells the owner once per session. */
export const unaryEntry = <I, O>(
  operation: UnaryOperation<I, O>,
  run: (input: I) => Effect.Effect<O, DeviceCockpitOperationError>,
  viewerOf?: (input: I) => string | undefined,
): UnaryPageHandlerEntry => ({
  kind: 'unary',
  operation,
  invoke: input => DevicePersonGate.guardUnary(operation.id, decodePageInput(operation, input), run, viewerOf),
})

export const streamEntry = <I, O>(
  operation: StreamingOperation<I, O>,
  run: (input: I) => Stream.Stream<O, DeviceCockpitOperationError>,
): StreamPageHandlerEntry => ({
  kind: 'stream',
  operation,
  stream: input => DevicePersonGate.guardStream(operation.id, Stream.unwrap(Effect.map(decodePageInput(operation, input), decoded => run(decoded)))),
})

export const serviceStreamEntry = <I, O>(
  operation: StreamingOperation<I, O>,
  run: (input: I) => Stream.Stream<O, DeviceCockpitOperationError>,
): StreamPageHandlerEntry => ({
  kind: 'stream',
  operation,
  stream: input => DevicePersonGate.guardServiceStream(operation.id, Stream.unwrap(Effect.map(decodePageInput(operation, input), decoded => run(decoded)))),
})
