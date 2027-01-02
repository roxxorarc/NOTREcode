import { Effect } from 'effect'

import type { DecoderRun, TitleSession } from './beam.ts'
import { beams } from './beam.ts'
import { floatData, LocalModelUnavailable, openOnnxRuntime, type OrtTensor } from './onnx-runtime.ts'

/** The model runner: onnxruntime-node over the encoder and the decoder that the notre-title `export.py` writes. */

const failedRun = (folder: string) => (cause: unknown) =>
  new LocalModelUnavailable({
    message: `the title model in ${folder} could not run: ${String(cause)}`,
    hint: 'Copy the files of the notre-title export into that folder again (encoder.onnx, decoder.onnx, weights.bin, spiece.model and config.json), then ask for a title again.',
  })

export interface OnnxTitleSessionOptions {
  readonly folder: string
  /** `path.join(folder, name)`, from the platform's Path service. */
  readonly fileIn: (name: string) => string
  /** `num_heads`, `d_kv` and `vocab_size` of the model's `config.json`. */
  readonly heads: number
  readonly keySize: number
  readonly vocabulary: number
  readonly threads: number
}

/**
 * The two models of the folder. The encoder also writes the message's attention keys, one copy that every beam reads; the
 * decoder returns only the keys of the words written so far, so a step copies kilobytes instead of the whole message's keys.
 * Closing the scope releases both.
 */
export const openOnnxTitleSession = Effect.fn('title model open')(function* (options: OnnxTitleSessionOptions) {
  const failed = failedRun(options.folder)
  const runtime = yield* openOnnxRuntime({ threads: options.threads, failed })
  const { float, int64, run } = runtime
  const opened = (name: string) => runtime.open(options.fileIn(name))
  const [encoder, decoder] = yield* Effect.all([opened('encoder.onnx'), opened('decoder.onnx')], { concurrency: 2 })
  const pastNames = decoder.inputNames.filter(name => name.startsWith('past_key_values'))
  const { heads, keySize, vocabulary } = options
  /** Beam `b` of the result holds beam `keep[b]` of `tensor`. */
  const reorder = (tensor: OrtTensor, keep: ReadonlyArray<number>): OrtTensor => {
    const data = floatData(tensor, 'present')
    const size = data.length / beams
    const next = new Float32Array(data.length)
    keep.forEach((from, beam) => next.set(data.subarray(from * size, (from + 1) * size), beam * size))
    return float(next, tensor.dims)
  }

  const start = (ids: ReadonlyArray<number>) =>
    Effect.gen(function* () {
      const length = ids.length
      const encoded = yield* run(encoder, {
        input_ids: int64(ids, [1, length]),
        attention_mask: int64(
          ids.map(() => 1),
          [1, length],
        ),
      })
      const mask = int64(
        Array.from({ length: beams * length }, () => 1),
        [beams, length],
      )
      const messageKeys: Record<string, OrtTensor> = {}
      for (const name of pastNames.filter(past => !past.includes('.decoder.'))) {
        const key = encoded[name.replace('past_key_values', 'present')]
        if (key === undefined) return yield* failed(`the encoder wrote no ${name}`)
        messageKeys[name] = key
      }
      const wordNames = pastNames.filter(name => name.includes('.decoder.'))
      let words: Record<string, OrtTensor> = Object.fromEntries(wordNames.map(name => [name, float(new Float32Array(0), [beams, heads, 0, keySize])]))
      /** What the last step wrote, in the beam order of that step. */
      let written: Record<string, OrtTensor> = {}
      const decoderRun: DecoderRun<LocalModelUnavailable> = {
        step: (tokens, keep) =>
          Effect.gen(function* () {
            if (keep !== null) {
              words = yield* Effect.try({
                try: () =>
                  Object.fromEntries(
                    wordNames.map(name => {
                      const fresh = written[name.replace('past_key_values', 'present')]
                      if (fresh === undefined) throw new Error(`the decoder wrote no ${name}`)
                      return [name, reorder(fresh, keep)]
                    }),
                  ),
                catch: failed,
              })
            }
            const outputs = yield* run(decoder, {
              encoder_attention_mask: mask,
              input_ids: int64(tokens, [beams, 1]),
              ...messageKeys,
              ...words,
            })
            written = outputs
            const logitsTensor = outputs['logits']
            const all = yield* Effect.try({ try: () => floatData(logitsTensor, 'logits'), catch: failed })
            const positions = logitsTensor?.dims[1] ?? 1
            // The last position of each beam; with cached keys there is only one.
            const logits = new Float32Array(beams * vocabulary)
            for (let beam = 0; beam < beams; beam++) {
              const from = (beam * positions + positions - 1) * vocabulary
              logits.set(all.subarray(from, from + vocabulary), beam * vocabulary)
            }

            return logits
          }),
      }

      return decoderRun
    })

  return { vocabulary, start } satisfies TitleSession<LocalModelUnavailable>
})
