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
import type { Ask, OpenAskSorter } from '../src/model.ts'
import { askSorterLocalPlugin } from '../src/plugin.ts'

const alice = human('alice')

/** The word lists' place: everything is a request to them. */
const words = definePlugin({
  id: 'words',
  version: '0.0.0',
  operations: [workstreamAsksSort],
  setup: Effect.succeed([
    contribute(workstreamAsksSort).impl({
      name: 'words',
      strength: 'default',
      run: input => Effect.succeed({ kinds: input.asks.map(() => 'request' as const), waiting: 0 }),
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

const sort = (kernel: KernelShape, asks: ReadonlyArray<Ask>, wait = false) =>
  kernel.invoke(workstreamAsksSort, { asks, ...(wait ? { wait } : {}) }).pipe(withInvocation(alice))

const faster: Ask = { text: 'tell me which one is faster' }
const filter: Ask = { text: 'add a filter', before: 'the list is long' }

describe('ask-sorter-local', () => {
  it.effect('answers with the words at once, and with the model for the asks it has read', () => {
    const read: Array<Ask> = []
    const open: OpenAskSorter = () => Effect.succeed(ask => Effect.sync(() => (read.push(ask), ask === filter ? 'request' : 'question')))
    return withSorter({ folder: '/models/asks' }, open, kernel =>
      Effect.gen(function* () {
        assert.deepStrictEqual(yield* sort(kernel, [faster, filter]), { kinds: ['request', 'request'], waiting: 2 })
        assert.deepStrictEqual(read, [], 'a list never waits for the model')

        const answered = yield* sort(kernel, [faster, { ...filter, before: 'another message' }, faster], true)
        assert.deepStrictEqual(answered, { kinds: ['question', 'question', 'question'], waiting: 0 })
        assert.deepStrictEqual(read, [faster, { ...filter, before: 'another message' }], 'the same ask is read once')

        assert.deepStrictEqual(
          yield* sort(kernel, [faster, filter]),
          { kinds: ['question', 'request'], waiting: 1 },
          'what came before counts as part of the ask',
        )
      }),
    )
  })

  it.effect('reads one ask at a time', () => {
    let atOnce = 0
    let most = 0
    return Effect.gen(function* () {
      const gate = yield* Semaphore.make(1)
      const open: OpenAskSorter = () =>
        Effect.succeed(() =>
          Effect.gen(function* () {
            most = Math.max(most, ++atOnce)
            yield* gate.withPermit(Effect.yieldNow)
            atOnce--

            return 'question' as const
          }),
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
        broken ? Effect.fail(new LocalModelUnavailable({ message: 'no file', hint: 'Copy it.' })) : Effect.succeed(() => Effect.succeed('question' as const)),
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
        Effect.sync(() => (log.push('load'), () => Effect.succeed('question' as const))),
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
