import type { Message } from '@notrecode/threads/contracts'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { Schema } from 'effect'

/**
 * One change of a plugin's own summary, the time as epoch millis: every reader writes it in its own zone and clock style
 * (`TextKit.clock`), never the writer's.
 */
export const PanelChange = Schema.Struct({
  /** What happened, in the contributing plugin's own words: "Sam ticked jacket". */
  text: Schema.String,
  /** When it happened; absent from a row that names no time ("and 2 more changes"). */
  at: Schema.optionalKey(Schema.Number),
})

/** What a plugin wrote of a panel's changes: a heading that counts them, then a row per change. */
export const PanelSummary = Schema.Struct({
  /** How many changes the heading counts. */
  count: Schema.Int,
  /** What the heading counts from; absent when it counts every change. */
  since: Schema.optionalKey(Schema.Number),
  rows: Schema.Array(PanelChange),
})

/**
 * The part the loop's context reminder carries beside its `<system-reminder>` text, as a person reads it. Kinds stay
 * strings: this module is what a view loads, so it does not import the loop's contracts (the page loads those at boot).
 */
const ContextDelta = Schema.Struct({
  agent: Schema.String,
  changed: Schema.Array(Schema.Struct({ kind: Schema.String, key: Schema.String, text: Schema.String, summary: Schema.optionalKey(PanelSummary) })),
  removed: Schema.Array(Schema.Struct({ kind: Schema.String, key: Schema.String })),
})
type ContextDelta = typeof ContextDelta.Type

/** A plugin's own summary in the reader's words: "2 changes since 9:30", the time at `now`'s zone and clock style. */
const headingOf = (summary: typeof PanelSummary.Type, now: number): string =>
  `${TextKit.plural({ count: summary.count, one: 'change' })}${
    summary.since === undefined ? '' : ` since ${TextKit.clock({ at: summary.since, now })}`
  }`

/** One entry in a person's words: what changed, without the plugin's bookkeeping, and without a summary's heading. */
const labelOf = (entry: { readonly kind: string; readonly key: string }): string => {
  if (entry.kind === 'skill-loaded') return `skill ${entry.key}`
  if (entry.kind === 'child-settled') return `subagent ${entry.key}`
  if (entry.kind === 'file-changed' || entry.kind === 'mention') return entry.key
  if (entry.kind === 'host-resumed') return 'host resumed after sleep'
  // The key holds ids nobody reads; one label stands for every panel.
  if (entry.kind === 'shared-panel') return 'shared panel'
  if (entry.kind === 'instructions') return entry.key === 'agent' ? 'agent instructions' : `instructions ${entry.key}`
  return entry.kind
}

/** What an entry is called in a person's words: the heading of a plugin's own summary, or the label of its kind. */
const nameOf = (
  entry: { readonly kind: string; readonly key: string; readonly summary?: typeof PanelSummary.Type | undefined },
  now: number,
): string => (entry.summary === undefined ? labelOf(entry) : headingOf(entry.summary, now))

/** The labels of a delta, once each, in order. */
const labelsOf = (delta: ContextDelta, now: number): ReadonlyArray<string> =>
  [...new Set([...delta.changed, ...delta.removed].map(entry => nameOf(entry, now)))]

/**
 * How a person reads the loop's context reminder: one quiet "Context updated · skill release-notes" line, never its
 * raw reminder text, the times of a plugin's summary written at `now`'s zone and clock style. The web timeline
 * (`ui/context-row`) and the terminal draw it from the part.
 */
export class ContextReminder {
  static readonly partKind = 'agent-loop.context-injection'
  static readonly Delta = ContextDelta
  static readonly headingOf = headingOf
  static readonly labelOf = labelOf
  /**
   * The quiet line a message stands for when it is the reminder (it carries the part), `undefined` for any other message;
   * `Context updated` alone when the part's data is not a delta. A plugin's summary reads as its heading, the line a
   * terminal has room for; the rows under it are the page's.
   */
  static readonly lineFor = (parts: Message['parts'], now: number): string | undefined => {
    const part = parts.find(each => each._tag === 'Extension' && each.kind === ContextReminder.partKind)
    if (part?._tag !== 'Extension') return undefined
    const delta = Schema.decodeUnknownOption(ContextDelta)(part.data)
    const labels = delta._tag === 'Some' ? labelsOf(delta.value, now) : []
    return labels.length === 0 ? 'Context updated' : `Context updated · ${labels.join(', ')}`
  }
}
