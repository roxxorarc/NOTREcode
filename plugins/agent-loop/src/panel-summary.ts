import { Schema } from 'effect'

// The published SDK client bundles the loop's contracts module whole; the pure marks let it drop these schemas and the
// internal `agent.context.inject` contract it never calls (`packages/sdk/test/browser-bundle-size.test.ts`).

/**
 * One change of a plugin's own summary, the time as epoch millis: every reader writes it in its own zone and clock style
 * (`TextKit.clock`), never the writer's.
 */
export const PanelChange = /* @__PURE__ */ Schema.Struct({
  /** What happened, in the contributing plugin's own words: "Sam ticked jacket". */
  text: Schema.String,
  /** When it happened; absent from a row that names no time ("and 2 more changes"). */
  at: /* @__PURE__ */ Schema.optionalKey(Schema.Number),
})

/** What a plugin wrote of a panel's changes: a heading that counts them, then a row per change. */
export const PanelSummary = /* @__PURE__ */ Schema.Struct({
  /** How many changes the heading counts. */
  count: Schema.Int,
  /** What the heading counts from; absent when it counts every change. */
  since: /* @__PURE__ */ Schema.optionalKey(Schema.Number),
  rows: /* @__PURE__ */ Schema.Array(PanelChange),
})
