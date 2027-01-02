import { assert, describe, it } from '@effect/vitest'
import { inputIds } from '../src/model.ts'
import { readingOf, secondOpinion } from '../src/opinion.ts'
import { makeAskTokenizer } from '../src/tokenizer.ts'

const pieces = ['<pad>', '<eos>', '<unk>', '<0xC3>', '<0xA9>', '\n\n', '▁', 'a', 'b', 'c', 'bc', '▁a', 'ab', '▁ab', '\n']
const tokenizer = makeAskTokenizer(pieces, [0, 1, 2, 5])
const read = (text: string) => tokenizer.encode(text).map(id => pieces[id])

describe('the ask sorter tokenizer', () => {
  it('merges the piece listed first, matches whole pieces as they are and falls back to bytes', () => {
    assert.deepStrictEqual(read('abc'), ['▁a', 'bc'], 'bc is listed before ab and ▁a')
    assert.deepStrictEqual(read('ab'), ['▁ab'])
    assert.deepStrictEqual(read('a\n\na'), ['▁a', '\n\n', '▁a'])
    assert.deepStrictEqual(read('é'), ['▁', '<0xC3>', '<0xA9>'])
    assert.deepStrictEqual(read('z'), ['▁', '<unk>'])
    assert.deepStrictEqual(read(''), [])
  })

  it('gives the model the start and the end of a long ask', () => {
    const encode = (text: string) => text.split(' ').map(Number)
    const shape = { classId: 1, separatorId: 1, maxTokens: 4 }
    assert.deepStrictEqual(inputIds(encode, shape, '10 11'), [1, 10, 11, 1])
    assert.deepStrictEqual(inputIds(encode, shape, '10 11 12 13 14 15'), [1, 10, 13, 14, 15, 1])
  })

  it('turns the scores into how sure it is of a question, and the best other kind', () => {
    const reading = readingOf(['question', 'request', 'agreement'], [Math.log(6), Math.log(1), Math.log(3)])
    assert.closeTo(reading.question, 0.6, 1e-9)
    assert.strictEqual(reading.otherwise, 'agreement')
  })

  it('overrules the words only where the model is sure', () => {
    const cutOffs = { dropBelow: 0.1, addFrom: 0.8 }
    const kind = (words: 'question' | 'request' | 'agreement', question: number) => secondOpinion(words, { question, otherwise: 'request' }, cutOffs)
    assert.deepStrictEqual([kind('question', 0.09), kind('question', 0.1)], ['request', 'question'])
    assert.deepStrictEqual([kind('request', 0.79), kind('request', 0.8)], ['request', 'question'])
    assert.strictEqual(kind('agreement', 0.5), 'agreement', 'the words keep the kind the model is not sure about')
  })
})
