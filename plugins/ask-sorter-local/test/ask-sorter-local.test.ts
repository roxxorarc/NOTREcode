import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { type HealthEntry, healthList, healthReport, type HealthReportInput } from '@notrecode/runtime-contracts/health'
import { LocalModelUnavailable } from '@notrecode/title-local/onnx-runtime'
import { workstreamAsksSort } from '@notrecode/workstream/contracts'
import { Effect, Semaphore } from 'effect'
import { TestClock } from 'effect/testing'
import type { OpenAskSorter } from '../src/model.ts'
import type { Reading } from '../src/opinion.ts'
import { askSorterLocalPlugin } from '../src/plugin.ts'

const alice = human('alice')

const cutOffs = { dropBelow: 0.1, addFrom: 0.8 }
const sure: Reading = { question: 0.9, otherwise: 'request' }
const sorter = (read: (text: string) => Effect.Effect<Reading>) => ({ read, cutOffs })

/** The word lists' place: a question mark makes a question, all else is a request. */
const words = definePlugin({
  id: 'words',
  version: '0.0.0',
  operations: [workstreamAsksSort],
  setup: Effect.succeed([
    contribute(workstreamAsksSort).impl({
      name: 'words',
      strength: 'default',
      run: input => Effect.succeed({ kinds: input.asks.map(ask => (ask.text.endsWith('?') ? ('question' as const) : ('request' as const))), waiting: 0 }),
    }),
  ]),
})

const healthRecorder = (reports: Array<HealthReportInput>) => {
  const entryOf = (input: HealthReportInput): HealthEntry => ({
    key: `${input.source}|${input.problem}`,
    source: input.source,
    problem: input.problem,
    hint: input.hint,
    state: input.status === 'recovered' ? 'recovered' : 'failing',
    count: 1,
    firstAt: 0,
    lastAt: 0,
    lastError: input.error ?? null,
    notifiedAt: null,
  })
  return definePlugin({
    id: 'health-recorder',
    version: '0.0.0',
    operations: [healthReport, healthList],
    setup: Effect.succeed([
      contribute(healthReport).impl({
        name: 'recorder',
        run: input => Effect.sync(() => (reports.push(input), { entry: entryOf(input), notified: false })),
      }),
      contribute(healthList).impl({
        name: 'recorder',
        run: () =>
          Effect.sync(() => ({
            entries: reports
              .slice(-1)
              .map(entryOf)
              .filter(entry => entry.state === 'failing'),
          })),
      }),
    ]),
  })
}

const withSorter = <A, E>(
  config: Parameters<typeof askSorterLocalPlugin>[0],
  open: OpenAskSorter,
  use: (kernel: KernelShape) => Effect.Effect<A, E>,
  reports: Array<HealthReportInput> = [],
) =>
  Effect.gen(function* () {
    const kernel = yield* makeKernelWithBus([words, healthRecorder(reports), askSorterLocalPlugin(config, open)])
    return yield* use(kernel)
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

const sort = (kernel: KernelShape, asks: ReadonlyArray<string>, wait = false) =>
  kernel.invoke(workstreamAsksSort, { asks: asks.map(text => ({ text })), ...(wait ? { wait } : {}) }).pipe(withInvocation(alice))

const faster = 'tell me which one is faster'
const filter = 'add a filter'
const byDate = 'could it also sort by date?'

describe('ask-sorter-local', () => {
  it.effect('answers with the words at once, and with the model for the asks it has read', () => {
    const read: Array<string> = []
    const shares = new Map([
      [faster, 0.9],
      [filter, 0.7],
      [byDate, 0.05],
    ])
    const open: OpenAskSorter = () =>
      Effect.succeed(sorter(text => Effect.sync(() => (read.push(text), { question: shares.get(text) ?? 0.5, otherwise: 'request' as const }))))
    return withSorter({ folder: '/models/asks' }, open, kernel =>
      Effect.gen(function* () {
        assert.deepStrictEqual(yield* sort(kernel, [faster, filter, byDate]), { kinds: ['request', 'request', 'question'], waiting: 3 })
        assert.deepStrictEqual(read, [], 'a list never waits for the model')

        const answered = yield* sort(kernel, [faster, filter, byDate, faster], true)
        assert.deepStrictEqual(answered, { kinds: ['question', 'request', 'request', 'question'], waiting: 0 })
        assert.deepStrictEqual(read, [faster, filter, byDate], 'the same ask is read once')
      }),
    )
  })

  it.effect('reads one ask at a time', () => {
    let atOnce = 0
    let most = 0
    return Effect.gen(function* () {
      const gate = yield* Semaphore.make(1)
      const open: OpenAskSorter = () =>
        Effect.succeed(
          sorter(() =>
            Effect.gen(function* () {
              most = Math.max(most, ++atOnce)
              yield* gate.withPermit(Effect.yieldNow)
              atOnce--

              return sure
            }),
          ),
        )
      yield* withSorter({ folder: '/models/asks' }, open, kernel =>
        Effect.all([sort(kernel, [faster], true), sort(kernel, [filter], true)], { concurrency: 'unbounded' }),
      )
      assert.strictEqual(most, 1)
    })
  })

  it.effect('goes on with the words when the model does not load, says so in Health and tries again after five minutes', () => {
    const reports: Array<HealthReportInput> = []
    let broken = true
    const open: OpenAskSorter = () =>
      Effect.suspend(() =>
        broken ? Effect.fail(new LocalModelUnavailable({ message: 'no file', hint: 'Copy it.' })) : Effect.succeed(sorter(() => Effect.succeed(sure))),
      )
    return withSorter(
      { folder: '/models/asks' },
      open,
      kernel =>
        Effect.gen(function* () {
          assert.deepStrictEqual(yield* sort(kernel, [faster], true), { kinds: ['request'], waiting: 0 })
          assert.strictEqual(reports.length, 1)
          assert.deepInclude(reports[0], { source: 'ask-sorter-local.model', hint: 'Copy it.', error: 'no file' })

          broken = false
          assert.strictEqual((yield* sort(kernel, [faster])).waiting, 0, 'nobody is told to wait right after a failure')
          yield* TestClock.adjust('5 minutes')
          assert.strictEqual((yield* sort(kernel, [faster])).waiting, 1)
          assert.deepStrictEqual(yield* sort(kernel, [faster], true), { kinds: ['question'], waiting: 0 })
          assert.deepInclude(reports[1], { source: 'ask-sorter-local.model', status: 'recovered' })
          assert.strictEqual(reports[1]?.problem, reports[0]?.problem, 'the report it answers')
        }),
      reports,
    )
  })

  it.effect('names the setting to fill when no folder is set, and loads nothing', () => {
    const reports: Array<HealthReportInput> = []
    return withSorter(
      {},
      () => Effect.die(new Error('no folder, no load')),
      kernel =>
        Effect.gen(function* () {
          assert.deepStrictEqual(yield* sort(kernel, [faster], true), { kinds: ['request'], waiting: 0 })
          assert.include(reports[0]?.hint ?? '', 'plugins.builtin.ask-sorter-local.config.folder')
        }),
      reports,
    )
  })

  it.effect('frees the model after the minutes the setting names', () => {
    const log: Array<string> = []
    const open: OpenAskSorter = () =>
      Effect.acquireRelease(
        Effect.sync(() => (log.push('load'), sorter(() => Effect.succeed(sure)))),
        () => Effect.sync(() => log.push('free')),
      )
    return withSorter({ folder: '/models/asks', keepMinutes: 10 }, open, kernel =>
      Effect.gen(function* () {
        yield* sort(kernel, [faster], true)
        yield* TestClock.adjust('10 minutes')
        assert.deepStrictEqual(log, ['load', 'free'])
        assert.deepStrictEqual(yield* sort(kernel, [faster], true), { kinds: ['question'], waiting: 0 })
        assert.deepStrictEqual(log, ['load', 'free'], 'an ask it has read needs no model')
        yield* sort(kernel, [filter], true)
        assert.deepStrictEqual(log, ['load', 'free', 'load'])
      }),
    )
  })
})
