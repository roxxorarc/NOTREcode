import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { classes, truncate } from '@notrecode/web-plugin/design'
import { foldLine } from '@notrecode/web-plugin/fold-line'
import { stackIcons } from '@notrecode/web-plugin/stack-card'
import { Clock, Effect, Option, Schema } from 'effect'
import { ContextReminder } from '../context-reminder.ts'
import { PanelChange } from '../panel-summary.ts'

/**
 * The reminder the loop posts its agent when its runtime context changed (a skill loaded, a file changed, the time):
 * drawn from its `agent-loop.context-injection` part (`timeline.part:agent-loop.context-injection`) in place of its
 * `<system-reminder>` text, as one quiet closed row, "Context updated · skill release-notes", the way DSH and Claude Code
 * keep system reminders out of the conversation. Open, each entry in a person's words; an entry that came with a summary
 * of its own ("2 changes since 9:30", then "Sam ticked jacket · 9:12") keeps the agent's text behind a closed fold, and a
 * row that says that heading in its header opens on the changes under it. A change is two levels: who did what at the
 * colour a person reads a line in, and the time after it a level quieter, so the record is read at a glance.
 *
 * The times travel as epoch millis (the heading's `since` and each row's `at`), so this row writes them in the page's own
 * zone and clock style, as every other clock time of the page (`web.clockStyle`, `TextKit`).
 *
 * Everything it draws travels with the slot (`IslandParams`: the part's `data`): it reads nothing.
 */

const decodeDelta = Schema.decodeUnknownOption(Schema.fromJsonString(ContextReminder.Delta))
const labelOf = ContextReminder.labelOf

/**
 * One entry: what a person reads first (a plugin's own summary, or the label of its kind), the rows of the changes, and
 * the text the agent read. A summary stands for the agent's text, so that text opens in a fold of its own, closed until
 * somebody asks for it.
 */
const Entry = Schema.Struct({
  /** A plugin's own heading ("2 changes since 9:30"), or the label of the entry's kind. */
  label: Schema.String,
  /** One row per change of a plugin's own summary, the time of each as epoch millis for this page to write. */
  rows: Schema.Array(PanelChange),
  text: Schema.String,
  folded: Schema.optional(Schema.Boolean),
})

export const ContextRowMessage = UiSchema.TaggedEnum({
  Loaded: { entries: Schema.Array(Entry), now: Schema.Number },
  Toggled: {},
})

/** The part's entries in a person's words; none for a part it cannot read, which still draws the quiet row. */
const entriesOf = (data: string, now: number): ReadonlyArray<typeof Entry.Type> =>
  Option.match(decodeDelta(data), {
    onNone: () => [],
    onSome: delta => [
      ...delta.changed.map(entry =>
        entry.summary === undefined
          ? { label: labelOf(entry), rows: [], text: entry.text }
          : { label: ContextReminder.headingOf(entry.summary, now), rows: entry.summary.rows, text: entry.text, folded: true },
      ),
      ...delta.removed.map(entry => ({ label: labelOf(entry), rows: [], text: 'No longer supplied.' })),
    ],
  })

/** The part this row stands for, from the slot's params: decoded once, at mount, with the clock the times are written at. */
export class ReadContext extends Command.Service<ReadContext>()('context-row/Read', { args: {}, success: ContextRowMessage }) {
  static readonly entriesOf = entriesOf
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams

      return () => Effect.map(Clock.currentTimeMillis, now => ContextRowMessage.Loaded({ entries: entriesOf(params['data'] ?? '', now), now }))
    }),
  )
}

const styles = {
  head: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    maxWidth: '100%',
    minHeight: '28px',
    marginLeft: '-1',
    paddingBlock: 0.25,
    paddingInline: 1,
    border: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg-muted' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    '& > [data-part="context-chevron"]': { flex: 'none', width: '14px', height: '14px', transform: 'rotate(90deg)' },
    /**
     * Open, the words take a second line and the row grows under its own first one: the chevron keeps to that line
     * instead of the middle of the block, its 4 px nudge centring 14 px on the 20.8 px line of an `sm` text.
     */
    '&[aria-expanded="true"]': { alignItems: 'flex-start' },
    '&[aria-expanded="true"] > [data-part="context-chevron"]': { transform: 'rotate(-90deg)', marginTop: 0.5 },
    phone: { minHeight: 'tap' },
  }),
  /**
   * A title that takes the room it has: open, it is the one place a one-entry row's summary is written, so it wraps, and
   * the second line is balanced rather than left with one word such as the revision number.
   */
  title: css.class({ minWidth: 0, overflowWrap: 'anywhere', textWrap: 'pretty' }),
  body: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    marginTop: 0.5,
    marginBottom: 1,
    $raw: { marginLeft: '6px' },
    paddingLeft: 2,
    borderLeftWidth: '1px',
    borderLeftStyle: 'solid',
    borderLeftColor: 'border',
  }),
  label: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs', fontWeight: 'medium' }),
  /**
   * One change under the heading of a summary: who did what, one line each, at the colour a person reads a line in, and
   * when, a level quieter (`when`) so the two parts of the record never weigh the same.
   */
  row: css.class({ margin: 0, color: 'fg', fontSize: 'xs' }),
  when: css.class({ color: 'fg-subtle' }),
  raw: css.class({ display: 'flex', flexDirection: 'column', minWidth: 0 }),
  text: css.class({
    maxHeight: '320px',
    margin: 0,
    overflow: 'auto',
    color: 'fg-muted',
    fontFamily: 'mono',
    fontSize: 'xs',
    lineHeight: 'normal',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  }),
}

/**
 * A change row as its two levels: who did what, then when. The words are the ones the plugin wrote (the same line the
 * agent read), and the time comes from the row's own `at`, written here in the page's clock style.
 */
const levelsOf = (row: typeof PanelChange.Type, now: number): ReadonlyArray<string> =>
  row.at === undefined ? [row.text] : [row.text, ` · ${TextKit.clock({ at: row.at, now })}`]

const ContextRowModel = Schema.Struct({ entries: Schema.Array(Entry), open: Schema.Boolean, now: Schema.Number })

const Def = Html.component({ name: 'ContextUpdated', model: ContextRowModel, message: ContextRowMessage, events: IslandEvents })

export const ContextRowNoDeps = Def.make({
  init: $ => $.set({ entries: [], open: false, now: 0 }).run(ReadContext.make()),
  update: {
    Loaded: ($, { entries, now }) => $.evolve({ entries, now }),
    Toggled: $ => $.evolve({ open: !$.model.open }),
  },
  view: (h, model) => {
    const labels = [...new Set(model.entries.map(entry => entry.label))].join(', ')
    // Whether the body may keep the heading: a row of one entry already says it in its header.
    const alone = model.entries.length === 1
    /** The lines of one entry: its heading, then one row per change, the act at the row's colour and the time quieter. */
    const linesOf = (entry: typeof Entry.Type, index: number) => {
      // A row of one entry already says that entry's heading in its header, so its body gives the changes alone.
      const headed = !(alone && entry.folded === true)
      return [
        ...(headed ? [h.p.key(`head:${index}`).class(styles.label).children(entry.label)] : []),
        ...entry.rows.map((row, at) =>
          h.p
            .key(`line:${index}:${at}`)
            .class(styles.row)
            .children(
              ...levelsOf(row, model.now).map((level, which) =>
                which === 0
                  ? h.span.key(`level:${index}:${at}:act`).children(level)
                  : h.span.key(`level:${index}:${at}:when`).class(styles.when).children(level),
              ),
            ),
        ),
      ]
    }
    return h.div.attr('data-context-updated', String(model.entries.length)).children(
      h.button
        .attr('type', 'button')
        .class(styles.head)
        .attr('data-part', 'context-updated')
        .attr('aria-expanded', model.open ? 'true' : 'false')
        .attr('aria-label', labels === '' ? 'Context updated' : `Context updated: ${labels}`)
        .on('click', ContextRowMessage.Toggled())
        .children(
          // Open, the header is the one place a one-entry row's summary is written, so it wraps rather than cut its end;
          // closed, it stays the one line that ends in an ellipsis.
          h.span
            .class(model.open ? styles.title : classes(styles.title, truncate))
            .attr('data-part', 'context-title')
            .children(labels === '' ? 'Context updated' : `Context updated · ${labels}`),
          h.span.class(stackIcons.chevron).attr('data-part', 'context-chevron').attr('aria-hidden', 'true'),
        ),
      model.open
        ? h.div
            .class(styles.body)
            .attr('data-part', 'context-updated-body')
            .children(
              ...model.entries.flatMap((entry, index) => [
                ...linesOf(entry, index),
                entry.folded === true
                  ? h.details
                      .key(`text:${index}`)
                      .class(styles.raw)
                      .attr('data-part', 'context-updated-raw')
                      .children(foldLine(h, 'What the agent read'), h.pre.class(styles.text).attr('tabindex', '0').children(entry.text))
                  : h.pre.key(`text:${index}`).class(styles.text).attr('tabindex', '0').children(entry.text),
              ]),
            )
        : h.div.attr('data-part', 'context-updated-body').attr('hidden', ''),
    )
  },
})

/** Each row reads its own slot's params (`local`): a shared layer would read the first row's for all. */
export const ContextRow = ContextRowNoDeps.pipe(Component.provide([ReadContext.layer], { local: true }))

export default { component: ContextRow, events: IslandEvents } satisfies IslandModule
