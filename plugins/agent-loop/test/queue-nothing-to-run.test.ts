import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { type Message, messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Schedule, type Scope } from 'effect'
import { NothingToRun } from '../src/contracts.ts'
import { agentRun } from '../src/index.ts'
import { agentQueueAdd, agentQueueList } from '../src/queue-contracts.ts'
import { scratch, session, settled } from './harness.ts'

/**
 * A queued message whose answering turn cannot start yet: `agent.run` answers `NothingToRun`, which says nothing waits on
 * the thread to be answered — its program is spent, or the turn the message would join has ended. That is not a refused
 * send: the row goes back in line and the next turn that can start answers the message once. Marked `failed` instead, it
 * read "Not sent" with nobody to send it again, and a child moved to another program lost the orders queued for it.
 */

const model = 'scripted/default'

const texts = (messages: ReadonlyArray<Message>) =>
  messages.flatMap(message => message.parts.flatMap(part => (part._tag === 'Text' ? [`${message.author.kind}:${part.text}`] : [])))

const messagesOf = (threadId: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel => Effect.map(kernel.invoke(messagesList, { thread: threadId, limit: 500 }), page => texts(page.messages)))

const rowOf = (threadId: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel => Effect.map(kernel.invoke(agentQueueList, { threadId }), found => found.messages[0]))

const often = Schedule.spaced('20 millis')

const live = <A, E>(name: string, test: () => Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)), 10_000)

/** Answers `NothingToRun` to every start while `nothing.on`, as a thread whose turn cannot answer does, and counts them. */
const nothingToRun = (nothing: { on: boolean; refused: number }) =>
  definePlugin({
    id: 'fixture-nothing-to-run',
    version: '1.0.0',
    operations: [agentRun],
    setup: Effect.succeed([
      contribute(agentRun).around({
        name: 'no turn yet',
        wrap: next => input =>
          nothing.on
            ? Effect.gen(function* () {
                nothing.refused += 1

                return yield* Effect.fail(new NothingToRun({ thread: input.threadId, hint: 'Send it a message once its turn can run again.' }))
              })
            : next(input),
      }),
    ]),
  })

/** A thread that already ran one turn, so the queued message joins a turn that ended. */
const ranOnce = Effect.gen(function* () {
  const kernel = yield* Kernel
  const thread = yield* kernel.invoke(threadsCreate, { title: 'nothing to run' })
  yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
  const { runId } = yield* kernel.invoke(agentRun, { threadId: thread.id })
  yield* settled(runId)

  return thread.id
})

describe('a queued message whose answering turn cannot start yet', () => {
  live('is not a failed send: its message waits in the thread, and the next turn that can start answers it once', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const nothing = { on: false, refused: 0 }
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { agents: [{ id: 'default', model }], queue: { retryMillis: [20, 20] } },
          plugins: [nothingToRun(nothing)],
          turns: [{ text: ['first done'] }, { text: ['mail read'] }],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* ranOnce
          nothing.on = true
          yield* kernel.invoke(agentQueueAdd, { threadId, text: 'mail' })
          const sent = yield* rowOf(threadId).pipe(Effect.repeat({ schedule: often, until: found => found === undefined || found.state === 'failed' }))
          assert.notStrictEqual(sent?.state, 'failed', 'no turn to answer it yet is not a refused send')
          assert.isUndefined(sent, 'the row goes: the message it posted waits in the thread')
          const posted = yield* messagesOf(threadId)
          assert.deepStrictEqual(posted, ['human:first', 'agent:first done', 'human:mail'], 'the message is posted once, unanswered')

          nothing.on = false
          yield* settled((yield* kernel.invoke(agentRun, { threadId })).runId)
          const all = yield* messagesOf(threadId).pipe(Effect.repeat({ schedule: often, until: found => found.includes('agent:mail read') }))
          assert.deepStrictEqual(all, ['human:first', 'agent:first done', 'human:mail', 'agent:mail read'], 'the next turn that can start answers it once')
          assert.isUndefined(yield* rowOf(threadId), 'and no row is left behind')
        }),
      )
    }),
  )
})
