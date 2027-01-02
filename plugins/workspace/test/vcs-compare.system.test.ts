import { assert, describe, it } from '@effect/vitest'
import { runChild } from '@notrecode/kernel-test/child'
import { Effect, FileSystem, Path } from 'effect'
import { openPanel, openSession, platform, seeAttached, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * Two revisions compared in the VCS graph (VISION 10.74), on the real dev app at 1280 and 390 px: a git project with a
 * trunk and a branch that renames a file. On desktop the keyboard picks both from the row menu's Compare with…; on a phone
 * the details' button and a tap do. The pair and the selected revision survive a reload, and a revision that is gone says so.
 *
 * Screenshots under `plugins/workspace/artifacts/vcs-compare/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const identity = {
  GIT_AUTHOR_NAME: 'Notrecode Test',
  GIT_AUTHOR_EMAIL: 'test@notrecode.local',
  GIT_COMMITTER_NAME: 'Notrecode Test',
  GIT_COMMITTER_EMAIL: 'test@notrecode.local',
}

const git = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.flatMap(runChild({ command: 'git', args: ['-c', 'commit.gpgsign=false', ...args], cwd, env: identity }), run =>
    run.exitCode === 0 ? Effect.succeed(run.stdout.trim()) : Effect.die(new Error(`git ${args.join(' ')} failed in ${cwd}: ${run.stderr}`)),
  )

const makeProject = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const project = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-vcs-compare-' }), 'app')
  yield* fs.makeDirectory(path.join(project, 'src'), { recursive: true })
  yield* git(project, ['init', '-b', 'main'])
  const commit = (message: string, files: Readonly<Record<string, string>>) =>
    Effect.gen(function* () {
      for (const [file, text] of Object.entries(files)) yield* fs.writeFileString(path.join(project, file), text)
      yield* git(project, ['add', '-A'])
      yield* git(project, ['commit', '--no-verify', '-m', message])
      return yield* git(project, ['rev-parse', 'HEAD'])
    })
  yield* commit('docs: the project readme', {
    'README.md': 'app\n',
    'src/list.ts': 'export const rows = 10\nexport const lanes = 2\nexport const badges = true\n',
  })
  const trunk = yield* commit('feat(app): the first screen', { 'src/app.ts': 'export const title = "app"\n' })
  yield* git(project, ['checkout', '-b', 'list-rows'])
  yield* git(project, ['mv', 'src/list.ts', 'src/revision-list.ts'])
  const renaming = yield* commit('refactor(list): name the list after what it draws', {})
  const branch = yield* commit('feat(app): a longer title', { 'src/app.ts': 'export const title = "a longer title"\n' })

  return { project, trunk, renaming, branch }
})

const inPanel = (inner: string) => `#vcs-history-panel[data-vcs="git"] ${inner}`

describe('comparing two revisions in the VCS graph', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'two revisions picked by keyboard or by touch show their files and patches; the pair and the selection survive a reload, and a revision that is gone says so',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const { project, trunk, renaming, branch } = yield* makeProject
          const { paths, openAt, pageErrors } = yield* openSession('[]', {
            devArgs: ['--project', project],
            artifacts: path.resolve(import.meta.dirname, '..', 'artifacts'),
          })
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1') yield* fs.makeDirectory(path.join(paths.artifacts, 'vcs-compare'), { recursive: true })

          for (const viewport of viewports) {
            const page = yield* openAt(viewport, '/')
            const phone = viewport.width < 768
            const click = (inner: string) => Effect.promise(() => page.locator(inPanel(inner)).first().click())
            const row = (changeId: string) => `[data-vcs-revision="${changeId}"] > button`
            const pair = `[data-vcs-compare="${trunk}..${branch}"]`
            const seesPair = Effect.gen(function* () {
              yield* seeVisible(page, inPanel(`${pair} [data-vcs-file="src/app.ts"]`), 60_000)
              const text = (inner: string) =>
                Effect.promise(() =>
                  page
                    .locator(inPanel(`${pair} ${inner}`))
                    .first()
                    .innerText(),
                )
              assert.strictEqual(yield* text('[data-vcs-compare-from]'), 'feat(app): the first screen')
              assert.strictEqual(yield* text('[data-vcs-compare-to]'), 'feat(app): a longer title')
              assert.strictEqual(yield* text('[data-vcs-file-count]'), '2')
              assert.strictEqual(yield* text('[data-vcs-file="src/app.ts"] [data-vcs-counts]'), '+1 -1')
              assert.strictEqual(yield* text('[data-vcs-renamed-from]'), 'from src/list.ts')
            })

            yield* seeAttached(page, '#connection[data-status="connected"]')
            yield* openPanel({ page, kind: 'vcs-history' })
            yield* seeVisible(page, inPanel(row(branch)), 60_000)
            // A line that shows above the list must not rebuild it: a rebuilt list drops the focus and the scroll.
            const list = yield* Effect.promise(() => page.locator(inPanel('[data-vcs-rows]')).elementHandle())
            const listStays = Effect.gen(function* () {
              assert.isTrue(yield* Effect.promise(async () => (await list?.evaluate(element => element.isConnected)) === true))
            })
            if (phone) {
              yield* click(row(branch))
              yield* seeVisible(page, inPanel('[data-vcs-action="compare"]'), 30_000)
              yield* click('[data-vcs-action="compare"]')
              yield* seeVisible(page, inPanel(`[data-vcs-compare-pick="${branch}"]`))
              yield* listStays
              yield* paths.shoot(page, `vcs-compare/${viewport.name}-01-pick.png`)
              yield* click(row(trunk))
            } else {
              yield* Effect.promise(() => page.locator(inPanel(row(branch))).click({ button: 'right', position: { x: 160, y: 10 } }))
              yield* seeVisible(page, '[data-vcs-row-menu] [data-vcs-menu-item="compare"]')
              yield* Effect.promise(() => page.locator('[data-vcs-row-menu] [data-vcs-menu-item="compare"]').press('Enter'))
              yield* seeVisible(page, inPanel(`[data-vcs-compare-pick="${branch}"]`))
              yield* listStays
              yield* paths.shoot(page, `vcs-compare/${viewport.name}-01-pick.png`)
              yield* seeAttached(page, inPanel(`${row(branch)}:focus`))
              // The renaming commit lies between the two. Each press waits for the focus the last one moved.
              yield* Effect.promise(() => page.keyboard.press('ArrowDown'))
              yield* seeAttached(page, inPanel(`${row(renaming)}:focus`))
              yield* Effect.promise(() => page.keyboard.press('ArrowDown'))
              yield* seeAttached(page, inPanel(`${row(trunk)}:focus`))
              yield* Effect.promise(() => page.keyboard.press('Enter'))
            }
            yield* seesPair
            yield* seeAttached(page, inPanel('[data-vcs-action="close-compare"]:focus'))
            yield* click(`${pair} [data-vcs-file="src/app.ts"] > button`)
            yield* seeVisible(page, inPanel('[data-vcs-patch="Patch of src/app.ts"] [data-line="add"]'), 30_000)
            yield* paths.shoot(page, `vcs-compare/${viewport.name}-02-compared.png`)

            yield* Effect.promise(() => page.reload())
            yield* seesPair
            const linked = page.url()
            if (phone) {
              const heights = yield* Effect.promise(() =>
                page.locator(inPanel(`${pair} button`)).evaluateAll(buttons => buttons.map(button => button.getBoundingClientRect().height)),
              )
              assert.isAtLeast(Math.min(...heights), 44)
              const overflow = yield* Effect.promise(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth))
              assert.isAtMost(overflow, 0)
            }

            // Escape is the way back; the revision opened next is what a reload shows.
            yield* Effect.promise(() => page.locator(inPanel('[data-vcs-action="close-compare"]')).press('Escape'))
            yield* seeAttached(page, inPanel(`${row(branch)}:focus`))
            if (!phone) yield* click(row(trunk))
            const selected = phone ? branch : trunk
            yield* seeVisible(page, inPanel(`[data-vcs-detail="${selected}"] [data-vcs-file="src/app.ts"]`), 30_000)
            yield* Effect.promise(() => page.reload())
            yield* seeVisible(page, inPanel(`[data-vcs-detail="${selected}"] [data-vcs-file="src/app.ts"]`), 60_000)

            // A link to one revision that is gone says so over the graph.
            const opened = page.url()
            assert.include(opened, selected)
            yield* Effect.promise(() => page.goto(opened.replaceAll(selected, 'd'.repeat(40))))
            yield* seeVisible(page, inPanel('[data-vcs-notice]'), 60_000)
            assert.include(yield* Effect.promise(() => page.locator(inPanel('[data-vcs-notice]')).innerText()), 'no longer exists')
            yield* seeVisible(page, inPanel(row(branch)))

            // The same link after one of its revisions is gone.
            assert.include(linked, trunk)
            yield* Effect.promise(() => page.goto(linked.replaceAll(trunk, 'd'.repeat(40))))
            yield* seeVisible(page, inPanel('[data-vcs-problem]'), 60_000)
            assert.include(yield* Effect.promise(() => page.locator(inPanel('[data-vcs-problem]')).innerText()), 'no longer exists')
            // Its hint is in that sentence already.
            assert.strictEqual(yield* Effect.promise(() => page.locator(inPanel('[data-vcs-hint]')).count()), 0)
            yield* paths.shoot(page, `vcs-compare/${viewport.name}-03-gone.png`)
            yield* Effect.promise(() => page.close())
          }

          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Boots the dev server (Vite + runtime) and Chromium, then loads the page four times per viewport.
      240_000,
    )
  })
})
