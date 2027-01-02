import { assert, describe, it } from '@effect/vitest'
import { builtinTags, pin } from '../rules/builtin-tags.ts'

const path = 'plugins/scratch/src/builtin.ts'

/** An entry module as a plugin writes it: a plain object, its manifest tags where the pin belongs. */
const entry = (tags: string) =>
  `export const scratchBuiltin = {
  id: 'scratch',
  description: 'A scratch built-in.',
  enabledByDefault: false,
  config: Schema.Struct({}),
  manifest: {
    ${tags}
    area: 'general' as const,
    name: 'Scratch',
  },
  load: async () => [],
}
`

const scan = (text: string) => builtinTags.scan({ path, text })

describe('a built-in entry pins its manifest tags', () => {
  it('refuses the literal of a built-in that shipped a word outside the closed list, and reads the pin as clean', () => {
    // The shape that shipped `tags: ['interface']`: nothing applied a type to it, so `tsc` stayed quiet.
    assert.deepStrictEqual(scan(entry("tags: ['interface'] as const,")), [`${path}:7 tags: [...] is not pinned to PluginTag`])
    assert.deepStrictEqual(scan(entry("tags: ['ui'],")), [`${path}:7 tags: [...] is not pinned to PluginTag`])
    assert.isUndefined(scan(entry(`tags: ['ui'] as const satisfies ReadonlyArray<PluginTag>,`)))
  })

  it('reads a literal that spans lines the same way, the pin after its closing bracket', () => {
    assert.deepStrictEqual(scan(entry("tags: [\n      'ui',\n      'agents',\n    ] as const,")), [`${path}:7 tags: [...] is not pinned to PluginTag`])
    assert.isUndefined(scan(entry(`tags: [\n      'ui',\n      'agents',\n    ] ${pin},`)))
  })

  it('allows the entry commandBuiltin builds, which writes no literal and pins the one it owns', () => {
    assert.isUndefined(scan("export const cliChatBuiltin = commandBuiltin('cli-chat', 'Send a message from the shell.')"))
    // Spreading the helper's manifest keeps its pinned tags, so the entry adds capabilities and writes no tags itself.
    assert.isUndefined(
      scan(`const editor = commandBuiltin('acp', 'Serve editor sessions.')
export const acpBuiltin = {
  id: editor.id,
  manifest: { ...editor.manifest, capabilities: { permissions: ['process' as const] } },
}
`),
    )
  })

  it('refuses an entry that declares no tags at all, which no helper supplies', () => {
    assert.deepStrictEqual(
      scan(`export const scratchBuiltin = {
  id: 'scratch',
  manifest: { area: 'general' as const },
}
`),
      [`${path} declares no manifest tags`],
    )
  })

  it('reads only a plugin’s entry module, so a view or a test of one is nobody of this rule’s business', () => {
    assert.isFalse(builtinTags.reads('plugins/scratch/src/index.ts'))
    assert.isFalse(builtinTags.reads('plugins/scratch/test/builtin.test.ts'))
    assert.isTrue(builtinTags.reads(path))
  })
})
