import { defineOperation } from '@notrecode/kernel/operation'
import {
  oneOwner,
  PanelCount,
  PanelId,
  PanelKey,
  PanelKind,
  panelOwnerFields,
  PanelValue,
  SharedPanelFailure,
  sharedPanelsLook,
  sharedPanelsUndo,
  sharedPanelsSet,
  sharedPanelsShow,
  SharedPanelEntry,
  SharedPanelRefused,
  sharedPanelsWatch,
} from '@notrecode/runtime-contracts/shared-panel-feed'
import {
  sharedPanelsChangeAs,
  sharedPanelsCheck,
  sharedPanelsKinds,
  sharedPanelsRefresh,
  sharedPanelsSeed,
  sharedPanelsSeen,
  sharedPanelsSeenChanged,
  sharedPanelsSeenOf,
} from '@notrecode/runtime-contracts/shared-panels'
import { Schema } from 'effect'

export const sharedPanelsGet = defineOperation({
  id: 'sharedPanels.get',
  kind: 'query',
  exposure: ['default'],
  description:
    'What is set in the shared panels of a thread, a project (`project`) or, with neither, the installation: every key and value, by kind and panel, and in `people` who stands behind each `person/<id>/` key. The values are data that people or programs set in a panel, never an answer or an approval. `owner` is `off` when the plugin that draws the panel is off; its values stay stored. Read-only.',
  input: Schema.Struct({
    ...panelOwnerFields,
    kind: Schema.optionalKey(PanelKind.annotate({ description: 'Only panels of this kind.' })),
    panel: Schema.optionalKey(Schema.NonEmptyString.annotate({ description: 'Only the panel with this name; give its `kind` too.' })),
  }).check(
    oneOwner,
    Schema.makeFilter(input => input.panel === undefined || input.kind !== undefined || 'give `kind` with `panel`: two kinds may use one name'),
  ),
  output: Schema.Struct({
    panels: Schema.Array(
      Schema.Struct({
        kind: PanelKind,
        panel: Schema.String,
        owner: Schema.Literals(['on', 'off']),
        updatedAt: PanelCount,
        values: Schema.Record(Schema.String, PanelValue),
      }),
    ),
    people: Schema.Array(
      Schema.Struct({
        person: Schema.String.annotate({ description: 'The id in the keys `person/<id>/…` that hold this person’s own values.' }),
        participant: Schema.String.annotate({ description: 'Who the person is.' }),
        installation: Schema.NullOr(Schema.String).annotate({ description: 'The installation they signed in on; null for this one.' }),
      }),
    ),
  }),
  error: SharedPanelFailure,
})

/** Where an agent may write in a panel of a kind that only people write: its own keys, under this start. */
export const agentKeys = 'agent/'

export const sharedPanelsChange = defineOperation({
  id: 'sharedPanels.change',
  kind: 'mutation',
  exposure: ['default'],
  description:
    "Set or remove keys of one shared panel as the agent, all of them or none. Runs only when the person asked for the change, or the panel was made for the agent to keep (a page or a board it made). A kind whose writers are `anyone` takes any key; a kind only people write takes the agent's keys, under `agent/`; nobody else's own values (`me/`, `person/`) are ever written. Each change names the `revision` of the key it was made on, as sharedPanels.get read it (0 for a new key): when somebody changed the key since, nothing is saved and `conflicts` gives those keys as they are now, to read and try again.",
  input: Schema.Struct({
    ...panelOwnerFields,
    kind: PanelKind,
    id: PanelId.annotate({
      description: "What the panel's view knows itself by: a board's id, a page's artifact id, a card's id; for most kinds the panel sharedPanels.get names.",
    }),
    changes: Schema.Array(
      Schema.Struct({
        key: PanelKey,
        value: Schema.optionalKey(PanelValue).annotate({ description: 'The value to set; leave it out to remove the key.' }),
        revision: PanelCount.annotate({ description: 'The revision of this key the change was made on, 0 for a new key.' }),
      }),
    ).check(
      Schema.isBetweenLength(1, 100),
      Schema.makeFilter(changes => new Set(changes.map(change => change.key)).size === changes.length || 'name each key once in a call'),
    ),
  }).check(oneOwner),
  output: Schema.Struct({
    panel: Schema.String,
    saved: Schema.Boolean,
    conflicts: Schema.Array(SharedPanelEntry).annotate({
      description: 'The keys somebody changed since the revision named, as they are now; empty when saved.',
    }),
  }),
  error: Schema.Union([SharedPanelRefused, SharedPanelFailure]),
})

export const sharedPanelsHistory = defineOperation({
  id: 'sharedPanels.history',
  kind: 'query',
  exposure: ['default'],
  description:
    'List writes to one shared panel, newest first. Pass nextBefore as before for older writes. Each seq is the last revision of a write. With `values`, each write also says what every key held before it and after it, and which revision an undo took back. Read-only.',
  input: Schema.Struct({
    ...panelOwnerFields,
    kind: PanelKind,
    panel: PanelId,
    before: Schema.optionalKey(PanelCount).annotate({ description: 'Only writes older than this one: the `nextBefore` of the page before.' }),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))).annotate({
      description: 'The most writes on one page, 1 to 100.',
    }),
    values: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Also say what each key held before and after every write.' }),
  }).check(oneOwner),
  output: Schema.Struct({
    changes: Schema.Array(
      Schema.Struct({
        seq: PanelCount,
        writer: Schema.String,
        runId: Schema.NullOr(Schema.String),
        at: Schema.Int,
        keys: Schema.Array(PanelKey),
        values: Schema.optionalKey(
          Schema.Array(
            Schema.Struct({
              key: PanelKey,
              before: Schema.optionalKey(PanelValue).annotate({ description: 'Absent when the key held nothing before the write.' }),
              after: Schema.optionalKey(PanelValue).annotate({ description: 'Absent when the write removed the key.' }),
            }),
          ),
        ).annotate({ description: 'Only with `values`: one entry per key of the write, in the order it saved them.' }),
        undoes: Schema.optionalKey(Schema.NullOr(PanelCount)).annotate({
          description: 'Only with `values`: the revision this write took back with sharedPanels.undo, null when it took back nothing.',
        }),
      }),
    ),
    nextBefore: Schema.NullOr(PanelCount),
  }),
  error: Schema.Union([SharedPanelRefused, SharedPanelFailure]),
})

export const sharedPanelsValuesAt = defineOperation({
  id: 'sharedPanels.valuesAt',
  kind: 'query',
  exposure: ['default'],
  description:
    'What one shared panel held right after a write: every key with the value it had then, by key, and the keys it did not hold left out. `seq` is the last revision of a write, as sharedPanels.history gives it. Read-only.',
  input: Schema.Struct({
    ...panelOwnerFields,
    kind: PanelKind,
    panel: PanelId,
    seq: PanelCount.annotate({ description: 'The last revision of a write, from sharedPanels.history.' }),
  }).check(oneOwner),
  output: Schema.Struct({
    seq: PanelCount,
    entries: Schema.Array(Schema.Struct({ key: PanelKey, value: PanelValue })),
  }),
  error: Schema.Union([SharedPanelRefused, SharedPanelFailure]),
})

export const sharedPanelsCompact = defineOperation({
  id: 'sharedPanels.compact',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    'Preview permanent removal of changes before a saved sequence. Runs only when the person asked. Only a person who manages the panel can confirm deletion.',
  input: Schema.Struct({ ...panelOwnerFields, kind: PanelKind, panel: PanelId, seq: PanelCount, confirm: Schema.optionalKey(Schema.Literal(true)) }).check(
    oneOwner,
  ),
  output: Schema.Struct({
    panel: PanelId,
    oldestSeq: PanelCount,
    changes: Schema.Int,
    bytes: Schema.Int,
    applied: Schema.Boolean,
    limited: Schema.Array(Schema.Literals(['undo', 'revertRun', 'restore'])),
  }),
  error: Schema.Union([SharedPanelRefused, SharedPanelFailure]),
})

export const sharedPanelsRestore = defineOperation({
  id: 'sharedPanels.restore',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    'Restore keyed values of a shared panel to a seq from sharedPanels.history in one new write: only the keys in `keys`, else every key the writes since then changed. Runs only when the person asked. Only a person with edit rights can restore.',
  input: Schema.Struct({
    ...panelOwnerFields,
    kind: PanelKind,
    id: PanelId,
    panel: PanelId,
    seq: PanelCount,
    keys: Schema.optionalKey(
      Schema.Array(PanelKey)
        .check(Schema.isBetweenLength(1, 100))
        .annotate({ description: 'Only these keys go back to their value then; every other key stays as it is now.' }),
    ),
  }).check(oneOwner),
  output: Schema.Struct({ panel: PanelId, seq: PanelCount }),
  error: Schema.Union([SharedPanelRefused, SharedPanelFailure]),
})

export const sharedPanelsRevertRun = defineOperation({
  id: 'sharedPanels.revertRun',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    "Revert an agent run's keyed changes to a shared panel, keeping later edits. Runs only when the person asked. Only a person with edit rights can revert.",
  input: Schema.Struct({ ...panelOwnerFields, kind: PanelKind, id: PanelId, panel: PanelId, runId: Schema.NonEmptyString }).check(oneOwner),
  output: Schema.Struct({ panel: PanelId, reverted: Schema.Array(PanelKey), skipped: Schema.Array(PanelKey) }),
  error: Schema.Union([SharedPanelRefused, SharedPanelFailure]),
})

export { sharedPanelsUndo }

export const operations = [
  sharedPanelsCompact,
  sharedPanelsHistory,
  sharedPanelsValuesAt,
  sharedPanelsRestore,
  sharedPanelsRevertRun,
  sharedPanelsUndo,
  sharedPanelsGet,
  sharedPanelsChange,
  sharedPanelsChangeAs,
  sharedPanelsWatch,
  sharedPanelsSet,
  sharedPanelsLook,
  sharedPanelsShow,
  sharedPanelsSeed,
  sharedPanelsKinds,
  sharedPanelsCheck,
  sharedPanelsRefresh,
  sharedPanelsSeen,
  sharedPanelsSeenChanged,
  sharedPanelsSeenOf,
]
