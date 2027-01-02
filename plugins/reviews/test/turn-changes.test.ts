import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { Kernel } from '@notrecode/kernel/kernel-service'
import type { ScriptedStep } from '@notrecode/models'
import { messagesSend, threadsCreate, threadsTurns } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Path, type Scope } from 'effect'
import { reviewsThreadDiff } from '../src/thread-diff.ts'
import { TurnRanges } from '../src/turn-range.ts'
import { scratch, session } from './harness.ts'

/** Filter by turn: `reviews.threadDiff { turn }` answers with what one turn changed, from the checkpoint its start took. */

const live = <A, E>(name: string, body: () => Effect.Effect<A, E, Scope.Scope | NodeServices.NodeServices>) =>
  it.live(name, () => Effect.scoped(Effect.provide(body(), NodeServices.layer)), 30_000)

/** The standard profile ships checkpoints off. */
const enableCheckpoints = (home: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.makeDirectory(home, { recursive: true })
    yield* fs.writeFileString(path.join(home, 'config.json'), JSON.stringify({ plugins: { builtin: { checkpoints: { enabled: true } } } }))
  })

const write = (path: string, content: string): ScriptedStep => ({ toolCalls: [{ name: 'fs_write', params: { path, content } }] })
const say = (text: string): ScriptedStep => ({ text: [text] })

const send = (thread: string, text: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text }] }))

/** One turn: a person's message, and the run that answers it to its end. */
const turn = (thread: string, text: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const sent = yield* send(thread, text)
    const run = yield* kernel.invoke(agentRun, { threadId: thread, wait: true })
    assert.strictEqual(run.state, 'completed')

    return sent.seq
  })

const changesOf = (threadId: string, of: number | string) =>
  Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(reviewsThreadDiff, { threadId, turn: String(of) }))

const drawn = (diff: typeof reviewsThreadDiff.output.Type) => diff.files.map(file => `${file.status} ${file.path} +${file.additions} -${file.deletions}`)

describe('reviews.threadDiff with `turn`', () => {
  live('each turn shows its own files, counts and lines; one that changed nothing shows none; `last` is the newest answered one', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* enableCheckpoints(dirs.home)
      yield* dirs.write('work.txt', 'one\ntwo\n')
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          reviews: { mode: 'off' },
          turns: [
            write('a.txt', 'a\n'),
            say('added a'),
            say('nothing to change'),
            { toolCalls: [{ name: 'fs_read', params: { path: 'work.txt' } }] },
            write('work.txt', 'one\nTWO\n'),
            say('edited work'),
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = (yield* kernel.invoke(threadsCreate, { title: 'three turns', project: dirs.workspace })).id
          const first = yield* turn(thread, 'add a')
          const second = yield* turn(thread, 'explain a')
          const third = yield* turn(thread, 'edit work')

          const one = yield* changesOf(thread, first)
          assert.strictEqual(one.source, 'checkpoint')
          assert.deepStrictEqual(drawn(one), ['added a.txt +1 -0'])
          assert.deepStrictEqual(one.stats, { files: 1, additions: 1, deletions: 0, binary: 0 })
          assert.deepStrictEqual(one.turn, { seq: first, number: 1, label: 'add a', current: false })

          const two = yield* changesOf(thread, second)
          assert.strictEqual(two.source, 'checkpoint')
          assert.deepStrictEqual(drawn(two), [])
          assert.deepStrictEqual(two.turn, { seq: second, number: 2, label: 'explain a', current: false })

          const last = yield* changesOf(thread, 'last')
          assert.deepStrictEqual(drawn(last), ['modified work.txt +1 -1'])
          assert.deepStrictEqual(last.files[0]?.hunks[0]?.lines, [
            { kind: 'context', text: 'one', oldLine: 1, newLine: 1 },
            { kind: 'delete', text: 'two', oldLine: 2, newLine: null },
            { kind: 'add', text: 'TWO', oldLine: null, newLine: 2 },
          ])
          assert.deepStrictEqual(last.turn, { seq: third, number: 3, label: 'edit work', current: true })
          assert.isNull(last.note)

          // A question nobody answered yet has no changes of its own: the last answer stays the one before it.
          const waiting = yield* send(thread, 'and now?')
          assert.strictEqual((yield* changesOf(thread, 'last')).turn?.seq, third)
          const asked = yield* changesOf(thread, waiting.seq)
          assert.deepStrictEqual([asked.source, asked.files, asked.note], ['none', [], 'This turn has no answer yet, so it changed nothing.'])

          const unknown = yield* changesOf(thread, 'no-such-turn')
          assert.deepStrictEqual(
            [unknown.source, unknown.note],
            ['none', 'This thread has no such turn: it may have been removed, or the link is of another thread.'],
          )
        }),
      )
    }),
  )

  live('a file whose lines are past the bound is still listed, and says its lines are left out', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* enableCheckpoints(dirs.home)
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          reviews: { mode: 'off' },
          turns: [write('large.txt', 'a line of the large file\n'.repeat(4_000)), write('small.txt', 'small\n'), say('wrote both')],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = (yield* kernel.invoke(threadsCreate, { title: 'large', project: dirs.workspace })).id
          yield* turn(thread, 'write both')

          const diff = yield* changesOf(thread, 'last')
          assert.deepStrictEqual(
            diff.files.map(file => [file.status, file.path, file.cut]),
            [
              ['added', 'large.txt', true],
              ['added', 'small.txt', true],
            ],
          )
          assert.strictEqual(diff.stats.files, 2)
          assert.isTrue(diff.truncated)

          const whole = yield* kernel.invoke(reviewsThreadDiff, { threadId: thread, turn: 'last', maxBytes: 1_000_000 })
          assert.deepStrictEqual(drawn(whole), ['added large.txt +4000 -0', 'added small.txt +1 -0'])
          assert.isUndefined(whole.files[0]?.cut)
          assert.isFalse(whole.truncated)
        }),
      )
    }),
  )

  live('without checkpoints a turn says so instead of showing the whole thread’s changes', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, reviews: { mode: 'off' }, turns: [write('a.txt', 'a\n'), say('done')] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = (yield* kernel.invoke(threadsCreate, { title: 'off', project: dirs.workspace })).id
          const id = yield* turn(thread, 'add a')
          const diff = yield* changesOf(thread, id)
          assert.strictEqual(diff.source, 'none')
          assert.match(diff.note ?? '', /^Checkpoints are off/u)
          assert.strictEqual((yield* kernel.invoke(threadsTurns, { thread })).turns.length, 1)
        }),
      )
    }),
  )
})

const row = (seq: number, answered = true) => ({ seq, label: `ask ${String(seq)}`, work: answered ? {} : null })
const taken = (id: string, messageSeq: number, runId: string | null = 'run') => ({ id, messageSeq, runId })

describe('the checkpoints a turn lies between', () => {
  const turns = [row(1), row(5), row(9), row(14, false)]

  it('starts at the checkpoint its run took and ends at the next turn’s', () => {
    const between = TurnRanges.of({ turns, checkpoints: [taken('k3', 9), taken('k2', 5), taken('k1', 1)], turn: '5' })
    assert.deepInclude(between, { _tag: 'Range', from: 'k2', until: 'k3', number: 2, also: [] })
    assert.deepInclude(TurnRanges.of({ turns, checkpoints: [taken('k3', 9)], turn: 'last' }), { _tag: 'Range', from: 'k3', until: 'now', number: 3 })
  })

  it('a turn without a checkpoint has no range, and the one before it says it holds that turn’s changes too', () => {
    const checkpoints = [taken('k3', 9), taken('k1', 1)]
    assert.deepInclude(TurnRanges.of({ turns, checkpoints, turn: '5' }), { _tag: 'NoCheckpoint', number: 2 })
    assert.deepInclude(TurnRanges.of({ turns, checkpoints, turn: '1' }), { _tag: 'Range', from: 'k1', until: 'k3', also: [2] })
  })

  it('a checkpoint a person took in the middle of a turn is no start of it; one they took on its first message is', () => {
    assert.strictEqual(TurnRanges.of({ turns, checkpoints: [taken('mine', 7, null)], turn: '5' })._tag, 'NoCheckpoint')
    assert.deepInclude(TurnRanges.of({ turns, checkpoints: [taken('mine', 5, null)], turn: '5' }), { _tag: 'Range', from: 'mine' })
  })

  it('a run that only just started already has its turn; a message nothing answered has none', () => {
    assert.strictEqual(TurnRanges.of({ turns, checkpoints: [], turn: '14' })._tag, 'Unanswered')
    assert.deepInclude(TurnRanges.of({ turns, checkpoints: [taken('k4', 14)], turn: '14' }), { _tag: 'Range', from: 'k4', until: 'now' })
  })
})
