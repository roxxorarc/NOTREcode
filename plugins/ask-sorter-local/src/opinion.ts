import type { AskKind } from '@notrecode/workstream/contracts'
import { Schema } from 'effect'

/** What the model makes of one ask. */
export interface Reading {
  /** How sure it is that the ask is a question, from 0 to 1. */
  readonly question: number
  /** What the ask is when it is no question. */
  readonly otherwise: AskKind
}

const Share = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))
/** How sure the model must be to overrule the words; measured for each export, so they sit next to its weights. */
export const CutOffs = Schema.Struct({
  /** An ask the words call a question is none when the model gives `question` less than this. */
  dropBelow: Share,
  /** An ask the words call something else is a question when the model gives `question` this much. */
  addFrom: Share,
})
export type CutOffs = typeof CutOffs.Type

/** The model's raw scores as a reading: shares that add up to 1, and the best kind that is no question. */
export const readingOf = (labels: ReadonlyArray<AskKind>, scores: ArrayLike<number>): Reading => {
  const scored = labels.map((label, index) => ({ label, score: scores[index] ?? -Infinity }))
  const top = Math.max(...scored.map(({ score }) => score))
  const share = ({ score }: { readonly score: number }) => Math.exp(score - top)
  const total = scored.reduce((sum, one) => sum + share(one), 0)
  const others = scored.filter(({ label }) => label !== 'question').sort((a, b) => b.score - a.score)
  return {
    question: scored.filter(({ label }) => label === 'question').reduce((sum, one) => sum + share(one), 0) / total,
    otherwise: others[0]?.label ?? 'request',
  }
}

/** The words decide unless the model is sure they are wrong. */
export const secondOpinion = (words: AskKind, reading: Reading, cutOffs: CutOffs): AskKind => {
  if (words === 'question') return reading.question < cutOffs.dropBelow ? reading.otherwise : words
  return reading.question >= cutOffs.addFrom ? 'question' : words
}
