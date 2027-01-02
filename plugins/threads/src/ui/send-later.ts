import { UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Dialog } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { closeButton, dialogClasses } from '@notrecode/web-plugin/dialog-chrome'
import { panelClasses } from '@notrecode/web-plugin/panel'
import { Schema } from 'effect'
import { LaterTimes } from './later-times.ts'
import { ScheduledMessages } from './scheduled-messages.ts'

/**
 * Send later: when the message in the composer is sent. A quick choice schedules at once; the field takes any other time,
 * in the time zone of the person's browser, which the dialog names. It answers a time and changes nothing itself.
 */

const LaterProps = Schema.Struct({
  /** Names its DOM ids: one per open dialog. */
  id: Schema.String,
  /** The time the field starts at (a scheduled message taken back to edit); null for an hour from now. */
  at: Schema.NullOr(Schema.Number),
})

export const LaterEvents = UiSchema.TaggedEnum({ Picked: { sendAt: Schema.Number }, Closed: {} })

const LaterMessage = UiSchema.TaggedEnum({
  Typed: { value: Schema.String },
  Chose: { at: Schema.Number },
  Submitted: {},
  Cancelled: {},
})

const LaterModel = Schema.Struct({
  /** When the dialog opened: its choices keep the times it showed. */
  now: Schema.Number,
  value: Schema.String,
  problem: Schema.String,
})

const styles = {
  choices: css.class({ display: 'flex', flexDirection: 'column', gap: 0.75 }),
  choice: css.class({ justifyContent: 'space-between', width: '100%', minHeight: '36px' }),
  time: css.class({ color: 'fg-muted', fontWeight: 'normal', fontVariantNumeric: 'tabular-nums' }),
  form: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5, margin: 0, minWidth: 0 }),
  note: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm' }),
  problem: css.class({ margin: 0, minHeight: '20px', color: 'danger-ink', fontSize: 'sm' }),
}

const LaterDef = Html.component({ name: 'SendLater', props: LaterProps, model: LaterModel, message: LaterMessage, events: LaterEvents })

export const SendLater = LaterDef.make({
  init: $ => {
    const now = WallClock.currentTimeMillis()
    const kept = $.props.at !== null && $.props.at > now ? $.props.at : now + 60 * 60 * 1000
    return $.set({ now, value: LaterTimes.field(kept), problem: '' })
  },
  update: {
    Typed: ($, { value }) => $.evolve({ value, problem: '' }),
    Chose: ($, { at }) => $.emit(LaterEvents.Picked({ sendAt: at })),
    Submitted: $ => {
      const read = LaterTimes.read($.model.value, WallClock.currentTimeMillis())
      return 'problem' in read ? $.evolve({ problem: read.problem }) : $.emit(LaterEvents.Picked({ sendAt: read.at }))
    },
    Cancelled: $ => $.emit(LaterEvents.Closed()),
  },
  view: (h, model) => {
    const problemId = `${h.props.id}-problem`
    const zoneId = `${h.props.id}-zone`
    return Dialog(h, {
      key: h.props.id,
      props: { open: true, id: h.props.id },
      onEmit: { RequestedOpen: () => undefined, RequestedClose: () => LaterMessage.Cancelled(), Settled: () => undefined },
      view: dialog =>
        h.div.attr('data-part', 'send-later').children(
          dialog.portal(h.dialog)?.children(
            dialog.backdrop(h.div.class(dialogClasses.backdrop)),
            dialog.viewport(h.div.class(dialogClasses.layer)).children(
              dialog.popup(h.div.class(dialogClasses.sheet)).children(
                h.div
                  .class(dialogClasses.head)
                  .children(dialog.title(h.h2.class(dialogClasses.title)).children('Send later'), closeButton(h, { onPress: LaterMessage.Cancelled() })),
                h.div.class(styles.choices).children(
                  ...LaterTimes.choices(model.now).map((choice, index) => {
                    const button = h.button
                      .attr('type', 'button')
                      .class(`${buttonClasses.secondarySm} ${styles.choice}`)
                      .attr('data-later-choice', choice.id)
                      .on('click', LaterMessage.Chose({ at: choice.at }))
                      .children(choice.label, h.span.class(styles.time).children(ScheduledMessages.clock(choice.at)))
                    return index === 0 ? dialog.initialFocus(button) : button
                  }),
                ),
                h.form
                  .class(styles.form)
                  .attr('novalidate', '')
                  .on('submit', () => LaterMessage.Submitted())
                  .children(
                    h.label.class(panelClasses.field).children(
                      'Date and time',
                      h.input
                        .class(panelClasses.input)
                        .attr('type', 'datetime-local')
                        .attr('data-part', 'later-time')
                        .attr('min', LaterTimes.field(model.now))
                        .attr('aria-invalid', String(model.problem !== ''))
                        .attr('aria-describedby', `${zoneId} ${problemId}`)
                        .value(model.value)
                        .on('input', ({ value }) => LaterMessage.Typed({ value })),
                    ),
                    h.p.class(styles.note).attr('id', zoneId).children(`Your time zone: ${LaterTimes.zone()}. It is sent also when this page is closed.`),
                    h.p.class(styles.problem).attr('id', problemId).attr('data-part', 'later-problem').attr('aria-live', 'polite').children(model.problem),
                    h.div
                      .class(dialogClasses.actions)
                      .children(
                        h.button.attr('type', 'button').class(buttonClasses.secondarySm).on('click', LaterMessage.Cancelled()).children('Cancel'),
                        h.button.attr('type', 'submit').class(buttonClasses.primarySm).children('Schedule'),
                      ),
                  ),
              ),
            ),
          ),
        ),
    })
  },
})
