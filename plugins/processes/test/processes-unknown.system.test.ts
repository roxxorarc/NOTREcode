import { assert, describe, it } from '@effect/vitest'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { fill, openSession, platform, pressKey, seeAttached, seeText, type Viewport } from '@notrecode/web-plugin/testing'
import { Clock, Effect, Path } from 'effect'
import { SqlClient } from 'effect/sql'
import { processPaths } from '../src/protocol.ts'

/**
 * The Processes panel on the running app, for the one status a person sees without doing anything: a process that was
 * running on a machine which stopped answering reads as `unknown`, never left out (`plugins/processes/README.md`). The
 * fleet layer leaves that record behind, so the test writes it into the supervisor's table instead of standing up a
 * machine, and the panel draws it: the word, the dot beside it, and the note that says which machine went quiet.
 *
 * Two cells, 1280×800 and 390×844, light. `NOTRECODE_SCREENSHOTS=1` writes `processes-03-unknown-desktop.png` and
 * `processes-03-unknown-phone.png` into `plugins/processes/artifacts/`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800, colorScheme: 'light' },
  { name: 'phone', width: 390, height: 844, colorScheme: 'light', touch: true },
]

const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'
/** A model turn for the session itself: the panel reads the supervisor, never a model. */
const script = JSON.stringify([{ text: ['Noted.'] }])

/** What the fleet layer leaves of a process whose machine stopped answering. */
const away = {
  id: 'away-0001',
  name: 'api-watch',
  command: 'pnpm --filter api dev',
  status: 'unknown',
  note: 'peer-two does not answer; it was running when last read. `notre fleet machines` shows the machine.',
}

/**
 * Writes that record where a list reads it: the supervisor's own table. A first read starts the supervisor (and runs its
 * migrations), so this runs after one list, before any page asks.
 */
const leaveAway = (path: Path.Path, home: string, at: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`INSERT INTO processes (id, name, command, cwd, env, ports, restart_policy, max_restarts, status, pid, exit_code, restarts, started_at, updated_at, log_path, note, thread, terminal)
      VALUES (${away.id}, ${away.name}, ${away.command}, ${home}, ${'{}'}, ${'{}'}, ${'never'}, ${3}, ${away.status}, ${null}, ${null}, ${0}, ${at}, ${at},
        ${path.join(home, 'processes', 'logs', `${away.name}.log`)}, ${away.note}, ${null}, ${0})`
  }).pipe(Effect.provide(SqlitePlatform.node({ filename: processPaths(path, home).database })))

describe('a process whose machine stopped answering', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the Processes panel names it `unknown`, with its dot and the machine that went quiet, on desktop and phone',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const { paths, open, pageErrors, home, invoke } = yield* openSession(script, {
            artifacts: path.resolve(import.meta.dirname, '..', 'artifacts'),
          })
          yield* invoke('processes.list', {})
          yield* leaveAway(path, home, yield* Clock.currentTimeMillis)

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* pressKey(page, `${modKey}+k`)
            yield* seeAttached(page, '#palette-input')
            yield* fill(page, '#palette-input', 'Open Processes')
            const row = page.locator('#palette-list [role="option"]', { hasText: 'Open Processes' }).first()
            yield* Effect.promise(() => row.waitFor({ timeout: 30_000 }))
            yield* Effect.promise(() => row.click())
            yield* seeAttached(page, '#processes-panel')

            // The status is in the markup and in the word, so a reader knows it without seeing a colour.
            const line = `[data-process="${away.name}"]`
            yield* seeAttached(page, `${line} [data-status="unknown"]`)
            yield* seeText(page, `${line} [data-status]`, away.status)
            yield* seeText(page, `${line} [data-process-note]`, 'it was running when last read')
            const dot = page.locator(`${line} [data-status] span[aria-hidden="true"]`)
            assert.strictEqual(
              yield* Effect.promise(() => dot.getAttribute('aria-hidden')),
              'true',
              'the dot stays out of the accessibility tree: the word carries the status',
            )
            const box = yield* Effect.promise(() => dot.boundingBox())
            assert.isNotNull(box, 'the dot is drawn before it is measured')
            assert.isAtLeast(box.width, 4, `the dot has a width (${String(box?.width)})`)
            assert.isAtLeast(box.height, 4, `the dot has a height (${String(box?.height)})`)

            yield* paths.shoot(page, `processes-03-unknown-${viewport.name}.png`)
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors on either page')
        }).pipe(Effect.scoped),
      // Boots the app and its kernel, then two cells that open the Processes panel: the neighbour takes 240 s for two cells.
      180_000,
    )
  })
})
