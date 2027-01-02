import { assert, it } from '@effect/vitest'
import { Effect } from 'effect'
import { outgoingInput, verbatimOf } from '../src/peer-client.ts'
import { makeRedactor } from '../src/redaction.ts'

/** An invented `sk-` piece, never a real key: the shape the redaction rule matches. */
const invented = 'sk-invented0000000000000000'

/** A provisioning copy's input as the sender builds it: a resource target, and a delivery whose sealed fields are base64url. */
const copy = {
  target: 'notre://installation/account-provision/device-linux',
  delivery: {
    receipt: 'prv_0123456789abcdef',
    sealed: { v: 1, header: 'Zm9v', ephemeral: 'Zm9v', salt: 'Zm9v', nonce: 'Zm9v', ciphertext: `Zm9v${invented}Zm9v` },
  },
}

it.effect('the copy leaves its sealed fields raw and redacts every other string, even one holding an sk- value', () =>
  Effect.gen(function* () {
    const redactor = yield* makeRedactor(undefined)
    // SAFETY: `outgoingInput` keeps every object key and array shape of its input (it only rewrites strings), so `copy` reads back with its own fields.
    const sent = outgoingInput(redactor, 'peers.accounts.provisionCopy', { ...copy, target: `${copy.target}/${invented}` }) as typeof copy

    // The sealed fields are the copy's own ciphertext: they arrive byte for byte, so the other machine can open them.
    assert.strictEqual(sent.delivery.sealed.ciphertext, `Zm9v${invented}Zm9v`)
    assert.strictEqual(sent.delivery.sealed.header, 'Zm9v')
    assert.lengthOf(verbatimOf('peers.accounts.provisionCopy'), 5, 'header, ephemeral, salt, nonce, ciphertext')

    // Every other string of the same call is still redacted: the sk- value in `target` never leaves as written.
    assert.notInclude(sent.target, invented)
    assert.include(sent.target, '[redacted:openai-key]')
    assert.strictEqual(sent.delivery.receipt, copy.delivery.receipt)
  }),
)

it.effect('another operation redacts the same sk- piece in a sealed-looking field', () =>
  Effect.gen(function* () {
    const redactor = yield* makeRedactor(undefined)
    // SAFETY: `outgoingInput` keeps every object key and array shape of its input (it only rewrites strings), so `copy` reads back with its own fields.
    const sent = outgoingInput(redactor, 'peers.threads.post', copy) as typeof copy
    assert.notInclude(sent.delivery.sealed.ciphertext, invented)
    assert.include(sent.delivery.sealed.ciphertext, '[redacted:openai-key]')
  }),
)
