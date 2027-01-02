import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { openSession, platform, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'
import { Console, Effect, FileSystem, Path, Schema } from 'effect'

/**
 * The wheel over a question card scrolls the thread (owner, ask z6m0rs69: "its sometimes hard to scroll if my cursor is on
 * a question content"). The card sits in the composer's dock, under the messages and not inside their scroller, so a
 * wheel over it reached no scrolling box (`dock-wheel.ts`). A card that really overflows keeps its own wheel. Only a
 * drawn page scrolls, so this runs in a browser.
 *
 * Screenshots under `plugins/threads/artifacts/question-wheel/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }
const asked = 'Ship the release?'
const form = '[data-part="composer-dock"] [data-question="open"]'

const script = JSON.stringify([
  {
    match: 'Ask about the release',
    toolCalls: [
      {
        name: 'questions_ask',
        params: { questions: [{ question: asked, header: 'Release', options: [{ label: 'Yes' }, { label: 'No' }], allowCustom: true }] },
      },
    ],
  },
  { match: 'Ask about the release', text: ['Noted.'] },
])

const Created = Schema.Struct({ id: Schema.String })

/** The thread's scroller: how far it stands from its foot (a `column-reverse` box reads 0 there, negative above). */
const scrolled = (page: Page) =>
  Effect.promise(() => page.evaluate(() => Math.round(document.querySelector<HTMLElement>('[data-part="thread-scroll"]')?.scrollTop ?? Number.NaN)))

/** The wheel turned over a part of the card: by default the question's own words, the owner's pointer on the card. */
const wheelOverCard = (page: Page, distance: number, part = page.locator(form).getByText(asked).first()) =>
  Effect.promise(async () => {
    const box = await part.boundingBox()
    if (box === null) throw new Error('that part of the card has no box to point at')
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.wheel(0, distance)
  })

/** Waits for the thread to stand more than 100 px above `foot`, and reads where it stands either way. */
const movedFrom = (page: Page, foot: number) =>
  Effect.andThen(
    Effect.promise(() =>
      page
        .waitForFunction(at => (document.querySelector<HTMLElement>('[data-part="thread-scroll"]')?.scrollTop ?? at) < at - 100, foot, { timeout: 3_000 })
        .catch(() => undefined),
    ),
    scrolled(page),
  )

/** What the frames of a wheel gesture show of the box's offset. */
const Samples = Schema.Struct({ max: Schema.Number, last: Schema.Number, frames: Schema.Number, first: Schema.Array(Schema.Number) })

/** Two frames: the least a wheel turn needs to be drawn. */
const frames = (page: Page, count: number) =>
  Effect.promise(() =>
    page.evaluate(async count => {
      for (let index = 0; index < count; index += 1) await new Promise(resolve => requestAnimationFrame(resolve))
    }, count),
  )

/** Records the box's offset on every frame while it runs, into `window.__samples`. */
const record = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      const watch = { on: true, samples: Array<number>() }
      Object.assign(globalThis, { __samples: watch })
      const look = () => {
        const box = document.querySelector<HTMLElement>('[data-part="thread-scroll"]')
        if (watch.on && box !== null) watch.samples.push(Math.round(box.scrollTop))
        requestAnimationFrame(look)
      }
      requestAnimationFrame(look)
    }),
  )

/** The highest and the last offset recorded: the view may not stand nearer the end than its lowest. */
const samples = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(
      'JSON.stringify({ max: Math.max(...globalThis.__samples.samples), last: globalThis.__samples.samples.at(-1), frames: globalThis.__samples.samples.length, first: globalThis.__samples.samples.slice(0, 40) })',
    ),
  ).pipe(
    // The page answers with the JSON text of the samples: decoded here, so a red prints them.
    Effect.map(text => Schema.decodeUnknownSync(Samples)(JSON.parse(String(text)))),
  )

/** Waits until the box rests by itself: no scroll for twelve frames. */
const rested = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(async () => {
      const box = document.querySelector<HTMLElement>('[data-part="thread-scroll"]')
      let last = box?.scrollTop ?? 0
      let still = 0
      for (let frame = 0; frame < 300 && still < 12; frame += 1) {
        await new Promise(resolve => requestAnimationFrame(resolve))
        const now = box?.scrollTop ?? 0
        still = now === last ? still + 1 : 0
        last = now
      }
    }),
  )

describe('web: the wheel over a question card', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'scrolls the thread when the card has nothing to scroll, and scrolls the card when it overflows',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const { open, pageErrors, invoke, paths } = yield* openSession(script, { artifacts: path.resolve(import.meta.dirname, '..', 'artifacts') })
          yield* fs.makeDirectory(path.join(paths.artifacts, 'question-wheel'), { recursive: true })
          yield* invoke('config.set', { key: 'agent-loop.agents', value: [{ id: 'default', tools: ['questions.ask'] }] })
          yield* invoke('config.set', { key: 'web.theme', value: { mode: 'light', name: 'default' }, scope: 'installation' })
          // A thread long enough to scroll, then the turn that asks.
          const threadId = Schema.decodeUnknownSync(Created)(yield* invoke('threads.create', { title: 'A long thread that asks' })).id
          for (let index = 1; index <= 16; index += 1)
            yield* invoke('messages.send', {
              thread: threadId,
              parts: [{ _tag: 'Text', text: `Note ${index}.\n\n${'A line of the earlier conversation.\n\n'.repeat(6)}` }],
            })
          yield* invoke('messages.send', { thread: threadId, parts: [{ _tag: 'Text', text: 'Ask about the release' }] })
          yield* invoke('agent.run', { threadId, agent: 'default' })
          const show = (target: Page) =>
            Effect.promise(() => target.goto(`${target.url().split('?')[0] ?? ''}?thread=${encodeURIComponent(threadId)}`, { timeout: 120_000 }))

          const page = yield* open(desktop)
          yield* show(page)
          yield* seeVisible(page, form, 45_000)
          yield* seeText(page, form, asked)
          yield* seeText(page, '[data-part="thread-scroll"]', 'Note 16.')
          const foot = yield* scrolled(page)
          yield* paths.shoot(page, 'question-wheel/desktop-01-before-wheel.png')
          yield* wheelOverCard(page, -600)
          const afterUp = yield* movedFrom(page, foot)
          yield* paths.shoot(page, 'question-wheel/desktop-02-after-wheel.png')
          assert.isBelow(afterUp, foot - 100, `a wheel up over the card scrolls the thread up (from ${foot}, now ${afterUp})`)

          // A short window: the card holds more than it shows, and a wheel over its choices scrolls the card, not the thread.
          yield* Effect.promise(() => page.setViewportSize({ width: 1280, height: 440 }))
          const choice = page.locator(`${form} [data-question-choice="Yes"]`).first()
          const overflows = yield* Effect.promise(() =>
            choice.evaluate(node => {
              for (let box = node.parentElement; box !== null; box = box.parentElement) {
                const overflow = getComputedStyle(box).overflowY
                if ((overflow === 'auto' || overflow === 'scroll') && box.scrollHeight > box.clientHeight + 1) {
                  box.setAttribute('data-wheel-own', '')
                  box.scrollTop = 0
                  return true
                }
                if (box.matches('[data-part="composer-dock"]')) return false
              }
              return false
            }),
          )
          assert.isTrue(overflows, 'at 440 px a box around the choices has more than it shows')
          yield* Effect.promise(() => choice.scrollIntoViewIfNeeded())
          const threadBefore = yield* scrolled(page)
          yield* wheelOverCard(page, 200, choice)
          yield* Effect.promise(() =>
            page.waitForFunction(() => (document.querySelector('[data-wheel-own]')?.scrollTop ?? 0) > 0, undefined, { timeout: 3_000 }),
          )
          assert.strictEqual(yield* scrolled(page), threadBefore, 'the thread stays where it was while the card scrolls')

          const narrow = yield* open(phone)
          yield* show(narrow)
          yield* seeVisible(narrow, form, 45_000)
          yield* seeText(narrow, form, asked)
          const phoneFoot = yield* scrolled(narrow)
          yield* paths.shoot(narrow, 'question-wheel/phone-01-before-wheel.png')
          yield* wheelOverCard(narrow, -600)
          yield* movedFrom(narrow, phoneFoot)
          yield* paths.shoot(narrow, 'question-wheel/phone-02-after-wheel.png')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // A dev server and a browser boot, then two pages open on a thread of 17 messages.
      240_000,
    )

    for (const viewport of [desktop, phone])
      it.effect(
        `keeps the place of a reader who turns the wheel up, on a ${viewport.name}`,
        () =>
          Effect.gen(function* () {
            const path = yield* Path.Path
            const wrong: Array<string> = []
            const variants: ReadonlyArray<{ name: string; card: boolean; rows: number; up: number; during: string }> = [
              { name: 'a message lands at the end', card: true, rows: 19, up: 1200, during: 'message' },
              { name: 'the hold stands while a message lands', card: true, rows: 19, up: 1200, during: 'hold' },
              { name: 'the card grows', card: true, rows: 19, up: 1200, during: 'answer' },
              { name: 'older rows render for the first time', card: false, rows: 100, up: 600, during: 'none' },
              { name: 'older rows render while a turn streams', card: false, rows: 100, up: 600, during: 'message' },
            ]
            for (const variant of variants) {
              const run = Effect.gen(function* () {
                const { open, invoke } = yield* openSession(script, { artifacts: path.resolve(import.meta.dirname, '..', 'artifacts') })
                yield* invoke('config.set', { key: 'agent-loop.agents', value: [{ id: 'default', tools: ['questions.ask'] }] })
                yield* invoke('config.set', { key: 'web.theme', value: { mode: 'light', name: 'default' }, scope: 'installation' })
                const threadId = Schema.decodeUnknownSync(Created)(yield* invoke('threads.create', { title: `A long thread: ${variant.name}` })).id
                for (let index = 1; index <= variant.rows; index += 1) {
                  // Rows of very different heights, as a thread of answers, tools and cards has them.
                  const lines = [0, 2, 9, 1, 24, 5, 0, 40, 3, 14][index % 10] ?? 1
                  yield* invoke('messages.send', {
                    thread: threadId,
                    parts: [{ _tag: 'Text', text: `Row ${index}.${'\n\nA line of the earlier conversation.'.repeat(lines)}` }],
                  })
                }
                if (variant.card) {
                  yield* invoke('messages.send', { thread: threadId, parts: [{ _tag: 'Text', text: 'Ask about the release' }] })
                  yield* invoke('agent.run', { threadId, agent: 'default' })
                }
                const page = yield* open(viewport)
                yield* Effect.promise(() => page.goto(`${page.url().split('?')[0] ?? ''}?thread=${encodeURIComponent(threadId)}`, { timeout: 120_000 }))
                yield* Effect.promise(() => page.locator('#messages [data-message-id]').first().waitFor({ state: 'visible', timeout: 30_000 }))
                if (variant.card) {
                  yield* seeVisible(page, form, 20_000)
                  yield* seeText(page, form, asked)
                }
                if (variant.during === 'hold') {
                  yield* invoke('messages.send', { thread: threadId, parts: [{ _tag: 'Text', text: 'A note that lands while the hold stands.' }] })
                  yield* frames(page, 10)
                }
                yield* Effect.promise(() =>
                  page.evaluate(up => {
                    const box = document.querySelector<HTMLElement>('[data-part="thread-scroll"]')
                    if (box !== null) box.scrollTop = -up
                  }, variant.up),
                )
                // The pointer on the card's words, or on the rows themselves.
                if (variant.card) yield* wheelOverCard(page, 0)
                else yield* Effect.promise(() => page.mouse.move(viewport.width / 2, viewport.height / 2))
                yield* frames(page, 20)
                yield* record(page)
                const start = yield* scrolled(page)
                for (let turn = 0; turn < 6; turn += 1) {
                  if (turn === 2) {
                    if (variant.during === 'message' || variant.during === 'hold')
                      yield* invoke('messages.send', { thread: threadId, parts: [{ _tag: 'Text', text: 'A note that lands while the reader reads it.' }] })
                    if (variant.during === 'answer')
                      yield* Effect.promise(() => page.locator(`${form} [data-question-choice="Yes"]`).first().click({ timeout: 10_000 }))
                  }
                  yield* Effect.promise(() => page.mouse.wheel(0, -120))
                  yield* frames(page, 2)
                }
                yield* rested(page)
                const seen = yield* samples(page)
                const numbers = JSON.stringify({ viewport: viewport.name, variant: variant.name, start, max: seen.max, last: seen.last, frames: seen.frames })
                yield* Console.log(`variant ${numbers}`)
                if (seen.max > start + 3) wrong.push(`${variant.name}: the view stood nearer the end than ${start}: ${numbers}`)
                if (seen.last > start - 720 + 3) wrong.push(`${variant.name}: six turns of 120 px moved the view by ${start - seen.last} px: ${numbers}`)
              })
              const outcome = yield* Effect.exit(run.pipe(Effect.scoped, Effect.timeout('100 seconds')))
              if (outcome._tag === 'Failure') wrong.push(`${variant.name}: could not be set up or run (${String(outcome.cause).slice(0, 240)})`)
            }
            assert.deepStrictEqual(wrong, [], 'the text moves by what the wheel turned, and by nothing else')
          }).pipe(Effect.scoped),
        240_000,
      )
  })
})
