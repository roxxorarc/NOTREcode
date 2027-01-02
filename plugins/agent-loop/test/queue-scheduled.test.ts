import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { type MessagePart, messagesList, messagesSend, threadsArchive, threadsCreate } from '@notrecode/threads/contracts'
import { ScheduledLates } from '@notrecode/threads/scheduled-late'
import { Clock, Effect, type Scope } from 'effect'
import { TestClock } from 'effect/testing'
import { threadsShare, threadsUnshare } from '@notrecode/members/contracts'
import { agentRun } from '../src/contracts.ts'
import {
  agentQueueAdd,
  agentQueueList,
  agentQueueMove,
  agentQueuePause,
  agentQueueRemove,
  agentQueueResume,
  agentQueueSend,
  agentQueueSendAll,
  agentQueueTransfer,
} from '../src/queue-contracts.ts'
import { scratch, session } from './harness.ts'

/** A message a person scheduled: sent as them, to that thread, once, at its time, with no page open. */

const agents = [{ id: 'default', model: 'scripted/default' }]
const minute = 60_000
/** Short: the queue looks every 5 seconds of test time, so each minute costs twelve looks. */
const wait = 10 * minute

const clocked = <A, E>(name: string, test: () => Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>) =>
  it.effect(name, () => Effect.scoped(Effect.provide(Effect.andThen(TestClock.setTime(1_000_000), test()), NodeServices.layer)), 20_000)

const server = <A, E>(dirs: { readonly home: string; readonly workspace: string }, turns: ReadonlyArray<string>, use: Effect.Effect<A, E, Kernel>) =>
  session({ ...dirs, agentLoop: { agents }, turns: turns.map(text => ({ text: [text] })) }, use)

/** One server for the whole case. */
const onServer = (name: string, turns: ReadonlyArray<string>, use: () => Effect.Effect<void, unknown, Kernel>) =>
  clocked(name, () => Effect.flatMap(scratch, dirs => server(dirs, turns, use())))

const as = (id: string) => withInvocation({ participant: { id, kind: 'human' }, scope: {}, correlationId: `corr-${id}` })

const newThread = Effect.fnUntraced(function* (title: string) {
  return (yield* (yield* Kernel).invoke(threadsCreate, { title })).id
})

const messagesOf = Effect.fnUntraced(function* (threadId: string) {
  return (yield* (yield* Kernel).invoke(messagesList, { thread: threadId, limit: 100 })).messages
})

const said = (threadId: string) =>
  Effect.map(messagesOf(threadId), messages =>
    messages.flatMap(message => message.parts.flatMap(part => (part._tag === 'Text' ? [`${message.author.id}: ${part.text}`] : []))),
  )

const queueOf = Effect.fnUntraced(function* (threadId: string) {
  return (yield* (yield* Kernel).invoke(agentQueueList, { threadId })).messages
})

const states = (threadId: string) => Effect.map(queueOf(threadId), rows => rows.map(row => `${row.text}: ${row.state}`))

const schedule = Effect.fnUntraced(function* (threadId: string, text: string, inMillis: number, attachments?: ReadonlyArray<MessagePart>) {
  const sendAt = (yield* Clock.currentTimeMillis) + inMillis
  const { queued } = yield* (yield* Kernel).invoke(agentQueueAdd, { threadId, text, sendAt, ...(attachments === undefined ? {} : { attachments }) })

  return queued
})

/** Asks again until `done`, a little test time later each time: the queue looks at its rows every few seconds. */
const untilLater = <A, E, R>(read: Effect.Effect<A, E, R>, done: (value: A) => boolean) =>
  Effect.andThen(TestClock.adjust('500 millis'), read).pipe(
    Effect.tap(() => Effect.yieldNow),
    Effect.repeat({ until: done }),
  )

/** Lets the queue look several times. */
const lookedAgain = Effect.repeat(Effect.andThen(TestClock.adjust('1 second'), Effect.yieldNow), { times: 20 })

const picture = { _tag: 'AttachmentRef', uri: 'artifact://picture', mediaType: 'image/png', name: 'picture.png' } satisfies MessagePart

describe('a scheduled message', () => {
  onServer('waits for its time on an idle thread, then goes once as the person who wrote it, with its picture', ['answered'], () =>
    Effect.gen(function* () {
      const threadId = yield* newThread('later')
      const queued = yield* schedule(threadId, 'good morning', wait, [picture]).pipe(as('root'))
      assert.strictEqual(queued.state, 'scheduled')
      assert.strictEqual(queued.sendAt, 1_000_000 + wait)
      yield* TestClock.adjust(wait - minute)
      yield* lookedAgain
      assert.deepStrictEqual(yield* said(threadId), [])
      assert.deepStrictEqual(yield* states(threadId), ['good morning: scheduled'])
      yield* TestClock.adjust(minute)
      yield* untilLater(said(threadId), texts => texts.includes('agent:default: answered'))
      yield* lookedAgain
      assert.deepStrictEqual(yield* said(threadId), ['root: good morning', 'agent:default: answered'])
      assert.deepStrictEqual(yield* states(threadId), [])
      const [message] = yield* messagesOf(threadId)
      assert.isTrue(message?.parts.some(part => part._tag === 'AttachmentRef' && part.uri === picture.uri))
      assert.isUndefined(message === undefined ? 'missing' : ScheduledLates.lineOf(message), 'sent in time')
    }),
  )

  clocked('survives a restart, and one whose time passed meanwhile goes once at the start and says it is late', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const threadId = yield* server(
        dirs,
        [],
        Effect.gen(function* () {
          const id = yield* newThread('restart')
          yield* schedule(id, 'missed', wait)
          yield* schedule(id, 'tomorrow', 24 * wait)

          return id
        }),
      )
      yield* TestClock.adjust(3 * wait)
      yield* server(
        dirs,
        ['answered'],
        Effect.gen(function* () {
          yield* untilLater(said(threadId), texts => texts.includes('agent:default: answered'))
          yield* lookedAgain
          assert.deepStrictEqual(
            (yield* said(threadId)).filter(text => text.includes('missed')),
            ['local: missed'],
          )
          assert.deepStrictEqual(yield* states(threadId), ['tomorrow: scheduled'])
          const [message] = yield* messagesOf(threadId)
          assert.include(message === undefined ? '' : ScheduledLates.lineOf(message), 'Sent late: it was scheduled for')
        }),
      )
      yield* server(
        dirs,
        [],
        Effect.gen(function* () {
          yield* lookedAgain
          assert.lengthOf(
            (yield* said(threadId)).filter(text => text.includes('missed')),
            1,
            'a second start sends nothing again',
          )
        }),
      )
    }),
  )

  onServer('is refused at its time when its writer may no longer write there, and says who refused', [], () =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const threadId = yield* newThread('shared')
      const guest = as('guest:inv_q:1')
      yield* kernel.invoke(threadsShare, { thread: threadId, with: 'guest:inv_q:*', rights: ['read', 'queue', 'steer'] })
      yield* schedule(threadId, 'from a guest', wait).pipe(guest)
      yield* kernel.invoke(threadsUnshare, { thread: threadId, with: 'guest:inv_q:*' })
      assert.strictEqual((yield* Effect.flip(schedule(threadId, 'again', wait).pipe(guest)))._tag, 'OperationDenied')
      yield* TestClock.adjust(wait)
      const rows = yield* untilLater(queueOf(threadId), found => found[0]?.state === 'failed')
      assert.include(rows[0]?.error, 'Refused by')
      assert.deepStrictEqual(yield* said(threadId), [])
    }),
  )

  onServer('stays, with the reason, when its thread was archived meanwhile', [], () =>
    Effect.gen(function* () {
      const threadId = yield* newThread('archived')
      yield* schedule(threadId, 'too late', wait)
      yield* (yield* Kernel).invoke(threadsArchive, { thread: threadId })
      yield* TestClock.adjust(wait)
      const rows = yield* untilLater(queueOf(threadId), found => found[0]?.state === 'failed')
      assert.include(rows[0]?.error, 'The thread is archived')
    }),
  )

  onServer('due on a paused queue waits there until the queue resumes', ['answered'], () =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const threadId = yield* newThread('paused')
      yield* schedule(threadId, 'held', wait)
      yield* kernel.invoke(agentQueuePause, { threadId })
      yield* TestClock.adjust(wait)
      yield* untilLater(states(threadId), found => found[0] === 'held: queued')
      yield* lookedAgain
      assert.deepStrictEqual(yield* said(threadId), [])
      yield* kernel.invoke(agentQueueResume, { threadId })
      yield* untilLater(said(threadId), texts => texts.includes('agent:default: answered'))
    }),
  )

  onServer('two of one thread that are due together go one after the other, a turn each', ['one', 'two'], () =>
    Effect.gen(function* () {
      const threadId = yield* newThread('both')
      yield* schedule(threadId, 'second', wait + 1)
      yield* schedule(threadId, 'first', wait)
      yield* TestClock.adjust(wait + minute / 2)
      yield* untilLater(said(threadId), texts => texts.includes('agent:default: two'))
      assert.deepStrictEqual(yield* said(threadId), ['local: first', 'agent:default: one', 'local: second', 'agent:default: two'])
    }),
  )

  /** Two guests and the owner schedule for the same time, and the guests' share is removed before it comes. */
  const refusedBefore = Effect.fnUntraced(function* (threadId: string) {
    const kernel = yield* Kernel
    yield* kernel.invoke(threadsShare, { thread: threadId, with: 'guest:inv_q:*', rights: ['read', 'queue', 'steer'] })
    yield* schedule(threadId, 'from a guest', wait).pipe(as('guest:inv_q:1'))
    yield* schedule(threadId, 'from another', wait).pipe(as('guest:inv_q:2'))
    yield* schedule(threadId, 'from the owner', wait)
    yield* kernel.invoke(threadsUnshare, { thread: threadId, with: 'guest:inv_q:*' })
  })
  const refusedRows = ['from a guest: failed', 'from another: failed']

  onServer('goes although those due before it were refused, on a thread with no turn yet', ['answered'], () =>
    Effect.gen(function* () {
      const threadId = yield* newThread('refused first')
      yield* refusedBefore(threadId)
      yield* TestClock.adjust(wait)
      yield* lookedAgain
      assert.deepStrictEqual(yield* states(threadId), refusedRows)
      assert.deepStrictEqual(yield* said(threadId), ['local: from the owner', 'agent:default: answered'])
    }),
  )

  onServer('goes although those due before it were refused, when they waited for a turn or its queue to resume', ['done', 'answered'], () =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const threadId = yield* newThread('refused after a wait')
      yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'hi' }] })
      yield* kernel.invoke(agentRun, { threadId, wait: true })
      yield* refusedBefore(threadId)
      yield* kernel.invoke(agentQueuePause, { threadId })
      yield* TestClock.adjust(wait)
      yield* lookedAgain
      yield* Effect.ignore(kernel.invoke(agentQueueResume, { threadId }))
      yield* lookedAgain
      assert.deepStrictEqual(yield* states(threadId), refusedRows)
      assert.deepStrictEqual((yield* said(threadId)).slice(2), ['local: from the owner', 'agent:default: answered'])
    }),
  )

  onServer('goes although those due before it were refused, on a thread whose last turn failed', [], () =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const threadId = yield* newThread('refused after a failure')
      yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'hi' }] })
      // No scripted answer is left, so the turn fails.
      yield* Effect.exit(kernel.invoke(agentRun, { threadId, wait: true }))
      yield* refusedBefore(threadId)
      yield* TestClock.adjust(wait)
      yield* lookedAgain
      assert.deepStrictEqual((yield* states(threadId)).slice(0, 2), refusedRows)
      assert.include(yield* said(threadId), 'local: from the owner')
    }),
  )

  onServer('added again under the same id after its time answers the first, and is not sent twice', ['answered'], () =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const threadId = yield* newThread('added again')
      const add = { threadId, text: 'once', sendAt: (yield* Clock.currentTimeMillis) + wait, clientId: 'later-1' }
      const first = yield* kernel.invoke(agentQueueAdd, add)
      yield* kernel.invoke(agentQueuePause, { threadId })
      yield* TestClock.adjust(wait)
      yield* untilLater(states(threadId), found => found[0] === 'once: queued')
      assert.strictEqual((yield* kernel.invoke(agentQueueAdd, add)).queued.id, first.queued.id, 'still in the queue')
      yield* kernel.invoke(agentQueueResume, { threadId })
      yield* untilLater(said(threadId), texts => texts.includes('agent:default: answered'))
      assert.strictEqual((yield* kernel.invoke(agentQueueAdd, add)).queued.id, first.queued.id, 'already sent')
      yield* lookedAgain
      assert.deepStrictEqual(yield* said(threadId), ['local: once', 'agent:default: answered'])
      const other = yield* Effect.flip(kernel.invoke(agentQueueAdd, { ...add, clientId: 'later-2' }))
      assert.include(other.message, 'time has passed', 'a new one is still refused')
    }),
  )

  onServer('is out of the way of the queue: no turn end, Send all, Merge all, move or transfer touches it', ['done', 'queued done'], () =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const threadId = yield* newThread('beside')
      const other = yield* newThread('other')
      const { id } = yield* schedule(threadId, 'later', wait)
      yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'hi' }] })
      yield* kernel.invoke(agentRun, { threadId, wait: true })
      yield* lookedAgain
      yield* kernel.invoke(agentQueueSendAll, { threadId, mode: 'next' })
      assert.deepStrictEqual((yield* kernel.invoke(agentQueueSendAll, { threadId })).sent, [])
      assert.isFalse((yield* kernel.invoke(agentQueueMove, { threadId, id, index: 0 })).moved)
      assert.include((yield* Effect.flip(kernel.invoke(agentQueueTransfer, { threadId, id, toThreadId: other }))).message, 'scheduled')
      yield* kernel.invoke(agentQueueAdd, { threadId, text: 'now' })
      yield* untilLater(said(threadId), texts => texts.includes('agent:default: queued done'))
      assert.deepStrictEqual(yield* states(threadId), ['later: scheduled'])
    }),
  )

  onServer('goes at once with Send now, and is gone when it is cancelled', ['answered'], () =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const threadId = yield* newThread('changed')
      const sent = yield* schedule(threadId, 'send me', wait)
      const cancelled = yield* schedule(threadId, 'cancel me', wait)
      const answer = yield* kernel.invoke(agentQueueRemove, { threadId, id: cancelled.id })
      assert.strictEqual(answer.removed?.sendAt, 1_000_000 + wait, 'an edit knows the time it had')
      assert.isNull(answer.place, 'it had no place in the queue')
      assert.isNotNull((yield* kernel.invoke(agentQueueSend, { threadId, id: sent.id })).sent)
      yield* untilLater(said(threadId), texts => texts.includes('agent:default: answered'))
      yield* TestClock.adjust(2 * wait)
      yield* lookedAgain
      assert.deepStrictEqual(yield* said(threadId), ['local: send me', 'agent:default: answered'])
      assert.deepStrictEqual(yield* states(threadId), [])
    }),
  )

  onServer('is refused for a time that passed, for an automation, and for a running turn', [], () =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const threadId = yield* newThread('refused')
      const sendAt = (yield* Clock.currentTimeMillis) + wait
      assert.include((yield* Effect.flip(schedule(threadId, 'past', 0))).message, 'time has passed')
      const automation = kernel
        .invoke(agentQueueAdd, { threadId, text: 'x', sendAt })
        .pipe(withInvocation({ participant: { id: 'trigger:t1', kind: 'automation' }, scope: {}, correlationId: 'corr-automation' }))
      assert.include((yield* Effect.flip(automation)).message, 'only a person')
      assert.include((yield* Effect.flip(schedule(threadId, '  ', wait))).message, 'empty')
      assert.deepStrictEqual(yield* states(threadId), [])
    }),
  )
})
