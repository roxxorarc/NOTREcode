import { floatData, LocalModelUnavailable, openOnnxRuntime } from '@notrecode/title-local/onnx-runtime'
import { AskKind } from '@notrecode/workstream/contracts'
import { Effect, FileSystem, Path, Schema, type Scope } from 'effect'
import { CutOffs, type Reading, readingOf } from './opinion.ts'
import { makeAskTokenizer } from './tokenizer.ts'

interface AskSorter {
  readonly read: (text: string) => Effect.Effect<Reading, LocalModelUnavailable>
  readonly cutOffs: CutOffs
}

/** Opens the model of `folder`; closing the scope frees its memory. */
export type OpenAskSorter = (
  folder: string,
  threads: number,
) => Effect.Effect<AskSorter, LocalModelUnavailable, FileSystem.FileSystem | Path.Path | Scope.Scope>

const ModelShape = Schema.Struct({
  /** What the outputs stand for, in order. */
  labels: Schema.NonEmptyArray(AskKind),
  cutOffs: CutOffs,
  maxTokens: Schema.Int,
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

/** What the model reads, as it was trained: the ask alone, never the message around it. */
export const inputIds = (encode: (text: string) => ReadonlyArray<number>, shape: Pick<ModelShape, 'classId' | 'separatorId' | 'maxTokens'>, text: string) => [
  shape.classId,
  ...clipped(encode(text), shape.maxTokens),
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

  const readAsk = (text: string) =>
    Effect.gen(function* () {
      const ids = inputIds(tokenizer.encode, shape, text)
      const dims = [1, ids.length]
      const outputs = yield* runtime.run(session, {
        input_ids: runtime.int64(ids, dims),
        attention_mask: runtime.int64(
          ids.map(() => 1),
          dims,
        ),
      })
      const scores = yield* Effect.try({ try: () => floatData(outputs['logits'], 'logits'), catch: failed })

      return readingOf(shape.labels, scores)
    })

  return { read: readAsk, cutOffs: shape.cutOffs }
})
