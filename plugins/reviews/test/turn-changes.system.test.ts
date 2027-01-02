import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { jj } from '@notrecode/kernel-test/child'
import {
  fill,
  openSession,
  openThreads,
  platform,
  press,
  pressKey,
  seeAttached,
  seeCount,
  seeGone,
  seeText,
  type Viewport,
} from '@notrecode/web-plugin/testing'
import { Effect, FileSystem, Path, Schema } from 'effect'

/**
 * Filter by turn on the real app: a thread of four turns in a JJ workspace. The first ran before checkpoints were on, the
 * second only answers, the third adds a file, the fourth another one. The Changes panel's picker draws each turn's
 * own files, keeps the choice in the address, and takes comments on the newest turn only. Screenshots under
 * `plugins/reviews/artifacts/` (desktop 1280 and phone 390) with `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const title = 'Read the orders from a file'
const write = (path: string, content: string) => ({ toolCalls: [{ name: 'fs_write', params: { path, content } }] })
/** Turning a plugin on starts the scripted model over: the first two turns both get the first answer. */
const script = JSON.stringify([
  { text: ['A file is easier to test than a table.'] },
  write('src/orders.ts', "export const orders = ['tea', 'coffee']\n"),
  { text: ['The orders have their own file.'] },
  write('src/count.ts', "import { orders } from './orders.ts'\n\nconsole.log(orders.length)\n"),
  { text: ['They are counted.'] },
])

const Named = Schema.Struct({ id: Schema.String })
const named = Schema.decodeUnknownEffect(Named)
const Sent = Schema.Struct({ seq: Schema.Int })

const picker = '[data-review-turn-picker]'
const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'

const clickOn = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().click())

const openChanges = (page: Page, viewport: Viewport) =>
  Effect.gen(function* () {
    yield* openThreads(page, viewport)
    yield* Effect.promise(() => page.locator('#threads li[data-thread] button', { hasText: title }).first().click())
    yield* seeText(page, '#thread-title', title)
    yield* pressKey(page, `${modKey}+k`)
    yield* seeAttached(page, '#palette-input')
    yield* fill(page, '#palette-input', 'Open Changes')
    yield* clickOn(page, '#palette-list [role="option"][data-value="action:panel.open:review"]')
    yield* seeAttached(page, picker)
  })

const choose = (page: Page, value: string) =>
  Effect.gen(function* () {
    yield* clickOn(page, picker)
    yield* clickOn(page, `[data-review-turn="${value}"]`)
    yield* seeGone(page, '[data-review-turn]')
  })

/** The files drawn, once this many are. */
const files = (page: Page, total: number) =>
  Effect.gen(function* () {
    yield* seeCount(page, '[data-review-file]', total)
    return yield* Effect.promise(() => page.locator('[data-review-file]').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-review-file') ?? '')))
  })

describe('web: the changes of one turn', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the picker draws a turn’s own files, keeps the choice in the address, and takes comments on the newest turn only',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const project = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-turn-changes-' }), 'shop')
          yield* fs.makeDirectory(path.join(project, 'src'), { recursive: true })
          yield* jj({ args: ['git', 'init'], cwd: project })
          yield* fs.writeFileString(path.join(project, 'src', 'main.ts'), 'console.log(0)\n')
          yield* jj({ args: ['describe', '-m', 'base'], cwd: project })
          yield* jj({ args: ['bookmark', 'create', 'main', '-r', '@'], cwd: project })
          yield* jj({ args: ['new'], cwd: project })

          const { open, invoke, paths, pageErrors } = yield* openSession(script, {
            devArgs: ['--project', project],
            artifacts: path.resolve(import.meta.dirname, '..', 'artifacts'),
          })
          const thread = (yield* Effect.flatMap(invoke('threads.create', { title, project }), named)).id
          yield* invoke('workspaces.create', { thread, project })
          const turn = (text: string) =>
            Effect.gen(function* () {
              const sent = yield* Effect.flatMap(invoke('messages.send', { thread, parts: [{ _tag: 'Text', text }] }), Schema.decodeUnknownEffect(Sent))
              yield* invoke('agent.run', { threadId: thread, wait: true })

              return String(sent.seq)
            })
          // The scripted writes ask nobody.
          yield* invoke('config.set', { key: 'approvals.mode', value: 'full-access' })
          yield* invoke('plugins.disable', { id: 'checkpoints' })
          const unkept = yield* turn('Where should the orders live?')
          yield* invoke('plugins.enable', { id: 'checkpoints' })
          const answered = yield* turn('Why a file and not a table?')
          const added = yield* turn('Give the orders a file of their own')
          const edited = yield* turn('Count the orders')

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const shoot = (name: string) => paths.shoot(page, `${viewport.name}-turn-changes-${name}.png`)
            const inAddress = (value: string) => Effect.promise(() => page.waitForURL(url => url.href.includes(`.turn=${value}`)))
            yield* openChanges(page, viewport)
            yield* seeText(page, picker, 'All changes')
            assert.deepStrictEqual((yield* files(page, 2)).toSorted(), ['src/count.ts', 'src/orders.ts'])

            // By keyboard: the picker opens on Enter, and each turn has its number and first words, newest first.
            yield* press(page, picker, 'Enter')
            yield* seeCount(page, '[data-review-turn]', 6)
            yield* seeText(page, `[data-review-turn="${unkept}"]`, 'No checkpoint')
            yield* seeText(page, `[data-review-turn="${added}"]`, 'Give the orders a file of their own')
            yield* shoot('01-picker')
            if (viewport.touch === true)
              for (const target of [picker, `[data-review-turn="${added}"]`]) {
                const box = yield* Effect.promise(() => page.locator(target).boundingBox())
                assert.isAtLeast(box?.height ?? 0, 44, `${target} keeps a 44 px target on a phone`)
              }
            yield* pressKey(page, 'Escape')
            yield* seeGone(page, '[data-review-turn]')

            yield* choose(page, added)
            yield* inAddress(added)
            assert.deepStrictEqual(yield* files(page, 1), ['src/orders.ts'])
            yield* seeText(page, '[data-review-stats]', '+1')
            yield* seeText(page, '[data-review-turn-note]', 'Comments are off')
            yield* seeCount(page, '[data-review-comment]', 0)
            yield* shoot('02-turn')

            yield* choose(page, answered)
            yield* seeText(page, '[data-review-files]', 'This turn changed no file.')

            // Back is the turn before, and a reload opens the same one.
            yield* Effect.promise(() => page.goBack())
            assert.deepStrictEqual(yield* files(page, 1), ['src/orders.ts'])
            yield* Effect.promise(() => page.reload())
            yield* seeText(page, picker, 'Give the orders a file of their own')
            assert.deepStrictEqual(yield* files(page, 1), ['src/orders.ts'])

            yield* choose(page, unkept)
            yield* seeText(page, '[data-review-empty]', 'No checkpoint was taken when this turn started')
            yield* shoot('03-no-checkpoint')

            yield* choose(page, 'last')
            assert.deepStrictEqual(yield* files(page, 1), ['src/count.ts'])
            yield* seeText(page, `[data-review-turns="last"]`, 'Last answer')
            yield* clickOn(page, '[data-review-comment="src/count.ts"]')
            yield* seeAttached(page, '[data-review-editor="new:1"]')
            yield* fill(page, '#review-line-comment', `Name the import (${viewport.name}).`)
            yield* clickOn(page, '#review-line-comment-add')
            yield* seeText(page, '[data-comment]', `Name the import (${viewport.name}).`)
            yield* shoot('04-last-answer')
            // It is the same comment on the same line in All changes, and the last turn by its number is the last answer.
            yield* choose(page, 'all')
            yield* files(page, 2)
            yield* seeText(page, '[data-review-file="src/count.ts"] [data-comment]', `Name the import (${viewport.name}).`)
            yield* choose(page, edited)
            assert.deepStrictEqual(yield* files(page, 1), ['src/count.ts'])
          }
          assert.deepStrictEqual(pageErrors, [])
        }),
      180_000,
    )
  })
})
