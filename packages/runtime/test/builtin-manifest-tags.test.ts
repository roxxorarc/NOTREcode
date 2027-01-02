import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'
import type { PluginTag } from '@notrecode/runtime-contracts/plugin-tag'

/**
 * A built-in's manifest tags are checked where they are written, and nowhere else: an entry module
 * (`plugins/<id>/src/builtin.ts`) exports a plain object, which the runtime only narrows at run time
 * (`isEntryDeclaration`, `distribution-entries.ts`). Unpinned, `tags: ['interface']` widens to that string, passes the
 * typecheck, and reaches `plugins.list`, which fails to encode it. Every entry module pins its tags with
 * `as const satisfies ReadonlyArray<PluginTag>`; the `@ts-expect-error` below is what proves the pin bites. Strip the pin
 * and `node --run typecheck` fails with "Unused '@ts-expect-error' directive": the mistake that started this line is then
 * exactly the mistake this test catches.
 */

/** The shape an entry module declares: a plain object, its manifest tags pinned to the closed list. */
const scratchEntry = {
  id: 'scratch-entry',
  description: 'A scratch built-in: the shape `plugins/<id>/src/builtin.ts` declares.',
  enabledByDefault: false,
  config: Schema.Struct({}),
  manifest: {
    tags: ['ui', 'agents'] as const satisfies ReadonlyArray<PluginTag>,
    area: 'general' as const,
    name: 'Scratch entry',
  },
  load: async () => [],
}

describe('a built-in entry’s manifest tags', () => {
  it('keeps the words it declares, which the Plugins page filters by', () => {
    assert.deepStrictEqual(scratchEntry.manifest.tags, ['ui', 'agents'])
  })

  it('does not compile a tag outside the closed list', () => {
    const wrongTag = {
      manifest: {
        // @ts-expect-error -- `interface` is not a PluginTag: the pin refuses it, where an unpinned literal widens to it
        tags: ['interface'] as const satisfies ReadonlyArray<PluginTag>,
        area: 'general' as const,
        name: 'Wrong tag',
      },
    }

    assert.deepStrictEqual(wrongTag.manifest.tags, ['interface'])
  })
})
