import { lineReader } from '../parse.ts'
import { treeRule } from '../rule.ts'

/** The pin an entry module writes after its tags, spelled one way so a reader and this rule agree. */
export const pin = 'as const satisfies ReadonlyArray<PluginTag>'

/** A `tags:` literal, however many lines it spans: its elements are words of the closed list, never a `]`. */
const literal = /tags\s*:\s*\[[^\]]*\]/gu

/**
 * The shape whose manifest someone else pins: an entry built by `commandBuiltin` (`packages/cli-plugin`) writes no tags of
 * its own, and the helper's one literal carries the pin for every command that ships.
 */
const sharedHelper = /\bcommandBuiltin\s*\(/u

/**
 * A new built-in shipped `tags: ['interface']` — a word outside the closed list (`PluginTag`, in
 * `@notrecode/runtime-contracts`) — in 2027-01-02. The literal passed `tsc`, because an entry module exports a plain
 * object that only the runtime narrows (`isEntryDeclaration`), so no declared type reached its `tags`; the mistake
 * surfaced much later, when `plugins.list` failed to encode the tag. Every entry module pins its tags where it writes
 * them now, and this rule is what keeps the next new one pinned: that shape is written by hand in each package, so
 * nothing but a rule reads the ones added after today.
 */
export const builtinTags = treeRule({
  id: 'builtin-tags',
  reads: path => /^plugins\/[^/]+\/src\/builtin\.ts$/u.test(path),
  scan: ({ path, text }): ReadonlyArray<string> | undefined => {
    const lineOf = lineReader(text)
    const literals = [...text.matchAll(literal)]
    const unpinned = literals.flatMap(match =>
      /^\s*as const satisfies ReadonlyArray<PluginTag>/u.test(text.slice(match.index + match[0].length))
        ? []
        : [`${path}:${String(lineOf(match.index))} tags: [...] is not pinned to PluginTag`],
    )
    if (unpinned.length > 0) return unpinned
    // An entry the shared helper builds writes no literal of its own; one that writes none either declares no tags.
    return literals.length === 0 && !sharedHelper.test(text) ? [`${path} declares no manifest tags`] : undefined
  },
})
