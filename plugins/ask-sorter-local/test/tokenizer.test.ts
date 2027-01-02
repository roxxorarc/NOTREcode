import { assert, describe, it } from '@effect/vitest'
import { inputIds } from '../src/model.ts'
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

  it('gives the model the end of what came before, then the start and the end of a long ask', () => {
    const encode = (text: string) => text.split(' ').map(Number)
    const shape = { classId: 1, separatorId: 1, maxTokens: 4, maxContextTokens: 2 }
    assert.deepStrictEqual(inputIds(encode, shape, { text: '10 11' }), [1, 10, 11, 1])
    assert.deepStrictEqual(inputIds(encode, shape, { text: '10 11 12 13 14 15', before: '20 21 22' }), [1, 21, 22, 1, 10, 13, 14, 15, 1])
  })
})
