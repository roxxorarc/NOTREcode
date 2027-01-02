import { floatData, LocalModelUnavailable, openOnnxRuntime } from '@notrecode/title-local/onnx-runtime'
import { AskKind } from '@notrecode/workstream/contracts'
import { Effect, FileSystem, Path, Schema, type Scope } from 'effect'
import { makeAskTokenizer } from './tokenizer.ts'

export interface Ask {
  readonly text: string
  /** What the message around the ask said. */
  readonly before?: string
}

/** Says what one ask wants. */
type ReadAsk = (ask: Ask) => Effect.Effect<AskKind, LocalModelUnavailable>

/** Opens the model of `folder`; closing the scope frees its memory. */
export type OpenAskSorter = (folder: string, threads: number) => Effect.Effect<ReadAsk, LocalModelUnavailable, FileSystem.FileSystem | Path.Path | Scope.Scope>

const ModelShape = Schema.Struct({
  /** What the outputs stand for, in order. */
  labels: Schema.NonEmptyArray(AskKind),
  maxTokens: Schema.Int,
  maxContextTokens: Schema.Int,
  classId: Schema.Int,
  separatorId: Schema.Int,
  wholePieces: Schema.Array(Schema.Int),
})
export type ModelShape = typeof ModelShape.Type

/** A long ask keeps its start and, mostly, its end, where the question or the request usually sits: a quarter and the rest. */
const clipped = (ids: ReadonlyArray<number>, room: number) => {
  if (ids.length <= room) return ids
  const head = Math.floor(room / 4)
  return [...ids.slice(0, head), ...ids.slice(ids.length - (room - head))]
}

/** What the model reads, as it was trained: the end of what came before, then the ask, each closed by the separator. */
export const inputIds = (encode: (text: string) => ReadonlyArray<number>, shape: Omit<ModelShape, 'labels' | 'wholePieces'>, ask: Ask) => [
  shape.classId,
  ...(ask.before === undefined ? [] : [...encode(ask.before).slice(-shape.maxContextTokens), shape.separatorId]),
  ...clipped(encode(ask.text), shape.maxTokens),
  shape.separatorId,
]

/** The model's folder as its export writes it, run by onnxruntime-node. */
export const openFolderSorter: OpenAskSorter = Effect.fn('ask sorter model open')(function* (folder: string, threads: number) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const failed = (cause: unknown) =>
    new LocalModelUnavailable({
      message: `the ask sorter model in ${folder} could not be used: ${String(cause)}`,
      hint: 'Copy model.onnx, pieces.json and config.json of the ask sorter into that folder again, or point Settings › Plugins › Local ask sorter › Folder at the folder that holds them.',
    })
  const read = <S extends Schema.Top & { readonly DecodingServices: never }>(name: string, schema: S) =>
    fs.readFileString(path.join(folder, name)).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(schema))), Effect.mapError(failed))
  const [shape, pieces] = yield* Effect.all([read('config.json', ModelShape), read('pieces.json', Schema.Array(Schema.String))])
  const tokenizer = makeAskTokenizer(pieces, shape.wholePieces)
  const runtime = yield* openOnnxRuntime({ threads, failed })
  const session = yield* runtime.open(path.join(folder, 'model.onnx'))

  return ask =>
    Effect.gen(function* () {
      const ids = inputIds(tokenizer.encode, shape, ask)
      const dims = [1, ids.length]
      const outputs = yield* runtime.run(session, {
        input_ids: runtime.int64(ids, dims),
        attention_mask: runtime.int64(
          ids.map(() => 1),
          dims,
        ),
      })
      const scores = yield* Effect.try({ try: () => floatData(outputs['logits'], 'logits'), catch: failed })

      return shape.labels.reduce((best, label, index) => ((scores[index] ?? -Infinity) > (scores[shape.labels.indexOf(best)] ?? -Infinity) ? label : best))
    })
})
