import { Schema } from 'effect'

export const defaultKeepMinutes = 5
export const defaultThreads = 2

/** `plugins.builtin.ask-sorter-local.config`; every field is optional. */
export const AskSorterLocalConfig = Schema.Struct({
  folder: Schema.optionalKey(Schema.NonEmptyString).annotate({
    description:
      'The folder that holds the ask sorter model: model.onnx, pieces.json and config.json, as its export writes them. Nothing is downloaded. Without it the word lists sort your asks.',
  }),
  keepMinutes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1440 }))).annotate({
    description: 'Minutes the model stays in memory after it read an ask (0–1440). Default 5. The next new ask after that loads it again.',
    default: defaultKeepMinutes,
  }),
  threads: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 16 }))).annotate({
    description: 'Processor threads the model may use for one ask (1–16). Default 2.',
    default: defaultThreads,
  }),
})
export type AskSorterLocalConfig = typeof AskSorterLocalConfig.Type
