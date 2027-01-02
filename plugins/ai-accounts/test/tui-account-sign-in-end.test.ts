import { assert, describe, it } from '@effect/vitest'
import accountsScreen from '../src/tui/accounts.ts'
import { signInEndWords } from '../src/sign-in-end-date.ts'

const checkedAt = Date.UTC(2026, 11, 25, 9, 30)

/** What the terminal prints after `s` on a signed-in account: the status as the op returns it, with the words it sets. */
const printed = (fields: { readonly signInEndsAt?: number | null }) => {
  const words = signInEndWords(fields.signInEndsAt, checkedAt)
  return accountsScreen.actions
    ?.find(action => action.key === 's')
    ?.format?.({
      account: 'claude-1',
      state: 'authenticated',
      method: 'claude.ai',
      detail: 'signed in',
      checkedAt,
      ...fields,
      ...(words === null ? {} : { signInWords: words }),
    })
}

describe('the terminal’s account status', () => {
  it('words the sign-in end the card’s way: soon, later, passed, and unknown when the CLI names no date', () => {
    assert.include(printed({ signInEndsAt: Date.UTC(2026, 11, 27, 1, 25, 14) }), 'Sign-in ends 2026-12-27 01:25')
    assert.include(printed({ signInEndsAt: Date.UTC(2027, 1, 1, 0, 0) }), 'sign in again before 2027-02-01 00:00')
    assert.include(printed({ signInEndsAt: Date.UTC(2026, 11, 20) }), 'Signed out 2026-12-20')
    assert.include(printed({ signInEndsAt: null }), 'when this sign-in ends: unknown')
    assert.notInclude(printed({}), 'sign-in ends')
  })
})
