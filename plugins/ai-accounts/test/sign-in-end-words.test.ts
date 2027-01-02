import { assert, describe, it } from '@effect/vitest'
import type { AuthStatus } from '../src/contracts.ts'
import { SignInEndDate, signInEndWords, signInSoon, signInWhen } from '../src/sign-in-end-date.ts'

/**
 * One rule for a sign-in's end on every surface: a passed end reads Signed out, an end within a week
 * reads Sign-in ends, a later one reads sign in again before, and a success after the end drops a passed date.
 */

const day = 24 * 60 * 60_000
const now = Date.UTC(2027, 0, 2, 12)

const status = (patch: Partial<AuthStatus>): AuthStatus => ({
  account: 'cc-a',
  state: 'authenticated',
  method: 'claude.ai',
  detail: 'signed in',
  checkedAt: now,
  ...patch,
})

describe('the sign-in end rule', () => {
  it('words a passed, a soon and a later end', () => {
    assert.strictEqual(signInWhen(now - 1, now), 'passed')
    assert.strictEqual(signInWhen(now, now), 'passed')
    assert.strictEqual(signInWhen(now + 3 * day, now), 'soon')
    assert.strictEqual(signInWhen(now + signInSoon, now), 'soon')
    assert.strictEqual(signInWhen(now + signInSoon + 1, now), 'later')
  })

  it('words the CLI line for each case, and none for a key or an undated check', () => {
    assert.strictEqual(signInEndWords(undefined, now), null)
    assert.strictEqual(signInEndWords(null, now), 'when this sign-in ends: unknown')
    assert.strictEqual(signInEndWords(now - day, now), 'Signed out 2027-01-01')
    assert.strictEqual(signInEndWords(now + 3 * day, now), 'Sign-in ends 2027-01-05 12:00')
    assert.strictEqual(signInEndWords(now + 30 * day, now), 'sign in again before 2027-02-01 12:00')
  })

  it('drops a passed date when a success proves the sign-in, and keeps one still ahead', () => {
    const passed = status({ signInEndsAt: now - day, signInEndAskedAt: now - 2 * day })
    assert.deepStrictEqual(SignInEndDate.proven(passed, now), { signInEndAskedAt: now - 2 * day })
    // Without a proof the passed date stays, so the account keeps reading Signed out.
    assert.strictEqual(SignInEndDate.kept(passed).signInEndsAt, now - day)
    const ahead = status({ signInEndsAt: now + 3 * day })
    assert.strictEqual(SignInEndDate.proven(ahead, now).signInEndsAt, now + 3 * day)
  })
})
