import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { questionContributions } from '@notrecode/agent-loop/question-contributions'
import { questionOperations, questionsBoard, questionsWatch } from '@notrecode/agent-loop/questions'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { temporaryDatabase } from '@notrecode/storage-test/database'
import { threadsPlugin } from '@notrecode/threads'
import { threadsCreate } from '@notrecode/threads/contracts'
import { workstreamPlugin } from '@notrecode/workstream'
import { Deferred, Effect, FileSystem, Path, Schema, Stream } from 'effect'
import type { OpenAskSorter } from '../src/model.ts'
import { askSorterLocalPlugin } from '../src/plugin.ts'

const alice = human('alice')

/** The project the server runs in: an open list watches its work files. */
const runtimeInfo = defineOperation({ id: 'runtime.info', kind: 'query', input: Schema.Struct({}), output: Schema.Struct({ project: Schema.String }) })
const runningIn = (project: string) =>
  definePlugin({
    id: 'runtime-info',
    version: '0.0.0',
    operations: [runtimeInfo],
    setup: Effect.succeed([contribute(runtimeInfo).impl({ name: 'test', run: () => Effect.succeed({ project }) })]),
  })

const asks = [
  '---',
  'work: workstream',
  'id: wsqst003',
  '---',
  '# Asks',
  '',
  '- [ ] When will the patch land? ^ak000001 state:open owner:person',
  '- [ ] tell me which one is faster ^ak000002 state:open owner:person',
  '- [ ] is it possible that it also sorts by date? ^ak000003 state:open owner:person',
].join('\n')

describe('the Questions list with the local ask sorter', () => {
  it.live('the Questions list follows the model once it has read the asks', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()
      yield* fs.makeDirectory(path.join(root, 'plans', 'work'), { recursive: true })
      yield* fs.writeFileString(path.join(root, 'plans', 'work', 'asks.md'), asks)
      /** The model reads nothing until the first list was seen. */
      const listed = yield* Deferred.make<void>()
      const open: OpenAskSorter = () =>
        Effect.succeed({
          read: text => Deferred.await(listed).pipe(Effect.as({ question: text.includes('also sorts') ? 0.01 : 0.9, otherwise: 'request' as const })),
          cutOffs: { dropBelow: 0.1, addFrom: 0.8 },
        })
      const kernel = yield* makeKernelWithBus([
        threadsPlugin,
        runningIn(root),
        definePlugin({ id: 'agent-loop', version: '0.0.0', operations: questionOperations, setup: questionContributions({}) }),
        workstreamPlugin({ roots: ['plans'] }),
        askSorterLocalPlugin({ folder: '/models/asks' }, open),
      ])
      yield* kernel.invoke(threadsCreate, { title: 'Asks', project: root }).pipe(withInvocation(alice))
      const board = kernel.invoke(questionsBoard, {}).pipe(
        withInvocation(alice),
        Effect.map(read => read.rows.map(row => row.text).sort()),
      )
      const byWords = yield* board
      assert.deepStrictEqual(byWords, ['When will the patch land?', 'is it possible that it also sorts by date?'].sort(), 'the words answer first')

      yield* kernel.stream(questionsWatch, { asks: true }).pipe(
        Stream.tap(() => Deferred.succeed(listed, undefined)),
        Stream.mapEffect(() => board),
        Stream.filter(rows => rows.includes('tell me which one is faster')),
        Stream.runHead,
        withInvocation(alice),
      )
      assert.deepStrictEqual(yield* board, ['When will the patch land?', 'tell me which one is faster'].sort())
    }).pipe(Effect.provide(temporaryDatabase('ask-sorter.db')), Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
