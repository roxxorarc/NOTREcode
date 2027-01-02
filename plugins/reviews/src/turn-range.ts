import { Schema } from 'effect'

/**
 * Which checkpoints one turn of a thread lies between: the one its run took before it began, and the one the next turn
 * took, or the files as they are now. The server reads the diff between them and the Changes panel marks the turns that
 * have none, so both ask here.
 */

/** A checkpoint as `checkpoints.list` answers it, read by operation id: the checkpoints plugin stays optional. */
export const TurnCheckpoint = Schema.Struct({ id: Schema.String, messageSeq: Schema.Int, runId: Schema.NullOr(Schema.String) })
type TurnCheckpoint = typeof TurnCheckpoint.Type

/** What a turn of `threads.turns` is read for here. */
interface Turn {
  readonly seq: number
  readonly label: string
  readonly work?: unknown
}

type TurnRange =
  | {
      readonly _tag: 'Range'
      readonly turn: Turn
      readonly number: number
      readonly from: string
      /** The checkpoint it ends at, or `now`. */
      readonly until: string
      /** The numbers of the turns after it that took no checkpoint: their changes cannot be told from this one's. */
      readonly also: ReadonlyArray<number>
    }
  | { readonly _tag: 'NoCheckpoint'; readonly turn: Turn; readonly number: number }
  | { readonly _tag: 'Unanswered'; readonly turn: Turn; readonly number: number }
  | { readonly _tag: 'Unknown' }

/**
 * Each turn's first checkpoint, in the turns' order. One a person took counts only on the turn's own message: later in
 * the turn, the files already hold a part of its work.
 */
const startsOf = (turns: ReadonlyArray<Turn>, checkpoints: ReadonlyArray<TurnCheckpoint>): ReadonlyArray<string | undefined> => {
  const oldest = [...checkpoints].sort((left, right) => left.messageSeq - right.messageSeq)
  return turns.map(({ seq }, index) => {
    const next = turns[index + 1]?.seq ?? Number.POSITIVE_INFINITY
    return oldest.find(each => each.messageSeq >= seq && each.messageSeq < next && (each.runId !== null || each.messageSeq === seq))?.id
  })
}

/** `turn` is the seq of the message that opened it, or `last`: the newest one something answered. */
const rangeOf = (input: { readonly turns: ReadonlyArray<Turn>; readonly checkpoints: ReadonlyArray<TurnCheckpoint>; readonly turn: string }): TurnRange => {
  const { turns } = input
  const answered = turns.findLastIndex(each => each.work !== null)
  const newest = answered === -1 ? turns.length - 1 : answered
  const at = input.turn === 'last' ? newest : turns.findIndex(each => String(each.seq) === input.turn)
  const turn = turns[at]
  if (turn === undefined) return { _tag: 'Unknown' }
  const starts = startsOf(turns, input.checkpoints)
  const from = starts[at]
  if (from === undefined) return { _tag: turn.work === null ? 'Unanswered' : 'NoCheckpoint', turn, number: at + 1 }
  const end = starts.findIndex((start, index) => index > at && start !== undefined)
  const also = turns.flatMap((each, index) => (index > at && (end === -1 || index < end) && each.work !== null ? [index + 1] : []))

  return { _tag: 'Range', turn, number: at + 1, from, until: starts[end] ?? 'now', also }
}

export class TurnRanges {
  static readonly of = rangeOf
  static readonly starts = startsOf
}
