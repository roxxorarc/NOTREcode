/**
 * The ask sorter's tokenizer: byte-pair merging over the model's list of pieces (Gemma's 256,000-piece vocabulary), in the
 * plain form the model was trained with. Two pieces merge when their text together is a piece, the one listed first winning,
 * so the list alone is enough and no merge table is shipped. Checked against Hugging Face's tokenizers on 600 invented texts.
 */
export interface AskTokenizer {
  readonly encode: (text: string) => ReadonlyArray<number>
}

const space = '▁'
const unknownPiece = '<unk>'
const hexByte = (byte: number) => `<0x${byte.toString(16).toUpperCase().padStart(2, '0')}>`
/** `&`, `.` and the like stand for themselves in the pattern of whole pieces. */
const literal = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/-]/gu, String.raw`\$&`)

interface Merge {
  readonly at: number
  readonly piece: number
  readonly leftLength: number
}

/** The piece listed first merges first; of two ways to the same piece, the one with the longer left part, then the earlier. */
const before = (a: Merge, b: Merge) => a.piece < b.piece || (a.piece === b.piece && a.leftLength > b.leftLength)

/**
 * `wholePieces` are the pieces matched as they are in the text before anything else (control words, runs of line breaks);
 * each is its place in `pieces`. Words repeat a lot between asks, so the last few thousand keep their answer.
 */
export const makeAskTokenizer = (pieces: ReadonlyArray<string>, wholePieces: ReadonlyArray<number>): AskTokenizer => {
  const ids = new Map(pieces.map((piece, id) => [piece, id]))
  const unknown = ids.get(unknownPiece) ?? 0
  const byLength = wholePieces
    .flatMap(id => pieces[id] ?? [])
    .filter(piece => piece !== '')
    .toSorted((a, b) => b.length - a.length)
  const whole = byLength.length === 0 ? undefined : new RegExp(`(${byLength.map(literal).join('|')})`, 'u')
  const encoder = new TextEncoder()
  const kept = new Map<string, ReadonlyArray<number>>()
  const keepAtMost = 5000

  const bytesOf = (character: string): ReadonlyArray<number> => {
    const bytes = Array.from(encoder.encode(character), byte => ids.get(hexByte(byte)))
    return bytes.every(id => id !== undefined) ? bytes : [unknown]
  }

  const encodeWord = (word: string): ReadonlyArray<number> => {
    const known = kept.get(word)
    if (known !== undefined) return known
    const parts = Array.from(word)
    for (;;) {
      let best: Merge | undefined
      for (let at = 0; at + 1 < parts.length; at++) {
        const left = parts[at] ?? ''
        const piece = ids.get(left + (parts[at + 1] ?? ''))
        if (piece === undefined) continue
        const merge = { at, piece, leftLength: left.length }
        if (best === undefined || before(merge, best)) best = merge
      }
      if (best === undefined) break
      parts.splice(best.at, 2, (parts[best.at] ?? '') + (parts[best.at + 1] ?? ''))
    }
    const encoded = parts.flatMap(part => ids.get(part) ?? bytesOf(part))
    if (kept.size >= keepAtMost) kept.clear()
    kept.set(word, encoded)
    return encoded
  }

  const encodePlain = (text: string): ReadonlyArray<number> => {
    const marked = text.replaceAll(' ', space)
    const words = (marked.startsWith(space) ? marked : space + marked).match(/▁[^▁]*/gu) ?? []
    return words.flatMap(encodeWord)
  }

  return {
    encode: text =>
      (whole === undefined ? [text] : text.split(whole)).flatMap((part, index) => {
        if (part === '') return []
        // `split` with one group puts the matched pieces at the odd places.
        return index % 2 === 1 ? [ids.get(part) ?? unknown] : encodePlain(part)
      }),
  }
}
