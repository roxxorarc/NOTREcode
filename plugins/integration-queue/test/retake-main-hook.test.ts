import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { ConfigProvider, Effect, FileSystem, Option, Path } from 'effect'
import { QueueConfigRules } from '../src/landing-config.ts'
import { HookRules } from '../src/landing-detach.ts'

/**
 * The hooks a consumer checks before it starts (2027-01-01): `main_check` and `delete_landed` name a script and refuse a
 * fleet whose file is gone, `retake_main` names a command that runs one (`RETAKE_MAIN_WORKTREE=<clone> node
 * tooling/land-queue/retake-main.ts`, or on another host `ssh <host> '…'`) and only warns: a wrong guess here would stop
 * every landing over a job that retakes pictures. So it names a script only when its path is certain — `~` and `$HOME`
 * expanded, a folder-less one in the folder the hook runs in or the one a `cd` moved to — and stays silent about the rest.
 */
const home = '/home/agent'

/** The environment the check reads `~` and `$HOME` from: the runner's own, so a real home never decides a test. */
const testHome = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { HOME: home } }))))

const consumerOn = Effect.fnUntraced(function* (retake: (fleet: string) => string | undefined) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped()
  const fleet = path.join(root, 'fleet')
  yield* fs.makeDirectory(fleet, { recursive: true })
  const mainCheck = path.join(fleet, 'main-check.ts')
  const deleteLanded = path.join(fleet, 'delete-landed.ts')
  yield* fs.writeFileString(mainCheck, '')
  yield* fs.writeFileString(deleteLanded, '')
  const configured = retake(fleet)
  const text = [
    `fleet=${fleet}`,
    `state=${path.join(root, 'state')}`,
    `repo=${path.join(root, 'git')}`,
    `main_check=${mainCheck}`,
    `delete_landed=${deleteLanded}`,
    'host m1,config=/m1/lander.conf,cmd=bash /m1/bin/land-git.sh',
  ].join('\n')
  // The environment carries a command as it is written: `landq.conf` holds it `printf %q`-escaped.
  const decoded = QueueConfigRules.decode(path.join(fleet, 'landq.conf'), text, name =>
    Option.fromNullishOr(name === 'LANDQ_RETAKE_MAIN' ? configured : undefined),
  )
  if (QueueConfigRules.problem(decoded)) throw new Error(decoded.message)

  return { fs, fleet, path, config: decoded, missing: yield* HookRules.missing(HookRules.hooksOf(decoded)) }
})

/** The line a gone hook writes: `retake_main` warns, the two scripts refuse. */
const warned = (script: string) => ({ key: 'retake_main', script, refuses: false })
const refused = (key: string, script: string) => ({ key, script, refuses: true })

const named = (command: string) =>
  Effect.gen(function* () {
    const t = yield* consumerOn(() => command)

    return t.missing
  })

describe('the retake hook a consumer checks before it starts', () => {
  it.effect('names a retake_main command whose script is gone, as a warning', () =>
    Effect.gen(function* () {
      const t = yield* consumerOn(() => 'node /srv/checkout/tooling/land-queue/retake-main.ts')
      assert.deepStrictEqual(t.missing, [warned('/srv/checkout/tooling/land-queue/retake-main.ts')])
    }).pipe(Effect.scoped, testHome, Effect.provide(NodeServices.layer)),
  )

  it.effect('still refuses a fleet whose main_check is gone', () =>
    Effect.gen(function* () {
      const t = yield* consumerOn(() => undefined)
      const gone = t.path.join(t.fleet, 'main-check.ts')
      yield* t.fs.remove(gone)
      assert.deepStrictEqual(yield* HookRules.missing(HookRules.hooksOf(t.config)), [refused('main_check', gone)])
    }).pipe(Effect.scoped, testHome, Effect.provide(NodeServices.layer)),
  )

  it.effect('reads a script named without a folder in the fleet folder the hook runs from', () =>
    Effect.gen(function* () {
      const t = yield* consumerOn(() => 'RETAKE_MAIN_WORKTREE=/srv/clone node tooling/land-queue/retake-main.ts')
      const script = t.path.join(t.fleet, 'tooling', 'land-queue', 'retake-main.ts')
      assert.deepStrictEqual(t.missing, [warned(script)])
      yield* t.fs.makeDirectory(t.path.dirname(script), { recursive: true })
      yield* t.fs.writeFileString(script, '')
      assert.deepStrictEqual(yield* HookRules.missing(HookRules.hooksOf(t.config)), [])
    }).pipe(Effect.scoped, testHome, Effect.provide(NodeServices.layer)),
  )

  it.effect('expands a leading ~ from the environment the check runs in', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* named('node ~/fleet/retake.ts'), [warned(`${home}/fleet/retake.ts`)])
    }).pipe(Effect.scoped, testHome, Effect.provide(NodeServices.layer)),
  )

  it.effect('expands a leading $HOME from the environment the check runs in', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* named('node $HOME/fleet/retake.ts'), [warned(`${home}/fleet/retake.ts`)])
    }).pipe(Effect.scoped, testHome, Effect.provide(NodeServices.layer)),
  )

  it.effect('reads a relative script in the folder a cd moved to', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* named('cd /srv/clone && node tooling/land-queue/retake-main.ts'), [warned('/srv/clone/tooling/land-queue/retake-main.ts')])
    }).pipe(Effect.scoped, testHome, Effect.provide(NodeServices.layer)),
  )

  it.effect('leaves the script of an ssh command alone, quoted or not', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* named('ssh otherhost bash retake.sh'), [])
      assert.deepStrictEqual(yield* named("ssh m1 'cd ~/fleet && PATH=$PATH:/opt/bin nohup bash retake.sh &'"), [])
    }).pipe(Effect.scoped, testHome, Effect.provide(NodeServices.layer)),
  )

  it.effect('skips an assignment and keeps the script the command runs', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* named('RETAKE_ENV=/srv/env.sh node /srv/retake.ts'), [warned('/srv/retake.ts')])
    }).pipe(Effect.scoped, testHome, Effect.provide(NodeServices.layer)),
  )

  it.effect('says nothing about a value it cannot place, or about one that is not set', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* named('node $RETAKE_DIR/retake.ts'), [])
      assert.deepStrictEqual(yield* named('node `pwd`/retake.ts'), [])
      assert.deepStrictEqual(yield* named('cd $CLONE && node retake.ts'), [])
      const unset = yield* consumerOn(() => undefined)
      assert.deepStrictEqual(unset.missing, [])
    }).pipe(Effect.scoped, testHome, Effect.provide(NodeServices.layer)),
  )
})
