import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { PanelSummary } from './panel-summary.ts'

export const ContextInjection = /* @__PURE__ */ Schema.Struct({
  /** `mention`: what a plugin resolved for a `@<kind>:` token in the thread (a backlog item), keyed by the token. */
  /** `host-resumed`: the host slept and came back (keep-awake's sleep watch), keyed by the resumption time. */
  /** `shared-panel`: somebody else changed a shared panel of the thread, keyed by `<kind> <panel>`. */
  kind: /* @__PURE__ */ Schema.Literals([
    'time',
    'child-settled',
    'file-changed',
    'notification',
    'skill-loaded',
    'memory',
    'instructions',
    'mention',
    'host-resumed',
    'shared-panel',
  ]),
  /** Stable per kind and subject; the last contribution for a kind and key wins. */
  key: Schema.String,
  text: Schema.String,
  /**
   * The same changes as the rows a person reads, in the contributing plugin's own words: a heading that counts them
   * ("2 changes since 9:30") and a row per change with who made it and when ("Sam ticked jacket"). Every time is epoch
   * millis, so each reader writes it in its own zone and clock style. Only a view draws them; the agent reads `text`.
   */
  summary: /* @__PURE__ */ Schema.optionalKey(PanelSummary),
  source: Schema.String,
})
export type ContextInjection = typeof ContextInjection.Type

/** Internal, unexposed read. Only the running loop can ask for the snapshot of its own thread. */
export const agentContextInject = /* @__PURE__ */ defineOperation({
  id: 'agent.context.inject',
  kind: 'query',
  description: 'Collect this model step’s current context. Plugin finalizers may append typed contributions. Only the agent loop can invoke it.',
  input: /* @__PURE__ */ Schema.Struct({ threadId: Schema.String, agent: Schema.String, step: Schema.Int }),
  output: /* @__PURE__ */ Schema.Array(ContextInjection),
})
