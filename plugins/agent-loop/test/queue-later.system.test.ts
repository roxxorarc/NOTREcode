import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path } from 'effect'
import {
  desktop,
  fill,
  liveTimeout,
  openSession,
  phone,
  platform,
  press,
  seeAttached,
  seeCount,
  seeGone,
  seeText,
  seeVisible,
} from '@notrecode/web-plugin/testing'

/**
 * Send later, as a person uses it: by keyboard or from the composer's ⋯ menu, a quick choice or a date and time; the
 * message and its picture leave the box and wait on their own card above it, also after the page was closed, with Edit,
 * Send now and Cancel. That it goes out at its time, once, and after a restart is `queue-scheduled.test.ts`, on a clock
 * the test moves.
 *
 * `NOTRECODE_SCREENSHOTS=1` writes `send-later/{desktop,phone}-*.png`.
 */

const box = '#message-draft'
const dialog = 'dialog:has([data-later-choice])'
/** What of the open dialog has a box: its own element is only the layer's host. */
const choice = '[data-later-choice="hour"]'
const card = '[data-part="scheduled-messages"]'
const row = (text: string) => `[data-scheduled]:has-text("${text}")`
const act = (text: string, action: string) => `${row(text)} [data-scheduled-action="${action}"]`
const click = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).click())

const draftOf = (page: Page) => Effect.promise(() => page.evaluate(() => document.querySelector<HTMLTextAreaElement>('#message-draft')?.value ?? ''))

const pastePicture = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(async () => {
      const canvas = document.createElement('canvas')
      canvas.width = 240
      canvas.height = 150
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'))
      if (blob === null) throw new Error('no png')
      const transfer = new DataTransfer()
      transfer.items.add(new File([blob], 'chart.png', { type: 'image/png' }))
      document.querySelector<HTMLTextAreaElement>('#message-draft')?.focus()
      document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true }))
    }),
  )

const fromMenu = (page: Page) =>
  Effect.gen(function* () {
    yield* click(page, '#composer-more')
    yield* click(page, '[data-more-entry="agent-loop.later"]')
    yield* seeVisible(page, choice, 10_000)
  })

/** Tomorrow at 9:05 on the page's own clock, as the field holds it. */
const tomorrow = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      // oxlint-disable-next-line notrecode/no-wall-clock-in-tests -- runs inside the page, where WallClock is not loaded: the server refuses a time that passed
      const day = new Date()
      day.setDate(day.getDate() + 1)
      const two = (value: number) => String(value).padStart(2, '0')
      return `${day.getFullYear()}-${two(day.getMonth() + 1)}-${two(day.getDate())}T09:05`
    }),
  )

describe('web: a message sent later', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'waits above the composer with its time and its picture, and can be edited, sent now or cancelled, on a wide page and a phone',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const { open, paths, pageErrors } = yield* openSession(JSON.stringify([{ text: ['Hi.'] }, { text: ['Notes started.'] }]), {
            artifacts: path.join(import.meta.dirname, '..', 'artifacts'),
          })
          yield* fs.makeDirectory(path.join(paths.artifacts, 'send-later'), { recursive: true })
          const page = yield* open(desktop)
          yield* fill(page, box, 'First question')
          yield* press(page, box, 'Enter')
          yield* seeText(page, '#messages', 'Hi.')

          // By keyboard, with a picture: nothing leaves before a time is chosen.
          yield* fill(page, box, 'start the release notes')
          yield* pastePicture(page)
          yield* seeAttached(page, '#attachment-tray [data-part="pending-file"] img')
          yield* press(page, box, 'Control+Shift+Enter')
          yield* seeVisible(page, choice, 10_000)
          yield* paths.shoot(page, 'send-later/desktop-01-dialog.png')
          yield* Effect.promise(() => page.keyboard.press('Escape'))
          yield* seeGone(page, choice)
          assert.include(yield* draftOf(page), 'start the release notes', 'a closed dialog changes nothing')

          yield* press(page, box, 'Control+Shift+Enter')
          yield* click(page, '[data-later-choice="hour"]')
          yield* seeText(page, row('start the release notes'), '1 image')
          assert.strictEqual(yield* draftOf(page), '')
          yield* seeCount(page, '#attachment-tray [data-part="pending-file"]', 0)
          assert.notInclude(yield* Effect.promise(() => page.locator('#messages').innerText()), 'release notes', 'nothing is posted yet')
          yield* paths.shoot(page, 'send-later/desktop-02-scheduled.png')

          // The server holds it: the page can go and come back.
          yield* Effect.promise(() => page.reload())
          yield* seeText(page, row('start the release notes'), 'Sends ')

          // Edit puts the words and the picture back; the menu asks for the time again, this time by the field.
          yield* click(page, act('start the release notes', 'edit'))
          yield* seeGone(page, card)
          yield* seeAttached(page, '#attachment-tray [data-part="pending-file"] img')
          assert.include(yield* draftOf(page), 'start the release notes')
          yield* fromMenu(page)
          const field = '[data-part="later-time"]'
          yield* fill(page, field, '2020-01-01T09:00')
          yield* click(page, `${dialog} button[type="submit"]`)
          yield* seeText(page, '[data-part="later-problem"]', 'That time has passed')
          yield* fill(page, field, yield* tomorrow(page))
          yield* click(page, `${dialog} button[type="submit"]`)
          yield* seeText(page, `${row('start the release notes')} [data-part="scheduled-time"]`, '9:05')

          // Two of them: Cancel takes one away for good, Send now posts the other at once.
          yield* fill(page, box, 'never mind this one')
          yield* press(page, box, 'Control+Shift+Enter')
          yield* click(page, '[data-later-choice="morning"]')
          yield* seeCount(page, '[data-scheduled]', 2)
          yield* click(page, act('never mind this one', 'cancel'))
          yield* seeCount(page, '[data-scheduled]', 1)
          yield* click(page, act('start the release notes', 'send'))
          yield* seeText(page, '#messages', 'start the release notes')
          yield* seeText(page, '#messages', 'Notes started.')
          yield* seeGone(page, card)

          yield* fill(page, box, 'ask Bea for the changelog of every plugin that changed since the last release, then check each link')
          yield* fromMenu(page)
          yield* click(page, '[data-later-choice="morning"]')
          yield* seeVisible(page, '[data-scheduled]', 10_000)
          const address = page.url()
          yield* Effect.promise(() => page.close())

          // The same thread on a phone.
          const small = yield* open(phone)
          yield* Effect.promise(() => small.goto(address))
          yield* seeVisible(small, '[data-scheduled]', 10_000)
          yield* paths.shoot(small, 'send-later/phone-01-scheduled.png')
          yield* fill(small, box, 'and the migration notes')
          yield* fromMenu(small)
          yield* paths.shoot(small, 'send-later/phone-02-dialog.png')
          const short = yield* Effect.promise(() =>
            small
              .locator(`${dialog} button, ${dialog} input`)
              .evaluateAll(controls => controls.filter(each => each.getBoundingClientRect().height < 44).map(each => each.textContent)),
          )
          assert.deepStrictEqual(short, [], 'every control is a finger tall')
          assert.isTrue(yield* Effect.promise(() => small.evaluate(() => document.documentElement.scrollWidth <= innerWidth)))
          yield* click(small, '[data-later-choice="hour"]')
          yield* seeCount(small, '[data-scheduled]', 2)
          // The row's buttons are drawn lower than a thumb needs; what counts is the height that answers it.
          const reach = yield* Effect.promise(() =>
            small.locator('[data-scheduled-action]').evaluateAll(buttons =>
              buttons.map(node => {
                node.scrollIntoView({ block: 'nearest' })
                const at = node.getBoundingClientRect()
                const middle = at.top + at.height / 2
                return Array.from({ length: 60 }, (_, step) => middle - 30 + step).filter(y =>
                  node.contains(document.elementFromPoint(at.left + at.width / 2, y)),
                ).length
              }),
            ),
          )
          assert.lengthOf(reach, 6)
          assert.isAtLeast(Math.min(...reach), 43, 'a thumb reaches every button of a row')
          yield* paths.shoot(small, 'send-later/phone-03-two.png')
          yield* Effect.promise(() => small.close())
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
