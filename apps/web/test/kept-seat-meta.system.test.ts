import { assert, describe, it } from '@effect/vitest'
import { desktop, openThreads, phone, platform, servedSession, shootInto, type Viewport } from '@notrecode/web-plugin/testing'
import type { Page } from '@playwright/test'
import { Effect, Path, Schema } from 'effect'

/**
 * A message's row of meta items (`timeline.message.meta`: its time, a Comment, who is reading here) holds the place of the
 * time, and only of the time, and only until the time is drawn (`kept-segments.ts`). It was held on every item that is not
 * the time, so a settled row kept the time's width for a Comment and for a reading mark that draw nothing — a gap that
 * stays, which `load-steady.system.test.ts` cannot see because a gap that stays moves nothing. A device that kept no
 * reading draws no seat at all. Both plugins are on in a `servedSession`'s profile, where a solo dev session leaves them
 * off.
 */

const Created = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))

/** The page is signed in and live; a miss says what the page drew instead. */
const connected = (page: Page) =>
  Effect.promise(() =>
    page
      .locator('#connection[data-status="connected"]')
      .waitFor({ state: 'attached', timeout: 60_000 })
      .catch(async (cause: unknown) => {
        const drew = await page
          .locator('body')
          .innerText({ timeout: 1_000 })
          .catch(() => 'unreadable')
        throw new Error(
          `waiting for a connected page: ${cause instanceof Error ? cause.message.split('\n')[0] : String(cause)} — page drew: ${drew.slice(0, 600)}`,
        )
      }),
  )

/** The thread is open: its rows, its row of meta items and the composer's own items are drawn. */
const openedThread = (page: Page, viewport: Viewport, title: string, threadId: string, time = true) =>
  Effect.gen(function* () {
    yield* openThreads(page, viewport)
    yield* Effect.promise(async () => {
      const row = page.locator('#threads li[data-thread]', { hasText: title })
      await row.waitFor({ state: 'attached', timeout: 30_000 })
      await row.locator('button').first().click()
      await page.locator(`[data-thread-panel="${threadId}"]`).waitFor({ state: 'attached', timeout: 30_000 })
    })
    yield* settled(page, time)
  })

/**
 * Everything the measurements read is drawn: a message's meta items (its time, unless the timestamps plugin is off) and the
 * composer row's … , its model chip and Send. Locators, never a sleep: each waits for its own element.
 */
const settled = (page: Page, time = true) =>
  Effect.gen(function* () {
    if (time) yield* Effect.promise(() => page.locator('#messages [data-part="timestamp"]').first().waitFor({ state: 'attached', timeout: 30_000 }))
    yield* Effect.promise(() =>
      page.locator('#messages [data-part="message-actions"] [data-slot-item]').first().waitFor({ state: 'attached', timeout: 30_000 }),
    )
    yield* Effect.promise(() => page.locator('[data-part="composer-bar-end"] [id^="model-chip"]').first().waitFor({ state: 'attached', timeout: 30_000 }))
    yield* Effect.promise(() => page.locator('[data-part="composer-bar-end"] #send').first().waitFor({ state: 'attached', timeout: 30_000 }))
    yield* Effect.promise(() => page.locator('[data-part="composer-bar-end"] [id^="composer-more"]').first().waitFor({ state: 'attached', timeout: 30_000 }))
  })

/** One message's action row as drawn: the seat it holds, each item's box, and the row's own left and width. */
const metaRow = (page: Page, text: string, touch = false) =>
  Effect.promise(async () => {
    const turn = page.locator('#messages [data-turn="user"]', { hasText: text }).first()
    await turn.scrollIntoViewIfNeeded()
    if (touch) await turn.tap()
    else await turn.hover()
    const row = turn.locator('[data-part="message-actions"]').first()
    await row.waitFor({ state: 'attached', timeout: 30_000 })
    return await turn.evaluate(node => {
      const actions = node.querySelector<HTMLElement>('[data-part="message-actions"]')
      const boxes = [...(actions?.children ?? [])].map(child => {
        const box = child.getBoundingClientRect()
        return {
          part: child.getAttribute('data-slot-item') ?? child.getAttribute('data-part') ?? '-',
          left: Math.round(box.left),
          width: Math.round(box.width),
        }
      })
      const token = actions?.getBoundingClientRect()
      const seat = node.querySelector<HTMLElement>('[data-kept-stamp]')?.getBoundingClientRect()
      return {
        boxes,
        left: Math.round(token?.left ?? 0),
        width: Math.round(token?.width ?? 0),
        stamp: getComputedStyle(node.closest('[data-thread-panel]') ?? node).getPropertyValue('--kept-stamp'),
        seat: seat === undefined ? 0 : Math.round(seat.width),
        times: node.querySelectorAll('[data-part="timestamp"]').length,
      }
    })
  })

/** The composer row's end as drawn: whether it is there, the items it must hold, each box, and the row's own left and width. */
const barRow = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      const bar = document.querySelector<HTMLElement>('[data-part="composer-bar-end"]')
      if (bar === null) return { found: false, parts: { more: false, chip: false, send: false }, items: [], left: 0, width: 0 }
      const box = bar.getBoundingClientRect()
      return {
        found: true,
        parts: {
          more: bar.querySelector('[id^="composer-more"]') !== null,
          chip: bar.querySelector('[id^="model-chip"]') !== null,
          send: bar.querySelector('#send') !== null,
        },
        items: [...bar.children].map(child => ({
          part: child.getAttribute('data-wb-body-loading') ?? child.getAttribute('data-part') ?? child.getAttribute('id')?.slice(0, 14) ?? child.tagName,
          width: Math.round(child.getBoundingClientRect().width),
          display: getComputedStyle(child).display,
        })),
        left: Math.round(box.left),
        width: Math.round(box.width),
      }
    }),
  )

describe('web: a kept reading holds the time’s place in a message row, and no other', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a settled row with a Comment is the width it drew with nothing kept, on a desktop and a phone, and so is the composer row',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const { call, loginLink, open } = yield* servedSession()
          const owner = (operation: string, body: Schema.Json) => call('owner', operation, body)
          const title = 'Kept seat'
          const theme = 'A message whose row settles.'
          const thread = Schema.decodeUnknownSync(Created)(yield* owner('threads.create', { title })).id
          yield* owner('messages.send', { thread, parts: [{ _tag: 'Text', text: theme }] })
          const shoot = shootInto({ directory: path.resolve(import.meta.dirname, '..', 'artifacts', 'pnthfrst-v5') })

          const page = yield* open(desktop, 'owner desktop')
          const link = yield* loginLink('owner')
          yield* Effect.promise(() => page.goto(link))
          yield* connected(page)
          yield* openedThread(page, desktop, title, thread)
          // Nothing kept: the row at the width its own items take.
          const plain = yield* metaRow(page, theme)
          const barPlain = yield* barRow(page)
          // The reload leaves the widths this device drew (`kept-segments.ts`, saved on `pagehide`): the seat is in play.
          yield* Effect.promise(() => page.reload())
          yield* connected(page)
          yield* settled(page)
          const kept = yield* metaRow(page, theme)
          const barKept = yield* barRow(page)
          yield* shoot(page, 'desktop-01-message-meta-kept.png')

          const small = yield* open(phone, 'owner phone')
          const smallLink = yield* loginLink('owner')
          yield* Effect.promise(() => small.goto(smallLink))
          yield* connected(small)
          yield* openedThread(small, phone, title, thread)
          const narrowPlain = yield* metaRow(small, theme, true)
          const narrowBarPlain = yield* barRow(small)
          yield* Effect.promise(() => small.reload())
          yield* connected(small)
          yield* settled(small)
          const narrowKept = yield* metaRow(small, theme, true)
          const narrowBarKept = yield* barRow(small)
          yield* shoot(small, 'phone-01-message-meta-kept.png')

          for (const [label, row] of [
            ['desktop', barPlain],
            ['desktop, a reading kept', barKept],
            ['phone', narrowBarPlain],
            ['phone, a reading kept', narrowBarKept],
          ] as const) {
            assert.isTrue(row.found, `the composer row's end is in the page (${label})`)
            assert.isTrue(row.parts.more, `the composer row holds … (${label})`)
            assert.isTrue(row.parts.chip, `the composer row holds the model chip (${label})`)
            assert.isTrue(row.parts.send, `the composer row holds Send (${label})`)
          }
          assert.isAtLeast(plain.boxes.length, 3, `the row holds the time, a Comment and Copy: ${JSON.stringify(plain.boxes)}`)
          assert.strictEqual(plain.seat, 0, `no reading kept, so the seat draws nothing: ${JSON.stringify(plain)}`)
          assert.strictEqual(plain.stamp.trim(), '0px', 'no reading is kept on this page yet')
          assert.notStrictEqual(kept.stamp.trim(), '0px', 'this device kept a reading, so the seat is in play')
          assert.deepStrictEqual(kept.boxes, plain.boxes, `a reading kept widens the time’s place, never a Comment’s: ${JSON.stringify({ plain, kept })}`)
          assert.strictEqual(kept.width, plain.width, 'the row is the width it drew with nothing kept')
          assert.deepStrictEqual(barKept.items, barPlain.items, `the composer row keeps the time’s place only: ${JSON.stringify({ barPlain, barKept })}`)
          assert.strictEqual(barKept.width, barPlain.width, `the composer row is the width it drew with nothing kept: ${JSON.stringify({ barPlain, barKept })}`)
          assert.notStrictEqual(narrowKept.stamp.trim(), '0px', 'the phone kept a reading of its own')
          assert.deepStrictEqual(
            narrowKept.boxes,
            narrowPlain.boxes,
            `a phone’s row keeps the time’s place only: ${JSON.stringify({ narrowPlain, narrowKept })}`,
          )
          assert.deepStrictEqual(
            narrowBarKept.items,
            narrowBarPlain.items,
            `a phone’s composer row keeps the time’s place only: ${JSON.stringify({ narrowBarPlain, narrowBarKept })}`,
          )
        }).pipe(Effect.scoped),
      300_000,
    )

    it.effect(
      'a device that kept no reading draws no seat, and a row whose time plugin is off has no leading gap',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const { call, loginLink, open } = yield* servedSession({ plugins: { timestamps: { enabled: false, config: {} } } })
          const owner = (operation: string, body: Schema.Json) => call('owner', operation, body)
          const title = 'No time'
          const theme = 'A message with no time beside its Comment.'
          const thread = Schema.decodeUnknownSync(Created)(yield* owner('threads.create', { title })).id
          yield* owner('messages.send', { thread, parts: [{ _tag: 'Text', text: theme }] })
          const page = yield* open(desktop, 'owner desktop')
          const link = yield* loginLink('owner')
          yield* Effect.promise(() => page.goto(link))
          yield* connected(page)
          yield* openedThread(page, desktop, title, thread, false)
          const row = yield* metaRow(page, theme)
          const shoot = shootInto({ directory: path.resolve(import.meta.dirname, '..', 'artifacts', 'pnthfrst-v5') })
          yield* shoot(page, 'desktop-02-no-time-no-seat.png')
          assert.strictEqual(row.times, 0, 'the timestamps plugin is off for this page')
          assert.strictEqual(row.stamp.trim(), '0px', 'this device kept no reading')
          assert.strictEqual(row.seat, 0, `the seat draws nothing: ${JSON.stringify(row)}`)
          assert.isAtLeast(row.boxes.length, 2, `the row holds a Comment and Copy: ${JSON.stringify(row.boxes)}`)
          assert.isAtMost(row.boxes[0]?.left ?? -1, row.left + 1, `the row has no leading gap: ${JSON.stringify(row)}`)
        }).pipe(Effect.scoped),
      300_000,
    )
  })
})
