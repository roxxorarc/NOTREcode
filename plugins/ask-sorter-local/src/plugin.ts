import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { openHealth, reportHealth } from '@notrecode/runtime-contracts/health'
import { LocalModelUnavailable } from '@notrecode/title-local/onnx-runtime'
import { workstreamAsksSort } from '@notrecode/workstream/contracts'
import { Clock, Duration, Effect, type FileSystem, type Path, RcRef, Semaphore } from 'effect'
import { type AskSorterLocalConfig, defaultKeepMinutes, defaultThreads } from './config.ts'
import { type OpenAskSorter, openFolderSorter } from './model.ts'
import { type CutOffs, type Reading, secondOpinion } from './opinion.ts'

/** Asks are read in the background, with nobody watching, so a model that does not load goes to Health, which tells the inbox. */
const healthSource = 'ask-sorter-local.model'
const healthProblem = 'Local ask sorter cannot load its model, so word lists sort your asks'
const dayMillis = 86_400_000

const reportUnloaded = (error: LocalModelUnavailable) =>
  reportHealth({ source: healthSource, problem: healthProblem, hint: error.hint, error: error.message, notifyEveryMillis: dayMillis })

/** Answers the report of an earlier load, also one from before a settings change or a restart. */
const reportLoaded = openHealth(source => source === healthSource).pipe(
  Effect.flatMap(
    Effect.forEach(({ source, problem }) => reportHealth({ source, problem, hint: 'Nothing to do: the model loaded.', status: 'recovered' }), {
      discard: true,
    }),
  ),
)

const noFolder = new LocalModelUnavailable({
  message: 'no folder holds the ask sorter model',
  hint: 'Set Settings › Plugins › Local ask sorter › Folder (`notre config set plugins.builtin.ask-sorter-local.config.folder <folder>`), or turn Local ask sorter off.',
})

/** A list is read far more often than a broken folder is repaired: after a failure the words answer alone for this long. */
const retryAfterMillis = 5 * 60_000
/** What the model said of an ask is kept: its words do not change. */
const keepAtMost = 5000

interface Ask {
  readonly text: string
}

/**
 * Local ask sorter: a small model on this machine is a second opinion on the word lists of `workstream`. They decide, and it
 * overrules them where it is sure. A list never waits for it: the words answer for an ask it has not read, and `wait` has it read.
 * Off by default; the model loads for the first new ask and is freed `keepMinutes` after the last one.
 */
export const askSorterLocalPlugin = (config: AskSorterLocalConfig = {}, open: OpenAskSorter = openFolderSorter) =>
  definePlugin({
    id: 'ask-sorter-local',
    version: '0.1.0',
    setup: Effect.gen(function* () {
      const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>()
      const folder = config.folder
      const reading = yield* Semaphore.make(1)
      const known = new Map<string, Reading & { readonly cutOffs: CutOffs }>()
      let failedAt: number | undefined
      const model = yield* RcRef.make({
        acquire: folder === undefined ? Effect.fail(noFolder) : open(folder, config.threads ?? defaultThreads).pipe(Effect.tap(() => reportLoaded)),
        idleTimeToLive: Duration.minutes(config.keepMinutes ?? defaultKeepMinutes),
      })

      const unread = (asks: ReadonlyArray<Ask>) => [...new Set(asks.map(ask => ask.text).filter(text => !known.has(text)))]

      const readAll = (asks: ReadonlyArray<Ask>) =>
        Effect.gen(function* () {
          const left = unread(asks)
          if (left.length === 0) return
          const { read, cutOffs } = yield* RcRef.get(model)
          if (known.size + left.length > keepAtMost) {
            // The asks of this call stay, or its own answer would miss them.
            const wanted = new Set(asks.map(ask => ask.text))
            for (const key of known.keys()) if (!wanted.has(key)) known.delete(key)
          }
          yield* Effect.forEach(left, text => Effect.map(read(text), reading => known.set(text, { ...reading, cutOffs })), { discard: true })
          failedAt = undefined
        }).pipe(
          Effect.scoped,
          Effect.catchTag('LocalModelUnavailable', error =>
            Effect.gen(function* () {
              failedAt = yield* Clock.currentTimeMillis
              yield* reportUnloaded(error)
            }),
          ),
          reading.withPermit,
          Effect.provide(services),
          Effect.withSpan('asks sort local', { attributes: { asks: asks.length } }),
        )

      return [
        contribute(workstreamAsksSort).around({
          name: 'model',
          wrap: next => input =>
            Effect.gen(function* () {
              const words = yield* next(input)
              if (input.wait === true) yield* readAll(input.asks)
              const now = yield* Clock.currentTimeMillis
              const resting = failedAt !== undefined && now - failedAt < retryAfterMillis

              return {
                kinds: words.kinds.map((kind, index) => {
                  const reading = known.get(input.asks[index]?.text ?? '')
                  return reading === undefined ? kind : secondOpinion(kind, reading, reading.cutOffs)
                }),
                waiting: resting ? 0 : unread(input.asks).length,
              }
            }),
        }),
      ]
    }),
  })
