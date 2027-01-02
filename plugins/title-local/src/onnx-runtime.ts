import { Effect, Schema } from 'effect'

/**
 * onnxruntime-node for the small models notrecode runs in its own process (Local titles, Local ask sorter). The package is
 * not a dependency of notrecode: it stays out of the default install, each plugin lists it under
 * `notrecode.requires.packages`, and it is imported when a model first loads. The types below are the part of its API these
 * plugins call, checked against onnxruntime-node 1.31.1.
 */

const onnxRuntimePackage = 'onnxruntime-node'
const onnxRuntimeVersion = '1.31.1'

export interface OrtTensor {
  readonly data: unknown
  readonly dims: ReadonlyArray<number>
}
export interface OrtSession {
  readonly inputNames: ReadonlyArray<string>
  readonly outputNames: ReadonlyArray<string>
  readonly run: (feeds: Record<string, OrtTensor>) => Promise<Record<string, OrtTensor>>
  /** Frees the model's memory, which garbage collection alone does not. */
  readonly release: () => Promise<void>
}
interface OrtModule {
  readonly Tensor: new (type: 'float32' | 'int64', data: Float32Array | BigInt64Array, dims: ReadonlyArray<number>) => OrtTensor
  readonly InferenceSession: {
    readonly create: (
      path: string,
      options: {
        readonly intraOpNumThreads: number
        readonly interOpNumThreads: number
        readonly graphOptimizationLevel: 'all'
        readonly executionProviders: ReadonlyArray<string>
      },
    ) => Promise<OrtSession>
  }
}

/** onnxruntime-node is not installed here, or the model files could not be loaded or run. */
export class LocalModelUnavailable extends Schema.TaggedError<LocalModelUnavailable>()('LocalModelUnavailable', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/**
 * The module specifier sits in a variable so no bundler or type check tries to resolve a package notrecode does not
 * depend on; the import happens when a model first loads, never at boot.
 */
const importRuntime = Effect.tryPromise({
  try: async () => {
    const loaded: { readonly default?: OrtModule } & Partial<OrtModule> = await import(onnxRuntimePackage)
    // SAFETY: a module with an InferenceSession export is the ESM build of onnxruntime-node, whose named exports are OrtModule.
    const runtime = loaded.InferenceSession === undefined ? loaded.default : (loaded as OrtModule)
    if (runtime === undefined) throw new Error('the package has no InferenceSession')
    return runtime
  },
  catch: cause =>
    new LocalModelUnavailable({
      message: `${onnxRuntimePackage} could not be imported: ${String(cause)}`,
      hint: `Install it where notrecode resolves its plugins' imports (pnpm add ${onnxRuntimePackage}@${onnxRuntimeVersion}), then try again.`,
    }),
})

/** The runtime with `threads` processor threads per model; `failed` words an error of this model's files. */
export const openOnnxRuntime = Effect.fn('onnx runtime open')(function* (options: {
  readonly threads: number
  readonly failed: (cause: unknown) => LocalModelUnavailable
}) {
  const ort = yield* importRuntime
  const { failed, threads } = options

  return {
    /** One model file; closing the scope frees its memory. */
    open: (file: string) =>
      Effect.acquireRelease(
        Effect.tryPromise({
          try: () =>
            ort.InferenceSession.create(file, {
              intraOpNumThreads: threads,
              interOpNumThreads: 1,
              graphOptimizationLevel: 'all',
              executionProviders: ['cpu'],
            }),
          catch: failed,
        }),
        session => Effect.ignore(Effect.tryPromise(() => session.release())),
      ),
    run: (session: OrtSession, feeds: Record<string, OrtTensor>) => Effect.tryPromise({ try: () => session.run(feeds), catch: failed }),
    int64: (values: ReadonlyArray<number>, dims: ReadonlyArray<number>) => new ort.Tensor('int64', BigInt64Array.from(values, BigInt), dims),
    float: (data: Float32Array, dims: ReadonlyArray<number>) => new ort.Tensor('float32', data, dims),
  }
})

export const floatData = (tensor: OrtTensor | undefined, name: string): Float32Array => {
  if (tensor === undefined || !(tensor.data instanceof Float32Array)) throw new Error(`the model returned no float output ${name}`)
  return tensor.data
}
