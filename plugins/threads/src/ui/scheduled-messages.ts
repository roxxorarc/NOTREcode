import type { Html } from '@effect/ui/html'
import { RunWaits } from '@notrecode/runs/follow-contracts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { css } from '@notrecode/design/css'
import { classes } from '@notrecode/web-plugin/design'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { stackBanner, stackCard, stackReadable, stackText } from '@notrecode/web-plugin/stack-card'
import { Schema } from 'effect'
import type { QueueChange } from './queue-change.ts'
import type { QueueEntry } from './queue-outbox.ts'
import type { SteerStatus } from './timeline.ts'
import { uploadingWords } from './uploading.ts'

/**
 * The messages a person scheduled with Send later, on a card of their own above the composer: each with its words, what
 * it carries, its time, and Edit, Send now and Cancel. The card stays in sight while the Status box is folded, since what
 * it holds goes out by itself. The queue's part reads the rows (`agent.queue.list`) and hands them to the panel.
 */

/** One scheduled message as the queue's part read it. */
export const ScheduledRow = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  /** When it is sent, ms since the epoch. */
  sendAt: Schema.Number,
  /** The person who scheduled it, null for the reader's own. */
  from: Schema.NullOr(Schema.String),
  /** What it carries besides its words ("1 image · 2 files"), `''` for nothing. */
  carries: Schema.String,
})
export type ScheduledRow = typeof ScheduledRow.Type

const farAhead = 300 * 24 * 60 * 60 * 1000

/** The local time a message is sent: the clock today, the day too when it is another one, the year too when it is far. */
const clock = (at: number): string => {
  const now = WallClock.currentTimeMillis()
  const said = RunWaits.clock({ at, now })
  return at - now > farAhead ? `${said} ${String(new Date(at).getFullYear())}` : said
}

const styles = {
  card: css.class({ display: 'flex', flexDirection: 'column' }),
  /** Some rows in sight, the rest by scrolling: many of them never push the composer off a phone. */
  list: css.class({ margin: 0, padding: 0, listStyle: 'none', overflowY: 'auto', maxHeight: '148px', phone: { maxHeight: '192px' } }),
  row: css.class({
    display: 'flex',
    alignItems: 'flex-start',
    boxSizing: 'border-box',
    columnGap: 1,
    minHeight: '36px',
    paddingBlock: 0.5,
    paddingInline: 1.25,
    fontSize: 'sm',
    color: 'fg',
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  icon: css.class({ flex: 'none', color: 'fg-muted', marginTop: 0.75 }),
  /** One line while the words keep 280 px of it, else the words on the first and the rest under them. */
  body: css.class({ display: 'flex', flex: 1, minWidth: 0, flexWrap: 'wrap', alignItems: 'center', columnGap: 1 }),
  /** 28 px at this size, the height of the buttons beside it. */
  text: css.class({ flex: '999 1 280px', lineHeight: 2.154 }),
  rest: css.class({ display: 'flex', alignItems: 'center', columnGap: 1, minWidth: 0, flex: '1 1 auto' }),
  /** The time, who scheduled it and what it carries. */
  about: css.class({
    display: 'flex',
    flex: 1,
    flexWrap: 'wrap',
    columnGap: 1,
    minWidth: 0,
    color: 'fg-muted',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
  }),
  actions: css.class({ display: 'flex', flex: 'none', alignItems: 'center', gap: 0.75, phone: { minHeight: 'tap' }, touch: { minHeight: 'tap' } }),
  reason: css.class({ flex: '0 0 100%', margin: 0, fontSize: 'xs', color: 'danger-ink' }),
}

/** What the row of a message this page pressed says until the server holds it. */
const pendingWords = (entry: Pick<QueueEntry, 'state' | 'sendAt' | 'uploading'>): string => {
  switch (entry.state) {
    case 'queued':
      return `Sends ${clock(entry.sendAt ?? 0)}`
    case 'checking':
      return 'Checking whether it was scheduled…'
    case 'unconfirmed':
      return 'Not confirmed: it may not be scheduled'
    case 'sending':
      return entry.uploading === null ? 'Scheduling…' : uploadingWords(entry.uploading)
  }
}

interface ScheduledCard<M> {
  readonly key: string
  readonly rows: ReadonlyArray<ScheduledRow>
  /** The scheduled messages this page pressed and no read holds yet. */
  readonly pending: ReadonlyArray<QueueEntry>
  /** The Send now pressed on each row, by its id. */
  readonly sends: Readonly<Record<string, SteerStatus>>
  /** The person may send into the thread now, not only queue. */
  readonly maySend: boolean
  readonly onChange: (id: string, change: QueueChange) => M
  /** An unconfirmed one scheduled again, put back in the box, or forgotten. */
  readonly onAgain: (id: string) => M
  readonly onTakeBack: (id: string) => M
  readonly onDiscard: (id: string) => M
}

/** The card, or null while nothing is scheduled. */
const card = <M>(h: Html.H<M>, input: ScheduledCard<M>) => {
  const read = new Set(input.rows.map(row => row.id))
  const pending = input.pending.filter(entry => entry.sendAt !== null && !read.has(entry.id))
  if (input.rows.length === 0 && pending.length === 0) return null
  const button = (part: string, words: string, about: string, message: M) =>
    h.button
      .attr('type', 'button')
      .class(stackBanner.button)
      .attr('data-scheduled-action', part)
      .attr('aria-label', `${words}: ${about.slice(0, 80)}`)
      .on('click', message)
      .children(words)
  const icon = h.span.class(classes(iconMasks.clock, styles.icon)).attr('aria-hidden', 'true')
  const words = (text: string) =>
    h.span
      .class(classes(stackText, styles.text))
      .attrs(stackReadable(text))
      .children(text === '' ? 'No words' : text)
  const rows = input.rows.map(row => {
    const send = input.sends[row.id]
    const going = send?.taking !== undefined
    const when = `Sends ${clock(row.sendAt)}`
    return h.li
      .key(row.id)
      .class(styles.row)
      .attr('data-scheduled', row.id)
      .children(
        icon,
        h.div.class(styles.body).children(
          words(row.text),
          h.span.class(styles.rest).children(
            h.span.class(styles.about).children(
              h.span
                .attr('data-part', 'scheduled-time')
                .attr('role', going ? 'status' : undefined)
                .children(going ? 'Sending…' : when),
              row.from !== null && h.span.children(`by ${row.from}`),
              row.carries !== '' && h.span.children(row.carries),
            ),
            !going &&
              h.span
                .class(styles.actions)
                .children(
                  button('edit', 'Edit', row.text, input.onChange(row.id, { _tag: 'Edit' })),
                  input.maySend && button('send', 'Send now', row.text, input.onChange(row.id, { _tag: 'SendNow' })),
                  button('cancel', 'Cancel', row.text, input.onChange(row.id, { _tag: 'Remove' })),
                ),
          ),
          send?.refused !== undefined && h.p.class(styles.reason).attr('role', 'alert').children(send.refused),
        ),
      )
  })
  const waiting = pending.map(entry =>
    h.li
      .key(`pending:${entry.id}`)
      .class(styles.row)
      .attr('data-scheduled-pending', entry.state)
      .children(
        icon,
        h.div
          .class(styles.body)
          .children(
            words(entry.text),
            h.span
              .class(styles.rest)
              .children(
                h.span.class(styles.about).attr('role', 'status').children(pendingWords(entry)),
                entry.state === 'unconfirmed' &&
                  h.span
                    .class(styles.actions)
                    .children(
                      button('again', 'Schedule again', entry.text, input.onAgain(entry.id)),
                      button('edit', 'Edit', entry.text, input.onTakeBack(entry.id)),
                      button('cancel', 'Cancel', entry.text, input.onDiscard(entry.id)),
                    ),
              ),
          ),
      ),
  )
  return h.div
    .key(input.key)
    .class(classes(stackCard, styles.card))
    .attr('data-part', 'scheduled-messages')
    .children(
      h.ul
        .class(styles.list)
        .attr('aria-label', 'Scheduled messages')
        .children(...rows, ...waiting),
    )
}

export const ScheduledMessages = { clock, card } as const
